import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import { decodeBase64, encodeBase64 } from "../core/base64";
import { defaultImageInput, encodePng, to8BitPixels } from "../core/image-input";
import { decodePng, prepareResult } from "../core/image-result";
import {
  CHAT_CACHE_FILE,
  CHAT_IMAGE_SIDE,
  chatImageName,
  emptyChatCache,
  validateChatCache,
} from "../core/prompt-chat";
import type { ChatCacheData, ChatImage } from "../core/prompt-chat";
import { inspectDocument, readInput } from "./images";
import type { DocumentRef } from "../types";
import type { ImageCache } from "./image-cache";

export class ChatCache {
  private chain = Promise.resolve();
  private cacheId = createUuid();
  constructor(
    private cache: ImageCache,
    private storage: any,
  ) {}
  exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.chain.then(action);
    this.chain = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  invalidate() {
    this.cacheId = createUuid();
  }
  private async read(): Promise<ChatCacheData> {
    const file = (await (await this.cache.folder()).getEntries()).find(
      (entry: any) => entry.name === CHAT_CACHE_FILE && entry.isFile,
    );
    if (!file) return emptyChatCache(this.cacheId);
    try {
      const result = validateChatCache(JSON.parse(await file.read()));
      this.cacheId = result.cacheId;
      return result;
    } catch {
      throw new AppError(
        "CHAT_READ",
        "对话缓存无法读取，请保留文件检查，或在设置中清理缓存。SKILL 不受影响。",
      );
    }
  }
  load() {
    return this.exclusive(() => this.read());
  }
  save(value: unknown) {
    const next = validateChatCache(value);
    return this.exclusive(async () => {
      const previous = await this.read();
      if (next.cacheId !== previous.cacheId)
        throw new AppError(
          "CHAT_CLEARED",
          "缓存位置已更改或对话已清理，请重新打开提示词生成器。",
        );
      const names = (data: ChatCacheData) =>
        new Set(
          data.conversations.flatMap((c) =>
            [...c.images, ...c.messages.flatMap((m) => m.images)].map(
              (i) => i.name,
            ),
          ),
        );
      const keep = names(next);
      const folder = await this.cache.folder();
      const file = await folder.createFile(CHAT_CACHE_FILE, {
        overwrite: true,
      });
      await file.write(JSON.stringify(next));
      // Delete only images removed from saved conversations; newly captured drafts stay safe.
      for (const name of names(previous)) {
        if (!keep.has(name)) {
          const entry = (await folder.getEntries()).find(
            (e: any) => e.isFile && e.name === name,
          );
          if (entry) await entry.delete();
        }
      }
      return { saved: true };
    });
  }
  async image(name: string): Promise<string> {
    if (!chatImageName.test(name))
      throw new AppError("CHAT_IMAGE", "对话图片名称不正确。");
    const file = (await (await this.cache.folder()).getEntries()).find(
      (entry: any) => entry.isFile && entry.name === name,
    );
    if (!file)
      throw new AppError("CHAT_IMAGE", "附图缓存已移除，请重新加入图片。");
    const bytes = new Uint8Array(
      await file.read({ format: this.storage.formats.binary }),
    );
    if (bytes.length > 18 * 1024 * 1024)
      throw new AppError("CHAT_IMAGE", "附图过大，请重新读取选区。");
    return `data:image/png;base64,${encodeBase64(bytes)}`;
  }
  async capture(
    photoshop: any,
    sessionId: string,
  ): Promise<{ image: ChatImage; dataUrl: string; noSelection: boolean }> {
    return this.exclusive(async () => {
      if (photoshop.external) {
        const { image, document, region } = await readInput(
          photoshop, sessionId, { ...defaultImageInput(), mask: "none" },
        );
        const scale = Math.min(1, CHAT_IMAGE_SIDE / Math.max(region.width, region.height));
        const size = {
          x: 0, y: 0,
          width: Math.max(1, Math.round(region.width * scale)),
          height: Math.max(1, Math.round(region.height * scale)),
        };
        const pixels = scale === 1 ? image : prepareResult({
          width: region.width, height: region.height, pixels: image,
        }, size, size).pixels;
        return this.saveCapture(document, pixels, size.width, size.height);
      }
      let failure: unknown;
      try {
        return await photoshop.core.executeAsModal(
          async () => {
            try {
              if (!photoshop.app.documents.length)
                throw new AppError("PS_DOCUMENT", "请先打开 Photoshop 文档。");
              const doc = photoshop.app.activeDocument;
              const snapshot = inspectDocument(doc, sessionId);
              const region = snapshot.selection ?? {
                x: 0,
                y: 0,
                width: snapshot.width,
                height: snapshot.height,
              };
              const scale = Math.min(
                1,
                CHAT_IMAGE_SIDE / Math.max(region.width, region.height),
              );
              const result = await photoshop.imaging.getPixels({
                documentID: snapshot.id,
                sourceBounds: {
                  left: region.x,
                  top: region.y,
                  right: region.x + region.width,
                  bottom: region.y + region.height,
                },
                targetSize: {
                  width: Math.max(1, Math.round(region.width * scale)),
                  height: Math.max(1, Math.round(region.height * scale)),
                },
                colorSpace: "RGB",
                colorProfile: "sRGB IEC61966-2.1",
                componentSize: -1,
                applyAlpha: false,
              });
              const pixels = result.imageData;
              try {
                if (!pixels || ![3, 4].includes(pixels.components))
                  throw new AppError("PS_PIXELS", "无法读取选区 RGB 图片。");
                const data = to8BitPixels(
                  await pixels.getData({ chunky: true, fullRange: true }),
                );
                const rgba = new Uint8Array(pixels.width * pixels.height * 4);
                for (let i = 0; i < pixels.width * pixels.height; i++) {
                  rgba[i * 4] = data[i * pixels.components];
                  rgba[i * 4 + 1] = data[i * pixels.components + 1];
                  rgba[i * 4 + 2] = data[i * pixels.components + 2];
                  rgba[i * 4 + 3] =
                    pixels.components === 4 ? data[i * 4 + 3] : 255;
                }
                return await this.saveCapture(snapshot, rgba, pixels.width, pixels.height);
              } finally {
                pixels?.dispose();
              }
            } catch (error) {
              failure = error;
              throw error;
            }
          },
          { commandName: "Comfdex 将选区加入对话" },
        );
      } catch (error) {
        throw failure ?? error;
      }
    });
  }
  private async saveCapture(document: DocumentRef, pixels: Uint8Array, width: number, height: number) {
    const bytes = encodePng(pixels, width, height, 4);
    const name = `comfdex-chat-${createUuid()}.png`;
    await this.cache.write(bytes, name);
    return {
      image: {
        name, width, height,
        label: `${document.name} · ${document.selection ? "选区" : "整幅画布"}`.slice(0, 160),
      },
      dataUrl: `data:image/png;base64,${encodeBase64(bytes)}`,
      noSelection: !document.selection,
    };
  }
  importImage(value: {
    cacheId?: unknown;
    label?: unknown;
    dataUrl?: unknown;
  }) {
    return this.exclusive(async () => {
      if (value?.cacheId !== this.cacheId)
        throw new AppError("CHAT_CLEARED", "对话缓存已更改，请重新拖入图片。");
      const prefix = "data:image/png;base64,";
      if (
        typeof value.label !== "string" ||
        !value.label.trim() ||
        typeof value.dataUrl !== "string" ||
        !value.dataUrl.startsWith(prefix)
      )
        throw new AppError("CHAT_IMAGE", "未收到有效的对话图片。");
      let bytes: Uint8Array;
      let width: number;
      let height: number;
      try {
        bytes = decodeBase64(
          value.dataUrl.slice(prefix.length),
          12 * 1024 * 1024,
        );
        if (bytes.length < 33) throw new Error();
        const header = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        if (
          header.getUint32(16) > CHAT_IMAGE_SIDE ||
          header.getUint32(20) > CHAT_IMAGE_SIDE
        )
          throw new Error();
        ({ width, height } = decodePng(bytes));
      } catch {
        throw new AppError(
          "CHAT_IMAGE",
          "拖入的图片格式或尺寸不正确，请重新导入。",
        );
      }
      const name = `comfdex-chat-${createUuid()}.png`;
      await this.cache.write(bytes, name);
      return {
        name,
        width,
        height,
        label: value.label.trim().slice(0, 160),
      } satisfies ChatImage;
    });
  }
}

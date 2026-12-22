import { readInput } from "./images";
import { encodePng, defaultImageInput } from "../core/image-input";
import { createUuid } from "../core/id";
import { encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import {
  imageMime,
  thumbnail,
  MAX_REFERENCE_BYTES,
} from "../core/image-reference";
import type { ImageCache } from "./image-cache";
import type { ReferenceImage } from "../types";
import type { CloudSource } from "../core/cloud-source";
import { referenceFromPixels } from "../core/natural-color";

export class ReferenceImages {
  constructor(
    private cache: ImageCache,
    private storage: any,
  ) {}
  private async store(
    bytes: Uint8Array,
    label: string,
    previewDataUrl?: string,
  ): Promise<ReferenceImage> {
    if (!bytes.length || bytes.length > MAX_REFERENCE_BYTES)
      throw new AppError(
        "REFERENCE_SIZE",
        "单张参考图最多 20 MB，请缩小图片或选区后重试。",
      );
    const mime = imageMime(bytes);
    const name = `comfdex-${createUuid()}.${mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png"}`;
    await this.cache.write(bytes, name);
    return {
      name,
      label: label.slice(0, 160),
      previewDataUrl:
        previewDataUrl ?? `data:${mime};base64,${encodeBase64(bytes)}`,
    };
  }
  async capture(photoshop: any, sessionId: string): Promise<ReferenceImage> {
    return (await this.captureSource(photoshop, sessionId, false)).image;
  }
  async captureSource(
    photoshop: any,
    sessionId: string,
    remember = true,
  ): Promise<{
    image: ReferenceImage;
    source?: CloudSource;
  }> {
    const captured = await readInput(photoshop, sessionId, {
      ...defaultImageInput(),
      mask: remember ? "selection" : "none",
    });
    return this.storeCapture(captured, remember);
  }
  async storeCapture(
    captured: import("./images").PixelCapture,
    remember: boolean,
  ): Promise<{ image: ReferenceImage; source?: CloudSource }> {
    const preview = thumbnail(
      captured.image,
      captured.region.width,
      captured.region.height,
    );
    const image = await this.store(
      encodePng(
        captured.image,
        captured.region.width,
        captured.region.height,
        4,
      ),
      `${captured.document.name} · ${captured.document.selection ? "选区" : "整幅画布"}`,
      preview,
    );
    return {
      image: {
        ...image,
        width: captured.region.width,
        height: captured.region.height,
        noSelection: !captured.document.selection,
      },
      source: remember
        ? {
            document: captured.document,
            bounds: captured.region,
            mask: captured.document.selection ? captured.mask : undefined,
            colorReference: referenceFromPixels(
              {
                width: captured.region.width,
                height: captured.region.height,
                pixels: captured.image,
              },
              captured.document.selection ? captured.mask : undefined,
              captured.sourceBounds,
            ),
          }
        : undefined,
    };
  }
  async pick(): Promise<ReferenceImage[]> {
    const picked = await this.storage.localFileSystem.getFileForOpening({
      types: ["png", "jpg", "jpeg", "webp"],
      allowMultiple: true,
    });
    if (!picked) return [];
    const files = Array.isArray(picked) ? picked : [picked];
    if (files.length > 6)
      throw new AppError("REFERENCE_COUNT", "一次最多导入 6 张参考图。");
    // Validate all file sizes before writing any cache entries.
    for (const file of files)
      if ((await file.getMetadata()).size > MAX_REFERENCE_BYTES)
        throw new AppError("REFERENCE_SIZE", "单张参考图最多 20 MB。");
    const images: ReferenceImage[] = [];
    for (const file of files)
      images.push(
        await this.store(
          new Uint8Array(
            await file.read({ format: this.storage.formats.binary }),
          ),
          file.name,
        ),
      );
    return images;
  }
  async load(names: string[]): Promise<string[]> {
    if (
      !Array.isArray(names) ||
      names.length < 1 ||
      names.length > 6 ||
      names.some(
        (name) =>
          typeof name !== "string" ||
          !/^comfdex-[0-9a-f-]{36}\.(png|jpg|webp)$/i.test(name),
      )
    )
      throw new AppError(
        "REFERENCE_INPUT",
        "请使用 PS 选区或上传 1–6 张参考图。",
      );
    const entries = await (await this.cache.folder()).getEntries();
    const images: string[] = [];
    let total = 0;
    for (const name of names) {
      const file = entries.find(
        (entry: any) => entry.isFile && entry.name === name,
      );
      if (!file)
        throw new AppError(
          "REFERENCE_MISSING",
          "参考图已被清理或缓存目录已更换，请重新获取选区或上传参考图。",
        );
      if ((await file.getMetadata()).size > MAX_REFERENCE_BYTES)
        throw new AppError("REFERENCE_SIZE", "单张参考图最多 20 MB。");
      const bytes = new Uint8Array(
        await file.read({ format: this.storage.formats.binary }),
      );
      total += bytes.length;
      if (total > 60 * 1024 * 1024)
        throw new AppError(
          "REFERENCE_SIZE",
          "本次参考图合计最多 60 MB，请减少图片。",
        );
      images.push(`data:${imageMime(bytes)};base64,${encodeBase64(bytes)}`);
    }
    return images;
  }
}

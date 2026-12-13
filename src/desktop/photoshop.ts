import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { workspaceFolder } from "./workspace-cache";
import path from "node:path";
import { promisify } from "node:util";
import { AppError, readableError } from "../core/errors";
import { defaultImageInput, encodePng, encodePng16 } from "../core/image-input";
import { decodePng, prepareResult, type RgbaImage } from "../core/image-result";
import {
  referenceFromPixels,
  normalizeNaturalColorSettings,
  type NaturalColorResult,
  type ResultWriteOptions,
} from "../core/natural-color";
import type {
  Bounds,
  DocumentRef,
  HostInfo,
  ImageInputOptions,
} from "../types";
import type { PixelCapture } from "../host/images";
import type { CloudOutput } from "../host/cloud-jobs";
import { documentCommand, posterActions, shapeCommand, validateImagePath, validateTool } from "../host/agent-tools";
import { planTurnGroup, type TurnLayer } from "../host/turn-layers";
import { planNaturalColor } from "./natural-color";

const execute = promisify(execFile);
const missing = "请先打开 Photoshop，再进行取图或回贴。";
const changed = "取图时的原文档已关闭或尺寸已改变，结果已保留。";
type NativeDocument = Omit<DocumentRef, "sessionId"> & {
  rgb: boolean;
  depth: 8 | 16;
};

// Check resolved directories too, so junctions cannot redirect image I/O into a protected tree.
async function checkedImagePath(args: Record<string, unknown>) {
  const file = String(args.filePath ?? args.outputPath);
  if (!/^[a-z]:[\\/]/i.test(file)) throw new AppError("PS_FILE", "请使用本地磁盘的绝对路径。");
  const folder = await realpath(path.dirname(file));
  const resolved = path.join(folder, path.basename(file));
  validateImagePath(resolved, args.format as string | undefined);
  const info = await lstat(resolved).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (info && (!info.isFile() || info.isSymbolicLink()))
    throw new AppError("PS_FILE", "目标必须是普通图片文件。");
  if (args.filePath && !info) throw new AppError("PS_FILE", "找不到要置入的图片。");
  if (args.outputPath && info && !args.overwrite)
    throw new AppError("PS_FILE_EXISTS", "目标文件已存在，请更换路径或确认后设置 overwrite: true。");
  return resolved;
}

export class DesktopPhotoshop {
  private next = Promise.resolve();
  private nativeSource?: Promise<string>;

  constructor(private nativeFolder: string, private workspaceRoot: () => Promise<string>) {}

  private async isolated<T>(run: (folder: string) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      const scripts = await workspaceFolder(await this.workspaceRoot(), "scripts");
      const folder = await mkdtemp(path.join(scripts, "comfdex-ps-"));
      try {
        return await run(folder);
      } finally {
        await rm(folder, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  serial<T>(run: () => Promise<T>) {
    const result = this.next.then(run);
    this.next = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async run<T>(
    folder: string,
    message: Record<string, unknown>,
    expected = "",
  ) {
    const reply = path.join(folder, "reply.json");
    const script = path.join(folder, "task.jsx");
    const scriptBody = await (this.nativeSource ??= readFile(
      path.join(this.nativeFolder, "photoshop.jsx"),
      "utf8",
    ));
    const config = JSON.stringify({ ...message, reply }).replace(
      /[\u2028\u2029]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16)}`,
    );
    await writeFile(script, `var comfdex = ${config};\n${scriptBody}`, "utf8");
    let token: string;
    try {
      const result = await execute(
        path.join(this.nativeFolder, "ComfdexPhotoshopBridge.exe"),
        [script, expected],
        {
          windowsHide: true,
          timeout: 90000,
          maxBuffer: 32 * 1024,
        },
      );
      token = result.stdout.trim();
    } catch (failure) {
      const error = failure as {
        stderr?: string;
        killed?: boolean;
        code?: string;
      };
      const reason = error.stderr?.trim();
      if (reason === "PS_NOT_RUNNING")
        throw new AppError(
          expected ? "PS_DOCUMENT_CHANGED" : reason,
          expected ? changed : missing,
        );
      if (reason === "PS_DOCUMENT_CHANGED") throw new AppError(reason, changed);
      if (error.killed && message.action === "write")
        throw new AppError(
          "PS_ROLLBACK",
          "Photoshop 回贴超时，请检查图层后重新打开桌面版。",
        );
      throw new AppError(
        "PS_BRIDGE",
        error.killed
          ? "Photoshop 响应超时，请等待 Photoshop 完成当前操作。"
          : reason === "PS_COM_REGISTRATION"
            ? "找不到正在运行的 Photoshop 自动化接口，请检查 Photoshop 安装。"
            : `Photoshop 联动失败。${reason?.slice(0, 180) || ""}`,
      );
    }
    let response: { value?: T; error?: { code: string; message: string } };
    try {
      response = JSON.parse(
        (await readFile(reply, "utf8")).replace(/^\ufeff/, ""),
      );
    } catch {
      if (message.action === "write")
        throw new AppError(
          "PS_ROLLBACK",
          "未能确认回贴结果，请检查图层后重新打开桌面版。",
        );
      throw new AppError("PS_BRIDGE", "Photoshop 没有返回可读取的结果。");
    }
    if (response.error)
      throw new AppError(response.error.code, response.error.message);
    return { value: response.value as T, token };
  }

  async agentAction(action: string, args: Record<string, unknown> = {}, documentId?: number) {
    if (posterActions.has(action)) validateTool("ps_" + action, args);
    else if (!["snapshot_create", "snapshot_restore", "group_turn", "scene_inspect", "capture_preview",
      "match_color", "add_adjustment_layer", "edit_adjustment_layer", "camera_raw",
      "apply_filter", "list_actions", "play_action", "selection_mask", "layer_style",
      "edit_text_layer", "manage_layer", "batch_layers"].includes(action))
      throw new AppError("PS_BRIDGE", "未知的 Agent 操作。");
    return this.isolated(async folder => {
      const command = action === "create_shape" ? shapeCommand(args)
        : action === "document" && !["listDocuments", "switchDocument"].includes(String(args.action))
          ? documentCommand(args) : undefined;
      const message = {action, args, documentId, command};
      if (action === "place_image" || action === "export_document") {
        const file = await checkedImagePath(args);
        message.args = { ...args, [action === "place_image" ? "filePath" : "outputPath"]: file };
      }
      if (action === "group_turn") {
        const { value, token } = await this.run<TurnLayer[]>(folder, {
          action: "turn_layers", documentId, args: {},
        });
        const plan = planTurnGroup(value, args.before as number[]);
        if (!plan) return { grouped: false };
        return (await this.run(folder, { ...message, args: { ...plan, name: args.name } }, token)).value;
      }
      if (action === "capture_preview") {
        const directory = await workspaceFolder(await this.workspaceRoot(), "agent");
        const image = path.join(directory, `preview-${randomUUID()}.png`);
        const {value} = await this.run<{width:number; height:number}>(folder, {...message, image});
        return {...value, path:image, dataUrl:"data:image/png;base64," + (await readFile(image)).toString("base64")};
      }
      if (action === "match_color") {
        const image = path.join(folder, "target.png");
        const reference = path.join(folder, "reference.png");
        const {value, token} = await this.run<{document:NativeDocument; targetLayerId:number}>(
          folder, {...message, action:"match_samples", image, reference});
        const target = decodePng(await readFile(image));
        const sample = referenceFromPixels(decodePng(await readFile(reference)));
        const doc = value.document;
        const {adjustments, reason} = planNaturalColor({
          naturalColor:true, naturalColorSettings:normalizeNaturalColorSettings(args),
        }, target, sample, {x:0,y:0,width:doc.width,height:doc.height}, {...doc, sessionId:token});
        if (!adjustments.length) return {layerIds:[], reason};
        return (await this.run(folder, {...message, documentId:doc.id,
          targetLayerId:value.targetLayerId, adjustments}, token)).value;
      }
      try {
        return (await this.run(folder, message)).value;
      } catch (error) {
        if (action === "snapshot_create" && error instanceof AppError && error.code === "PS_NOT_RUNNING")
          return null;
        throw error;
      }
    });
  }

  async inspect(sessionId: string): Promise<HostInfo> {
    try {
      const { value, token } = await this.isolated((folder) =>
        this.run<{ version: string; document: NativeDocument | null }>(folder, {
          action: "inspect",
        }),
      );
      return {
        bridgeVersion: 1,
        connected: true,
        version: value.version,
        document: value.document && {
          ...value.document,
          sessionId: `${sessionId}/${token}`,
        },
      };
    } catch (error) {
      if (error instanceof AppError && error.code === "PS_NOT_RUNNING")
        return { bridgeVersion: 1, connected: false, document: null };
      throw error;
    }
  }

  async capture(
    sessionId: string,
    options: ImageInputOptions,
    requireSelection = false,
    keep16 = false,
    area?: Bounds,
  ): Promise<PixelCapture> {
    return this.isolated(async (folder) => {
      const imagePath = path.join(folder, "input.png");
      const maskPath = path.join(folder, "mask.png");
      const { value, token } = await this.run<{
        document: NativeDocument;
        region: Bounds;
        mask: boolean;
      }>(folder, {
        action: "capture",
        options,
        requireSelection,
        keep16,
        area,
        image: imagePath,
        mask: maskPath,
      });
      const image = decodePng(await readFile(imagePath));
      const { region } = value;
      if (image.width !== region.width || image.height !== region.height)
        throw new AppError(
          "PS_PIXELS",
          "Photoshop 返回的像素尺寸与取图范围不一致。",
        );
      let mask: Uint8Array | undefined;
      if (value.mask) {
        const result = decodePng(await readFile(maskPath));
        if (result.width !== image.width || result.height !== image.height)
          throw new AppError(
            "PS_MASK",
            "Photoshop 返回的遮罩尺寸与取图范围不一致。",
          );
        mask = Uint8Array.from(
          { length: image.width * image.height },
          (_, i) => result.pixels[i * 4],
        );
      } else if (options.mask === "selection") {
        mask = new Uint8Array(image.width * image.height).fill(255);
      } else if (options.mask === "layer-alpha") {
        mask = Uint8Array.from(
          { length: image.width * image.height },
          (_, i) => image.pixels[i * 4 + 3],
        );
      }
      return {
        document: { ...value.document, sessionId: `${sessionId}/${token}` },
        region,
        image: image.pixels,
        image16: image.pixels16,
        bitDepth: value.document.depth,
        mask,
      };
    });
  }

  private async captureColorReference(
    sessionId: string,
    document: DocumentRef,
    area: Bounds,
    excluded?: Uint8Array,
  ) {
    try {
      const { image, document: current } = await this.capture(
        sessionId,
        { kind: "document", range: "document", mask: "none" },
        false,
        false,
        area,
      );
      if (
        current.id !== document.id ||
        current.sessionId !== document.sessionId
      )
        return { reason: "回贴目标文档已切换" };
      const mask =
        excluded && Uint8Array.from(excluded, (value) => (value ? 0 : 255));
      return referenceFromPixels(
        { width: area.width, height: area.height, pixels: image },
        mask,
      );
    } catch {
      return { reason: "Photoshop 未能读取回贴前的原图像素" };
    }
  }

  async writeResult(
    sessionId: string,
    document: DocumentRef,
    bounds: Bounds,
    image: RgbaImage,
    name: string,
    options: ResultWriteOptions = {},
  ): Promise<number> {
    const token = document.sessionId.split("/")[1];
    if (!token || document.sessionId !== `${sessionId}/${token}`)
      throw new AppError("PS_DOCUMENT_CHANGED", changed);
    const reference = options.naturalColor
      ? (options.colorReference ??
        (await this.captureColorReference(
          sessionId,
          document,
          options.colorAnalysisBounds ?? bounds,
          options.colorAnalysisExcludedMask,
        )))
      : undefined;
    if (reference) options.onColorReference?.(reference);
    const { adjustments, reason } = planNaturalColor(
      options,
      image,
      reference,
      options.colorAnalysisBounds ?? bounds,
      document,
    );
    const output =
      !adjustments.length && options.colorFallbackImage
        ? options.colorFallbackImage
        : image;
    const { layerId, colorIds } = await this.isolated(async (folder) => {
      const imagePath = path.join(folder, "result.png");
      const bytes = output.pixels16
        ? encodePng16(output.pixels16, output.width, output.height, 4)
        : encodePng(output.pixels, output.width, output.height, 4);
      await writeFile(imagePath, bytes);
      const { value } = await this.run<{ layerId: number; colorIds: number[] }>(
        folder,
        {
          action: "write",
          image: imagePath,
          name,
          document,
          bounds,
          adjustments,
          selectAdjustment:
            options.naturalColorSettings?.selectAdjustment === true,
        },
        token,
      );
      return value;
    });
    try {
      options.onNaturalColor?.(
        !options.naturalColor
          ? { status: "off" }
          : colorIds.length
            ? {
                status: "applied",
                layerIds: colorIds,
                mode: options.naturalColorSettings?.mode ?? "precisionCurves",
              }
            : { status: "skipped", reason },
      );
    } catch {
      /* The result is already committed. */
    }
    return layerId;
  }

  private async decode(bytes: Uint8Array, mime: string): Promise<RgbaImage> {
    if (mime === "image/png") {
      try {
        return decodePng(bytes);
      } catch {
        /* Photoshop can read interlaced PNG. */
      }
    }
    const extension =
      mime === "image/jpeg"
        ? "jpg"
        : mime === "image/gif"
          ? "gif"
          : mime === "image/webp"
            ? "webp"
            : "png";
    return this.isolated(async (folder) => {
      const image = path.join(folder, `decode.${extension}`);
      const output = path.join(folder, "decoded.png");
      await writeFile(image, bytes);
      await this.run(folder, { action: "decode", image, output });
      return decodePng(await readFile(output));
    });
  }

  cloudOutput(sessionId: string): CloudOutput {
    return {
      open: (file: { nativePath: string }) =>
        this.isolated(async (folder) => {
          await this.run(folder, { action: "open", image: file.nativePath });
        }),
      write: async (bytes, mime, source, color) => {
        const current = source
          ? undefined
          : await this.capture(sessionId, defaultImageInput());
        const document = source?.document ?? current!.document;
        const bounds = source?.bounds ?? current!.region;
        const mask = source ? source.mask : current!.mask;
        const result = prepareResult(
          await this.decode(bytes, mime),
          bounds,
          bounds,
          mask,
        );
        const options =
          typeof color === "boolean" ? { naturalColor: color } : color;
        const colorReference =
          source?.colorReference ??
          (options.naturalColor && current
            ? referenceFromPixels(
                {
                  width: bounds.width,
                  height: bounds.height,
                  pixels: current.image,
                },
                mask,
              )
            : undefined);
        let naturalColor: NaturalColorResult | undefined;
        const layerId = await this.writeResult(
          sessionId,
          document,
          bounds,
          result,
          "Comfdex · 云端生图",
          {
            ...options,
            colorReference,
            onNaturalColor: (value) => {
              naturalColor = value;
            },
          },
        );
        return { documentId: document.id, layerId, bounds, naturalColor };
      },
    };
  }
}

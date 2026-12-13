import { withPhotoshop } from "./photoshop-queue";
import { AppError } from "../core/errors";
import { canWriteToDocument } from "../services/tasks";
import { inspectDocument } from "./images";
import { putDocumentPixels } from "./document-pixels";
import type { Bounds, DocumentRef } from "../types";
import type { RgbaImage } from "../core/image-result";
import { applyNaturalColor, captureColorReference } from "./natural-color";
import type {
  NaturalColorResult,
  ResultWriteOptions,
} from "../core/natural-color";

export function writeResult(...args: Parameters<typeof writeResultUnlocked>) {
  return withPhotoshop(args[0], () => writeResultUnlocked(...args));
}

async function writeResultUnlocked(
  photoshop: any,
  sessionId: string,
  source: DocumentRef,
  target: Bounds,
  image: RgbaImage,
  name: string,
  options: ResultWriteOptions = {},
): Promise<number> {
  if (photoshop.external)
    return photoshop.external.writeResult(sessionId, source, target, image, name, options);
  let failure: unknown;
  try {
    return await photoshop.core.executeAsModal(
      async (context: any) => {
        try {
          return await writeResultInModal(
            photoshop,
            sessionId,
            source,
            target,
            image,
            name,
            context,
            options,
          );
        } catch (error) {
          failure = error;
          throw error;
        }
      },
      { commandName: name },
    );
  } catch (error) {
    throw failure ?? error;
  }
}

export async function writeResultInModal(
  photoshop: any,
  sessionId: string,
  source: DocumentRef,
  target: Bounds,
  image: RgbaImage,
  name: string,
  context: any,
  options: ResultWriteOptions = {},
): Promise<number> {
  if (!photoshop.app.documents.length)
    throw new AppError("PS_DOCUMENT_CHANGED", "请打开原文档，再点击重试回写。");
  const document = photoshop.app.activeDocument;
  const current = inspectDocument(document, sessionId);
  const layerIds: number[] = [];
  function collect(layers: any[]) {
    for (const layer of layers) {
      layerIds.push(layer.id);
      if (layer.layers) collect(layer.layers);
    }
  }
  collect(document.layers);
  if (!canWriteToDocument(source, { ...current, layerIds }))
    throw new AppError(
      "PS_DOCUMENT_CHANGED",
      "原文档已切换、关闭或尺寸/来源图层已改变。请恢复原文档后重试回写。",
    );
  const reference = options.naturalColor
    ? (options.colorReference ??
      (await captureColorReference(
        photoshop,
        document,
        options.colorAnalysisBounds ?? target,
        options.colorAnalysisExcludedMask,
      )))
    : undefined;
  if (reference) options.onColorReference?.(reference);
  if (context.isCancelled)
    throw new AppError("PS_CANCELLED", "回写已取消，结果已保留。");
  const history = await context.hostControl.suspendHistory({
    documentID: document.id,
    name,
  });
  let color: NaturalColorResult = { status: "off" };
  try {
    const layer = await document.createLayer({ name });
    await putDocumentPixels(photoshop, document, layer.id, image, target);
    if (options.naturalColor)
      color = await applyNaturalColor(
        photoshop,
        document,
        layer.id,
        target,
        reference,
        options.naturalColorSettings,
        options.colorAnalysisBounds,
        options.colorAnalysisTarget,
      );
    if (
      options.naturalColor &&
      color.status !== "applied" &&
      options.colorFallbackImage
    ) {
      const fallback = options.colorFallbackImage;
      if (fallback.width !== image.width || fallback.height !== image.height)
        throw new AppError("PS_WRITE", "扩图备用结果尺寸不一致。");
      await putDocumentPixels(photoshop, document, layer.id, fallback, target);
    }
    if (context.isCancelled)
      throw new AppError("PS_CANCELLED", "回写已取消，结果已保留。");
    await context.hostControl.resumeHistory(history, true);
    try {
      options.onNaturalColor?.(color);
    } catch {
      /* A committed write must never become a retry. */
    }
    return layer.id;
  } catch (error) {
    try {
      await context.hostControl.resumeHistory(history, false);
    } catch {
      throw new AppError(
        "PS_ROLLBACK",
        "回写及撤销未完成，请先检查文档图层后重载插件，避免重复回写。",
      );
    }
    const details =
      error && typeof error === "object" && "message" in error
        ? String(error.message).slice(0, 240)
        : "宿主操作未完成";
    throw new AppError(
      "PS_WRITE",
      `Photoshop 回写失败，结果已保留。${details}`,
    );
  }
}

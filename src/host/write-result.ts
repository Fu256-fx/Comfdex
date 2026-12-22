import { withPhotoshop } from "./photoshop-queue";
import { AppError } from "../core/errors";
import { canWriteToDocument } from "../services/tasks";
import { inspectDocument } from "./images";
import { putDocumentPixels } from "./document-pixels";
import type { Bounds, DocumentRef, PsBlendMode } from "../types";
import type { RgbaImage } from "../core/image-result";
import { applyNaturalColor, captureColorReference } from "./natural-color";
import type {
  NaturalColorResult,
  ResultLayerInput,
  ResultWriteOptions,
} from "../core/natural-color";

const UXP_BLEND_KEYS: Record<PsBlendMode, string> = {
  normal: "NORMAL",
  screen: "SCREEN",
  multiply: "MULTIPLY",
  linearDodge: "LINEARDODGE",
  overlay: "OVERLAY",
  softLight: "SOFTLIGHT",
};

const BATCH_BLEND_VALUES: Record<PsBlendMode, string> = {
  normal: "normal",
  screen: "screen",
  multiply: "multiply",
  linearDodge: "linearDodge",
  overlay: "overlay",
  softLight: "softLight",
};

async function applyLayerAppearance(
  photoshop: any,
  layer: any,
  blendMode?: PsBlendMode,
  opacity?: number,
) {
  if (blendMode && blendMode !== "normal") {
    const mode = photoshop.constants?.BlendMode?.[UXP_BLEND_KEYS[blendMode]];
    if (mode !== undefined) {
      layer.blendMode = mode;
    } else if (typeof photoshop.action?.batchPlay === "function") {
      await photoshop.action.batchPlay(
        [
          {
            _obj: "set",
            _options: { dialogOptions: "silent" },
            _target: [{ _ref: "layer", _id: layer.id }],
            to: {
              _obj: "layer",
              mode: { _enum: "blendMode", _value: BATCH_BLEND_VALUES[blendMode] },
            },
          },
        ],
        { synchronousExecution: false },
      );
    } else {
      layer.blendMode = blendMode;
    }
  }
  if (typeof opacity === "number" && Number.isFinite(opacity) && opacity < 100) {
    layer.opacity = Math.max(0, Math.min(100, opacity));
  }
}

export function writeResult(...args: Parameters<typeof writeResultUnlocked>) {
  return withPhotoshop(args[0], () => writeResultUnlocked(...args));
}

export function writeResultLayers(
  ...args: Parameters<typeof writeResultLayersUnlocked>
) {
  return withPhotoshop(args[0], () => writeResultLayersUnlocked(...args));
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
        options.colorAnalysisBounds ? undefined : options.naturalColorSettings?.mode,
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
    await applyLayerAppearance(photoshop, layer, options.blendMode, options.opacity);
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
        () => context.isCancelled,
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

async function writeResultLayersUnlocked(
  photoshop: any,
  sessionId: string,
  source: DocumentRef,
  target: Bounds,
  layers: ResultLayerInput[],
  groupName?: string,
): Promise<{ groupId?: number; layerIds: number[] }> {
  if (!layers.length)
    throw new AppError("PS_WRITE", "没有可回写的图层数据。");
  if (photoshop.external?.writeResultLayers) {
    return photoshop.external.writeResultLayers(
      sessionId,
      source,
      target,
      layers,
      groupName,
    );
  }
  const commandName = groupName || layers[layers.length - 1].name;
  let failure: unknown;
  try {
    return await photoshop.core.executeAsModal(
      async (context: any) => {
        try {
          return await writeResultLayersInModal(
            photoshop,
            sessionId,
            source,
            target,
            layers,
            groupName,
            context,
          );
        } catch (error) {
          failure = error;
          throw error;
        }
      },
      { commandName },
    );
  } catch (error) {
    throw failure ?? error;
  }
}

export async function writeResultLayersInModal(
  photoshop: any,
  sessionId: string,
  source: DocumentRef,
  target: Bounds,
  layers: ResultLayerInput[],
  groupName: string | undefined,
  context: any,
): Promise<{ groupId?: number; layerIds: number[] }> {
  if (!photoshop.app.documents.length)
    throw new AppError("PS_DOCUMENT_CHANGED", "请打开原文档，再点击重试回写。");
  const document = photoshop.app.activeDocument;
  const current = inspectDocument(document, sessionId);
  const existingIds: number[] = [];
  function collect(items: any[]) {
    for (const item of items) {
      existingIds.push(item.id);
      if (item.layers) collect(item.layers);
    }
  }
  collect(document.layers);
  if (!canWriteToDocument(source, { ...current, layerIds: existingIds }))
    throw new AppError(
      "PS_DOCUMENT_CHANGED",
      "原文档已切换、关闭或尺寸/来源图层已改变。请恢复原文档后重试回写。",
    );
  if (context.isCancelled)
    throw new AppError("PS_CANCELLED", "回写已取消，结果已保留。");
  const historyName = groupName || layers[layers.length - 1].name;
  const history = await context.hostControl.suspendHistory({
    documentID: document.id,
    name: historyName,
  });
  try {
    const created: any[] = [];
    for (const item of layers) {
      if (context.isCancelled)
        throw new AppError("PS_CANCELLED", "回写已取消，结果已保留。");
      const layer = await document.createLayer({ name: item.name });
      await putDocumentPixels(photoshop, document, layer.id, item.image, target);
      await applyLayerAppearance(photoshop, layer, item.blendMode, item.opacity);
      created.push(layer);
    }
    let groupId: number | undefined;
    if (groupName) {
      if (typeof photoshop.action?.batchPlay === "function") {
        const commands = [
          ...created.map((layer, index) => ({
            _obj: "select",
            _target: [{ _ref: "layer", _id: layer.id }],
            makeVisible: false,
            ...(index > 0
              ? {
                  selectionModifier: {
                    _enum: "selectionModifierType",
                    _value: "addToSelection",
                  },
                }
              : {}),
          })),
          {
            _obj: "make",
            _target: [{ _ref: "layerSection" }],
            from: { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
          },
        ];
        await photoshop.action.batchPlay(commands.map(command => ({...command, _options:{dialogOptions:"silent"}})), {
          synchronousExecution: false,
        });
        const group = document.activeLayers?.[0];
        if (group) {
          group.name = groupName;
          if (photoshop.constants?.BlendMode?.PASSTHROUGH !== undefined) {
            group.blendMode = photoshop.constants.BlendMode.PASSTHROUGH;
          }
          groupId = group.id;
        }
      } else if (typeof document.createLayerGroup === "function") {
        const group = await document.createLayerGroup({
          name: groupName,
          fromLayers: created,
        });
        if (group) {
          if (group.name !== groupName) group.name = groupName;
          if (photoshop.constants?.BlendMode?.PASSTHROUGH !== undefined) {
            group.blendMode = photoshop.constants.BlendMode.PASSTHROUGH;
          }
          groupId = group.id;
        }
      }
    }
    if (context.isCancelled)
      throw new AppError("PS_CANCELLED", "回写已取消，结果已保留。");
    await context.hostControl.resumeHistory(history, true);
    return {
      groupId,
      layerIds: created.map((layer) => layer.id),
    };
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

import { AppError } from "../core/errors";
import { decodeBase64, encodeBase64 } from "../core/base64";
import { encodePng, placePixels } from "../core/image-input";
import { decodePng, prepareResult } from "../core/image-result";
import { applyNaturalColor, captureColorReference } from "./natural-color";
import { putDocumentPixels } from "./document-pixels";
import type {
  NaturalColorReference,
  NaturalColorResult,
  ResultWriteOptions,
} from "../core/natural-color";

const identify = (item: any) => `${item.title ?? item.name} (id:${item.id})`;
const box = (value: any) => ({
  x: Number(value?.left ?? 0),
  y: Number(value?.top ?? 0),
  width: Number(value?.right ?? 0) - Number(value?.left ?? 0),
  height: Number(value?.bottom ?? 0) - Number(value?.top ?? 0),
});
const binary = (data: Uint8Array) => ({ comfdexBase64: encodeBase64(data) });
function special(value: string) {
  if (typeof value !== "string" || /\(id:\d+\)$/.test(value)) return "";
  if (/Active Document|活动文档|当前文档/.test(value)) return "document";
  if (/Selected Layer|选中图层|选中的图层|当前图层/.test(value))
    return "selected";
  if (/The Canvas|整个画布|画布/.test(value)) return "canvas";
  if (/New Layer|新建图层|新图层/.test(value)) return "new";
  return "";
}
function layers(document: any): any[] {
  const result: any[] = [];
  const visit = (items: any[], level = 0, parent = "") => {
    for (const layer of items) {
      const fullPath = `${parent}/${layer.name}`;
      result.push({ layer, level, fullPath });
      if (layer.layers) visit(layer.layers, level + 1, fullPath);
    }
  };
  visit(document.layers ?? []);
  return result;
}
function boundary(
  document: any,
  region: { x: number; y: number; width: number; height: number },
) {
  return {
    left: region.x,
    top: region.y,
    right: Number(document.width) - region.x - region.width,
    bottom: Number(document.height) - region.y - region.height,
    width: region.width,
    height: region.height,
  };
}

export class SdpppPhotoshop {
  private dirty = 0;
  private previous = "";
  private serial = Promise.resolve();
  constructor(
    private photoshop: any,
    private colorWriteOptions: () => Promise<ResultWriteOptions> = async () => ({}),
    private writeOwner: () => boolean | string | undefined = () => true,
  ) {}
  inspect() {
    const documents: Record<string, any> = {};
    for (const document of this.photoshop.app.documents) {
      documents[document.id] = {
        id: document.id,
        identify: identify(document),
        name: document.title,
        width: Number(document.width),
        height: Number(document.height),
        canvasDirtyID: this.dirty,
        selectionDirtyID: this.dirty,
        layers: layers(document).map(({ layer, level, fullPath }) => ({
          id: layer.id,
          identify: identify(layer),
          name: layer.name,
          level,
          fullPath,
          dirtyID: this.dirty,
        })),
      };
    }
    const content = JSON.stringify({ documents }, (key, value) =>
      /DirtyID|dirtyID/.test(key) ? undefined : value,
    );
    // Document edits can change pixels without changing the document list.
    // Use the host history/selection state when available, never a stale cache.
    const history = this.photoshop.app.documents.length
      ? this.photoshop.app.activeDocument.activeHistoryState?.id
      : undefined;
    const signature = `${content}:${history}:${JSON.stringify(this.photoshop.app.documents.length ? this.photoshop.app.activeDocument.selection?.bounds : null)}`;
    if (signature !== this.previous || history === undefined) {
      this.dirty++;
      this.previous = signature;
    }
    for (const document of Object.values(documents)) {
      document.canvasDirtyID = this.dirty;
      document.selectionDirtyID = this.dirty;
      document.layers.forEach((layer: any) => {
        layer.dirtyID = this.dirty;
      });
    }
    return {
      uname: "PS_Comfdex",
      comfyUserToken: "",
      isLocal: false,
      activeDocumentID: this.photoshop.app.documents.length
        ? this.photoshop.app.activeDocument.id
        : 0,
      documents,
      actions: [],
      canvasStateID: this.dirty,
      selectionStateID: String(this.dirty),
      historyStateID: this.dirty,
    };
  }
  call(action: string, params: any): Promise<any> {
    // Pin writes when received, before waiting behind earlier SDPPP operations.
    const mutating = ["sendImages", "sendText", "runPhotoshopActionOnLayer"].includes(action);
    const owner = mutating ? this.writeOwner() : undefined;
    const dynamicDocument = mutating &&
      (!params?.document_identify || special(params.document_identify) === "document");
    const documentId = dynamicDocument ? this.photoshop.app.activeDocument?.id : undefined;
    const guard = () => {
      if (!owner || owner !== this.writeOwner())
        throw new AppError("TASK_CANCELLED", "任务已取消或切换，已停止 SDPPP 回传。");
      if (dynamicDocument && (!documentId || this.photoshop.app.activeDocument?.id !== documentId))
        throw new AppError("PS_DOCUMENT_CHANGED", "活动文档已切换，已停止 SDPPP 回传。");
    };
    const operation = this.serial.then(() => this.execute(action, params, mutating ? guard : undefined));
    this.serial = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }
  private document(value?: string) {
    if (!this.photoshop.app.documents.length)
      throw new AppError("PS_DOCUMENT", "请先打开 Photoshop 文档。");
    if (!value || special(value) === "document")
      return this.photoshop.app.activeDocument;
    const id = /\(id:(\d+)\)$/.exec(value)?.[1];
    const document = Array.from(this.photoshop.app.documents as any[]).find(
      (item) => String(item.id) === id,
    );
    if (!document)
      throw new AppError(
        "PS_DOCUMENT_CHANGED",
        `SDPPP 指定的文档已关闭：${value}`,
      );
    return document;
  }
  private layer(document: any, value: string) {
    if (special(value) === "selected") {
      const layer = document.activeLayers[0];
      if (layer) return layer;
    }
    const id = /\(id:(\d+)\)$/.exec(value)?.[1];
    const layer = layers(document).find(
      (item) => String(item.layer.id) === id,
    )?.layer;
    if (!layer)
      throw new AppError("PS_LAYER", `SDPPP 指定的图层不存在：${value}`);
    return layer;
  }
  private async execute(action: string, params: any, guard?: () => void) {
    guard?.();
    const colorOptions =
      action === "sendImages" ? await this.colorWriteOptions() : {};
    const document = this.document(params?.document_identify);
    if (action === "getSpecialIdentifierValue") {
      const kind = special(params.identifier);
      if (!["document", "selected"].includes(kind))
        throw new AppError(
          "SDPPP_IDENTIFIER",
          "无法解析 SDPPP 的特殊文档或图层标识。",
        );
      return {
        value:
          kind === "document"
            ? identify(document)
            : identify(this.layer(document, "### Selected Layer ###")),
      };
    }
    const region = params.boundary
      ? {
          x: Number(params.boundary.left),
          y: Number(params.boundary.top),
          width: Number(params.boundary.width),
          height: Number(params.boundary.height),
        }
      : {
          x: 0,
          y: 0,
          width: Number(document.width),
          height: Number(document.height),
        };
    if (
      ![region.x, region.y, region.width, region.height].every(
        Number.isFinite,
      ) ||
      region.width <= 0 ||
      region.height <= 0 ||
      region.width * region.height > 100_000_000
    )
      throw new AppError("PS_BOUNDS", "SDPPP 请求的图像范围不正确或过大。");
    const full = {
      x: 0,
      y: 0,
      width: Number(document.width),
      height: Number(document.height),
    };
    const info = (layer: any) => ({
      identify: identify(layer),
      id: layer.id,
      name: layer.name,
      opacity: Number(layer.opacity),
      boundary: boundary(document, box(layer.boundsNoEffects ?? layer.bounds)),
      dirtyID: this.dirty,
    });
    if (action === "getDocumentInfo") {
      const selection = document.selection?.bounds
        ? box(document.selection.bounds)
        : full;
      return {
        document_boundary: boundary(document, full),
        selection_boundary: boundary(document, selection),
      };
    }
    if (action === "getLayerInfo")
      return info(this.layer(document, params.layer_identify));
    if (action === "getText")
      return {
        text: this.layer(document, params.layer_identify).textItem.contents,
      };
    return this.photoshop.core.executeAsModal(
      async (context: any) => {
        const common = {
          documentID: document.id,
          sourceBounds: {
            left: region.x,
            top: region.y,
            right: region.x + region.width,
            bottom: region.y + region.height,
          },
        };
        async function pixels(result: any, mask = false, alpha = false) {
          try {
            const data = await result.imageData.getData({
              chunky: true,
              fullRange: true,
            });
            return placePixels(
              data,
              result.imageData.width,
              result.imageData.height,
              result.imageData.components,
              result.sourceBounds ? box(result.sourceBounds) : region,
              region,
              mask,
              alpha,
            );
          } finally {
            result.imageData?.dispose();
          }
        }
        if (action === "getSelection") {
          const mask = document.selection?.bounds
            ? await pixels(
                await this.photoshop.imaging.getSelection(common),
                true,
              )
            : new Uint8Array(region.width * region.height).fill(255);
          return {
            blob: binary(mask),
            width: region.width,
            height: region.height,
          };
        }
        if (action === "getImage") {
          if (
            params.quality !== undefined &&
            (!Number.isFinite(Number(params.quality)) ||
              Number(params.quality) < 0 ||
              Number(params.quality) > 100)
          )
            throw new AppError(
              "SDPPP_QUALITY",
              "SDPPP quality 需要在 0–100 范围内。",
            );
          const layerID =
            special(params.layer_identify) === "canvas"
              ? undefined
              : this.layer(document, params.layer_identify).id;
          const rgba = await pixels(
            await this.photoshop.imaging.getPixels({
              ...common,
              ...(layerID ? { layerID } : {}),
              colorSpace: "RGB",
              colorProfile: "sRGB IEC61966-2.1",
              componentSize: -1,
              applyAlpha: false,
            }),
          );
          const png = binary(encodePng(rgba, region.width, region.height, 4));
          return { jpegData: png, alphaData: png };
        }
        if (action === "getLayersInGroup" || action === "getLinkedLayers") {
          const selected = (params.layer_identifies as string[]).flatMap(
            (value) => {
              const layer = this.layer(document, value);
              return action === "getLayersInGroup"
                ? layers({ layers: layer.layers ?? [] }).map(
                    (item) => item.layer,
                  )
                : (layer.linkedLayers ?? []);
            },
          );
          const filtered = selected.filter((layer: any) =>
            params.select === "text"
              ? layer.kind === this.photoshop.constants.LayerKind.TEXT
              : params.select === "image"
                ? layer.kind !== this.photoshop.constants.LayerKind.TEXT &&
                  !layer.layers?.length
                : true,
          );
          const values =
            params.select === "first" ? filtered.slice(0, 1) : filtered;
          return {
            layer_identifies: values.map(identify),
            layer_boundaries: values.map((layer: any) => info(layer).boundary),
            layer_infos: values.map(info),
          };
        }
        if (!guard)
          throw new AppError("SDPPP_ACTION", `尚未接入 SDPPP 操作：${action}`);
        const cancelled = () => {
          try {
            guard();
            return false;
          } catch {
            return true;
          }
        };
        const colors: NaturalColorResult[] = [];
        guard();
        const history = await context.hostControl.suspendHistory({
          documentID: document.id,
          name: "Comfdex · SDPPP",
        });
        try {
          guard();
          if (action === "sendText")
            this.layer(document, params.layer_identify).textItem.contents =
              String(params.text);
          if (action === "runPhotoshopActionOnLayer") {
            if (document.id !== this.photoshop.app.activeDocument.id)
              throw new AppError(
                "PS_DOCUMENT_CHANGED",
                "请先切换到该 SDPPP 动作指定的 Photoshop 文档。",
              );
            const layer = this.layer(document, params.layer_identify);
            const actionName = String(params.action);
            const found = this.photoshop.app.actionTree
              .flatMap((set: any) =>
                set.actions.map((item: any) => ({ set, item })),
              )
              .find(
                (item: any) =>
                  `${item.set.name}/${item.item.name}` === actionName ||
                  item.item.name === actionName,
              );
            if (!found)
              throw new AppError(
                "PS_ACTION",
                "SDPPP 指定的 Photoshop 动作不存在。",
              );
            await this.photoshop.action.batchPlay(
              [
                {
                  _obj: "select",
                  _options: { dialogOptions: "silent" },
                  _target: [{ _ref: "layer", _id: layer.id }],
                  makeVisible: false,
                },
              ],
              {},
            );
            guard();
            await found.item.play();
          }
          const written = [];
          if (action === "sendImages") {
            if (params.image_urls?.length)
              throw new AppError(
                "SDPPP_IMAGE",
                "此版本需要 SDPPP 返回图片数据，不能以图片 URL 代替。",
              );
            const references = new Map<string, NaturalColorReference>();
            if (colorOptions.naturalColor) {
              for (let index = 0; index < params.image_blobs.length; index++) {
                if (special(params.layer_identifies[index]) !== "new") continue;
                const b = params.boundaries?.[index];
                const target = b
                  ? {
                      x: Number(b.left),
                      y: Number(b.top),
                      width: Number(b.width),
                      height: Number(b.height),
                    }
                  : full;
                const key = JSON.stringify(target);
                if (!references.has(key))
                  references.set(
                    key,
                    await captureColorReference(
                      this.photoshop,
                      document,
                      target,
                      undefined,
                      colorOptions.naturalColorSettings?.mode,
                    ),
                  );
              }
            }
            for (let index = 0; index < params.image_blobs.length; index++) {
              guard();
              const blob = params.image_blobs[index];
              if (!blob.pngData?.comfdexBase64)
                throw new AppError(
                  "SDPPP_IMAGE",
                  "SDPPP 未返回 PNG 图片数据。",
                );
              const image = decodePng(decodeBase64(blob.pngData.comfdexBase64));
              const requested = params.boundaries?.[index];
              const target = requested
                ? {
                    x: Number(requested.left),
                    y: Number(requested.top),
                    width: Number(requested.width),
                    height: Number(requested.height),
                  }
                : full;
              const result = prepareResult(image, target, target);
              const layerName = params.layer_identifies[index];
              const layer =
                special(layerName) === "new"
                  ? await document.createLayer({
                      name: params.new_layer_name || "Comfdex",
                    })
                  : this.layer(document, layerName);
              guard();
              await putDocumentPixels(
                this.photoshop,
                document,
                layer.id,
                result,
                target,
              );
              colors.push(
                colorOptions.naturalColor
                  ? special(layerName) === "new"
                    ? await applyNaturalColor(
                        this.photoshop,
                        document,
                        layer.id,
                        target,
                        references.get(JSON.stringify(target)),
                        colorOptions.naturalColorSettings,
                        undefined,
                        undefined,
                        cancelled,
                      )
                    : {
                        status: "skipped",
                        reason: "工作流写入已有图层，已保留原有调整关系",
                      }
                  : { status: "off" },
              );
              written.push({
                identify: identify(layer),
                dirtyID: ++this.dirty,
              });
            }
          }
          guard();
          await context.hostControl.resumeHistory(history, true);
          // A later task must not receive color reports from this transaction.
          for (const color of colors) {
            if (cancelled()) break;
            try {
              colorOptions.onNaturalColor?.(color);
            } catch {
              /* Already committed. */
            }
          }
          return { layers: written, naturalColorResults: colors };
        } catch (error) {
          await context.hostControl.resumeHistory(history, false);
          throw error;
        }
      },
      { commandName: `Comfdex · ${action}` },
    );
  }
}

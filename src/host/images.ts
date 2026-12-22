import { withPhotoshop } from "./photoshop-queue";
import { AppError } from "../core/errors";
import {
  captureBounds,
  encodePng,
  encodePng16,
  placePixels,
  placePixels16,
} from "../core/image-input";
import { createUuid } from "../core/id";
import { thumbnail } from "../core/image-reference";
import type {
  Bounds,
  CapturedInput,
  DocumentRef,
  ImageInputOptions,
} from "../types";
import type { ComfyClient } from "../services/comfy-client";
import type { ImageCache } from "./image-cache";

function bounds(value: any): Bounds | null {
  if (!value) return null;
  const left = Number(value.left),
    top = Number(value.top),
    right = Number(value.right ?? left + Number(value.width)),
    bottom = Number(value.bottom ?? top + Number(value.height));
  return [left, top, right, bottom].every(Number.isFinite) &&
    right > left &&
    bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}
export function inspectDocument(document: any, sessionId: string): DocumentRef {
  return {
    id: document.id,
    sessionId,
    name: document.title,
    width: Number(document.width),
    height: Number(document.height),
    layerIds: Array.from(document.activeLayers as { id: number }[]).map(
      (layer) => layer.id,
    ),
    selection: bounds(document.selection?.bounds),
    activeLayerBounds: bounds(document.activeLayers[0]?.boundsNoEffects),
  };
}
export interface PixelCapture {
  document: DocumentRef;
  region: Bounds;
  // Actual unscaled document pixels before placePixels pads the capture.
  sourceBounds?: Bounds;
  image: Uint8Array;
  image16?: Uint16Array;
  bitDepth?: 8 | 16 | 32;
  mask?: Uint8Array;
}
export function readInput(...args: Parameters<typeof readInputUnlocked>) {
  return withPhotoshop(args[0], () => readInputUnlocked(...args));
}

function findLayerById(layers: any[], id: number): any {
  for (const layer of layers ?? []) {
    if (layer.id === id) return layer;
    if (layer.layers?.length) {
      const nested = findLayerById(layer.layers, id);
      if (nested) return nested;
    }
  }
  return undefined;
}

async function readInputUnlocked(
  photoshop: any,
  sessionId: string,
  options: ImageInputOptions,
  requireSelection = false,
  preserve16Bit = false,
  layerId?: number,
): Promise<PixelCapture> {
  if (
    !["selection", "document", "layer"].includes(options?.kind) ||
    !["auto", "selection", "document", "layer"].includes(options?.range) ||
    !["selection", "layer-mask", "layer-alpha", "none"].includes(options?.mask)
  )
    throw new AppError("PS_INPUT", "请选择有效的图片来源、图像范围和遮罩。");
  if (photoshop.external)
    return photoshop.external.capture(sessionId, options, requireSelection, preserve16Bit, undefined, layerId);
  const capture = async (): Promise<PixelCapture> => {
    if (!photoshop.app.documents.length)
      throw new AppError("PS_DOCUMENT", "请先打开 Photoshop 文档。");
    const document = photoshop.app.activeDocument;
    let snapshot = inspectDocument(document, sessionId);
    if (layerId !== undefined) {
      const target = findLayerById(document.layers, layerId);
      if (!target) throw new AppError("PS_LAYER", "找不到指定图层 #" + layerId + "。");
      snapshot = {
        ...snapshot,
        layerIds: [target.id],
        activeLayerBounds: bounds(target.boundsNoEffects ?? target.bounds) ?? snapshot.activeLayerBounds,
      };
    }
    if (requireSelection && !snapshot.selection)
      throw new AppError("PS_SELECTION", "请先在 Photoshop 框选要处理的区域。");
    if (options.kind === "layer" && !snapshot.layerIds.length)
      throw new AppError("PS_LAYER", "请先选择图层。");
    return readPixelRegion(photoshop, document, snapshot, options, captureBounds(snapshot, options), preserve16Bit);
  };
  let captureError: unknown;
  try {
    return await photoshop.core.executeAsModal(
      async () => {
        try {
          return await capture();
        } catch (error) {
          captureError = error;
          throw error;
        }
      },
      { commandName: "Comfdex 读取图片与遮罩" },
    );
  } catch (error) {
    throw captureError ?? error;
  }
}

// Caller already owns executeAsModal. Do not nest a second modal to read a brush patch.
export async function readPixelRegion(photoshop:any, document:any, snapshot:DocumentRef,
    options:ImageInputOptions, region:Bounds, preserve16Bit:boolean):Promise<PixelCapture> {
    const sourceBounds = {
      left: region.x,
      top: region.y,
      right: region.x + region.width,
      bottom: region.y + region.height,
    };
    const common = { documentID: snapshot.id, sourceBounds };
    async function read(
      result: any,
      mask = false,
      alpha = false,
    ): Promise<Uint8Array> {
      const image = result.imageData;
      try {
        if (!image)
          throw new AppError("PS_PIXELS", "所选来源没有可读取的像素。");
        const data = await image.getData({ chunky: true, fullRange: true });
        return placePixels(
          data,
          image.width,
          image.height,
          image.components,
          bounds(result.sourceBounds) ?? region,
          region,
          mask,
          alpha,
        );
      } finally {
        image?.dispose();
      }
    }
    async function readMain(result: any): Promise<{
      image: Uint8Array;
      sourceBounds: Bounds;
      image16?: Uint16Array;
      bitDepth: 8 | 16 | 32;
    }> {
      const image = result.imageData;
      try {
        if (!image)
          throw new AppError("PS_PIXELS", "所选来源没有可读取的像素。");
        const data = await image.getData({ chunky: true, fullRange: true });
        const srcBounds = bounds(result.sourceBounds) ?? region;
        const bitDepth: 8 | 16 | 32 =
          data instanceof Uint16Array
            ? 16
            : data instanceof Float32Array
              ? 32
              : 8;
        if (preserve16Bit && bitDepth > 8) {
          return {
            image: new Uint8Array(),
            sourceBounds: srcBounds,
            image16: placePixels16(
              data,
              image.width,
              image.height,
              image.components,
              srcBounds,
              region,
            ),
            bitDepth,
          };
        }
        return {
          sourceBounds: srcBounds,
          image: placePixels(
            data,
            image.width,
            image.height,
            image.components,
            srcBounds,
            region,
            false,
            false,
          ),
          bitDepth,
        };
      } finally {
        image?.dispose();
      }
    }
    const main = await readMain(
      await photoshop.imaging.getPixels({
        ...common,
        ...(options.kind === "layer" ? { layerID: snapshot.layerIds[0] } : {}),
        colorSpace: "RGB",
        colorProfile: "sRGB IEC61966-2.1",
        // PS 26.x can reject 16 -> 8 conversion (notably ACR documents).
        // Read native depth and let placePixels/placePixels16 normalize the transfer data.
        componentSize: -1,
        applyAlpha: false,
      }),
    );
    const { image, image16, bitDepth } = main;
    let mask: Uint8Array | undefined;
    if (options.mask === "selection") {
      mask = snapshot.selection
        ? await read(await photoshop.imaging.getSelection(common), true)
        : new Uint8Array(region.width * region.height).fill(255);
    } else if (options.mask === "layer-alpha") {
      if (!snapshot.layerIds.length)
        throw new AppError("PS_LAYER", "请先选择图层。");
      mask = await read(
        await photoshop.imaging.getPixels({
          ...common,
          layerID: snapshot.layerIds[0],
          colorSpace: "RGB",
          componentSize: -1,
          applyAlpha: false,
        }),
        true,
        true,
      );
    } else if (options.mask === "layer-mask") {
      if (!snapshot.layerIds.length)
        throw new AppError("PS_LAYER", "请先选择图层。");
      try {
        mask = await read(
          await photoshop.imaging.getLayerMask({
            ...common,
            layerID: snapshot.layerIds[0],
            kind: "user",
          }),
          true,
        );
      } catch {
        throw new AppError(
          "PS_MASK",
          "无法读取当前图层的像素蒙版，请检查该图层是否有蒙版。",
        );
      }
    }
    return { document: snapshot, region, image, image16, bitDepth, mask, sourceBounds: main.sourceBounds };
}
export async function uploadCapture(
  captured: PixelCapture,
  client: ComfyClient,
  cache?: ImageCache,
  onEncoded?: (bytes: Uint8Array) => void,
): Promise<CapturedInput> {
  const id = createUuid();
  async function upload(bytes: Uint8Array, name: string) {
    if (!name.endsWith("-mask.png")) onEncoded?.(bytes);
    await cache?.write(bytes, name);
    return client.uploadImage(bytes, name);
  }
  const image = await upload(
    captured.image16
      ? encodePng16(
          captured.image16,
          captured.region.width,
          captured.region.height,
          4,
        )
      : encodePng(
          captured.image,
          captured.region.width,
          captured.region.height,
          4,
        ),
    `comfdex-${id}.png`,
  );
  const mask = captured.mask
    ? await upload(
        encodePng(
          captured.mask,
          captured.region.width,
          captured.region.height,
          1,
        ),
        `comfdex-${id}-mask.png`,
      )
    : undefined;
  return {
    image,
    mask,
    bounds: captured.region,
    document: captured.document,
    noSelection: !captured.document.selection,
    ...(captured.bitDepth ? { bitDepth: captured.bitDepth } : {}),
  };
}
export async function captureInput(
  photoshop: any,
  sessionId: string,
  options: ImageInputOptions,
  client: ComfyClient,
  cache?: ImageCache,
  maskChannel?: string,
  captureOptions?: { preserve16Bit?: boolean; skipPreview?: boolean; onEncoded?: (bytes:Uint8Array)=>void },
): Promise<CapturedInput> {
  if (
    maskChannel !== undefined &&
    !["red", "green", "blue", "alpha"].includes(maskChannel)
  )
    throw new AppError("PS_MASK", "遮罩通道不正确。");
  const captured = await readInput(
    photoshop,
    sessionId,
    options,
    false,
    captureOptions?.preserve16Bit === true && !maskChannel,
  );
  if (maskChannel) {
    const mask =
      captured.mask ??
      new Uint8Array(captured.region.width * captured.region.height).fill(255);
    const pixels = new Uint8Array(mask.length * 4);
    for (let index = 0; index < mask.length; index++) {
      pixels[index * 4] =
        pixels[index * 4 + 1] =
        pixels[index * 4 + 2] =
          mask[index];
      pixels[index * 4 + 3] = maskChannel === "alpha" ? 255 - mask[index] : 255;
    }
    const name = `comfdex-${createUuid()}-mask.png`;
    const bytes = encodePng(
      pixels,
      captured.region.width,
      captured.region.height,
      4,
    );
    await cache?.write(bytes, name);
    const image = await client.uploadImage(bytes, name);
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 255;
    return {
      image,
      mask: image,
      bounds: captured.region,
      document: captured.document,
      noSelection: !captured.document.selection,
      previewDataUrl: thumbnail(
        pixels,
        captured.region.width,
        captured.region.height,
      ),
    };
  }
  const previewDataUrl =
    captureOptions?.skipPreview || !captured.image.length
      ? undefined
      : thumbnail(
          captured.image,
          captured.region.width,
          captured.region.height,
        );
  return { ...(await uploadCapture(captured, client, cache, captureOptions?.onEncoded)), previewDataUrl };
}

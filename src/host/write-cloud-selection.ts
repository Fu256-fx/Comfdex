import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import {
  captureBounds,
  defaultImageInput,
  placePixels,
} from "../core/image-input";
import { decodePng, prepareResult } from "../core/image-result";
import type { RgbaImage } from "../core/image-result";
import type { Bounds } from "../types";
import type { CloudSource } from "../core/cloud-source";
import { inspectDocument } from "./images";
import type { ImageCache } from "./image-cache";
import { writeResultInModal } from "./write-result";
import { captureColorReference } from "./natural-color";
import { hasReferenceColorVariation } from "../core/natural-color";
import type {
  NaturalColorResult,
  ResultWriteOptions,
} from "../core/natural-color";

export interface CloudWriteReceipt {
  layerId: number;
  documentId: number;
  bounds: Bounds;
  naturalColor?: NaturalColorResult;
}

async function nativeImage(
  photoshop: any,
  context: any,
  cache: ImageCache,
  bytes: Uint8Array,
  mime: string,
  destination: any,
): Promise<RgbaImage> {
  const extension =
    mime === "image/jpeg"
      ? "jpg"
      : mime === "image/webp"
        ? "webp"
        : mime === "image/gif"
          ? "gif"
          : "png";
  // A unique copy ensures closing the decoding document can never close an existing user document.
  const file = await cache.write(
    bytes,
    `comfdex-${createUuid()}-result.${extension}`,
  );
  const existing = new Set(
    Array.from(photoshop.app.documents as any[]).map((doc) => doc.id),
  );
  let temporary: any;
  try {
    const opened = await photoshop.app.open(file);
    if (!opened || existing.has(opened.id))
      throw new AppError(
        "CLOUD_DECODE",
        "无法创建独立的图片读取文档，结果已保留，请重试。",
      );
    temporary = opened;
    await context.hostControl.registerAutoCloseDocument(temporary.id);
    const width = Number(temporary.width),
      height = Number(temporary.height);
    const read = await photoshop.imaging.getPixels({
      documentID: temporary.id,
      sourceBounds: { left: 0, top: 0, right: width, bottom: height },
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
      componentSize: -1,
      applyAlpha: false,
    });
    const pixels = read.imageData;
    try {
      if (!pixels || ![3, 4].includes(pixels.components))
        throw new AppError(
          "CLOUD_DECODE",
          "Photoshop 未能读取返回图片的 RGB 像素。",
        );
      const b = read.sourceBounds;
      return {
        width,
        height,
        pixels: placePixels(
          await pixels.getData({ chunky: true, fullRange: true }),
          pixels.width,
          pixels.height,
          pixels.components,
          b
            ? {
                x: Number(b.left),
                y: Number(b.top),
                width: Number(b.right) - Number(b.left),
                height: Number(b.bottom) - Number(b.top),
              }
            : { x: 0, y: 0, width, height },
          { x: 0, y: 0, width, height },
        ),
      };
    } finally {
      pixels?.dispose();
    }
  } finally {
    try {
      if (temporary) {
        const temporaryId = temporary.id;
        await temporary.closeWithoutSaving();
        try {
          await context.hostControl.unregisterAutoCloseDocument(temporaryId);
        } catch {
          /* The closed document may already have been unregistered by Photoshop. */
        }
      }
    } finally {
      photoshop.app.activeDocument = destination;
      try {
        await file.delete();
      } catch {
        /* Owned cache copies are also removed by the cache cleaner. */
      }
    }
  }
}

export async function writeCloudSelection(
  photoshop: any,
  sessionId: string,
  cache: ImageCache,
  bytes: Uint8Array,
  mime: string,
  naturalColor: boolean | ResultWriteOptions = false,
  source?: CloudSource | null,
): Promise<CloudWriteReceipt> {
  let failure: unknown;
  try {
    return await photoshop.core.executeAsModal(
      async (context: any) => {
        try {
          if (!photoshop.app.documents.length)
            throw new AppError(
              "PS_DOCUMENT",
              source
                ? "取图时的原文档已关闭，生成结果仍可在 PS 中打开。"
                : "请先打开要接收图片的 Photoshop 文档。",
            );
          const previous = photoshop.app.activeDocument;
          const destination = source
            ? Array.from(photoshop.app.documents as any[]).find(
                (doc: any) => doc.id === source.document.id,
              )
            : previous;
          if (
            !destination ||
            (source &&
              (source.document.sessionId !== sessionId ||
                source.document.width !== Number(destination.width) ||
                source.document.height !== Number(destination.height)))
          )
            throw new AppError(
              "PS_DOCUMENT_CHANGED",
              "取图时的原文档已关闭或尺寸已改变，结果仍可在 PS 中打开。",
            );
          const current = inspectDocument(destination, sessionId);
          if (source === undefined && !current.selection)
            throw new AppError(
              "PS_SELECTION",
              "请先在 Photoshop 中选中要接收图片的区域，再点击结果图片。",
            );
          const target =
            source?.bounds ?? captureBounds(current, defaultImageInput());
          let mask = source?.mask;
          if (!source && current.selection) {
            const selection = await photoshop.imaging.getSelection({
              documentID: current.id,
              sourceBounds: {
                left: target.x,
                top: target.y,
                right: target.x + target.width,
                bottom: target.y + target.height,
              },
            });
            try {
              const pixels = selection.imageData;
              if (!pixels)
                throw new AppError(
                  "PS_SELECTION",
                  "无法读取当前选区遮罩，请重新建立选区后再试。",
                );
              const b = selection.sourceBounds;
              const source = b
                ? {
                    x: Number(b.left),
                    y: Number(b.top),
                    width: Number(b.right) - Number(b.left),
                    height: Number(b.bottom) - Number(b.top),
                  }
                : target;
              mask = placePixels(
                await pixels.getData({ chunky: true, fullRange: true }),
                pixels.width,
                pixels.height,
                pixels.components,
                source,
                target,
                true,
              );
            } finally {
              selection.imageData?.dispose();
            }
          }
          try {
            if (destination.id !== previous.id)
              photoshop.app.activeDocument = destination;
            let image: RgbaImage | undefined;
            if (mime === "image/png") {
              try {
                image = decodePng(bytes);
              } catch {
                /* Native decode also accepts interlaced PNG. */
              }
            }
            image ??= await nativeImage(
              photoshop,
              context,
              cache,
              bytes,
              mime,
              destination,
            );
            if (context.isCancelled)
              throw new AppError("PS_CANCELLED", "回传已取消，结果已保留。");
            const result = prepareResult(image, target, target, mask);
            const colorOptions: ResultWriteOptions =
              typeof naturalColor === "boolean"
                ? { naturalColor }
                : { ...naturalColor };
            if (colorOptions.naturalColor) {
              const reference =
                source?.colorReference ??
                colorOptions.colorReference ??
                (await captureColorReference(photoshop, destination, target, undefined, colorOptions.naturalColorSettings?.mode));
              colorOptions.colorReference =
                reference.sample &&
                colorOptions.naturalColorSettings?.mode !== "deepMatch" &&
                !hasReferenceColorVariation(reference.sample)
                  ? { reason: "选区原图为纯色或缺少可匹配的色彩、明暗变化" }
                  : reference;
            }
            let color: NaturalColorResult | undefined;
            const layerId = await writeResultInModal(
              photoshop,
              sessionId,
              { ...current, layerIds: [] },
              target,
              result,
              "Comfdex · 云端生图",
              context,
              {
                ...colorOptions,
                onNaturalColor: (result) => {
                  color = result;
                },
              },
            );
            return {
              layerId,
              documentId: current.id,
              bounds: target,
              naturalColor: color,
            };
          } finally {
            if (destination.id !== previous.id) {
              try {
                photoshop.app.activeDocument = previous;
              } catch {
                /* The write has already been committed or rolled back. */
              }
            }
          }
        } catch (error) {
          failure = error;
          throw error;
        }
      },
      { commandName: "Comfdex · 云端生图" },
    );
  } catch (error) {
    throw failure ?? error;
  }
}

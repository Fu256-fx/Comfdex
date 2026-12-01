import { AppError } from "../core/errors";
import type { RgbaImage } from "../core/image-result";
import type { Bounds } from "../types";

// PS 26.10 silently discards alpha when putPixels converts bit depth.
// Match the document depth ourselves, including linear RGB in 32-bit mode.
export async function putDocumentPixels(
  photoshop: any,
  document: any,
  layerId: number,
  image: RgbaImage,
  target: Pick<Bounds, "x" | "y">,
): Promise<void> {
  const nativeDepth = document.bitsPerChannel;
  const depth =
    nativeDepth === 16 || nativeDepth === "bitDepth16"
      ? 16
      : nativeDepth === 32 || nativeDepth === "bitDepth32"
        ? 32
        : nativeDepth === undefined ||
            nativeDepth === 8 ||
            nativeDepth === "bitDepth8"
          ? 8
          : 0;
  if (!depth)
    throw new AppError("PS_DEPTH", "无法识别当前文档的像素位深，已停止回写。");
  if (
    !Number.isInteger(image.width) ||
    !Number.isInteger(image.height) ||
    image.width < 1 ||
    image.height < 1 ||
    image.pixels.length !== image.width * image.height * 4 ||
    (image.pixels16 && image.pixels16.length !== image.width * image.height * 4)
  )
    throw new AppError("PS_PIXELS", "回传图片的像素数据不完整。");
  // A full-resolution RAW selection can exceed 40MP. Bound temporary native
  // buffers instead of tripling memory with one full 16/32-bit allocation.
  const rows =
    depth === 8
      ? Math.max(1, Math.floor(8_388_608 / image.width))
      : Math.max(1, Math.floor(1_048_576 / image.width));
  const linear = (value: number) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  const pixels16 = image.pixels16;
  for (let y = 0; y < image.height; y += rows) {
    const height = Math.min(rows, image.height - y);
    const start = y * image.width * 4;
    const end = (y + height) * image.width * 4;
    const pixels =
      depth === 16
        ? pixels16
          ? pixels16.slice(start, end)
          : Uint16Array.from(image.pixels.subarray(start, end), (value) => value * 257)
        : depth === 32
          ? pixels16
            ? Float32Array.from(pixels16.subarray(start, end), (value, index) =>
                index % 4 === 3 ? value / 65535 : linear(value / 65535),
              )
            : Float32Array.from(image.pixels.subarray(start, end), (value, index) =>
                index % 4 === 3 ? value / 255 : linear(value / 255),
              )
          : image.pixels.subarray(start, end);
    const data = await photoshop.imaging.createImageDataFromBuffer(pixels, {
      width: image.width,
      height,
      components: 4,
      colorSpace: "RGB",
      colorProfile: "sRGB IEC61966-2.1",
      fullRange: true,
    });
    try {
      await photoshop.imaging.putPixels({
        documentID: document.id,
        layerID: layerId,
        imageData: data,
        targetBounds: { left: target.x, top: target.y + y },
        replace: y === 0,
      });
    } finally {
      data.dispose();
    }
  }
}

import { encodePng } from "./image-input";
import { encodeBase64 } from "./base64";
import { AppError } from "./errors";

export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export function imageMime(bytes: Uint8Array): string {
  if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71)
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
  )
    return "image/webp";
  throw new AppError("REFERENCE_FORMAT", "参考图需要 PNG、JPEG 或 WebP 图片。");
}
export function thumbnail(
  pixels: Uint8Array,
  width: number,
  height: number,
): string {
  const scale = Math.min(1, 256 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale));
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const source =
        (Math.min(height - 1, Math.floor((y + 0.5) / scale)) * width +
          Math.min(width - 1, Math.floor((x + 0.5) / scale))) *
        4;
      rgba.set(pixels.subarray(source, source + 4), (y * w + x) * 4);
    }
  return `data:image/png;base64,${encodeBase64(encodePng(rgba, w, h, 4))}`;
}

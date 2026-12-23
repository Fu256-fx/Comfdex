import { zlibSync } from "fflate";
import { AppError } from "./errors";
import type { Bounds, DocumentRef, ImageInputOptions } from "../types";

export const defaultImageInput = (): ImageInputOptions => ({
  kind: "selection",
  range: "auto",
  mask: "selection",
});

type PixelData = Uint8Array | Uint16Array | Float32Array;

function byteScale(data: PixelData): number {
  return data instanceof Float32Array
    ? 255
    : data instanceof Uint16Array
      ? 1 / 257
      : 1;
}

// Native 16-bit reads use getData({ fullRange: true }), i.e. 0..65535.
// Convert only the transfer buffer; the Photoshop document keeps its depth.
export function to8BitPixels(data: PixelData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  const scale = byteScale(data);
  return Uint8Array.from(data, (value) =>
    Math.round(Math.max(0, Math.min(255, value * scale))),
  );
}

export function captureBounds(
  document: DocumentRef,
  options: ImageInputOptions,
): Bounds {
  const full = { x: 0, y: 0, width: document.width, height: document.height };
  const range =
    options.range === "auto"
      ? options.kind === "selection"
        ? "selection"
        : options.kind === "layer"
          ? "layer"
          : "document"
      : options.range;
  const selected =
    range === "selection"
      ? (document.selection ?? full)
      : range === "layer"
        ? document.activeLayerBounds
        : full;
  if (!selected) throw new AppError("PS_LAYER", "请先选择有像素内容的图层。");
  const left = Math.max(0, Math.floor(selected.x));
  const top = Math.max(0, Math.floor(selected.y));
  const right = Math.min(
    document.width,
    Math.ceil(selected.x + selected.width),
  );
  const bottom = Math.min(
    document.height,
    Math.ceil(selected.y + selected.height),
  );
  if (right <= left || bottom <= top)
    throw new AppError("PS_BOUNDS", "所选范围与画布没有交集。");
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function placePixels(
  data: PixelData,
  width: number,
  height: number,
  components: number,
  source: Bounds,
  target: Bounds,
  mask = false,
  alpha = false,
): Uint8Array {
  const channels = mask ? 1 : 4;
  const result = new Uint8Array(target.width * target.height * channels);
  if (
    data.length !== width * height * components ||
    ![1, 2, 3, 4].includes(components)
  )
    throw new AppError("PS_PIXELS", "Photoshop 返回的像素格式不完整。");
  const scale = byteScale(data);
  const byte = (value: number) =>
    Math.round(Math.max(0, Math.min(255, value * scale)));
  for (let y = 0; y < height; y++) {
    const targetY = source.y - target.y + y;
    if (targetY < 0 || targetY >= target.height) continue;
    for (let x = 0; x < width; x++) {
      const targetX = source.x - target.x + x;
      if (targetX < 0 || targetX >= target.width) continue;
      const from = (y * width + x) * components;
      const to = (targetY * target.width + targetX) * channels;
      const opacity =
        components === 4 || components === 2
          ? byte(data[from + components - 1])
          : 255;
      if (mask) result[to] = alpha ? opacity : byte(data[from]);
      else {
        result[to] = byte(data[from]);
        result[to + 1] = byte(data[from + (components >= 3 ? 1 : 0)]);
        result[to + 2] = byte(data[from + (components >= 3 ? 2 : 0)]);
        result[to + 3] = opacity;
      }
    }
  }
  return result;
}

export function placePixels16(
  data: PixelData,
  width: number,
  height: number,
  components: number,
  source: Bounds,
  target: Bounds,
): Uint16Array {
  const result = new Uint16Array(target.width * target.height * 4);
  if (
    data.length !== width * height * components ||
    ![1, 2, 3, 4].includes(components)
  )
    throw new AppError("PS_PIXELS", "Photoshop 返回的像素格式不完整。");
  const isU16 = data instanceof Uint16Array;
  const isF32 = data instanceof Float32Array;
  const sample16 = (value: number) =>
    isU16
      ? value
      : isF32
        ? Math.round(Math.max(0, Math.min(65535, value * 65535)))
        : value * 257;
  for (let y = 0; y < height; y++) {
    const targetY = source.y - target.y + y;
    if (targetY < 0 || targetY >= target.height) continue;
    for (let x = 0; x < width; x++) {
      const targetX = source.x - target.x + x;
      if (targetX < 0 || targetX >= target.width) continue;
      const from = (y * width + x) * components;
      const to = (targetY * target.width + targetX) * 4;
      const opacity =
        components === 4 || components === 2
          ? sample16(data[from + components - 1])
          : 65535;
      result[to] = sample16(data[from]);
      result[to + 1] = sample16(data[from + (components >= 3 ? 1 : 0)]);
      result[to + 2] = sample16(data[from + (components >= 3 ? 2 : 0)]);
      result[to + 3] = opacity;
    }
  }
  return result;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index++) {
    let entry = index;
    for (let bit = 0; bit < 8; bit++)
      entry = (entry >>> 1) ^ (entry & 1 ? 0xedb88320 : 0);
    table[index] = entry;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++)
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const result = new Uint8Array(data.length + 12);
  const view = new DataView(result.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) result[i + 4] = type.charCodeAt(i);
  result.set(data, 8);
  view.setUint32(data.length + 8, crc32(result.subarray(4, data.length + 8)));
  return result;
}
export function encodePng(
  pixels: Uint8Array,
  width: number,
  height: number,
  components: 1 | 4,
): Uint8Array {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    pixels.length !== width * height * components
  )
    throw new AppError("PNG_INPUT", "图片尺寸与像素数据不一致。");
  const stride = width * components;
  const rows = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++)
    rows.set(
      pixels.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = components === 4 ? 6 : 0;
  const blocks = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", zlibSync(rows, { level: 3 })),
    chunk("IEND", new Uint8Array()),
  ];
  const result = new Uint8Array(
    blocks.reduce((size, block) => size + block.length, 0),
  );
  let offset = 0;
  for (const block of blocks) {
    result.set(block, offset);
    offset += block.length;
  }
  return result;
}

export function encodePng16(
  pixels: Uint16Array,
  width: number,
  height: number,
  components: 1 | 4,
): Uint8Array {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    pixels.length !== width * height * components
  )
    throw new AppError("PNG_INPUT", "图片尺寸与像素数据不一致。");
  let opaqueRgb = false;
  if (components === 4) {
    opaqueRgb = true;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] !== 65535) {
        opaqueRgb = false;
        break;
      }
    }
  }
  const outChannels = opaqueRgb ? 3 : components;
  const bpp = outChannels * 2;
  const stride = width * bpp;
  const rows = new Uint8Array((stride + 1) * height);
  const rawRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const srcRow = y * width * components;
    if (opaqueRgb) {
      for (let x = 0; x < width; x++) {
        const s = srcRow + x * 4;
        const d = x * 6;
        const r = pixels[s];
        const g = pixels[s + 1];
        const b = pixels[s + 2];
        rawRow[d] = r >>> 8;
        rawRow[d + 1] = r & 255;
        rawRow[d + 2] = g >>> 8;
        rawRow[d + 3] = g & 255;
        rawRow[d + 4] = b >>> 8;
        rawRow[d + 5] = b & 255;
      }
    } else {
      const count = width * components;
      for (let k = 0; k < count; k++) {
        const v = pixels[srcRow + k];
        rawRow[k * 2] = v >>> 8;
        rawRow[k * 2 + 1] = v & 255;
      }
    }
    const rStart = y * (stride + 1);
    rows[rStart] = 1; // Sub filter significantly shrinks 16-bit photo IDAT size and speeds up deflate
    for (let i = 0; i < bpp; i++) rows[rStart + 1 + i] = rawRow[i];
    for (let i = bpp; i < stride; i++)
      rows[rStart + 1 + i] = (rawRow[i] - rawRow[i - bpp]) & 255;
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 16;
  header[9] = opaqueRgb ? 2 : components === 4 ? 6 : 0;
  const blocks = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", zlibSync(rows, { level: 1 })),
    chunk("IEND", new Uint8Array()),
  ];
  const result = new Uint8Array(
    blocks.reduce((size, block) => size + block.length, 0),
  );
  let offset = 0;
  for (const block of blocks) {
    result.set(block, offset);
    offset += block.length;
  }
  return result;
}

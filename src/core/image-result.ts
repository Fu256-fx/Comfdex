import { unzlibSync } from "fflate";
import { AppError } from "./errors";
import type { Bounds } from "../types";

export interface RgbaImage {
  width: number;
  height: number;
  pixels: Uint8Array;
  pixels16?: Uint16Array;
}

export function decodePng(
  bytes: Uint8Array,
  expectedSize?: Pick<Bounds, "width" | "height">,
): RgbaImage {
  const invalid = () =>
    new AppError("PNG_OUTPUT", "输出需要有效的非交错 PNG 图片。");
  if (
    bytes.length < 33 ||
    ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)
  )
    throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0,
    height = 0,
    depth = 0,
    color = -1,
    ended = false;
  let palette: Uint8Array | undefined, transparency: Uint8Array | undefined;
  const blocks: Uint8Array[] = [];
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = view.getUint32(offset);
    if (size > bytes.length - offset - 12) throw invalid();
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const data = bytes.subarray(offset + 8, offset + 8 + size);
    if (type === "IHDR") {
      if (offset !== 8 || size !== 13) throw invalid();
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      depth = data[8];
      color = data[9];
      if (
        !width ||
        !height ||
        (width * height > 40_000_000 &&
          (width !== expectedSize?.width ||
            height !== expectedSize.height ||
            width * height > 100_000_000)) ||
        data[10] ||
        data[11] ||
        data[12]
      )
        throw invalid();
    }
    if (type === "PLTE") palette = data;
    if (type === "tRNS") transparency = data;
    if (type === "IDAT") blocks.push(data);
    if (type === "IEND") {
      ended = true;
      break;
    }
    offset += size + 12;
  }
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[
    color
  ];
  const allowedDepth = color === 3 || color === 0 ? [1, 2, 4, 8, 16] : [8, 16];
  if (
    !ended ||
    !channels ||
    !allowedDepth.includes(depth) ||
    (color === 3 && (depth === 16 || !palette))
  )
    throw invalid();
  const compressed = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let cursor = 0;
  for (const block of blocks) {
    compressed.set(block, cursor);
    cursor += block.length;
  }
  const stride = Math.ceil((width * channels * depth) / 8);
  const bpp = Math.max(1, Math.ceil((channels * depth) / 8));
  let raw: Uint8Array;
  try {
    raw = unzlibSync(compressed, {
      out: new Uint8Array((stride + 1) * height),
    });
  } catch {
    throw invalid();
  }
  if (raw.length !== (stride + 1) * height) throw invalid();
  const pixels = new Uint8Array(width * height * 4);
  const pixels16 = depth === 16 ? new Uint16Array(width * height * 4) : undefined;
  const previous = new Uint8Array(stride);
  const row = new Uint8Array(stride);
  const maxSample = 2 ** depth - 1;
  const sample = (index: number) => {
    if (depth === 16) return row[index * 2] * 256 + row[index * 2 + 1];
    if (depth === 8) return row[index];
    return (
      (row[Math.floor((index * depth) / 8)] >>>
        (8 - depth - ((index * depth) % 8))) &
      maxSample
    );
  };
  const transparent = (channel: number) =>
    transparency
      ? transparency[channel * 2] * 256 + transparency[channel * 2 + 1]
      : -1;
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1),
      filter = raw[start];
    if (filter > 4) throw invalid();
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0,
        b = previous[x],
        c = x >= bpp ? previous[x - bpp] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      if (filter === 2) predictor = b;
      if (filter === 3) predictor = Math.floor((a + b) / 2);
      if (filter === 4) {
        const p = a + b - c,
          pa = Math.abs(p - a),
          pb = Math.abs(p - b),
          pc = Math.abs(p - c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[x] = raw[start + 1 + x] + predictor;
    }
    for (let x = 0; x < width; x++) {
      const index = x * channels,
        to = (y * width + x) * 4;
      if (color === 3) {
        const entry = sample(index);
        if (entry * 3 + 2 >= palette!.length) throw invalid();
        pixels.set(palette!.subarray(entry * 3, entry * 3 + 3), to);
        pixels[to + 3] = transparency?.[entry] ?? 255;
      } else {
        const r = sample(index),
          g = channels >= 3 ? sample(index + 1) : r,
          b = channels >= 3 ? sample(index + 2) : r;
        const clear =
          color === 0
            ? r === transparent(0)
            : color === 2 &&
              r === transparent(0) &&
              g === transparent(1) &&
              b === transparent(2);
        const aRaw =
          channels === 2 || channels === 4
            ? sample(index + channels - 1)
            : clear
              ? 0
              : maxSample;
        if (pixels16) {
          pixels16[to] = r;
          pixels16[to + 1] = g;
          pixels16[to + 2] = b;
          pixels16[to + 3] = aRaw;
        }
        pixels[to] = Math.round((r * 255) / maxSample);
        pixels[to + 1] = Math.round((g * 255) / maxSample);
        pixels[to + 2] = Math.round((b * 255) / maxSample);
        pixels[to + 3] = Math.round((aRaw * 255) / maxSample);
      }
    }
    previous.set(row);
  }
  return pixels16 ? { width, height, pixels, pixels16 } : { width, height, pixels };
}

// Sample directly into the destination crop, keeping alpha premultiplied during interpolation.
export function prepareResult(
  image: RgbaImage,
  capture: Bounds,
  target: Bounds,
  mask?: Uint8Array,
): RgbaImage {
  const pixels = new Uint8Array(target.width * target.height * 4);
  const src16 = image.pixels16;
  const pixels16 = src16
    ? new Uint16Array(target.width * target.height * 4)
    : undefined;
  const left = target.x - capture.x;
  const top = target.y - capture.y;
  if (
    image.width === capture.width &&
    image.height === capture.height &&
    Number.isInteger(left) &&
    Number.isInteger(top) &&
    left >= 0 &&
    top >= 0 &&
    left + target.width <= image.width &&
    top + target.height <= image.height
  ) {
    for (let y = 0; y < target.height; y++) {
      const start = (top + y) * image.width + left;
      for (let x = 0; x < target.width; x++) {
        const from = (start + x) * 4;
        const to = (y * target.width + x) * 4;
        const selection = mask ? mask[start + x] : 255;
        if (pixels16 && src16) {
          const alpha16 = src16[from + 3];
          if (selection && alpha16) {
            pixels16[to] = src16[from];
            pixels16[to + 1] = src16[from + 1];
            pixels16[to + 2] = src16[from + 2];
            pixels16[to + 3] =
              selection === 255
                ? alpha16
                : Math.round((alpha16 * selection) / 255);
          }
        }
        const alpha = image.pixels[from + 3];
        if (selection && alpha) {
          pixels[to] = image.pixels[from];
          pixels[to + 1] = image.pixels[from + 1];
          pixels[to + 2] = image.pixels[from + 2];
          pixels[to + 3] = Math.round((alpha * selection) / 255);
        }
      }
    }
    return pixels16
      ? { width: target.width, height: target.height, pixels, pixels16 }
      : { width: target.width, height: target.height, pixels };
  }
  const indices = new Int32Array(4);
  const weights = new Float64Array(4);
  const rgb = new Float64Array(3);
  const rgb16 = new Float64Array(3);
  for (let y = 0; y < target.height; y++) {
    const my = target.y - capture.y + y;
    const sy = Math.max(
      0,
      Math.min(
        image.height - 1,
        ((my + 0.5) * image.height) / capture.height - 0.5,
      ),
    );
    const y0 = Math.floor(sy),
      y1 = Math.min(y0 + 1, image.height - 1),
      fy = sy - y0;
    for (let x = 0; x < target.width; x++) {
      const mx = target.x - capture.x + x;
      const opacity = mask ? mask[my * capture.width + mx] / 255 : 1;
      if (!opacity) continue;
      const sx = Math.max(
        0,
        Math.min(
          image.width - 1,
          ((mx + 0.5) * image.width) / capture.width - 0.5,
        ),
      );
      const x0 = Math.floor(sx),
        x1 = Math.min(x0 + 1, image.width - 1),
        fx = sx - x0;
      indices[0] = (y0 * image.width + x0) * 4;
      indices[1] = (y0 * image.width + x1) * 4;
      indices[2] = (y1 * image.width + x0) * 4;
      indices[3] = (y1 * image.width + x1) * 4;
      weights[0] = (1 - fx) * (1 - fy);
      weights[1] = fx * (1 - fy);
      weights[2] = (1 - fx) * fy;
      weights[3] = fx * fy;
      const to = (y * target.width + x) * 4;
      if (pixels16 && src16) {
        let alpha16 = 0;
        rgb16.fill(0);
        for (let i = 0; i < 4; i++) {
          const a = src16[indices[i] + 3] * weights[i];
          alpha16 += a;
          for (let c = 0; c < 3; c++) rgb16[c] += src16[indices[i] + c] * a;
        }
        for (let c = 0; c < 3; c++)
          pixels16[to + c] = alpha16 ? Math.round(rgb16[c] / alpha16) : 0;
        pixels16[to + 3] = Math.round(alpha16 * opacity);
      }
      let alpha = 0;
      rgb.fill(0);
      for (let i = 0; i < 4; i++) {
        const a = image.pixels[indices[i] + 3] * weights[i];
        alpha += a;
        for (let c = 0; c < 3; c++) rgb[c] += image.pixels[indices[i] + c] * a;
      }
      for (let c = 0; c < 3; c++)
        pixels[to + c] = alpha ? Math.round(rgb[c] / alpha) : 0;
      pixels[to + 3] = Math.round(alpha * opacity);
    }
  }
  return pixels16
    ? { width: target.width, height: target.height, pixels, pixels16 }
    : { width: target.width, height: target.height, pixels };
}

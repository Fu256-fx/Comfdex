import { AppError } from "./errors";

// Match the region engine's edge-connected gray detector, adding transparent canvas support.
export function outpaintMask(
  pixels: Uint8Array,
  width: number,
  height: number,
  selection?: Uint8Array,
): Uint8Array {
  const count = width * height;
  const candidate = new Uint8Array(count),
    mask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const p = i * 4;
    candidate[i] =
      pixels[p + 3] < 128 ||
      Math.max(
        Math.abs(pixels[p] - 128),
        Math.abs(pixels[p + 1] - 128),
        Math.abs(pixels[p + 2] - 128),
      ) <= 3
        ? 1
        : 0;
  }
  const queue = new Uint32Array(count);
  let head = 0,
    tail = 0;
  function add(index: number) {
    if (candidate[index] && !mask[index]) {
      mask[index] = 255;
      queue[tail++] = index;
    }
  }
  function floodEdges() {
    head = 0;
    tail = 0;
    mask.fill(0);
    for (let x = 0; x < width; x++) {
      add(x);
      add((height - 1) * width + x);
    }
    for (let y = 1; y < height - 1; y++) {
      add(y * width);
      add(y * width + width - 1);
    }
    while (head < tail) {
      const index = queue[head++],
        x = index % width,
        y = Math.floor(index / width);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          if (x + dx >= 0 && x + dx < width && y + dy >= 0 && y + dy < height)
            add((y + dy) * width + x + dx);
    }
  }
  function selectedPixels() {
    let total = 0;
    for (let i = 0; i < count; i++)
      if (mask[i] && (!selection || selection[i])) total++;
    return total;
  }
  floodEdges();
  if (selectedPixels() < 16) {
    const colors = new Map<number, number>();
    for (let i = 0; i < count; i++) {
      if (selection && !selection[i]) continue;
      if (
        i >= width &&
        i < count - width &&
        i % width !== 0 &&
        i % width !== width - 1
      )
        continue;
      const p = i * 4,
        r = pixels[p],
        g = pixels[p + 1],
        b = pixels[p + 2];
      if (r < 16 || r > 239 || Math.max(r, g, b) - Math.min(r, g, b) > 3)
        continue;
      const color = (r << 16) | (g << 8) | b;
      colors.set(color, (colors.get(color) ?? 0) + 1);
    }
    const color = [...colors].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (color !== undefined) {
      const r = color >> 16,
        g = (color >> 8) & 255,
        b = color & 255;
      candidate.fill(0);
      for (let i = 0; i < count; i++) {
        const p = i * 4;
        if (
          Math.max(
            Math.abs(pixels[p] - r),
            Math.abs(pixels[p + 1] - g),
            Math.abs(pixels[p + 2] - b),
          ) <= 3
        )
          candidate[i] = 1;
      }
      floodEdges();
    }
  }
  const selected =
    selection?.reduce((total, value) => total + (value > 0 ? 1 : 0), 0) ??
    count;
  if (tail < 16 && selection && selected >= 16 && selected / count < 0.985)
    return new Uint8Array(selection);
  if (tail < 16 || tail / count > 0.985)
    throw new AppError(
      "OUTPAINT_REGION",
      "已读取全图，请圈选待补区域，或保留包含原图的透明/纯灰扩展画布。",
    );
  if (selection)
    for (let i = 0; i < count; i++)
      mask[i] = Math.round((mask[i] * selection[i]) / 255);
  if (
    selectedPixels() < 16 &&
    selection &&
    selected >= 16 &&
    selected / count < 0.985
  )
    return new Uint8Array(selection);
  return mask;
}

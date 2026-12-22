import type { RgbaImage } from "./image-result";

function smoothstep01(x: number): number {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
}

function solveScreenChannel(base: number, composite: number): number {
  const diff = composite - base;
  if (diff <= 1e-6) return 0;
  const invBase = 1 - base;
  const exact = Math.min(1, diff / Math.max(1e-4, invBase));
  const fallback = Math.min(1, diff / 0.004);
  const blend = smoothstep01(invBase / 0.004);
  const value = fallback + (exact - fallback) * blend;
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Extract an exact black-background Photoshop Screen layer G from a composite image
 * and its original base canvas, such that Screen(base, G) = base + (1 - base) * G
 * reproduces `composite` in both 8-bit and 16-bit documents without modifying any ComfyUI node.
 */
export function extractScreenLayer(
  base: RgbaImage,
  composite: RgbaImage,
): RgbaImage {
  const { width, height } = composite;
  if (base.width !== width || base.height !== height) {
    return composite;
  }
  const pixelCount = width * height;
  const pixels = new Uint8Array(pixelCount * 4);

  if (composite.pixels16) {
    const pixels16 = new Uint16Array(pixelCount * 4);
    const base16 = base.pixels16;
    const base8 = base.pixels;
    const comp16 = composite.pixels16;
    for (let i = 0; i < pixelCount * 4; i += 4) {
      for (let c = 0; c < 3; c++) {
        const b = base16 ? base16[i + c] / 65535 : base8[i + c] / 255;
        const m = comp16[i + c] / 65535;
        const g = solveScreenChannel(b, m);
        pixels16[i + c] = Math.round(g * 65535);
        pixels[i + c] = Math.round(g * 255);
      }
      const alpha16 = comp16[i + 3];
      pixels16[i + 3] = alpha16;
      pixels[i + 3] = Math.round((alpha16 * 255) / 65535);
    }
    return { width, height, pixels, pixels16 };
  }

  const base8 = base.pixels;
  const base16 = base.pixels16;
  const comp8 = composite.pixels;
  for (let i = 0; i < pixelCount * 4; i += 4) {
    for (let c = 0; c < 3; c++) {
      const b = base16 && !base8.length ? base16[i + c] / 65535 : base8[i + c] / 255;
      const m = comp8[i + c] / 255;
      const g = solveScreenChannel(b, m);
      pixels[i + c] = Math.round(g * 255);
    }
    pixels[i + 3] = comp8[i + 3];
  }
  return { width, height, pixels };
}

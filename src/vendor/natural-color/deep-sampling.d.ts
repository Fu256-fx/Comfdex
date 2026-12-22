import type { ColorSample, PixelBounds } from "./algorithm.js";
export type Rect = PixelBounds & { right: number; bottom: number };
export function alignDeepReads(
  request: PixelBounds,
  target: ColorSample,
  reference: ColorSample,
  frozen: boolean,
): { bounds: Rect; reference: ColorSample; target: ColorSample };

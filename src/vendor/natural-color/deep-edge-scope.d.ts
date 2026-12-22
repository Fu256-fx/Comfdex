import type { Rect } from "./deep-sampling.js";
export function deepEdgeSides(
  target: Rect,
  analysis: Rect,
  width: number,
  height: number,
): Record<"left" | "top" | "right" | "bottom", boolean>;

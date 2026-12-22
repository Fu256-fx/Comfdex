import type { DeepAnalysis } from "./deep-match.js";
import type { PixelBounds } from "./algorithm.js";
export function applyDeepMatch(options: {
  analysis: DeepAnalysis;
  doc: any;
  target: { id: number };
  bounds: PixelBounds;
  opacity: number;
  marker: string;
  action: any;
  imaging: any;
  constants: any;
  ensureCurrent: () => void;
}): Promise<{ corrections: { id: number }[]; preserveMaskIds: Set<number> }>;

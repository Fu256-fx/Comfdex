import type { ColorSample } from "./algorithm.js";
export function readAnalysisPixels(
  imaging: any,
  request: object,
  depth: unknown,
  resolve: (image: any) => Promise<{ colorProfile: string }>,
): Promise<ColorSample>;

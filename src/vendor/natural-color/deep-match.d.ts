import type { ColorSample } from "./algorithm.js";
export interface DeepAnalysis {
  layers: { kind: string; mask?: object }[];
  metrics: { before: number; after: number; rejected: boolean };
}
export function analyzeDeepMatch(
  reference: ColorSample,
  target: ColorSample,
  options: { edgeSides: Record<string, boolean> },
): DeepAnalysis;

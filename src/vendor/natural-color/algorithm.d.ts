export interface ColorSample {
  data: Uint8Array;
  width: number;
  height: number;
  components: number;
}
export interface CurvePoint {
  horizontal: number;
  vertical: number;
}
export interface NaturalColorAnalysis {
  curves: CurvePoint[][];
  tone: { curve: CurvePoint[]; brightness: number; contrast: number };
  stableCount: number;
  confidence: number;
  brightnessContrast: { brightness: number; contrast: number };
  colorBalance: { midtones: number[] };
  seam: { active: boolean; recommendedOpacity: number };
}
export function analyzePair(
  reference: ColorSample,
  target: ColorSample,
  options: {
    fullFrame: boolean;
    includeActionAnalysis: boolean;
    edgeSides: {
      left?: boolean;
      top?: boolean;
      right?: boolean;
      bottom?: boolean;
    };
  },
): NaturalColorAnalysis;
export function toPhotoshopBalanceLevels(levels: number[]): number[];

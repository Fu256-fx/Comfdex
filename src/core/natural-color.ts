import type { ColorSample } from "../vendor/natural-color/algorithm.js";
import type { Bounds } from "../types";
import type { RgbaImage } from "./image-result";

export interface NaturalColorSettings {
  mode: "precisionCurves" | "actionLayers";
  colorStrength: number;
  toneStrength: number;
  atmosphere: number;
  selectAdjustment: boolean;
}
export const DEFAULT_NATURAL_COLOR_SETTINGS: NaturalColorSettings = {
  mode: "precisionCurves",
  colorStrength: 100,
  toneStrength: 100,
  atmosphere: 0,
  selectAdjustment: false,
};
export function normalizeNaturalColorSettings(
  value: unknown,
): NaturalColorSettings {
  const raw =
    value && typeof value === "object"
      ? (value as Partial<NaturalColorSettings>)
      : {};
  const percent = (key: "colorStrength" | "toneStrength" | "atmosphere") =>
    typeof raw[key] === "number" && Number.isFinite(raw[key])
      ? Math.round(Math.max(0, Math.min(100, raw[key]!)))
      : DEFAULT_NATURAL_COLOR_SETTINGS[key];
  return {
    mode: raw.mode === "actionLayers" ? "actionLayers" : "precisionCurves",
    colorStrength: percent("colorStrength"),
    toneStrength: percent("toneStrength"),
    atmosphere: percent("atmosphere"),
    selectAdjustment: raw.selectAdjustment === true,
  };
}
export interface NaturalColorReference {
  sample?: ColorSample;
  reason?: string;
}
export interface NaturalColorResult {
  status: "off" | "applied" | "skipped";
  reason?: string;
  layerIds?: number[];
  mode?: NaturalColorSettings["mode"];
  curveAdjustment?: { color: number; tone: number };
}
export interface ResultWriteOptions {
  naturalColor?: boolean;
  naturalColorSettings?: NaturalColorSettings;
  colorReference?: NaturalColorReference;
  colorAnalysisTarget?: ColorSample;
  colorFallbackImage?: RgbaImage;
  colorAnalysisBounds?: Bounds;
  colorAnalysisExcludedMask?: Uint8Array;
  onColorReference?: (reference: NaturalColorReference) => void;
  onNaturalColor?: (result: NaturalColorResult) => void;
}
export function naturalColorMessage(result?: NaturalColorResult): string {
  if (result?.status === "off") return "自然校色已关闭。";
  if (result?.status === "applied") return "已完成自然校色。";
  if (result?.status === "skipped")
    return `未校色：${result.reason}。`;
  return "";
}
export function naturalColorSummary(
  results: NaturalColorResult[] = [],
): string {
  if (results.length === 1) return naturalColorMessage(results[0]);
  const applied = results.filter(
    (result) => result.status === "applied",
  ).length;
  const skipped = results.filter((result) => result.status === "skipped");
  const off = results.filter((result) => result.status === "off").length;
  return [
    applied ? `${applied} 张已完成自然校色。` : "",
    skipped.length ? `${skipped.length} 张未校色。` : "",
    off ? `${off} 张未启用校色。` : "",
  ].join("");
}

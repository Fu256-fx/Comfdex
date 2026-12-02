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
export function colorSample(image: RgbaImage, mask?: Uint8Array): ColorSample {
  const scale = Math.min(1, 360 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.floor(((y + 0.5) * image.height) / height);
    for (let x = 0; x < width; x++) {
      const sx = Math.floor(((x + 0.5) * image.width) / width);
      const pixel = sy * image.width + sx;
      const from = pixel * 4;
      const to = (y * width + x) * 4;
      const opacity = (image.pixels[from + 3] * (mask?.[pixel] ?? 255)) / 255;
      data[to + 3] = Math.round(opacity);
      if (opacity >= 220) data.set(image.pixels.subarray(from, from + 3), to);
    }
  }
  return { data, width, height, components: 4 };
}

export function referenceFromPixels(
  image: RgbaImage,
  mask?: Uint8Array,
): NaturalColorReference {
  return image.width >= 32 && image.height >= 32
    ? { sample: colorSample(image, mask) }
    : { reason: "回传区域宽高小于 32 像素" };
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
  if (result?.status === "skipped") return `未校色：${result.reason}。`;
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

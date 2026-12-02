import {
  colorSample,
  normalizeNaturalColorSettings,
  type NaturalColorReference,
  type ResultWriteOptions,
} from "../core/natural-color";
import type { RgbaImage } from "../core/image-result";
import { hasReferenceColorVariation } from "../host/natural-color";
import {
  analyzePair,
  toPhotoshopBalanceLevels,
} from "../vendor/natural-color/algorithm.js";
import type { CurvePoint } from "../vendor/natural-color/algorithm.js";
import type { Bounds, DocumentRef } from "../types";

type Adjustment = {
  name: string;
  blend: "color" | "tone";
  opacity: number;
} & (
  | { kind: "curves"; adjustments: { channel: string; points: CurvePoint[] }[] }
  | { kind: "balance"; levels: number[] }
  | { kind: "brightness"; brightness: number; contrast: number }
);

export function planNaturalColor(
  options: ResultWriteOptions,
  image: RgbaImage,
  reference: NaturalColorReference | undefined,
  target: Bounds,
  document: DocumentRef,
): { adjustments: Adjustment[]; reason?: string } {
  if (!options.naturalColor) return { adjustments: [] };
  const settings = normalizeNaturalColorSettings(options.naturalColorSettings);
  if (!settings.colorStrength && !settings.toneStrength)
    return { adjustments: [], reason: "色彩与明暗强度均为 0%" };
  if (!reference?.sample)
    return { adjustments: [], reason: reference?.reason ?? "原图无可用参考" };
  if (!hasReferenceColorVariation(reference.sample))
    return {
      adjustments: [],
      reason: "原图为纯色或缺少可匹配的色彩、明暗变化",
    };
  const fullFrame =
    target.width * target.height >= document.width * document.height * 0.85 &&
    target.width >= document.width * 0.92 &&
    target.height >= document.height * 0.92;
  const actions = settings.mode === "actionLayers";
  let analysis;
  try {
    analysis = analyzePair(
      reference.sample,
      options.colorAnalysisTarget ?? colorSample(image),
      {
        fullFrame,
        includeActionAnalysis: actions,
        edgeSides:
          fullFrame || options.colorAnalysisTarget
            ? {}
            : {
                left: target.x > 1,
                top: target.y > 1,
                right: target.x + target.width < document.width - 1,
                bottom: target.y + target.height < document.height - 1,
              },
      },
    );
  } catch (error) {
    return {
      adjustments: [],
      reason:
        error instanceof Error
          ? error.message.slice(0, 180)
          : "可靠匹配像素不足",
    };
  }
  const opacity = Math.max(
    100 - settings.atmosphere * 0.65,
    analysis.seam.active ? analysis.seam.recommendedOpacity : 0,
  );
  const adjustments: Adjustment[] = [];
  const color = {
    blend: "color" as const,
    opacity: (opacity * settings.colorStrength) / 100,
  };
  const tone = {
    blend: "tone" as const,
    opacity: (opacity * settings.toneStrength) / 100,
  };
  if (actions) {
    const levels = toPhotoshopBalanceLevels(analysis.colorBalance.midtones);
    const { brightness, contrast } = analysis.brightnessContrast;
    if (settings.toneStrength && (brightness || contrast))
      adjustments.push({
        ...tone,
        kind: "brightness",
        name: "亮度对比度",
        brightness,
        contrast,
      });
    if (settings.colorStrength && levels.some((value) => value !== 0))
      adjustments.push({ ...color, kind: "balance", name: "色彩平衡", levels });
  } else {
    const channels = ["Rd  ", "Grn ", "Bl  "];
    const changes = (points: CurvePoint[]) =>
      points.some((point) => Math.abs(point.vertical - point.horizontal) > 0.5);
    if (settings.colorStrength && analysis.curves.some(changes))
      adjustments.push({
        ...color,
        kind: "curves",
        name: "色彩",
        adjustments: channels.map((channel, i) => ({
          channel,
          points: analysis.curves[i],
        })),
      });
    if (settings.toneStrength && changes(analysis.tone.curve))
      adjustments.push({
        ...tone,
        kind: "curves",
        name: "明暗",
        adjustments: (options.colorAnalysisTarget ? ["Cmps"] : channels).map(
          (channel) => ({ channel, points: analysis.tone.curve }),
        ),
      });
  }
  return {
    adjustments,
    reason: adjustments.length
      ? undefined
      : "参考与生成内容已匹配，无需额外校色",
  };
}

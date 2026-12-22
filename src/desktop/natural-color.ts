import {
  colorSample,
  hasReferenceColorVariation,
  normalizeNaturalColorSettings,
  type NaturalColorReference,
  type ResultWriteOptions,
} from "../core/natural-color";
import type { RgbaImage } from "../core/image-result";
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
  | {
      kind: "balance";
      shadows: number[];
      levels: number[];
      highlights: number[];
    }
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
  if (settings.mode === "deepMatch")
    return {
      adjustments: [],
      reason: "深度匹配仅适用于 Photoshop 内的 Comfdex 插件",
    };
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
    const shadows = toPhotoshopBalanceLevels(analysis.colorBalance.shadows);
    const highlights = toPhotoshopBalanceLevels(
      analysis.colorBalance.highlights,
    );
    const { brightness, contrast } = analysis.brightnessContrast;
    if (settings.toneStrength && (brightness || contrast))
      adjustments.push({
        ...tone,
        kind: "brightness",
        name: "亮度对比度",
        brightness,
        contrast,
      });
    if (
      settings.colorStrength &&
      [...shadows, ...levels, ...highlights].some((value) => value !== 0)
    )
      adjustments.push({
        ...color,
        kind: "balance",
        name: "色彩平衡",
        shadows,
        levels,
        highlights,
      });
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
    const toneChannels = options.colorAnalysisTarget
      ? undefined
      : analysis.tone.channels;
    if (
      settings.toneStrength &&
      (toneChannels ?? [analysis.tone.curve]).some(changes)
    )
      adjustments.push({
        ...tone,
        kind: "curves",
        name: "明暗",
        adjustments: (options.colorAnalysisTarget ? ["Cmps"] : channels).map(
          (channel, i) => ({
            channel,
            points: toneChannels?.[i] ?? analysis.tone.curve,
          }),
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

export interface CrossDocumentColorDiagnostics {
  targetMeanLuma: number;
  referenceMeanLuma: number;
  shadowDeltaRgb: [number, number, number];
  midtoneDeltaRgb: [number, number, number];
  highlightDeltaRgb: [number, number, number];
}

function clampVal(v: number, min: number, max: number) {
  return Math.max(min, Math.min(max, v));
}

function histQuantile(hist: Uint32Array, total: number, q: number): number {
  if (!total) return Math.round(q * 255);
  const target = clampVal(q, 0, 1) * (total - 1);
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc > target) return i;
  }
  return 255;
}

function summarizeDistribution(sample: ReturnType<typeof colorSample>) {
  const hist = new Uint32Array(256);
  const buckets = [
    { min: 0, max: 42 },
    { min: 42, max: 96 },
    { min: 96, max: 160 },
    { min: 160, max: 214 },
    { min: 214, max: 256 },
  ];
  const sumDelta = buckets.map(() => [0, 0, 0]);
  const counts = new Uint32Array(buckets.length);
  const globalDelta = [0, 0, 0];
  let total = 0;
  let lumaSum = 0;
  const { data, components } = sample;
  for (let i = 0; i < data.length; i += components) {
    if (components > 3 && data[i + 3] < 220) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const yi = clampVal(Math.round(y), 0, 255);
    hist[yi]++;
    lumaSum += y;
    total++;
    const dr = r - y, dg = g - y, db = b - y;
    globalDelta[0] += dr;
    globalDelta[1] += dg;
    globalDelta[2] += db;
    const bi = yi < 42 ? 0 : yi < 96 ? 1 : yi < 160 ? 2 : yi < 214 ? 3 : 4;
    counts[bi]++;
    sumDelta[bi][0] += dr;
    sumDelta[bi][1] += dg;
    sumDelta[bi][2] += db;
  }
  const meanGlobal: [number, number, number] = total
    ? [globalDelta[0] / total, globalDelta[1] / total, globalDelta[2] / total]
    : [0, 0, 0];
  const bucketOffsets = buckets.map((_, idx): [number, number, number] =>
    counts[idx] >= 16
      ? [
          sumDelta[idx][0] / counts[idx],
          sumDelta[idx][1] / counts[idx],
          sumDelta[idx][2] / counts[idx],
        ]
      : meanGlobal,
  );
  return {
    total,
    hist,
    meanLuma: total ? lumaSum / total : 128,
    bucketOffsets,
  };
}

function stabilizeCurve(raw: CurvePoint[]): CurvePoint[] {
  const sorted = [...raw].sort((a, b) => a.horizontal - b.horizontal);
  const dedup: CurvePoint[] = [];
  for (const pt of sorted) {
    const h = clampVal(Math.round(pt.horizontal), 0, 255);
    const v = clampVal(Math.round(pt.vertical), 0, 255);
    const prev = dedup[dedup.length - 1];
    if (!prev) {
      dedup.push({ horizontal: h, vertical: v });
    } else if (h === prev.horizontal) {
      prev.vertical = Math.round((prev.vertical + v) / 2);
    } else if (h < 255 && h - prev.horizontal < 14) {
      continue;
    } else {
      dedup.push({ horizontal: h, vertical: v });
    }
  }
  if (!dedup.length || dedup[0].horizontal > 0)
    dedup.unshift({ horizontal: 0, vertical: 0 });
  if (dedup[dedup.length - 1].horizontal < 255)
    dedup.push({ horizontal: 255, vertical: 255 });
  // Enforce smooth monotonic progression with bounded slope to avoid banding or inversions.
  for (let i = 1; i < dedup.length; i++) {
    const prev = dedup[i - 1];
    const curr = dedup[i];
    const dx = Math.max(1, curr.horizontal - prev.horizontal);
    const minV = prev.vertical + (i === dedup.length - 1 ? 0 : 1);
    const maxV = Math.min(255, Math.round(prev.vertical + dx * 2.2));
    curr.vertical = clampVal(curr.vertical, Math.min(minV, 255), Math.max(minV, maxV));
  }
  return dedup;
}

// Distribution-based color/tone matching for cross-document references that do
// not share spatial alignment, resolution or aspect ratio with the target layer.
export function planCrossDocumentColor(
  image: RgbaImage,
  referenceImage: RgbaImage,
  rawSettings?: unknown,
): {
  adjustments: Adjustment[];
  reason?: string;
  mode: "precisionCurves" | "actionLayers";
  note?: string;
  diagnostics?: CrossDocumentColorDiagnostics;
} {
  const settings = normalizeNaturalColorSettings(rawSettings);
  const effectiveMode: "precisionCurves" | "actionLayers" =
    settings.mode === "actionLayers" ? "actionLayers" : "precisionCurves";
  const note =
    settings.mode === "deepMatch"
      ? "跨文档参考图不具备像素空间对齐，已自动采用全局色彩分布曲线匹配。"
      : undefined;
  if (!settings.colorStrength && !settings.toneStrength)
    return { adjustments: [], reason: "色彩与明暗强度均为 0%", mode: effectiveMode, note };
  if (
    image.width < 16 ||
    image.height < 16 ||
    referenceImage.width < 16 ||
    referenceImage.height < 16
  )
    return { adjustments: [], reason: "目标或参考图尺寸过小，无法匹配", mode: effectiveMode, note };

  const targetSample = colorSample(image);
  const refSample = colorSample(referenceImage);
  if (!hasReferenceColorVariation(refSample, 220))
    return {
      adjustments: [],
      reason: "参考文档为纯色或缺少可匹配的色彩、明暗变化",
      mode: effectiveMode,
      note,
    };

  const tDist = summarizeDistribution(targetSample);
  const rDist = summarizeDistribution(refSample);
  if (tDist.total < 64 || rDist.total < 64)
    return { adjustments: [], reason: "有效不透明像素不足，无法匹配", mode: effectiveMode, note };

  const bucketDiff = (idx: number): [number, number, number] => [
    Math.round((rDist.bucketOffsets[idx][0] - tDist.bucketOffsets[idx][0]) * 10) / 10,
    Math.round((rDist.bucketOffsets[idx][1] - tDist.bucketOffsets[idx][1]) * 10) / 10,
    Math.round((rDist.bucketOffsets[idx][2] - tDist.bucketOffsets[idx][2]) * 10) / 10,
  ];
  const diagnostics: CrossDocumentColorDiagnostics = {
    targetMeanLuma: Math.round(tDist.meanLuma * 10) / 10,
    referenceMeanLuma: Math.round(rDist.meanLuma * 10) / 10,
    shadowDeltaRgb: bucketDiff(1),
    midtoneDeltaRgb: bucketDiff(2),
    highlightDeltaRgb: bucketDiff(3),
  };

  const baseOpacity = Math.max(35, 100 - settings.atmosphere * 0.65);
  const color = {
    blend: "color" as const,
    opacity: (baseOpacity * settings.colorStrength) / 100,
  };
  const tone = {
    blend: "tone" as const,
    opacity: (baseOpacity * settings.toneStrength) / 100,
  };
  const adjustments: Adjustment[] = [];
  const changes = (points: CurvePoint[]) =>
    points.some((p) => Math.abs(p.vertical - p.horizontal) > 1);

  if (effectiveMode === "actionLayers") {
    const tSpread = Math.max(
      12,
      histQuantile(tDist.hist, tDist.total, 0.85) - histQuantile(tDist.hist, tDist.total, 0.15),
    );
    const rSpread =
      histQuantile(rDist.hist, rDist.total, 0.85) - histQuantile(rDist.hist, rDist.total, 0.15);
    const brightness = clampVal(Math.round((rDist.meanLuma - tDist.meanLuma) * 0.8), -60, 60);
    const contrast = clampVal(Math.round(((rSpread - tSpread) / tSpread) * 45), -40, 45);
    if (settings.toneStrength && (Math.abs(brightness) >= 2 || Math.abs(contrast) >= 2)) {
      adjustments.push({
        ...tone,
        kind: "brightness",
        name: "跨文档明暗",
        brightness,
        contrast,
      });
    }
    const toBalance = (delta: [number, number, number]) => {
      const avg = (delta[0] + delta[1] + delta[2]) / 3;
      return delta.map((d) => clampVal(Math.round((d - avg) * 1.1), -45, 45));
    };
    const shadows = toBalance(diagnostics.shadowDeltaRgb);
    const levels = toBalance(diagnostics.midtoneDeltaRgb);
    const highlights = toBalance(diagnostics.highlightDeltaRgb);
    if (
      settings.colorStrength &&
      [...shadows, ...levels, ...highlights].some((v) => Math.abs(v) >= 2)
    ) {
      adjustments.push({
        ...color,
        kind: "balance",
        name: "跨文档色彩平衡",
        shadows,
        levels,
        highlights,
      });
    }
  } else {
    // Color distribution curves per RGB channel (relative to luminance so tone stays decoupled).
    const anchors = [24, 68, 128, 186, 232];
    const channelNames = ["Rd  ", "Grn ", "Bl  "];
    const colorCurves = channelNames.map((channel, ch) => {
      const pts: CurvePoint[] = [];
      const blackShift = clampVal(
        Math.round((rDist.bucketOffsets[0][ch] - tDist.bucketOffsets[0][ch]) * 0.45),
        -18,
        18,
      );
      const whiteShift = clampVal(
        Math.round((rDist.bucketOffsets[4][ch] - tDist.bucketOffsets[4][ch]) * 0.45),
        -18,
        18,
      );
      pts.push({ horizontal: 0, vertical: clampVal(blackShift, 0, 28) });
      for (let b = 0; b < anchors.length; b++) {
        const delta = clampVal(
          (rDist.bucketOffsets[b][ch] - tDist.bucketOffsets[b][ch]) * 0.85,
          -40,
          40,
        );
        pts.push({
          horizontal: anchors[b],
          vertical: clampVal(Math.round(anchors[b] + delta), 0, 255),
        });
      }
      pts.push({ horizontal: 255, vertical: clampVal(255 + whiteShift, 227, 255) });
      return { channel, points: stabilizeCurve(pts) };
    });
    if (settings.colorStrength && colorCurves.some((c) => changes(c.points))) {
      adjustments.push({
        ...color,
        kind: "curves",
        name: "跨文档色彩",
        adjustments: colorCurves,
      });
    }

    // Luminance quantile tone curve.
    const quantiles = [0.02, 0.15, 0.35, 0.5, 0.65, 0.85, 0.98];
    const toneRaw: CurvePoint[] = [];
    const lowShift = clampVal(
      histQuantile(rDist.hist, rDist.total, 0.02) - histQuantile(tDist.hist, tDist.total, 0.02),
      -36,
      36,
    );
    const highShift = clampVal(
      histQuantile(rDist.hist, rDist.total, 0.98) - histQuantile(tDist.hist, tDist.total, 0.98),
      -36,
      36,
    );
    toneRaw.push({ horizontal: 0, vertical: clampVal(Math.round(lowShift * 0.5), 0, 32) });
    for (const q of quantiles) {
      const tx = histQuantile(tDist.hist, tDist.total, q);
      const rx = histQuantile(rDist.hist, rDist.total, q);
      const shift = clampVal((rx - tx) * 0.85, -52, 52);
      toneRaw.push({ horizontal: tx, vertical: clampVal(Math.round(tx + shift), 0, 255) });
    }
    toneRaw.push({
      horizontal: 255,
      vertical: clampVal(Math.round(255 + highShift * 0.5), 223, 255),
    });
    const tonePoints = stabilizeCurve(toneRaw);
    if (settings.toneStrength && changes(tonePoints)) {
      adjustments.push({
        ...tone,
        kind: "curves",
        name: "跨文档明暗",
        adjustments: [{ channel: "Cmps", points: tonePoints }],
      });
    }
  }

  return {
    adjustments,
    mode: effectiveMode,
    note,
    diagnostics,
    reason: adjustments.length ? undefined : "目标与参考文档的色调分布已接近，无需额外校色",
  };
}

import type { Bounds } from "../types";
import type { NaturalColorResult } from "../core/natural-color";
import { hasReferenceColorVariation } from "../core/natural-color";
import type { ColorSample } from "../vendor/natural-color/algorithm.js";
import { readAnalysisPixels } from "../vendor/natural-color/pixel-read.js";
import { resolvePixelProfile } from "../vendor/natural-color/pixel-profile.js";
import { alignDeepReads } from "../vendor/natural-color/deep-sampling.js";
import { deepEdgeSides } from "../vendor/natural-color/deep-edge-scope.js";
import { analyzeDeepMatch } from "../vendor/natural-color/deep-match.js";
import { applyDeepMatch } from "../vendor/natural-color/deep-match-host.js";

function rectangle({ x, y, width, height }: Bounds) {
  return {
    left: x,
    top: y,
    width,
    height,
    right: x + width,
    bottom: y + height,
  };
}

// Preserve the actual read rectangle and pyramid level until BOTH reads are
// available. Padding a cropped read here would hide missing reference pixels.
export async function readDeepSample(
  ps: any,
  doc: any,
  bounds: Bounds,
  layerId?: number,
  srgb = false,
): Promise<ColorSample> {
  if (/thirtytwo|32/i.test(String(doc.bitsPerChannel)))
    throw Error("深度匹配仅支持 8/16 位 RGB 文档");
  if (
    doc.mode != null &&
    doc.mode !== ps.constants?.DocumentMode?.RGB &&
    !/rgb/i.test(String(doc.mode))
  )
    throw Error("深度匹配仅支持 RGB 文档");
  const { width, height } = bounds;
  const scale = Math.min(1, 720 / Math.max(width, height));
  const request = {
    documentID: doc.id,
    ...(layerId === undefined ? {} : { layerID: layerId }),
    sourceBounds: {
      left: bounds.x,
      top: bounds.y,
      right: bounds.x + width,
      bottom: bounds.y + height,
    },
    targetSize: {
      width: Math.max(32, Math.round(width * scale)),
      height: Math.max(32, Math.round(height * scale)),
    },
    colorSpace: "RGB",
    ...(srgb ? { colorProfile: "sRGB IEC61966-2.1" } : {}),
    applyAlpha: false,
  };
  const sample = await readAnalysisPixels(
    ps.imaging,
    request,
    doc.bitsPerChannel,
    (image) =>
      resolvePixelProfile(image, request, doc, ps.action, ps.constants),
  );
  if (!sample.pixelBounds) throw Error("深度匹配未取得 Photoshop 实读范围");
  return sample;
}

export async function applyDeepColor(
  ps: any,
  doc: any,
  targetId: number,
  bounds: Bounds,
  reference: ColorSample,
  selectAdjustment: boolean,
  sourceBounds?: Bounds,
  cancelled?: () => boolean,
): Promise<NaturalColorResult> {
  const request = rectangle(bounds);
  const ensureCurrent = () => {
    if (ps.app.activeDocument?.id !== doc.id || cancelled?.())
      throw Error("深度匹配已取消或文档已切换");
  };
  let aligned, analysis;
  try {
    // Cloud captures are sRGB pixels already placed on the selection grid.
    // Native references are captured for this rectangle, not the entire PSD.
    const captured = reference.pixelBounds === undefined;
    const source = captured
      ? {
          ...reference,
          pixelBounds: request,
          cacheLevel: 0,
          colorProfile: "sRGB IEC61966-2.1",
        }
      : reference;
    const layer = doc.activeLayers[0];
    const edges = layer?.id === targetId ? layer.boundsNoEffects : undefined;
    const target = await readDeepSample(ps, doc, bounds, targetId, captured);
    aligned = alignDeepReads(request, target, source, false);
    // The saved cloud sample has transparent padding outside the original
    // composite. Check its true coverage without stretching the padded grid.
    if (captured && sourceBounds) {
      const covered = rectangle(sourceBounds);
      const area = aligned.bounds;
      if (
        covered.left > area.left ||
        covered.top > area.top ||
        covered.right < area.right ||
        covered.bottom < area.bottom
      )
        return {
          status: "skipped",
          reason: "深度匹配底图未覆盖回图的有效分析区域",
        };
    }
    if (!hasReferenceColorVariation(aligned.reference, 128))
      return {
        status: "skipped",
        reason: "深度匹配底图为纯色或缺少可匹配的色彩、明暗变化",
      };
    const edgeSides = deepEdgeSides(
      edges ?? request,
      aligned.bounds,
      Number(doc.width),
      Number(doc.height),
    );
    analysis = analyzeDeepMatch(aligned.reference, aligned.target, {
      edgeSides,
    });
  } catch (error) {
    return {
      status: "skipped",
      reason:
        error instanceof Error
          ? error.message.slice(0, 180)
          : "深度匹配取样失败",
    };
  }
  if (!analysis.layers.length)
    return {
      status: "skipped",
      reason: analysis.metrics.rejected
        ? "深度匹配未通过独立样本检查"
        : "深度匹配未找到可改善画面的调整",
    };
  if (analysis.layers.some((layer) => layer.mask) && !ps.imaging.putLayerMask)
    return {
      status: "skipped",
      reason: "当前 Photoshop 不支持写入深度匹配蒙版",
    };
  // Mutation errors must reach the caller's history rollback, including
  // failures halfway through a multi-stripe mask.
  ensureCurrent();
  const { corrections } = await applyDeepMatch({
    analysis,
    doc,
    target: { id: targetId },
    bounds: aligned.bounds,
    opacity: 100,
    marker: `[T${targetId}]`,
    action: ps.action,
    imaging: ps.imaging,
    constants: ps.constants,
    ensureCurrent,
  });
  const layerIds = corrections.map((layer) => layer.id);
  const selected = selectAdjustment ? layerIds[layerIds.length - 1] : targetId;
  const [result] = await ps.action.batchPlay(
    [
      {
        _obj: "select",
        _target: [{ _ref: "layer", _id: selected }],
        makeVisible: false,
        _options: { dialogOptions: "dontDisplay" },
      },
    ],
    {},
  );
  if (!result || result._obj === "error")
    throw Error("深度匹配未能选中结果图层");
  ensureCurrent();
  return { status: "applied", mode: "deepMatch", layerIds };
}

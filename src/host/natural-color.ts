import {
  analyzePair,
  toPhotoshopBalanceLevels,
} from "../vendor/natural-color/algorithm.js";
import type {
  ColorSample,
  CurvePoint,
} from "../vendor/natural-color/algorithm.js";
import type { Bounds } from "../types";
import { normalizeNaturalColorSettings } from "../core/natural-color";
import { to8BitPixels } from "../core/image-input";
import { applyDeepColor, readDeepSample } from "./deep-color";
import type { RgbaImage } from "../core/image-result";
import type {
  NaturalColorResult,
  NaturalColorReference,
  NaturalColorSettings,
} from "../core/natural-color";

// Both reads use identical coordinates, profile and a bounded sample size.
// Missing canvas pixels remain transparent: new outpaint content cannot act
// as a false reference. Pixel buffers stay inside the Photoshop host.
export async function readColorSample(
  photoshop: any,
  documentId: number,
  bounds: Bounds,
  layerId?: number,
): Promise<ColorSample> {
  const {
    pixels: data,
    width,
    height,
  } = await readScaledPixels(photoshop, documentId, bounds, 360, layerId);
  // The author's candidate loop rejects black RGB but does not reject
  // alpha directly. Mask only these temporary samples so transparent
  // hidden RGB and feathered edges cannot influence a fitted curve.
  for (let i = 0; i < data.length; i += 4)
    if (data[i + 3] < 220) data.fill(0, i, i + 3);
  return { data, width, height, components: 4 };
}

// Previews need the same canvas registration as color samples, including
// transparent margins around a layer, but must retain semi-transparent RGB.
export async function readScaledPixels(
  photoshop: any,
  documentId: number,
  bounds: Bounds,
  maxSide: number,
  layerId?: number,
): Promise<RgbaImage> {
  const scale = Math.min(1, maxSide / Math.max(bounds.width, bounds.height));
  const width = Math.max(1, Math.round(bounds.width * scale));
  const height = Math.max(1, Math.round(bounds.height * scale));
  const read = await photoshop.imaging.getPixels({
    documentID: documentId,
    ...(layerId === undefined ? {} : { layerID: layerId }),
    sourceBounds: {
      left: bounds.x,
      top: bounds.y,
      right: bounds.x + bounds.width,
      bottom: bounds.y + bounds.height,
    },
    targetSize: { width, height },
    colorSpace: "RGB",
    colorProfile: "sRGB IEC61966-2.1",
    componentSize: -1,
    applyAlpha: false,
  });
  const image = read.imageData;
  try {
    if (
      !image ||
      ![3, 4].includes(image.components) ||
      !image.width ||
      !image.height
    )
      throw Error("无法读取可匹配的像素");
    const raw = to8BitPixels(
      await image.getData({ chunky: true, fullRange: true }),
    );
    if (raw.length !== image.width * image.height * image.components)
      throw Error("像素读取不完整");
    const b = read.sourceBounds;
    // Photoshop reports sourceBounds in the returned pyramid level, which
    // may differ for the composite and a newly written layer. Bring both
    // back into document pixels before placing them on the shared grid.
    // https://developer.adobe.com/photoshop/uxp/2022/ps_reference/media/imaging/
    const level = read.level ?? 0;
    if (!Number.isInteger(level) || level < 0 || level > 30)
      throw Error("Photoshop 返回了无效的图像缓存层级");
    const factor = 2 ** level;
    const left = b ? Number(b.left) * factor : bounds.x;
    const top = b ? Number(b.top) * factor : bounds.y;
    const spanX = b
      ? Number(b.width ?? b.right - b.left) * factor
      : bounds.width;
    const spanY = b
      ? Number(b.height ?? b.bottom - b.top) * factor
      : bounds.height;
    if (
      ![left, top, spanX, spanY].every(Number.isFinite) ||
      spanX <= 0 ||
      spanY <= 0
    )
      throw Error("像素边界无效");
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const sy = Math.floor(
        ((bounds.y + ((y + 0.5) * bounds.height) / height - top) / spanY) *
          image.height,
      );
      if (sy < 0 || sy >= image.height) continue;
      for (let x = 0; x < width; x++) {
        const sx = Math.floor(
          ((bounds.x + ((x + 0.5) * bounds.width) / width - left) / spanX) *
            image.width,
        );
        if (sx < 0 || sx >= image.width) continue;
        const from = (sy * image.width + sx) * image.components;
        const to = (y * width + x) * 4;
        data[to + 3] = image.components === 4 ? raw[from + 3] : 255;
        if (!data[to + 3]) continue;
        data[to] = raw[from];
        data[to + 1] = raw[from + 1];
        data[to + 2] = raw[from + 2];
      }
    }
    return { pixels: data, width, height };
  } finally {
    image?.dispose();
  }
}

export async function captureColorReference(
  photoshop: any,
  document: any,
  bounds: Bounds,
  excludedMask?: Uint8Array,
  mode?: NaturalColorSettings["mode"],
): Promise<NaturalColorReference> {
  const rgb = photoshop.constants?.DocumentMode?.RGB;
  if (rgb !== undefined && document.mode !== undefined && document.mode !== rgb)
    return { reason: "当前文档不是 RGB 模式" };
  if (bounds.width < 32 || bounds.height < 32)
    return { reason: "回传区域宽高小于 32 像素" };
  if (mode === "deepMatch" && !excludedMask) {
    try {
      return { sample: await readDeepSample(photoshop, document, bounds) };
    } catch (error) {
      return {
        reason:
          error instanceof Error
            ? error.message.slice(0, 180)
            : "深度匹配未能读取底图",
      };
    }
  }
  try {
    const sample = await readColorSample(photoshop, document.id, bounds);
    if (excludedMask) {
      if (excludedMask.length !== bounds.width * bounds.height)
        return { reason: "扩图参考遮罩与画布尺寸不一致" };
      for (let y = 0; y < sample.height; y++)
        for (let x = 0; x < sample.width; x++) {
          const sx = Math.min(
            bounds.width - 1,
            Math.floor(((x + 0.5) * bounds.width) / sample.width),
          );
          const sy = Math.min(
            bounds.height - 1,
            Math.floor(((y + 0.5) * bounds.height) / sample.height),
          );
          if (excludedMask[sy * bounds.width + sx])
            sample.data.fill(
              0,
              (y * sample.width + x) * 4,
              (y * sample.width + x + 1) * 4,
            );
        }
    }
    return { sample };
  } catch {
    return { reason: "Photoshop 未能读取回传前的原图像素" };
  }
}

export function curveDescriptor(channel: string, points: CurvePoint[]) {
  return {
    _obj: "curvesAdjustment",
    channel: { _ref: "channel", _enum: "channel", _value: channel },
    curve: points.map((point) => ({ _obj: "paint", ...point })),
  };
}

async function play(photoshop: any, command: any) {
  const result = await photoshop.action.batchPlay(
    [{ ...command, _options: { dialogOptions: "dontDisplay" } }],
    {},
  );
  if (!result?.[0] || result[0]._obj === "error")
    throw Error(result?.[0]?.message || "自然校色图层写入失败");
  return result[0];
}

function curvesMatch(expected: any, descriptor: any): boolean {
  const actual = descriptor.adjustment?.find(
    (item: any) => item._obj === "curves",
  )?.adjustment;
  if (!Array.isArray(actual)) return false;
  // Photoshop serializes the green channel as "grain" in ActionJSON.
  const channel = (value: string) => (value === "grain" ? "green" : value);
  return expected.adjustment.every((wanted: any) => {
    const stored = actual.find(
      (item: any) =>
        channel(item.channel?._value) === channel(wanted.channel._value),
    );
    return (
      Array.isArray(stored?.curve) &&
      stored.curve.length === wanted.curve.length &&
      wanted.curve.every(
        (point: CurvePoint, index: number) =>
          Math.abs(stored.curve[index].horizontal - point.horizontal) < 0.001 &&
          Math.abs(stored.curve[index].vertical - point.vertical) < 0.001,
      )
    );
  });
}

async function createAdjustment(
  photoshop: any,
  document: any,
  targetId: number,
  name: string,
  type: Record<string, unknown>,
  blendMode: any,
  opacity: number,
) {
  await play(photoshop, {
    _obj: "make",
    _target: [{ _ref: "adjustmentLayer" }],
    using: {
      _obj: "adjustmentLayer",
      group: true,
      name: `吻君 · 自然校色 · ${name} [T${targetId}]`,
      type,
    },
  });
  const layer = document.activeLayers[0];
  if (!layer || layer.id === targetId) throw Error("未能创建自然校色调整层");
  layer.opacity = opacity;
  layer.blendMode = blendMode;
  // A selection can become an automatic adjustment mask. The result already
  // contains that alpha; removing this new mask avoids feathering it twice.
  const read = () =>
    play(photoshop, {
      _obj: "get",
      _target: [{ _ref: "layer", _id: layer.id }],
    });
  const descriptor = await read();
  if (descriptor.hasUserMask)
    await play(photoshop, {
      _obj: "delete",
      _target: [
        { _ref: "channel", _enum: "channel", _value: "mask" },
        { _ref: "layer", _id: layer.id },
      ],
      apply: false,
    });
  if (type._obj === "curves") {
    const stored = descriptor.hasUserMask ? await read() : descriptor;
    if (!curvesMatch(type, stored)) {
      // Layer creation alone does not prove Photoshop accepted the points.
      // Repair once with an explicit set, then require native readback.
      await play(photoshop, {
        _obj: "set",
        _target: [{ _ref: "adjustmentLayer", _id: layer.id }],
        to: type,
      });
      if (!curvesMatch(type, await read()))
        throw Error("Photoshop 未保存计算出的曲线点，已撤销本次回写，请重试。");
    }
  }
  return layer.id as number;
}
function curvesType(curves: CurvePoint[][]) {
  return {
    _obj: "curves",
    presetKind: { _enum: "presetKindType", _value: "presetKindCustom" },
    adjustment: ["red", "green", "blue"].map((channel, index) =>
      curveDescriptor(channel, curves[index]),
    ),
  };
}

// Analysis failures skip correction. Mutation failures propagate into the
// existing result transaction, rolling back every new layer before a retry.
export async function applyNaturalColor(
  photoshop: any,
  document: any,
  targetId: number,
  bounds: Bounds,
  reference?: NaturalColorReference,
  preferences?: NaturalColorSettings,
  analysisBounds?: Bounds,
  suppliedTarget?: ColorSample,
  cancelled?: () => boolean,
): Promise<NaturalColorResult> {
  const settings = normalizeNaturalColorSettings(preferences);
  if (!reference?.sample)
    return { status: "skipped", reason: reference?.reason ?? "原图无可用参考" };
  if (photoshop.app.activeDocument?.id !== document.id)
    return { status: "skipped", reason: "回传目标文档不在前台" };
  if (settings.mode === "deepMatch") {
    if (!suppliedTarget && !analysisBounds)
      return applyDeepColor(
        photoshop,
        document,
        targetId,
        bounds,
        reference.sample,
        settings.selectAdjustment,
        reference.sourceBounds,
        cancelled,
      );
    // Outpaint probes describe overlap samples without document coordinates.
    // A local mask derived from them would land on unrelated pixels.
    Object.assign(settings, {
      mode: "precisionCurves",
      colorStrength: 100,
      toneStrength: 100,
      atmosphere: 0,
    });
  }
  if (!settings.colorStrength && !settings.toneStrength)
    return { status: "skipped", reason: "色彩与明暗强度均为 0%" };
  let analysis;
  let target: ColorSample;
  const sampleBounds = analysisBounds ?? bounds;
  try {
    // Expanded pixels have no original counterpart inside their destination.
    // Compare the real before/after composite context when the caller supplies it.
    target =
      suppliedTarget ??
      (await readColorSample(
        photoshop,
        document.id,
        sampleBounds,
        analysisBounds ? undefined : targetId,
      ));
  } catch {
    return { status: "skipped", reason: "Photoshop 未能读取返回图层像素" };
  }
  try {
    const fullFrame =
      !suppliedTarget &&
      sampleBounds.width * sampleBounds.height >=
        Number(document.width) * Number(document.height) * 0.85 &&
      sampleBounds.width >= Number(document.width) * 0.92 &&
      sampleBounds.height >= Number(document.height) * 0.92;
    analysis = analyzePair(reference.sample, target, {
      fullFrame,
      includeActionAnalysis: settings.mode === "actionLayers",
      edgeSides:
        fullFrame || suppliedTarget
          ? {}
          : {
              left: sampleBounds.x > 1,
              top: sampleBounds.y > 1,
              right:
                sampleBounds.x + sampleBounds.width <
                Number(document.width) - 1,
              bottom:
                sampleBounds.y + sampleBounds.height <
                Number(document.height) - 1,
            },
    });
  } catch (error) {
    return {
      status: "skipped",
      reason:
        error instanceof Error
          ? error.message.slice(0, 180)
          : "可靠匹配像素不足或内容差异较大",
    };
  }
  const modes = photoshop.constants?.BlendMode;
  if (!modes?.COLOR || !modes?.LUMINOSITY)
    return { status: "skipped", reason: "当前 Photoshop 不支持所需混合模式" };
  const baseOpacity = Math.max(
    100 - settings.atmosphere * 0.65,
    analysis.seam.active ? analysis.seam.recommendedOpacity : 0,
  );
  const layerIds: number[] = [];
  const colorType =
    settings.mode === "actionLayers"
      ? {
          _obj: "colorBalance",
          shadowLevels: toPhotoshopBalanceLevels(analysis.colorBalance.shadows),
          midtoneLevels: toPhotoshopBalanceLevels(
            analysis.colorBalance.midtones,
          ),
          highlightLevels: toPhotoshopBalanceLevels(
            analysis.colorBalance.highlights,
          ),
          preserveLuminosity: true,
        }
      : curvesType(analysis.curves);
  const toneCurves =
    analysis.tone.channels ?? Array(3).fill(analysis.tone.curve);
  const toneType =
    settings.mode === "actionLayers"
      ? {
          _obj: "brightnessEvent",
          brightness: analysis.brightnessContrast.brightness,
          contrast: analysis.brightnessContrast.contrast,
          useLegacy: false,
        }
      : suppliedTarget
        ? {
            _obj: "curves",
            presetKind: { _enum: "presetKindType", _value: "presetKindCustom" },
            adjustment: [curveDescriptor("composite", analysis.tone.curve)],
          }
        : curvesType(toneCurves);
  const changes = (curves: CurvePoint[][]) =>
    curves.some((points) =>
      points.some((point) => Math.abs(point.vertical - point.horizontal) > 0.5),
    );
  const colorChanges =
    !!settings.colorStrength &&
    (settings.mode === "actionLayers"
      ? [
          analysis.colorBalance.shadows,
          analysis.colorBalance.midtones,
          analysis.colorBalance.highlights,
        ].some((levels) =>
          toPhotoshopBalanceLevels(levels).some((value) => value !== 0),
        )
      : changes(analysis.curves));
  const toneChanges =
    !!settings.toneStrength &&
    (settings.mode === "actionLayers"
      ? analysis.brightnessContrast.brightness !== 0 ||
        analysis.brightnessContrast.contrast !== 0
      : changes(suppliedTarget ? [analysis.tone.curve] : toneCurves));
  if (!colorChanges && !toneChanges)
    return { status: "skipped", reason: "参考与生成内容已匹配，无需额外校色" };
  await play(photoshop, {
    _obj: "select",
    _target: [{ _ref: "layer", _id: targetId }],
    makeVisible: false,
  });
  const createColor = async () => {
    if (colorChanges)
      layerIds.push(
        await createAdjustment(
          photoshop,
          document,
          targetId,
          settings.mode === "actionLayers" ? "色彩平衡" : "色彩",
          colorType,
          modes.COLOR,
          (baseOpacity * settings.colorStrength) / 100,
        ),
      );
  };
  const createTone = async () => {
    if (toneChanges)
      layerIds.push(
        await createAdjustment(
          photoshop,
          document,
          targetId,
          settings.mode === "actionLayers" ? "亮度对比度" : "明暗",
          toneType,
          modes.LUMINOSITY,
          (baseOpacity * settings.toneStrength) / 100,
        ),
      );
  };
  if (settings.mode === "actionLayers") {
    await createTone();
    await createColor();
  } else {
    await createColor();
    await createTone();
  }
  await play(photoshop, {
    _obj: "select",
    _target: [
      {
        _ref: "layer",
        _id: settings.selectAdjustment
          ? layerIds[layerIds.length - 1]
          : targetId,
      },
    ],
    makeVisible: false,
  });
  return {
    status: "applied",
    layerIds,
    mode: settings.mode,
    ...(settings.mode === "precisionCurves" && suppliedTarget
      ? {
          curveAdjustment: {
            color: colorChanges
              ? Math.max(
                  ...analysis.curves
                    .flat()
                    .map((point: CurvePoint) =>
                      Math.abs(point.vertical - point.horizontal),
                    ),
                )
              : 0,
            tone: toneChanges
              ? Math.max(
                  ...analysis.tone.curve.map((point: CurvePoint) =>
                    Math.abs(point.vertical - point.horizontal),
                  ),
                )
              : 0,
          },
        }
      : {}),
  };
}

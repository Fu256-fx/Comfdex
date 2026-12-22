import { to8BitPixels } from "./image-input";
import type { RgbaImage } from "./image-result";
import {
  DEFAULT_CATCHLIGHT,
  createRelightEngine,
  createRelightFilter,
  directionalPinFromAngles,
  relightContour,
  relightHighlights,
  exactScreenChannel,
  lumaSpecGuard,
  normalizeCatchlight,
  prepareCatchlightEval,
  sanitizeEyes,
  type CatchlightConfig,
  type EyeMarker,
  type LightType,
  type RelightLight,
  type RelightRenderOptions,
} from "../ui/relight-preview";

export const DEFAULT_RELIGHT_LIGHT: Readonly<RelightLight> = Object.freeze({
  type: "area",
  x: 0.32,
  y: 0.28,
  z: 0.9,
  targetX: 0.5,
  targetY: 0.5,
  intensity: 0.95,
  radius: 1.25,
  color: "#fff3e2",
  skyMix: 0.7,
  spotAngle: 28,
  spotBlend: 0.35,
  areaSize: 0.55,
  azimuth: 35,
  elevation: 42,
  specular: 0.1,
  roughness: 0.45,
});

function clampRange(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

export function normalizeRelightRequest(args: Record<string, unknown>): {
  lights: RelightLight[];
  options: RelightRenderOptions;
} {
  const rawLights = Array.isArray(args.lights) && args.lights.length
    ? (args.lights as Record<string, unknown>[]).slice(0, 6)
    : [{}];
  const lights: RelightLight[] = rawLights.map((raw) => {
    const type: LightType =
      raw?.type === "point" ||
      raw?.type === "area" ||
      raw?.type === "directional" ||
      raw?.type === "spot"
        ? raw.type
        : DEFAULT_RELIGHT_LIGHT.type;
    const azimuth = clampRange(raw?.azimuth, DEFAULT_RELIGHT_LIGHT.azimuth!, -180, 180);
    const elevation = clampRange(raw?.elevation, DEFAULT_RELIGHT_LIGHT.elevation!, -60, 85);
    const dirPin =
      type === "directional" && raw?.x === undefined && raw?.y === undefined
        ? directionalPinFromAngles(azimuth, elevation)
        : undefined;
    const rawColor = typeof raw?.color === "string" ? raw.color.trim() : "";
    const color = /^#[0-9a-fA-F]{6}$/.test(rawColor)
      ? rawColor.toLowerCase()
      : DEFAULT_RELIGHT_LIGHT.color;
    return {
      type,
      x: clampRange(raw?.x, dirPin?.x ?? DEFAULT_RELIGHT_LIGHT.x, 0, 1),
      y: clampRange(raw?.y, dirPin?.y ?? DEFAULT_RELIGHT_LIGHT.y, 0, 1),
      z: clampRange(raw?.z, DEFAULT_RELIGHT_LIGHT.z, 0.05, 3),
      targetX: clampRange(raw?.targetX, DEFAULT_RELIGHT_LIGHT.targetX, 0, 1),
      targetY: clampRange(raw?.targetY, DEFAULT_RELIGHT_LIGHT.targetY, 0, 1),
      intensity: clampRange(raw?.intensity, DEFAULT_RELIGHT_LIGHT.intensity, 0, 3),
      color,
      radius: clampRange(raw?.radius, DEFAULT_RELIGHT_LIGHT.radius, 0.1, 4),
      spotAngle: clampRange(raw?.spotAngle, DEFAULT_RELIGHT_LIGHT.spotAngle, 5, 85),
      spotBlend: clampRange(raw?.spotBlend, DEFAULT_RELIGHT_LIGHT.spotBlend, 0, 1),
      areaSize: clampRange(raw?.areaSize, DEFAULT_RELIGHT_LIGHT.areaSize!, 0.1, 2),
      azimuth,
      elevation,
      skyMix: clampRange(raw?.skyMix, DEFAULT_RELIGHT_LIGHT.skyMix!, 0, 1),
      specular: clampRange(raw?.specular, DEFAULT_RELIGHT_LIGHT.specular!, 0, 1),
      roughness: clampRange(raw?.roughness, DEFAULT_RELIGHT_LIGHT.roughness!, 0.05, 1),
    };
  });
  const rawCatch =
    args.catchlight && typeof args.catchlight === "object"
      ? (args.catchlight as Partial<CatchlightConfig>)
      : undefined;
  const catchlight: CatchlightConfig = normalizeCatchlight(
    rawCatch ? { ...DEFAULT_CATCHLIGHT, ...rawCatch } : DEFAULT_CATCHLIGHT,
  );
  const options: RelightRenderOptions = {
    ambient: clampRange(args.ambient, 0.65, 0, 1.5),
    normalStrength: clampRange(args.normalStrength, 1.05, 0, 2),
    depthEdge: clampRange(args.depthEdge, 0.35, 0, 1),
    shadowStrength: clampRange(args.shadowStrength, 0, 0, 1),
    shadowSoftness: clampRange(args.shadowSoftness, 0.65, 0, 1),
    eyes: sanitizeEyes(Array.isArray(args.eyes) ? (args.eyes as EyeMarker[]) : []),
    catchlight,
  };
  return { lights, options };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function resizeRgbaNearestBilinear(
  src: RgbaImage,
  dstW: number,
  dstH: number,
): ImageData {
  const sp =
    src.pixels.length > 0
      ? src.pixels
      : src.pixels16?.length
        ? to8BitPixels(src.pixels16)
        : src.pixels;
  if (src.width === dstW && src.height === dstH) {
    const data = new Uint8ClampedArray(sp);
    return { data, width: dstW, height: dstH, colorSpace: "srgb" } as ImageData;
  }
  const data = new Uint8ClampedArray(dstW * dstH * 4);
  const sw = src.width;
  const sh = src.height;
  for (let y = 0; y < dstH; y++) {
    const fy = Math.min(sh - 1, Math.max(0, ((y + 0.5) * sh) / dstH - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < dstW; x++) {
      const fx = Math.min(sw - 1, Math.max(0, ((x + 0.5) * sw) / dstW - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const out = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = sp[i00 + c] + (sp[i10 + c] - sp[i00 + c]) * tx;
        const bot = sp[i01 + c] + (sp[i11 + c] - sp[i01 + c]) * tx;
        data[out + c] = Math.round(top + (bot - top) * ty);
      }
    }
  }
  return { data, width: dstW, height: dstH, colorSpace: "srgb" } as ImageData;
}

/**
 * Compute full-resolution 8-bit / 16-bit non-destructive Photoshop Multiply (shadow)
 * and Screen (light) layers entirely on the client using MoGe Gaussian geometry passes,
 * preserving exact foreground/bokeh protection, dark-area specular guard, and portrait catchlights.
 * Zero custom ComfyUI relight extension updates required on third-party servers.
 */
export function renderRelightLayerPair(
  base: RgbaImage,
  passes: {
    normals: RgbaImage;
    depth: RgbaImage;
    confidence?: RgbaImage;
  },
  lights: readonly RelightLight[],
  options: RelightRenderOptions,
): { shadowLayer: RgbaImage; lightLayer: RgbaImage } {
  const fullW = base.width;
  const fullH = base.height;
  const geoW = passes.normals.width;
  const geoH = passes.normals.height;
  const scale = Math.min(1, Math.sqrt(900_000 / Math.max(1, geoW * geoH)));
  const sw = Math.max(1, Math.round(geoW * scale));
  const sh = Math.max(1, Math.round(geoH * scale));

  const rgbSplat = resizeRgbaNearestBilinear(base, sw, sh);
  const normalsSplat = resizeRgbaNearestBilinear(passes.normals, sw, sh);
  const depthSplat = resizeRgbaNearestBilinear(passes.depth, sw, sh);
  const confSplat = passes.confidence
    ? resizeRgbaNearestBilinear(passes.confidence, sw, sh)
    : undefined;

  const hasConf = Boolean(confSplat);
  // Always request confidence-backed gain/spec buffers when confidence exists;
  // when absent, create a dummy all-opaque confidence buffer? No — preserve exact
  // flying-edge refinement path when confidence is absent by evaluating splat gain/spec!
  const evalConf =
    confSplat ??
    ({
      data: new Uint8ClampedArray(sw * sh * 4).fill(255),
      width: sw,
      height: sh,
      colorSpace: "srgb",
    } as ImageData);

  const engine = createRelightEngine(
    rgbSplat,
    normalsSplat,
    depthSplat,
    hasConf ? confSplat : evalConf,
  );
  engine.render(lights, options);

  const gain = engine.gains!;
  const specGain = engine.specGains!;
  const trust = engine.trust!;

  if (hasConf) {
    const radius = Math.max(
      1,
      Math.round(7 * Math.sqrt((sw * sh) / Math.max(1, geoW * geoH))),
    );
    const contour = relightContour(engine.depthBuf, engine.rawNormals, sw, sh, radius);
    const highlights = relightHighlights(rgbSplat, contour);
    const softenField = createRelightFilter(sw, sh, radius, engine.depthBuf, trust, contour, highlights);
    softenField(gain, false, options.ambient);
    softenField(specGain, true, options.ambient);
  }

  const maxDim = Math.max(fullW, fullH);
  const ax = fullW / maxDim;
  const ay = fullH / maxDim;
  const eyes = sanitizeEyes(options.eyes);
  const catchlight = normalizeCatchlight(options.catchlight);
  const evalCatch = prepareCatchlightEval(
    lights,
    eyes,
    catchlight,
    ax,
    ay,
    engine.sampleDepth,
  );
  const catchTmp: [number, number, number] = [0, 0, 0];

  const pixelCount = fullW * fullH;
  const shadowPixels = new Uint8Array(pixelCount * 4);
  const lightPixels = new Uint8Array(pixelCount * 4);
  const is16 = Boolean(base.pixels16);
  const shadowPixels16 = is16 ? new Uint16Array(pixelCount * 4) : undefined;
  const lightPixels16 = is16 ? new Uint16Array(pixelCount * 4) : undefined;
  const base8 = base.pixels;
  const base16 = base.pixels16;

  for (let y = 0; y < fullH; y++) {
    const fy = Math.min(sh - 1, Math.max(0, ((y + 0.5) * sh) / fullH - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    const row0 = y0 * sw;
    const row1 = y1 * sw;
    const vCoord = (y + 0.5) / fullH;

    for (let x = 0; x < fullW; x++) {
      const fx = Math.min(sw - 1, Math.max(0, ((x + 0.5) * sw) / fullW - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const uCoord = (x + 0.5) / fullW;

      const i = (y * fullW + x) * 4;
      const b0 = base16 ? base16[i] / 65535 : base8[i] / 255;
      const b1 = base16 ? base16[i + 1] / 65535 : base8[i + 1] / 255;
      const b2 = base16 ? base16[i + 2] / 65535 : base8[i + 2] / 255;
      const guard = lumaSpecGuard(b0, b1, b2);

      if (evalCatch) {
        evalCatch(uCoord, vCoord, catchTmp);
      } else {
        catchTmp[0] = 0;
        catchTmp[1] = 0;
        catchTmp[2] = 0;
      }

      const i00 = (row0 + x0) * 3;
      const i10 = (row0 + x1) * 3;
      const i01 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;

      const bases = [b0, b1, b2];
      for (let c = 0; c < 3; c++) {
        const gLo = gain[i00 + c] + (gain[i10 + c] - gain[i00 + c]) * tx;
        const gHi = gain[i01 + c] + (gain[i11 + c] - gain[i01 + c]) * tx;
        const gVal = gLo + (gHi - gLo) * ty;

        const sLo = specGain[i00 + c] + (specGain[i10 + c] - specGain[i00 + c]) * tx;
        const sHi = specGain[i01 + c] + (specGain[i11 + c] - specGain[i01 + c]) * tx;
        const sVal = sLo + (sHi - sLo) * ty;

        const b = bases[c];
        const shadow = clamp01(gVal);
        const baseDark = b * shadow;
        const delta = b * Math.max(0, gVal - 1) + sVal * guard + catchTmp[c];

        let lightVal: number;
        if (hasConf) {
          const room = Math.max(0.08, 1 - baseDark);
          lightVal = delta > 0 ? clamp01(delta / (room + delta)) : 0;
        } else {
          const comp = clamp01(baseDark + delta);
          lightVal = exactScreenChannel(baseDark, comp, delta);
        }

        if (shadowPixels16 && lightPixels16) {
          shadowPixels16[i + c] = Math.round(shadow * 65535);
          lightPixels16[i + c] = Math.round(lightVal * 65535);
        }
        shadowPixels[i + c] = Math.round(shadow * 255);
        lightPixels[i + c] = Math.round(lightVal * 255);
      }

      if (shadowPixels16 && lightPixels16 && base16) {
        const a16 = base16[i + 3];
        shadowPixels16[i + 3] = a16;
        lightPixels16[i + 3] = a16;
        const a8 = Math.round((a16 * 255) / 65535);
        shadowPixels[i + 3] = a8;
        lightPixels[i + 3] = a8;
      } else {
        const a8 = base8[i + 3];
        shadowPixels[i + 3] = a8;
        lightPixels[i + 3] = a8;
      }
    }
  }

  return {
    shadowLayer: {
      width: fullW,
      height: fullH,
      pixels: shadowPixels,
      ...(shadowPixels16 ? { pixels16: shadowPixels16 } : {}),
    },
    lightLayer: {
      width: fullW,
      height: fullH,
      pixels: lightPixels,
      ...(lightPixels16 ? { pixels16: lightPixels16 } : {}),
    },
  };
}

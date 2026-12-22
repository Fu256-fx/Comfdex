import {configureTileFilter,uploadPhoto,type PhotoTile} from "./image-tiles";
import {readPhoto} from "./studio-display";
import { imagePreviewGraph } from "../core/image-preview";
import { AppError } from "../core/errors";
import { selectWorkflowProfile } from "../core/workflow-document";
import type { WorkflowDocument } from "../types";

export interface RelightPasses {
  rgb: string;
  normals: string;
  confidence?: string;
  depth: string;
}

export type LightType = "point" | "area" | "directional" | "spot";
export type RelightViewMode = "final" | "light" | "shadow" | "original";
export type CatchlightShape = "off" | "auto" | "round" | "box";

export interface EyeMarker {
  x: number;
  y: number;
  radius: number;
}

export interface CatchlightConfig {
  shape: CatchlightShape;
  brightness: number;
  size: number;
  softness: number;
}

export const DEFAULT_CATCHLIGHT: Readonly<CatchlightConfig> = Object.freeze({
  shape: "auto",
  brightness: 0.9,
  size: 0.24,
  softness: 0.12,
});

export interface RelightLight {
  type: LightType;
  x: number;
  y: number;
  z: number;
  targetX: number;
  targetY: number;
  intensity: number;
  color: string;
  radius: number;
  spotAngle: number;
  spotBlend: number;
  areaSize?: number;
  azimuth?: number;
  elevation?: number;
  skyMix?: number;
  specular?: number;
  roughness?: number;
}

export interface RelightRenderOptions {
  viewport?: {scale:number;x:number;y:number;width:number;height:number};
  ambient: number;
  normalStrength: number;
  shadowStrength: number;
  shadowSoftness?: number;
  depthEdge?: number;
  eyes?: readonly EyeMarker[];
  catchlight?: CatchlightConfig;
  viewMode?: RelightViewMode;
}

const POINT_WRAP = 0.08;
const SPOT_WRAP = 0.04;
const SHADOW_STEPS = 16;
const SHADOW_BIAS = 0.014;
const SHADOW_SLOPE = 0.028;
const SHADOW_SOFTNESS = 0.45;
const SHADOW_RANGE = 0.24;
const SHADOW_INV_DEPTH_SIGMA2 = 1 / (0.14 * 0.14);
const SHADOW_MAX_BLUR_RATIO = 0.032;
const SHADOW_STRIDES = [1, 2, 4, 8, 16, 32] as const;
const FLYING_SPAN_THRESH = 0.08;
const FLYING_MID_RATIO = 0.35;
const FLYING_INV_2SIGMA2 = 1 / (2 * 0.12 * 0.12);
const MAX_GPU_LIGHTS = 6;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function ramp(x: number): number {
  const a = clamp(x, 0, 1);
  return a * a * (3 - 2 * a);
}

function directionalVector(azimuthDeg: number, elevationDeg: number): [number, number, number] {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  return [
    Math.cos(el) * Math.sin(az),
    -Math.sin(el),
    Math.cos(el) * Math.cos(az),
  ];
}

export function directionalPinFromAngles(
  azimuthDeg: number,
  elevationDeg: number,
): { x: number; y: number } {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  return {
    x: clamp(0.5 + 0.42 * Math.sin(az) * Math.cos(el), 0.06, 0.94),
    y: clamp(0.5 - 0.42 * Math.sin(el), 0.06, 0.94),
  };
}

export function directionalAnglesFromPin(
  x: number,
  y: number,
): { azimuth: number; elevation: number } {
  const sinEl = clamp((0.5 - y) / 0.42, -0.866, 0.996);
  const elRad = Math.asin(sinEl);
  const cosEl = Math.max(0.15, Math.cos(elRad));
  const sinAz = clamp((x - 0.5) / (0.42 * cosEl), -1, 1);
  const azRad = Math.asin(sinAz);
  return {
    azimuth: Math.round((azRad * 180) / Math.PI),
    elevation: Math.round(clamp((elRad * 180) / Math.PI, -60, 85)),
  };
}

export function sanitizeEyes(eyes?: readonly EyeMarker[]): EyeMarker[] {
  if (!eyes?.length) return [];
  const valid: EyeMarker[] = [];
  for (const eye of eyes) {
    if (
      eye &&
      Number.isFinite(eye.x) &&
      Number.isFinite(eye.y) &&
      Number.isFinite(eye.radius) &&
      eye.x >= 0 &&
      eye.x <= 1 &&
      eye.y >= 0 &&
      eye.y <= 1 &&
      eye.radius >= 0.001
    ) {
      valid.push({ x: eye.x, y: eye.y, radius: Math.min(0.3, eye.radius) });
    }
    if (valid.length === 2) break;
  }
  return valid;
}

export function normalizeCatchlight(cl?: CatchlightConfig): CatchlightConfig {
  const shape: CatchlightShape =
    cl?.shape === "off" || cl?.shape === "round" || cl?.shape === "box" || cl?.shape === "auto"
      ? cl.shape
      : DEFAULT_CATCHLIGHT.shape;
  return {
    shape,
    brightness: Number.isFinite(cl?.brightness)
      ? clamp(cl!.brightness, 0, 2.5)
      : DEFAULT_CATCHLIGHT.brightness,
    size: Number.isFinite(cl?.size)
      ? clamp(cl!.size, 0.06, 0.65)
      : DEFAULT_CATCHLIGHT.size,
    softness: Number.isFinite(cl?.softness)
      ? clamp(cl!.softness, 0.02, 0.5)
      : DEFAULT_CATCHLIGHT.softness,
  };
}

function refineFlyingEdges(
  rgbData: Uint8ClampedArray,
  rawNormals: Float32Array,
  depthBuf: Float32Array,
  width: number,
  height: number,
) {
  if (width < 3 || height < 3) return;
  const srcDepth = new Float32Array(depthBuf);
  const srcNormals = new Float32Array(rawNormals);
  const maxX = width - 1;
  const maxY = height - 1;
  const ys = new Int32Array(3);
  const xs = new Int32Array(3);

  for (let y = 0; y < height; y++) {
    ys[0] = y > 0 ? y - 1 : 0;
    ys[1] = y;
    ys[2] = y < maxY ? y + 1 : maxY;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      xs[0] = x > 0 ? x - 1 : 0;
      xs[1] = x;
      xs[2] = x < maxX ? x + 1 : maxX;
      const p = rowOff + x;
      const d = srcDepth[p];

      let dMin = d;
      let dMax = d;
      for (let ky = 0; ky < 3; ky++) {
        const rBase = ys[ky] * width;
        for (let kx = 0; kx < 3; kx++) {
          const dk = srcDepth[rBase + xs[kx]];
          if (dk < dMin) dMin = dk;
          if (dk > dMax) dMax = dk;
        }
      }

      const dSpan = dMax - dMin;
      if (dSpan <= FLYING_SPAN_THRESH) continue;
      const dMid = 0.5 * (dMax + dMin);
      const safeSpan = Math.max(dSpan, 1e-4);
      if (Math.abs(d - dMid) / safeSpan >= FLYING_MID_RATIO) continue;

      const rgbIdx = p * 4;
      const r0 = rgbData[rgbIdx] / 255;
      const g0 = rgbData[rgbIdx + 1] / 255;
      const b0 = rgbData[rgbIdx + 2] / 255;

      let dAcc = 0;
      let nxAcc = 0;
      let nyAcc = 0;
      let nzAcc = 0;
      let wSum = 0;

      for (let ky = 0; ky < 3; ky++) {
        const rBase = ys[ky] * width;
        for (let kx = 0; kx < 3; kx++) {
          if (ky === 1 && kx === 1) continue;
          const pk = rBase + xs[kx];
          const dk = srcDepth[pk];
          const ext = Math.min(0.5, Math.abs(dk - dMid) / safeSpan) * 2;
          const ext2 = ext * ext;
          const plateau = ext2 * ext2;
          const kRgb = pk * 4;
          const dr = r0 - rgbData[kRgb] / 255;
          const dg = g0 - rgbData[kRgb + 1] / 255;
          const db = b0 - rgbData[kRgb + 2] / 255;
          const w =
            plateau *
              Math.exp(-(dr * dr + dg * dg + db * db) * FLYING_INV_2SIGMA2) +
            1e-6;
          dAcc += dk * w;
          const kN = pk * 3;
          nxAcc += srcNormals[kN] * w;
          nyAcc += srcNormals[kN + 1] * w;
          nzAcc += srcNormals[kN + 2] * w;
          wSum += w;
        }
      }

      const invW = 1 / Math.max(wSum, 1e-8);
      depthBuf[p] = dAcc * invW;
      const nx = nxAcc * invW;
      const ny = nyAcc * invW;
      const nz = nzAcc * invW;
      const len = Math.max(Math.hypot(nx, ny, nz), 1e-8);
      const nIdx = p * 3;
      rawNormals[nIdx] = nx / len;
      rawNormals[nIdx + 1] = ny / len;
      rawNormals[nIdx + 2] = nz / len;
    }
  }
}

function parseHexRgb(hex: string): [number, number, number] {
  let clean = (hex || "#ffffff").replace(/^#/, "");
  if (clean.length === 3) {
    clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
  }
  const value = Number.parseInt(clean, 16);
  if (!Number.isFinite(value)) return [1, 1, 1];
  return [
    ((value >> 16) & 255) / 255,
    ((value >> 8) & 255) / 255,
    (value & 255) / 255,
  ];
}

export function sampleDepthAt(
  depth: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number {
  const cu = clamp(u, 0, 1);
  const cv = clamp(v, 0, 1);
  const fx = cu * Math.max(0, width - 1);
  const fy = cv * Math.max(0, height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const d00 = depth[y0 * width + x0];
  const d10 = depth[y0 * width + x1];
  const d01 = depth[y1 * width + x0];
  const d11 = depth[y1 * width + x1];
  const d0 = d00 + (d10 - d00) * tx;
  const d1 = d01 + (d11 - d01) * tx;
  return d0 + (d1 - d0) * ty;
}

export function relightConfig(
  lights: readonly RelightLight[],
  options: RelightRenderOptions & {
    sampleDepth?: (u: number, v: number) => number;
  },
): string {
  const eyes = sanitizeEyes(options.eyes);
  const catchlight = normalizeCatchlight(options.catchlight);
  return JSON.stringify({
    version: 2,
    ambientIntensity: options.ambient,
    ambientColor: "#ffffff",
    normalStrength: options.normalStrength,
    depthEdge: clamp(options.depthEdge ?? 0, 0, 1),
    shadowStrength: options.shadowStrength,
    shadowSoftness: clamp(options.shadowSoftness ?? SHADOW_SOFTNESS, 0, 1),
    shadowRange: SHADOW_RANGE,
    ...(eyes.length ? { eyes, catchlight } : {}),
    lights: lights.map((light) => {
      const specFields = {
        ...(light.specular !== undefined ? { specular: clamp(light.specular, 0, 2) } : {}),
        ...(light.roughness !== undefined
          ? { roughness: clamp(light.roughness, 0.05, 1) }
          : {}),
      };
      if (light.type === "directional") {
        return {
          type: "directional",
          ...(light.skyMix !== undefined ? { skyMix: clamp(light.skyMix, 0, 1) } : {}),
          azimuth: Number.isFinite(light.azimuth) ? light.azimuth! : 35,
          elevation: Number.isFinite(light.elevation) ? light.elevation! : 40,
          intensity: light.intensity,
          color: light.color,
          ...specFields,
        };
      }
      if (light.type === "area") {
        return {
          type: "area",
          x: light.x,
          y: light.y,
          z: light.z,
          intensity: light.intensity,
          color: light.color,
          radius: light.radius,
          areaSize: clamp(light.areaSize ?? 0.55, 0.05, 2),
          ...specFields,
        };
      }
      if (light.type === "spot") {
        const targetZ = options.sampleDepth
          ? options.sampleDepth(light.targetX, light.targetY)
          : undefined;
        return {
          type: "spot",
          x: light.x,
          y: light.y,
          z: light.z,
          targetX: light.targetX,
          targetY: light.targetY,
          ...(targetZ !== undefined && Number.isFinite(targetZ)
            ? { targetZ }
            : {}),
          intensity: light.intensity,
          color: light.color,
          radius: light.radius,
          spotAngle: light.spotAngle,
          spotBlend: light.spotBlend,
          ...specFields,
        };
      }
      return {
        type: "point",
        x: light.x,
        y: light.y,
        z: light.z,
        intensity: light.intensity,
        color: light.color,
        radius: light.radius,
        ...specFields,
      };
    }),
  });
}

export function lumaSpecGuard(r: number, g: number, b: number): number {
  const luma = r * 0.2126 + g * 0.7152 + b * 0.0722;
  return 0.22 + 0.78 * ramp(luma / 0.38);
}

export function exactScreenChannel(baseDark: number, composite: number, boost: number): number {
  if (boost <= 0) return 0;
  const room = Math.max(1e-4, 1 - baseDark);
  const exact = clamp((composite - baseDark) / room, 0, 1);
  const fallback = clamp(boost / (boost + 0.08), 0, 1);
  const blend = ramp((1 - baseDark) / 0.02);
  return clamp(fallback + (exact - fallback) * blend, 0, 1);
}

export function prepareCatchlightEval(
  lights: readonly RelightLight[],
  eyes: readonly EyeMarker[],
  catchlight: CatchlightConfig,
  ax: number,
  ay: number,
  sampleDepth: (u: number, v: number) => number,
) {
  if (!eyes.length || catchlight.shape === "off" || catchlight.brightness <= 0) {
    return null;
  }
  let headTx = 1;
  let headTy = 0;
  if (eyes.length >= 2) {
    let e0 = eyes[0];
    let e1 = eyes[1];
    if (e0.x > e1.x) {
      const tmp = e0;
      e0 = e1;
      e1 = tmp;
    }
    const dx = (e1.x - e0.x) * ax;
    const dy = (e1.y - e0.y) * ay;
    const len = Math.max(Math.hypot(dx, dy), 1e-5);
    headTx = dx / len;
    headTy = dy / len;
  }
  const lidX = -headTy;
  const lidY = headTx;

  const active = lights.filter((l) => l.intensity > 0);
  if (!active.length) return null;

  const preparedEyes = eyes.map((eye) => {
    const eyeZ = sampleDepth(eye.x, eye.y);
    const reflections = active.map((light) => {
      let ldx: number;
      let ldy: number;
      let ldz: number;
      if (light.type === "directional") {
        [ldx, ldy, ldz] = directionalVector(light.azimuth ?? 35, light.elevation ?? 40);
      } else {
        const vx = (light.x - eye.x) * ax;
        const vy = (light.y - eye.y) * ay;
        const vz = light.z - eyeZ;
        const vlen = Math.max(Math.hypot(vx, vy, vz), 1e-6);
        ldx = vx / vlen;
        ldy = vy / vlen;
        ldz = vz / vlen;
      }
      const hz = ldz + 1;
      const hlen = Math.max(Math.hypot(ldx, ldy, hz), 1e-6);
      const [lr, lg, lb] = parseHexRgb(light.color);
      const amp = clamp(light.intensity, 0.2, 2.5) * 0.65 * catchlight.brightness;
      const useBox =
        catchlight.shape === "box" ||
        (catchlight.shape === "auto" && light.type === "area");
      return {
        cx: (ldx / hlen) * 0.58,
        cy: (ldy / hlen) * 0.58,
        r: lr * amp,
        g: lg * amp,
        b: lb * amp,
        useBox,
      };
    });
    return {
      x: eye.x,
      y: eye.y,
      radius: eye.radius,
      ru: (eye.radius * 1.1) / Math.max(ax, 1e-5),
      rv: (eye.radius * 1.1) / Math.max(ay, 1e-5),
      reflections,
    };
  });

  const size = catchlight.size;
  const softness = catchlight.softness;
  const cr = size * 0.22;
  const bx = Math.max(1e-4, size - cr);
  const by = Math.max(1e-4, size * 0.78 - cr);
  const invSoft = 1 / Math.max(softness * 1.5, 1e-4);

  return (u: number, v: number, outRgb: [number, number, number]) => {
    outRgb[0] = 0;
    outRgb[1] = 0;
    outRgb[2] = 0;
    for (let eIdx = 0; eIdx < preparedEyes.length; eIdx++) {
      const eye = preparedEyes[eIdx];
      if (Math.abs(u - eye.x) > eye.ru || Math.abs(v - eye.y) > eye.rv) continue;
      const px = ((u - eye.x) * ax) / eye.radius;
      const py = ((v - eye.y) * ay) / eye.radius;
      const pr = Math.hypot(px, py);
      if (pr > 1.05) continue;
      const irisMask = 1 - ramp((pr - 0.86) / 0.14);
      const lidDot = px * lidX + py * lidY;
      const lidMask = ramp((lidDot + 0.78) / 0.26);
      const eyeMask = irisMask * lidMask;
      if (eyeMask <= 1e-5) continue;
      for (let rIdx = 0; rIdx < eye.reflections.length; rIdx++) {
        const ref = eye.reflections[rIdx];
        const qx = px - ref.cx;
        const qy = py - ref.cy;
        let distSdf: number;
        if (ref.useBox) {
          const rx = qx * headTx + qy * headTy;
          const ry = qx * lidX + qy * lidY;
          const dxB = Math.max(0, Math.abs(rx) - bx);
          const dyB = Math.max(0, Math.abs(ry) - by);
          distSdf = Math.hypot(dxB, dyB) - cr;
        } else {
          distSdf = Math.hypot(qx, qy) - size;
        }
        const spot = 1 - ramp((distSdf + softness * 0.5) * invSoft);
        if (spot <= 1e-5) continue;
        const m = spot * eyeMask;
        outRgb[0] += ref.r * m;
        outRgb[1] += ref.g * m;
        outRgb[2] += ref.b * m;
      }
    }
  };
}

export function createRelightEngine(
  rgb: ImageData,
  normals: ImageData,
  depth: ImageData,
  confidence?: ImageData,
) {
  const { width, height } = rgb;
  const pixelCount = width * height;
  const depthBuf = new Float32Array(pixelCount);
  const rawNormals = new Float32Array(pixelCount * 3);
  const scaledNormals = new Float32Array(pixelCount * 3);

  for (let p = 0; p < pixelCount; p++) {
    const i = p * 4;
    depthBuf[p] = (depth.data[i] + depth.data[i + 1] + depth.data[i + 2]) / 765;
    const rx = (normals.data[i] / 255) * 2 - 1;
    const ry = -((normals.data[i + 1] / 255) * 2 - 1);
    const rz = (normals.data[i + 2] / 255) * 2 - 1;
    const len = Math.max(Math.hypot(rx, ry, rz), 1e-8);
    const nIdx = p * 3;
    rawNormals[nIdx] = rx / len;
    rawNormals[nIdx + 1] = ry / len;
    rawNormals[nIdx + 2] = rz / len;
  }
  const trust = confidence ? new Float32Array(pixelCount) : undefined;
  const gains = confidence ? new Float32Array(pixelCount * 3) : undefined;
  const specGains = confidence ? new Float32Array(pixelCount * 3) : undefined;
  if (confidence && trust) {
    for (let i = 0; i < pixelCount; i++)
      trust[i] = confidence.data[4 * i] / 255;
  } else refineFlyingEdges(rgb.data, rawNormals, depthBuf, width, height);

  const outputPixels = new Uint8ClampedArray(rgb.data);
  const image: ImageData =
    typeof ImageData !== "undefined"
      ? new ImageData(outputPixels, width, height)
      : ({ data: outputPixels, width, height } as ImageData);
  const xScale = 1 / Math.max(1, width - 1);
  const yScale = 1 / Math.max(1, height - 1);
  const maxDim = Math.max(width, height);
  const ax = width / maxDim;
  const ay = height / maxDim;
  let previousStrength: number | undefined;
  let shadowTmp: Float32Array | undefined;
  const shadowCache: Array<{ key: string; buf: Float32Array }> = [];

  const sampleDepth = (u: number, v: number) =>
    sampleDepthAt(depthBuf, width, height, u, v);

  function computeShadowMap(
    light: RelightLight,
    softness: number,
    slot: number,
  ): Float32Array {
    const isDir = light.type === "directional";
    const effSoftness =
      light.type === "area"
        ? Math.min(1, softness + clamp(light.areaSize ?? 0.55, 0.05, 2) * 0.22)
        : softness;
    const key = isDir
      ? `dir|${light.azimuth ?? 35}|${light.elevation ?? 40}|${effSoftness}`
      : `pos|${light.x}|${light.y}|${light.z}|${effSoftness}`;
    let entry = shadowCache[slot];
    if (entry && entry.key === key) return entry.buf;
    if (!entry) {
      entry = { key: "", buf: new Float32Array(pixelCount) };
      shadowCache[slot] = entry;
    }
    const out = entry.buf;
    const invWindow = 1 / 0.04;
    const invAx = 1 / ax;
    const invAy = 1 / ay;
    const [dLdx, dLdy, dLdz] = isDir
      ? directionalVector(light.azimuth ?? 35, light.elevation ?? 40)
      : [0, 0, 1];

    for (let y = 0; y < height; y++) {
      const v = y * yScale;
      const dy = isDir ? 0 : (light.y - v) * ay;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const p = rowOff + x;
        const u = x * xScale;
        const d0 = depthBuf[p];
        let dirU: number;
        let dirV: number;
        let dirZ: number;
        let maxDist: number;
        if (isDir) {
          dirU = dLdx * invAx;
          dirV = dLdy * invAy;
          dirZ = dLdz;
          maxDist = SHADOW_RANGE;
        } else {
          const dx = (light.x - u) * ax;
          const dz = light.z - d0;
          const dist = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), 1e-8);
          const invDist = 1 / dist;
          dirU = dx * invDist * invAx;
          dirV = dy * invDist * invAy;
          dirZ = dz * invDist;
          maxDist = Math.min(SHADOW_RANGE, dist);
        }

        let occ = 0;
        for (let step = 1; step <= SHADOW_STEPS; step++) {
          const tStep = (step / SHADOW_STEPS) * maxDist;
          const su = u + dirU * tStep;
          const sv = v + dirV * tStep;
          const rayZ = d0 + dirZ * tStep;
          if (trust && (su < 0 || sv < 0 || su > 1 || sv > 1)) break;
          const sceneZ = sampleDepthAt(depthBuf, width, height, su, sv);
          const surplus = sceneZ - rayZ - (SHADOW_BIAS + SHADOW_SLOPE * tStep);
          if (surplus > 0) {
            let stepOcc = Math.min(1, surplus * invWindow);
            if (trust) {
              stepOcc =
                stepOcc *
                stepOcc *
                (3 - 2 * stepOcc) *
                (0.18 + 0.82 * sampleDepthAt(trust, width, height, su, sv));
            }
            if (stepOcc > occ) {
              occ = stepOcc;
              if (occ >= 1) break;
            }
          }
        }
        out[p] = occ;
      }
    }

    const blurPx = effSoftness * SHADOW_MAX_BLUR_RATIO * maxDim;
    if (blurPx > 0.01 && width >= 2 && height >= 2) {
      if (!shadowTmp) shadowTmp = new Float32Array(pixelCount);
      const maxX = width - 1;
      const maxY = height - 1;
      for (let sIdx = 0; sIdx < SHADOW_STRIDES.length; sIdx++) {
        const stride = SHADOW_STRIDES[sIdx];
        const alpha = clamp((blurPx - (stride - 1)) / stride, 0, 1);
        if (alpha <= 0) break;

        for (let y = 0; y < height; y++) {
          const rowOff = y * width;
          for (let x = 0; x < width; x++) {
            const p = rowOff + x;
            const d0 = depthBuf[p];
            const pL = rowOff + (x > stride ? x - stride : 0);
            const pR = rowOff + (x + stride < maxX ? x + stride : maxX);
            const ddL = depthBuf[pL] - d0;
            const ddR = depthBuf[pR] - d0;
            const wL = alpha * Math.exp(-ddL * ddL * SHADOW_INV_DEPTH_SIGMA2);
            const wR = alpha * Math.exp(-ddR * ddR * SHADOW_INV_DEPTH_SIGMA2);
            shadowTmp[p] =
              (out[p] * 2 + out[pL] * wL + out[pR] * wR) / (2 + wL + wR);
          }
        }

        for (let y = 0; y < height; y++) {
          const rowOff = y * width;
          const upOff = (y > stride ? y - stride : 0) * width;
          const dnOff = (y + stride < maxY ? y + stride : maxY) * width;
          for (let x = 0; x < width; x++) {
            const p = rowOff + x;
            const d0 = depthBuf[p];
            const pU = upOff + x;
            const pD = dnOff + x;
            const ddU = depthBuf[pU] - d0;
            const ddD = depthBuf[pD] - d0;
            const wU = alpha * Math.exp(-ddU * ddU * SHADOW_INV_DEPTH_SIGMA2);
            const wD = alpha * Math.exp(-ddD * ddD * SHADOW_INV_DEPTH_SIGMA2);
            out[p] =
              (shadowTmp[p] * 2 + shadowTmp[pU] * wU + shadowTmp[pD] * wD) /
              (2 + wU + wD);
          }
        }
      }
    }

    entry.key = key;
    return out;
  }

  const render = (
    lights: readonly RelightLight[],
    options: RelightRenderOptions,
  ) => {
    const viewMode: RelightViewMode = options.viewMode ?? "final";
    if (!gains && viewMode === "original") {
      outputPixels.set(rgb.data);
      return image;
    }

    const s = Math.max(0, options.normalStrength);
    if (s !== previousStrength) {
      if (s <= 1) {
        const flatZ = 1 - s;
        for (let p = 0; p < pixelCount; p++) {
          const nIdx = p * 3;
          const x = rawNormals[nIdx] * s;
          const y = rawNormals[nIdx + 1] * s;
          const z = rawNormals[nIdx + 2] * s + flatZ;
          const len = Math.max(Math.hypot(x, y, z), 1e-8);
          scaledNormals[nIdx] = x / len;
          scaledNormals[nIdx + 1] = y / len;
          scaledNormals[nIdx + 2] = z / len;
        }
      } else {
        for (let p = 0; p < pixelCount; p++) {
          const nIdx = p * 3;
          const x = rawNormals[nIdx] * s;
          const y = rawNormals[nIdx + 1] * s;
          const z = rawNormals[nIdx + 2];
          const len = Math.max(Math.hypot(x, y, z), 1e-8);
          scaledNormals[nIdx] = x / len;
          scaledNormals[nIdx + 1] = y / len;
          scaledNormals[nIdx + 2] = z / len;
        }
      }
      previousStrength = s;
    }

    const ambient = Math.max(0, options.ambient);
    const depthEdge = clamp(options.depthEdge ?? 0, 0, 1);
    const shadowStrength = clamp(options.shadowStrength, 0, 1);
    const shadowSoftness = clamp(
      options.shadowSoftness ?? SHADOW_SOFTNESS,
      0,
      1,
    );
    const pointZWeight = 0.35 + depthEdge * 0.85;
    const pointZWeightSq = pointZWeight * pointZWeight;
    const eyes = sanitizeEyes(options.eyes);
    const catchlight = normalizeCatchlight(options.catchlight);
    const evalCatch = !gains
      ? prepareCatchlightEval(lights, eyes, catchlight, ax, ay, sampleDepth)
      : null;
    const catchTmp: [number, number, number] = [0, 0, 0];

    const lamps = lights
      .filter(({ intensity }) => intensity > 0)
      .map((light, index) => {
        const [lr, lg, lb] = parseHexRgb(light.color);
        const radius = Math.max(0.05, light.radius);
        const specular = clamp(light.specular ?? 0, 0, 2);
        const roughness = clamp(light.roughness ?? 0.45, 0.05, 1);
        const baseExp = Math.pow(2, 8.5 - roughness * 7.5);
        const roughScale = 0.28 + 0.72 * (1 - roughness);
        const shadowMap =
          shadowStrength > 0
            ? computeShadowMap(light, shadowSoftness, index)
            : null;
        if (light.type === "directional") {
          const [ldx, ldy, ldz] = directionalVector(
            light.azimuth ?? 35,
            light.elevation ?? 40,
          );
          const hz = ldz + 1;
          const hlen = Math.max(Math.hypot(ldx, ldy, hz), 1e-8);
          return {
            kind: "directional" as const,
            skyMix: clamp(light.skyMix ?? 0, 0, 1),
            ldx,
            ldy,
            ldz,
            hx: ldx / hlen,
            hy: ldy / hlen,
            hz: hz / hlen,
            red: lr * light.intensity,
            green: lg * light.intensity,
            blue: lb * light.intensity,
            specular,
            specExp: baseExp,
            roughScale,
            shadowMap,
          };
        }
        if (light.type === "area") {
          const areaSize = clamp(light.areaSize ?? 0.55, 0.05, 2);
          const effR = radius + areaSize * 0.35;
          const specExp = baseExp * (0.65 - 0.42 * Math.min(1, areaSize * 0.35));
          return {
            kind: "area" as const,
            x: light.x,
            y: light.y,
            z: light.z,
            softPadSq: (areaSize * 0.45) * (areaSize * 0.45),
            wrap: clamp(areaSize * 0.24, 0.14, 0.45),
            invR2: 1 / (effR * effR),
            red: lr * light.intensity,
            green: lg * light.intensity,
            blue: lb * light.intensity,
            specular,
            specExp,
            roughScale,
            shadowMap,
          };
        }
        if (light.type === "spot") {
          const tz = sampleDepth(light.targetX, light.targetY);
          const adx = (light.targetX - light.x) * ax;
          const ady = (light.targetY - light.y) * ay;
          const adz = tz - light.z;
          const alen = Math.hypot(adx, ady, adz);
          const aimX = alen >= 1e-4 ? adx / alen : 0;
          const aimY = alen >= 1e-4 ? ady / alen : 0;
          const aimZ = alen >= 1e-4 ? adz / alen : -1;
          const angle = clamp(light.spotAngle, 4, 150);
          const outerCos = Math.cos((angle * Math.PI) / 360);
          const blend = clamp(light.spotBlend, 0, 1);
          const innerCos = outerCos + Math.max(blend, 0.002) * (1 - outerCos);
          return {
            kind: "spot" as const,
            x: light.x,
            y: light.y,
            z: light.z,
            targetZ: tz,
            blend,
            red: lr * light.intensity,
            green: lg * light.intensity,
            blue: lb * light.intensity,
            invR2: 1 / (radius * radius),
            aimX,
            aimY,
            aimZ,
            outerCos,
            invSpotSpan: 1 / (innerCos - outerCos),
            specular,
            specExp: baseExp,
            roughScale,
            shadowMap,
          };
        }
        return {
          kind: "point" as const,
          x: light.x,
          y: light.y,
          z: light.z,
          red: lr * light.intensity,
          green: lg * light.intensity,
          blue: lb * light.intensity,
          invR2: 1 / (radius * radius),
          specular,
          specExp: baseExp,
          roughScale,
          shadowMap,
        };
      });

    for (let y = 0; y < height; y++) {
      const v = y * yScale;
      const rowOffset = y * width;
      for (let x = 0; x < width; x++) {
        const p = rowOffset + x;
        const i = p * 4;
        const nIdx = p * 3;
        const nx = scaledNormals[nIdx];
        const ny = scaledNormals[nIdx + 1];
        const nz = scaledNormals[nIdx + 2];
        const u = x * xScale;
        const d0 = depthBuf[p];

        let red = ambient;
        let green = ambient;
        let blue = ambient;
        let specR = 0;
        let specG = 0;
        let specB = 0;

        for (let k = 0; k < lamps.length; k++) {
          const lamp = lamps[k];
          let diffuse = 0;
          let spec = 0;

          if (lamp.kind === "directional") {
            const dot = nx * lamp.ldx + ny * lamp.ldy + nz * lamp.ldz;
            // Cosine integral of a first-order sky, L(w) = (1 + w·sun)/2.
            // Its diffuse light reaches the back side and is not a hard shadow.
            const sky = lamp.skyMix * (0.5 + dot / 3);
            red += sky * lamp.red;
            green += sky * lamp.green;
            blue += sky * lamp.blue;
            if (dot <= 0) continue;
            diffuse = dot * (1 - lamp.skyMix);
            if (lamp.specular > 0) {
              const ndoth = nx * lamp.hx + ny * lamp.hy + nz * lamp.hz;
              if (ndoth > 1e-5) {
                spec =
                  Math.pow(ndoth, lamp.specExp) *
                  ramp(dot / 0.12) *
                  lamp.roughScale *
                  lamp.specular * (1 - lamp.skyMix);
              }
            }
          } else {
            const dx = (lamp.x - u) * ax;
            const dy = (lamp.y - v) * ay;
            const dz = lamp.z - d0;
            const zWSq = lamp.kind === "spot" ? 0.1225 : pointZWeightSq;
            const dFallSq = dx * dx + dy * dy + dz * dz * zWSq;
            const f = 1 - dFallSq * lamp.invR2;
            if (f <= 0) continue;
            const distAtt = f * f;

            const distSq =
              dx * dx +
              dy * dy +
              dz * dz +
              (lamp.kind === "area" ? lamp.softPadSq : 0);
            const dist = Math.max(Math.sqrt(distSq), 1e-8);
            const invDist = 1 / dist;
            const lx = dx * invDist;
            const ly = dy * invDist;
            const lz = dz * invDist;

            let att = distAtt;
            if (lamp.kind === "spot") {
              const cosTheta = -lx * lamp.aimX - ly * lamp.aimY - lz * lamp.aimZ;
              if (cosTheta <= lamp.outerCos) continue;
              let spotAtt: number;
              if (depthEdge > 0) {
                const dzFocus = Math.abs(d0 - lamp.targetZ);
                const effBlend = clamp(
                  lamp.blend + depthEdge * dzFocus * 1.4,
                  0.002,
                  1,
                );
                const innerCos = lamp.outerCos + effBlend * (1 - lamp.outerCos);
                const tSpot =
                  (cosTheta - lamp.outerCos) / (innerCos - lamp.outerCos);
                spotAtt = tSpot >= 1 ? 1 : tSpot * tSpot * (3 - 2 * tSpot);
                const ratio = dzFocus / 0.28;
                spotAtt *=
                  1 - depthEdge * 0.72 * (1 - Math.exp(-(ratio * ratio)));
              } else {
                const tSpot = (cosTheta - lamp.outerCos) * lamp.invSpotSpan;
                spotAtt = tSpot >= 1 ? 1 : tSpot * tSpot * (3 - 2 * tSpot);
              }
              att = distAtt * spotAtt;
            }

            const dot = nx * lx + ny * ly + nz * lz;
            const wrap =
              lamp.kind === "area"
                ? lamp.wrap
                : lamp.kind === "spot"
                  ? SPOT_WRAP
                  : POINT_WRAP;
            const nd = (dot + wrap) / (1 + wrap);
            if (nd > 0) diffuse = nd * att;
            if (lamp.specular > 0 && dot > 0) {
              const hz = lz + 1;
              const hlen = Math.max(Math.hypot(lx, ly, hz), 1e-8);
              const ndoth = (nx * lx + ny * ly + nz * hz) / hlen;
              if (ndoth > 1e-5) {
                spec =
                  Math.pow(ndoth, lamp.specExp) *
                  ramp(dot / 0.12) *
                  lamp.roughScale *
                  lamp.specular *
                  att;
              }
            }
          }

          if (lamp.shadowMap) {
            const vis =
              1 -
              shadowStrength *
                lamp.shadowMap[p] *
                (trust ? 0.2 + 0.8 * trust[p] : 1);
            diffuse *= vis;
            spec *= vis;
          }

          red += diffuse * lamp.red;
          green += diffuse * lamp.green;
          blue += diffuse * lamp.blue;
          if (spec > 0) {
            specR += spec * lamp.red;
            specG += spec * lamp.green;
            specB += spec * lamp.blue;
          }
        }

        if (gains && specGains) {
          gains[nIdx] = red;
          gains[nIdx + 1] = green;
          gains[nIdx + 2] = blue;
          specGains[nIdx] = specR;
          specGains[nIdx + 1] = specG;
          specGains[nIdx + 2] = specB;
          continue;
        }

        const br = rgb.data[i] / 255;
        const bg = rgb.data[i + 1] / 255;
        const bb = rgb.data[i + 2] / 255;
        const guard =
          specR > 0 || specG > 0 || specB > 0 ? lumaSpecGuard(br, bg, bb) : 0;
        let cR = 0;
        let cG = 0;
        let cB = 0;
        if (evalCatch) {
          evalCatch(u, v, catchTmp);
          cR = catchTmp[0];
          cG = catchTmp[1];
          cB = catchTmp[2];
        }

        const sR = clamp(red, 0, 1);
        const sG = clamp(green, 0, 1);
        const sB = clamp(blue, 0, 1);
        const bdR = br * sR;
        const bdG = bg * sG;
        const bdB = bb * sB;
        const addR = br * Math.max(0, red - 1) + specR * guard + cR;
        const addG = bg * Math.max(0, green - 1) + specG * guard + cG;
        const addB = bb * Math.max(0, blue - 1) + specB * guard + cB;
        const outR = clamp(bdR + addR, 0, 1);
        const outG = clamp(bdG + addG, 0, 1);
        const outB = clamp(bdB + addB, 0, 1);

        if (viewMode === "shadow") {
          image.data[i] = Math.round(sR * 255);
          image.data[i + 1] = Math.round(sG * 255);
          image.data[i + 2] = Math.round(sB * 255);
        } else if (viewMode === "light") {
          image.data[i] = Math.round(exactScreenChannel(bdR, outR, addR) * 255);
          image.data[i + 1] = Math.round(exactScreenChannel(bdG, outG, addG) * 255);
          image.data[i + 2] = Math.round(exactScreenChannel(bdB, outB, addB) * 255);
        } else {
          image.data[i] = Math.round(outR * 255);
          image.data[i + 1] = Math.round(outG * 255);
          image.data[i + 2] = Math.round(outB * 255);
        }
        image.data[i + 3] = rgb.data[i + 3];
      }
    }

    return image;
  };

  return { render, sampleDepth, gains, specGains, trust, rawNormals, depthBuf };
}

/* =========================== WebGL2 GPU Preview Engine =========================== */

const RELIGHT_VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const SHADOW_MARCH_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uGeo;
uniform int uLightType;
uniform vec4 uLightPos;
uniform vec3 uLightDir;
uniform vec2 uAspect;
uniform float uHasConf;
out vec4 outColor;

float ramp(float x) {
  float a = clamp(x, 0.0, 1.0);
  return a * a * (3.0 - 2.0 * a);
}

void main() {
  vec2 uv = vUv;
  float d0 = texture(uGeo, uv).r;
  vec2 invA = 1.0 / max(uAspect, vec2(1e-5));
  vec2 dirUV;
  float dirZ;
  float maxDist;
  if (uLightType == 2) {
    dirUV = uLightDir.xy * invA;
    dirZ = uLightDir.z;
    maxDist = ${SHADOW_RANGE.toFixed(4)};
  } else {
    vec2 dxy = (uLightPos.xy - uv) * uAspect;
    float dz = uLightPos.z - d0;
    float dist = max(sqrt(dot(dxy, dxy) + dz * dz), 1e-6);
    dirUV = (dxy / dist) * invA;
    dirZ = dz / dist;
    maxDist = min(${SHADOW_RANGE.toFixed(4)}, dist);
  }
  float occ = 0.0;
  for (int i = 1; i <= ${SHADOW_STEPS}; i++) {
    float t = (float(i) / ${SHADOW_STEPS.toFixed(1)}) * maxDist;
    vec2 suv = uv + dirUV * t;
    float rayZ = d0 + dirZ * t;
    if (uHasConf > 0.5 && (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0)) break;
    vec2 hit = texture(uGeo, clamp(suv, 0.0, 1.0)).rg;
    float surplus = hit.r - rayZ - (${SHADOW_BIAS.toFixed(4)} + ${SHADOW_SLOPE.toFixed(4)} * t);
    if (surplus > 0.0) {
      float s = clamp(surplus * 25.0, 0.0, 1.0);
      if (uHasConf > 0.5) {
        s = ramp(s) * (0.18 + 0.82 * hit.g);
      }
      occ = max(occ, s);
      if (occ >= 1.0) break;
    }
  }
  outColor = vec4(occ, 0.0, 0.0, 1.0);
}`;

const SHADOW_BLUR_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uShadow;
uniform sampler2D uGeo;
uniform vec2 uStep;
uniform float uAlpha;
out vec4 outColor;

void main() {
  float d0 = texture(uGeo, vUv).r;
  float c = texture(uShadow, vUv).r;
  vec2 uvL = clamp(vUv - uStep, 0.0, 1.0);
  vec2 uvR = clamp(vUv + uStep, 0.0, 1.0);
  float dL = texture(uGeo, uvL).r - d0;
  float dR = texture(uGeo, uvR).r - d0;
  float wL = uAlpha * exp(-dL * dL * ${SHADOW_INV_DEPTH_SIGMA2.toFixed(4)});
  float wR = uAlpha * exp(-dR * dR * ${SHADOW_INV_DEPTH_SIGMA2.toFixed(4)});
  float v = (c * 2.0 + texture(uShadow, uvL).r * wL + texture(uShadow, uvR).r * wR) / (2.0 + wL + wR);
  outColor = vec4(v, 0.0, 0.0, 1.0);
}`;

// Geometry lives on a lower-resolution grid. Fade protection out gradually
// with distance from a depth break, independent of the photograph's texture.
export function relightContour(depth: Float32Array, normals: Float32Array, w: number, h: number, radius: number) {
  const edge = new Float32Array(depth.length);
  const reach = 3 * radius + 1;
  const near = new Float32Array(depth.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const d = depth[p];
      let risk = 0;
      for (let k = 1; k <= reach; k++) {
        const falloff = ramp(1 - (k - 1) / reach);
        if (risk >= falloff) break;
        const jump = d - Math.min(
          depth[p - Math.min(k, x)],
          depth[p + Math.min(k, w - 1 - x)],
          depth[p - Math.min(k, y) * w],
          depth[p + Math.min(k, h - 1 - y) * w],
        );
        risk = Math.max(risk, falloff * ramp((jump - 0.045) / 0.16));
      }
      near[p] = risk;
      edge[p] = risk * ramp((1 - normals[3 * p + 2]) / 0.22);
    }
  }
  // MoGe's depth step and the last bright RGB pixel can be one texel
  // apart. Expand and feather the protection map alone to cover that gap.
  const tmp = new Float32Array(edge.length);
  for (const dilate of [true, false]) {
    for (const vertical of [false, true]) {
      const src = vertical ? tmp : edge;
      const dst = vertical ? edge : tmp;
      const stride = vertical ? w : 1;
      const size = vertical ? h : w;
      for (let p = 0; p < edge.length; p++) {
        const i = vertical ? Math.floor(p / w) : p % w;
        const a = src[i > 0 ? p - stride : p];
        const b = src[p];
        const c = src[i < size - 1 ? p + stride : p];
        dst[p] = dilate ? Math.max(a, b, c) : (a + 2 * b + c) / 4;
      }
    }
  }
  for (let p = 0; p < edge.length; p++) edge[p] = Math.min(edge[p], near[p]);
  return edge;
}

// An already sunlit rim has little headroom. Start the shoulder earlier
// there, without changing an unlit pixel or a neutral exposure.
export function relightHighlights(rgb: ImageData, edge: Float32Array) {
  const out = new Float32Array(edge.length);
  for (let p = 0; p < edge.length; p++) {
    if (!edge[p]) continue;
    const i = p * 4;
    const y = 0.2126 * rgb.data[i] + 0.7152 * rgb.data[i + 1] + 0.0722 * rgb.data[i + 2];
    out[p] = edge[p] * ramp((y / 255 - 0.3) / 0.65);
  }
  return out;
}

// Shared by CPU preview and Photoshop's full-resolution layer renderer.
// Carry the horizontal weight through pass two so a row with few reliable
// samples cannot dominate. Only filter illumination, never the RGB texture.
export function createRelightFilter(
  w: number, h: number, radius: number, depth: Float32Array,
  trust: Float32Array, edge: Float32Array, highlights: Float32Array,
) {
  const tmp = new Float32Array(w * h * 4);
  const weights = Float32Array.from(trust, t => 0.015 + t * t);
  return (field: Float32Array, specular: boolean, ambient: number) => {
    for (const vertical of [false, true]) {
      const stride = vertical ? w : 1;
      const count = vertical ? h : w;
      const source = vertical ? tmp : field;
      const channels = vertical ? 4 : 3;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = vertical ? y : x;
          let r = 0, g = 0, b = 0, total = 0;
          for (let k = -radius; k <= radius; k++) {
            const q = p + (clamp(i + k, 0, count - 1) - i) * stride;
            const dz = (depth[p] - depth[q]) / 0.065;
            const gate = 1 / (1 + dz * dz * dz * dz);
            const weight = vertical ? gate : gate * weights[q];
            r += source[channels * q] * weight;
            g += source[channels * q + 1] * weight;
            b += source[channels * q + 2] * weight;
            total += vertical ? weight * tmp[4 * q + 3] : weight;
          }
          if (!vertical) {
            tmp[4 * p] = r;
            tmp[4 * p + 1] = g;
            tmp[4 * p + 2] = b;
            tmp[4 * p + 3] = total;
            continue;
          }
          const mix = (1 - trust[p]) * 0.98;
          for (let c = 0; c < 3; c++) {
            const idx = 3 * p + c;
            const avg = (c === 0 ? r : c === 1 ? g : b) / total;
            const v = field[idx] + (avg - field[idx]) * mix;
            const knee = Math.max(1, ambient) - 0.44 * clamp(1 - ambient, 0, 1) * highlights[p];
            const extra = Math.max(0, v - knee);
            field[idx] = specular
              ? v * (0.35 + 0.65 * trust[p]) * (1 - 0.95 * edge[p])
              : Math.min(v, knee) + extra / (1 + (4 * edge[p] + 5 * highlights[p]) * extra);
          }
        }
      }
    }
  };
}

const DEPTH_FILTER_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSource;
uniform sampler2D uRaw;
uniform sampler2D uGeo;
uniform vec2 uAxis;
uniform int uRadius;
uniform float uAmbient;
uniform int uStage; // 1 horizontal, 2 diffuse vertical, 3 specular vertical
out vec4 outColor;

void main() {
  vec4 center = texture(uGeo, vUv);
  vec4 sum = vec4(0.0);
  for (int j = -24; j <= 24; j++) {
    if (abs(j) > uRadius) continue;
    vec2 uv = clamp(vUv + uAxis * float(j), 0.0, 1.0);
    vec2 geo = texture(uGeo, uv).rg;
    float dz = (geo.r - center.r) / 0.065;
    float gate = 1.0 / (1.0 + dz * dz * dz * dz);
    vec4 s = texture(uSource, uv);
    if (uStage == 1) s = vec4(s.rgb, 1.0) * (0.015 + geo.g * geo.g);
    sum += s * gate;
  }
  if (uStage == 1) {
    outColor = sum;
    return;
  }
  vec3 raw = texture(uRaw, vUv).rgb;
  vec3 v = mix(raw, sum.rgb / max(sum.a, 1e-6), (1.0 - center.g) * 0.98);
  float knee = max(1.0, uAmbient) - 0.44 * clamp(1.0 - uAmbient, 0.0, 1.0) * center.a;
  vec3 extra = max(v - knee, vec3(0.0));
  vec3 result = uStage == 3
    ? v * (0.35 + 0.65 * center.g) * (1.0 - 0.95 * center.b)
    : min(v, vec3(knee)) + extra / (1.0 + (4.0 * center.b + 5.0 * center.a) * extra);
  outColor = vec4(result, 1.0);
}`;

const LIGHTING_MRT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uNormals;
uniform sampler2D uGeo;
uniform sampler2D uShadow0;
uniform sampler2D uShadow1;
uniform sampler2D uShadow2;
uniform sampler2D uShadow3;
uniform sampler2D uShadow4;
uniform sampler2D uShadow5;

uniform int uLightCount;
uniform int uLightType[${MAX_GPU_LIGHTS}];
uniform vec4 uLightPos[${MAX_GPU_LIGHTS}];    // x, y, z, radius
uniform vec4 uLightAim[${MAX_GPU_LIGHTS}];    // aimX, aimY, aimZ, targetZ
uniform vec4 uLightParam[${MAX_GPU_LIGHTS}];  // outerCos or skyMix, spotBlend, areaSize, specular
uniform vec4 uLightColor[${MAX_GPU_LIGHTS}];  // r*I, g*I, b*I, roughness
uniform vec4 uLightDir[${MAX_GPU_LIGHTS}];    // ldx, ldy, ldz, hasShadow

uniform float uAmbient;
uniform float uNormalStrength;
uniform float uDepthEdge;
uniform float uShadowStrength;
uniform float uHasConf;
uniform vec2 uAspect;

layout(location = 0) out vec4 outDiffuse;
layout(location = 1) out vec4 outSpecular;

float ramp(float x) {
  float a = clamp(x, 0.0, 1.0);
  return a * a * (3.0 - 2.0 * a);
}

float sampleShadow(int idx, vec2 uv) {
  if (idx == 0) return texture(uShadow0, uv).r;
  if (idx == 1) return texture(uShadow1, uv).r;
  if (idx == 2) return texture(uShadow2, uv).r;
  if (idx == 3) return texture(uShadow3, uv).r;
  if (idx == 4) return texture(uShadow4, uv).r;
  return texture(uShadow5, uv).r;
}

void main() {
  vec2 uv = vUv;
  vec3 rawN = texture(uNormals, uv).rgb;
  float ns = max(0.0, uNormalStrength);
  vec3 scaledN = ns <= 1.0
    ? vec3(rawN.xy * ns, rawN.z * ns + (1.0 - ns))
    : vec3(rawN.xy * ns, rawN.z);
  vec3 N = scaledN / max(length(scaledN), 1e-6);

  vec2 geo = texture(uGeo, uv).rg;
  float d0 = geo.r;
  float trust = geo.g;

  vec3 gain = vec3(uAmbient);
  vec3 specAcc = vec3(0.0);
  float pointZW = 0.35 + uDepthEdge * 0.85;
  float pointZWSq = pointZW * pointZW;

  for (int k = 0; k < ${MAX_GPU_LIGHTS}; k++) {
    if (k >= uLightCount) break;
    int lt = uLightType[k];
    vec4 lp = uLightPos[k];
    vec4 la = uLightAim[k];
    vec4 param = uLightParam[k];
    vec4 lc = uLightColor[k];
    vec4 ld = uLightDir[k];

    float specStrength = param.w;
    float roughness = lc.w;
    float baseExp = exp2(8.5 - roughness * 7.5);
    float roughScale = 0.28 + 0.72 * (1.0 - roughness);

    float diffuse = 0.0;
    float spec = 0.0;

    if (lt == 2) {
      vec3 L = ld.xyz;
      float dotNL = dot(N, L);
      float skyMix = param.x;
      gain += lc.rgb * (skyMix * (0.5 + dotNL / 3.0));
      if (dotNL > 0.0) {
        diffuse = dotNL * (1.0 - skyMix);
        specStrength *= 1.0 - skyMix;
        if (specStrength > 0.0) {
          vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
          float ndoth = dot(N, H);
          if (ndoth > 1e-5) {
            spec = pow(ndoth, baseExp) * ramp(dotNL / 0.12) * roughScale * specStrength;
          }
        }
      }
    } else {
      vec2 dxy = (lp.xy - uv) * uAspect;
      float dz = lp.z - d0;
      float areaSize = param.z;
      float effR = lt == 1 ? (lp.w + areaSize * 0.35) : lp.w;
      float zWSq = lt == 3 ? 0.1225 : pointZWSq;
      float dFallSq = dot(dxy, dxy) + dz * dz * zWSq;
      float f = 1.0 - dFallSq / max(effR * effR, 1e-4);
      if (f > 0.0) {
        float distAtt = f * f;
        float padSq = lt == 1 ? (areaSize * 0.45) * (areaSize * 0.45) : 0.0;
        float dist = max(sqrt(dot(dxy, dxy) + dz * dz + padSq), 1e-6);
        vec3 L = vec3(dxy, dz) / dist;
        float att = distAtt;
        bool inside = true;
        if (lt == 3) {
          float cosTheta = dot(-L, la.xyz);
          float outerCos = param.x;
          if (cosTheta <= outerCos) {
            inside = false;
          } else {
            float spotAtt;
            if (uDepthEdge > 0.0) {
              float dzFocus = abs(d0 - la.w);
              float effBlend = clamp(param.y + uDepthEdge * dzFocus * 1.4, 0.002, 1.0);
              float innerCos = outerCos + effBlend * (1.0 - outerCos);
              float tSpot = clamp((cosTheta - outerCos) / max(innerCos - outerCos, 1e-5), 0.0, 1.0);
              spotAtt = tSpot * tSpot * (3.0 - 2.0 * tSpot);
              float ratio = dzFocus / 0.28;
              spotAtt *= 1.0 - uDepthEdge * 0.72 * (1.0 - exp(-ratio * ratio));
            } else {
              float innerCos = outerCos + max(param.y, 0.002) * (1.0 - outerCos);
              float tSpot = clamp((cosTheta - outerCos) / max(innerCos - outerCos, 1e-5), 0.0, 1.0);
              spotAtt = tSpot * tSpot * (3.0 - 2.0 * tSpot);
            }
            att = distAtt * spotAtt;
          }
        }
        if (inside) {
          float dotNL = dot(N, L);
          float wrap = lt == 1 ? clamp(areaSize * 0.24, 0.14, 0.45) : (lt == 3 ? ${SPOT_WRAP.toFixed(2)} : ${POINT_WRAP.toFixed(2)});
          float nd = (dotNL + wrap) / (1.0 + wrap);
          if (nd > 0.0) diffuse = nd * att;
          if (specStrength > 0.0 && dotNL > 0.0) {
            vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
            float ndoth = dot(N, H);
            if (ndoth > 1e-5) {
              float specExp = lt == 1
                ? baseExp * (0.65 - 0.42 * min(1.0, areaSize * 0.35))
                : baseExp;
              spec = pow(ndoth, specExp) * ramp(dotNL / 0.12) * roughScale * specStrength * att;
            }
          }
        }
      }
    }

    if (ld.w > 0.5 && uShadowStrength > 0.0) {
      float occ = sampleShadow(k, uv);
      float vis = 1.0 - uShadowStrength * occ * mix(1.0, 0.2 + 0.8 * trust, uHasConf);
      diffuse *= vis;
      spec *= vis;
    }

    gain += lc.rgb * diffuse;
    specAcc += lc.rgb * spec;
  }

  outDiffuse = vec4(gain, 1.0);
  outSpecular = vec4(specAcc, 1.0);
}`;

const FINAL_COMPOSITE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uRgb;
uniform vec4 uCrop,uTile;
uniform sampler2D uDiffuse;
uniform sampler2D uSpec;
uniform float uHasConf;
uniform int uViewMode;
uniform vec2 uAspect;

uniform int uEyeCount;
uniform vec4 uEyes[2];       // x, y, radius, eyeZ
uniform vec4 uHeadBasis;     // tx, ty, lidX, lidY
uniform vec4 uCatchParams;   // shape(0=off,1=auto,2=round,3=box), brightness, size, softness

uniform int uLightCount;
uniform int uLightType[${MAX_GPU_LIGHTS}];
uniform vec4 uLightPos[${MAX_GPU_LIGHTS}];
uniform vec4 uLightDir[${MAX_GPU_LIGHTS}];
uniform vec4 uLightRawColor[${MAX_GPU_LIGHTS}]; // r, g, b, intensity

out vec4 outColor;

float ramp(float x) {
  float a = clamp(x, 0.0, 1.0);
  return a * a * (3.0 - 2.0 * a);
}

vec3 evalCatchlights(vec2 p) {
  if (uEyeCount <= 0 || uCatchParams.x < 0.5 || uCatchParams.y <= 0.0 || uLightCount <= 0) {
    return vec3(0.0);
  }
  vec3 total = vec3(0.0);
  float size = uCatchParams.z;
  float soft = uCatchParams.w;
  float cr = size * 0.22;
  vec2 bHalf = max(vec2(1e-4), vec2(size - cr, size * 0.78 - cr));
  float invSoft = 1.0 / max(soft * 1.5, 1e-4);

  for (int e = 0; e < 2; e++) {
    if (e >= uEyeCount) break;
    vec4 eye = uEyes[e];
    vec2 ep = ((p - eye.xy) * uAspect) / max(eye.z, 1e-4);
    float pr = length(ep);
    if (pr > 1.05) continue;
    float irisMask = 1.0 - ramp((pr - 0.86) / 0.14);
    float lidDot = dot(ep, uHeadBasis.zw);
    float lidMask = ramp((lidDot + 0.78) / 0.26);
    float eyeMask = irisMask * lidMask;
    if (eyeMask <= 1e-5) continue;

    for (int k = 0; k < ${MAX_GPU_LIGHTS}; k++) {
      if (k >= uLightCount) break;
      int lt = uLightType[k];
      vec3 L;
      if (lt == 2) {
        L = uLightDir[k].xyz;
      } else {
        vec3 v = vec3((uLightPos[k].xy - eye.xy) * uAspect, uLightPos[k].z - eye.w);
        L = v / max(length(v), 1e-6);
      }
      vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
      vec2 q = ep - H.xy * 0.58;
      bool useBox = (uCatchParams.x > 2.5) || (uCatchParams.x < 1.5 && lt == 1);
      float distSdf;
      if (useBox) {
        vec2 r = vec2(dot(q, uHeadBasis.xy), dot(q, uHeadBasis.zw));
        vec2 dBox = max(abs(r) - bHalf, vec2(0.0));
        distSdf = length(dBox) - cr;
      } else {
        distSdf = length(q) - size;
      }
      float spot = 1.0 - ramp((distSdf + soft * 0.5) * invSoft);
      if (spot <= 1e-5) continue;
      float amp = clamp(uLightRawColor[k].w, 0.2, 2.5) * 0.65 * uCatchParams.y;
      total += uLightRawColor[k].rgb * (spot * eyeMask * amp);
    }
  }
  return total;
}

void main() {
  vec2 p = uCrop.xy + vec2(vUv.x, 1.0 - vUv.y)*uCrop.zw;
  vec4 src = texture(uRgb, (p-uTile.xy)/uTile.zw);
  vec3 base = src.rgb;
  if (uViewMode == 3) {
    outColor = vec4(base, 1.0);
    return;
  }

  vec3 gain = texture(uDiffuse, p).rgb;
  vec3 spec = texture(uSpec, p).rgb;
  float luma = dot(base, vec3(0.2126, 0.7152, 0.0722));
  float lumaGuard = mix(0.22, 1.0, smoothstep(0.0, 0.38, luma));
  vec3 catchRgb = evalCatchlights(p);

  vec3 shadowMap = clamp(gain, 0.0, 1.0);
  vec3 baseDark = base * shadowMap;
  vec3 delta = base * max(gain - 1.0, vec3(0.0)) + spec * lumaGuard + catchRgb;

  vec3 lightMap;
  vec3 comp;
  if (uHasConf > 0.5) {
    vec3 room = max(vec3(0.08), 1.0 - baseDark);
    vec3 posDelta = max(delta, vec3(0.0));
    lightMap = clamp(posDelta / (room + posDelta), 0.0, 1.0) * step(vec3(1e-7), delta);
    comp = clamp(baseDark + (1.0 - baseDark) * lightMap, 0.0, 1.0);
  } else {
    comp = clamp(baseDark + delta, 0.0, 1.0);
    vec3 room = max(vec3(1e-4), 1.0 - baseDark);
    vec3 exact = clamp((comp - baseDark) / room, 0.0, 1.0);
    vec3 fallback = clamp(max(delta, vec3(0.0)) / (max(delta, vec3(0.0)) + 0.08), 0.0, 1.0);
    vec3 blend = smoothstep(vec3(0.0), vec3(0.02), 1.0 - baseDark);
    lightMap = mix(fallback, exact, blend) * step(vec3(1e-7), delta);
  }

  vec3 col = comp;
  if (uViewMode == 1) col = lightMap;
  else if (uViewMode == 2) col = shadowMap;
  outColor = vec4(col, 1.0);
}`;

interface RelightGpuInput {
  fullRgb: ImageData|HTMLImageElement;
  splatWidth: number;
  splatHeight: number;
  rawNormals: Float32Array;
  depthBuf: Float32Array;
  trust?: Float32Array;
  contour?: Float32Array;
  highlights?: Float32Array;
  softRadius: number;
}

export class RelightWebGLRenderer {
  readonly gl: WebGL2RenderingContext;
  readonly width: number;
  readonly height: number;
  private readonly sw: number;
  private readonly sh: number;
  private readonly hasConf: boolean;
  private readonly softRadius: number;
  private readonly depthBuf: Float32Array;
  private readonly vao: WebGLVertexArrayObject;
  private readonly fbo: WebGLFramebuffer;
  private readonly programs: Record<string, WebGLProgram> = {};
  private readonly locations = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private readonly textures: WebGLTexture[] = [];

  private readonly tiles:PhotoTile[];
  private lightingKey="";
  private readonly uNormals: WebGLTexture;
  private readonly uGeo: WebGLTexture;
  private readonly diffuseRaw: WebGLTexture;
  private readonly specRaw: WebGLTexture;
  private readonly boxTmp: WebGLTexture;
  private readonly diffuseOut: WebGLTexture;
  private readonly specOut: WebGLTexture;
  private readonly shadowTmpA: WebGLTexture;
  private readonly shadowTmpB: WebGLTexture;
  private readonly shadowMaps: WebGLTexture[] = [];
  private readonly shadowKeys: string[] = Array(MAX_GPU_LIGHTS).fill("");

  constructor(canvas: HTMLCanvasElement, input: RelightGpuInput) {
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("WebGL2 unavailable");
    const hasFloatFbo = Boolean(
      gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float"),
    );
    if (!hasFloatFbo) throw new Error("WebGL2 float framebuffer unavailable");
    gl.getExtension("OES_texture_float_linear");
    gl.getExtension("OES_texture_half_float_linear");

    this.gl = gl;
    this.width = "naturalWidth" in input.fullRgb?input.fullRgb.naturalWidth:input.fullRgb.width;
    this.height = "naturalHeight" in input.fullRgb?input.fullRgb.naturalHeight:input.fullRgb.height;
    this.sw = input.splatWidth;
    this.sh = input.splatHeight;
    this.hasConf = Boolean(input.trust);
    this.softRadius = clamp(input.softRadius, 1, 24);
    this.depthBuf = input.depthBuf;

    this.vao = gl.createVertexArray()!;
    this.fbo = gl.createFramebuffer()!;
    gl.bindVertexArray(this.vao);

    this.programs.shadowMarch = this.compile(RELIGHT_VERT, SHADOW_MARCH_FRAG);
    this.programs.shadowBlur = this.compile(RELIGHT_VERT, SHADOW_BLUR_FRAG);
    this.programs.box = this.compile(RELIGHT_VERT, DEPTH_FILTER_FRAG);
    this.programs.lighting = this.compile(RELIGHT_VERT, LIGHTING_MRT_FRAG);
    this.programs.final = this.compile(RELIGHT_VERT, FINAL_COMPOSITE_FRAG);

    this.tiles=uploadPhoto(gl,input.fullRgb);

    const nData = new Float32Array(this.sw * this.sh * 4);
    const gData = new Float32Array(this.sw * this.sh * 4);
    for (let p = 0; p < this.sw * this.sh; p++) {
      nData[p * 4] = input.rawNormals[p * 3];
      nData[p * 4 + 1] = input.rawNormals[p * 3 + 1];
      nData[p * 4 + 2] = input.rawNormals[p * 3 + 2];
      nData[p * 4 + 3] = 1;
      gData[p * 4] = input.depthBuf[p];
      gData[p * 4 + 1] = input.trust ? input.trust[p] : 1;
      gData[p * 4 + 2] = input.contour?.[p] ?? 0;
      gData[p * 4 + 3] = input.highlights?.[p] ?? 0;
    }
    this.uNormals = this.createRgba16f(this.sw, this.sh, nData);
    this.uGeo = this.createRgba16f(this.sw, this.sh, gData);
    this.diffuseRaw = this.createRgba16f(this.sw, this.sh, null);
    this.specRaw = this.createRgba16f(this.sw, this.sh, null);
    this.boxTmp = this.createRgba16f(this.sw, this.sh, null);
    this.diffuseOut = this.createRgba16f(this.sw, this.sh, null);
    this.specOut = this.createRgba16f(this.sw, this.sh, null);
    this.shadowTmpA = this.createRgba16f(this.sw, this.sh, null);
    this.shadowTmpB = this.createRgba16f(this.sw, this.sh, null);
    for (let i = 0; i < MAX_GPU_LIGHTS; i++) {
      this.shadowMaps.push(this.createRgba16f(this.sw, this.sh, null));
    }

    // Verify FBO completeness up front so we fall back cleanly if driver rejects RGBA16F
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      this.diffuseRaw,
      0,
    );
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.dispose();
      throw new Error("WebGL2 FBO incomplete");
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  }

  private compile(vsSrc: string, fsSrc: string): WebGLProgram {
    const g = this.gl;
    const make = (kind: number, src: string) => {
      const s = g.createShader(kind)!;
      g.shaderSource(s, src);
      g.compileShader(s);
      if (!g.getShaderParameter(s, g.COMPILE_STATUS)) {
        const msg = g.getShaderInfoLog(s) || "Shader compile error";
        g.deleteShader(s);
        throw new Error(msg);
      }
      return s;
    };
    const vs = make(g.VERTEX_SHADER, vsSrc);
    const fs = make(g.FRAGMENT_SHADER, fsSrc);
    const prog = g.createProgram()!;
    g.attachShader(prog, vs);
    g.attachShader(prog, fs);
    g.linkProgram(prog);
    g.deleteShader(vs);
    g.deleteShader(fs);
    if (!g.getProgramParameter(prog, g.LINK_STATUS)) {
      throw new Error(g.getProgramInfoLog(prog) || "Program link error");
    }
    return prog;
  }

  private createRgba16f(w: number, h: number, data: Float32Array | null): WebGLTexture {
    const g = this.gl;
    const tex = g.createTexture()!;
    this.textures.push(tex);
    g.bindTexture(g.TEXTURE_2D, tex);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA16F, w, h, 0, g.RGBA, g.FLOAT, data);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    return tex;
  }

  private loc(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    let map = this.locations.get(program);
    if (!map) {
      map = new Map();
      this.locations.set(program, map);
    }
    if (map.has(name)) return map.get(name)!;
    const location = this.gl.getUniformLocation(program, name);
    map.set(name, location);
    return location;
  }

  private bindTex(program: WebGLProgram, name: string, unit: number, tex: WebGLTexture) {
    const g = this.gl;
    const loc = this.loc(program, name);
    if (loc === null) return;
    g.activeTexture(g.TEXTURE0 + unit);
    g.bindTexture(g.TEXTURE_2D, tex);
    g.uniform1i(loc, unit);
  }

  private drawTo(target: WebGLTexture | null, w: number, h: number) {
    const g = this.gl;
    if (target) {
      g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
      g.framebufferTexture2D(g.FRAMEBUFFER, glColor0(g), g.TEXTURE_2D, target, 0);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT1, g.TEXTURE_2D, null, 0);
      g.drawBuffers([g.COLOR_ATTACHMENT0]);
    } else {
      g.bindFramebuffer(g.FRAMEBUFFER, null);
    }
    g.viewport(0, 0, w, h);
    g.bindVertexArray(this.vao);
    g.drawArrays(g.TRIANGLES, 0, 3);
  }

  private updateShadow(
    slot: number,
    light: RelightLight,
    softness: number,
    ax: number,
    ay: number,
  ) {
    const isDir = light.type === "directional";
    const effSoft =
      light.type === "area"
        ? Math.min(1, softness + clamp(light.areaSize ?? 0.55, 0.05, 2) * 0.22)
        : softness;
    const key = isDir
      ? `dir|${light.azimuth ?? 35}|${light.elevation ?? 40}|${effSoft}`
      : `pos|${light.x}|${light.y}|${light.z}|${effSoft}`;
    if (this.shadowKeys[slot] === key) return;

    const g = this.gl;
    const maxDim = Math.max(this.sw, this.sh);
    const blurPx = effSoft * SHADOW_MAX_BLUR_RATIO * maxDim;
    const needBlur = blurPx > 0.01 && this.sw >= 2 && this.sh >= 2;

    const marchProg = this.programs.shadowMarch;
    g.useProgram(marchProg);
    this.bindTex(marchProg, "uGeo", 0, this.uGeo);
    g.uniform1i(g.getUniformLocation(marchProg, "uLightType"), isDir ? 2 : 0);
    g.uniform4f(
      g.getUniformLocation(marchProg, "uLightPos"),
      light.x,
      light.y,
      light.z,
      light.radius,
    );
    const [ldx, ldy, ldz] = isDir
      ? directionalVector(light.azimuth ?? 35, light.elevation ?? 40)
      : [0, 0, 1];
    g.uniform3f(g.getUniformLocation(marchProg, "uLightDir"), ldx, ldy, ldz);
    g.uniform2f(g.getUniformLocation(marchProg, "uAspect"), ax, ay);
    g.uniform1f(g.getUniformLocation(marchProg, "uHasConf"), this.hasConf ? 1 : 0);
    this.drawTo(needBlur ? this.shadowTmpA : this.shadowMaps[slot], this.sw, this.sh);

    if (needBlur) {
      const blurProg = this.programs.shadowBlur;
      g.useProgram(blurProg);
      this.bindTex(blurProg, "uGeo", 1, this.uGeo);
      const strides: { stride: number; alpha: number }[] = [];
      for (const stride of SHADOW_STRIDES) {
        const alpha = clamp((blurPx - (stride - 1)) / stride, 0, 1);
        if (alpha <= 0) break;
        strides.push({ stride, alpha });
      }
      let src = this.shadowTmpA;
      for (let i = 0; i < strides.length; i++) {
        const { stride, alpha } = strides[i];
        const isLast = i === strides.length - 1;
        g.uniform1f(g.getUniformLocation(blurProg, "uAlpha"), alpha);
        // Horizontal
        this.bindTex(blurProg, "uShadow", 0, src);
        g.uniform2f(g.getUniformLocation(blurProg, "uStep"), stride / this.sw, 0);
        this.drawTo(this.shadowTmpB, this.sw, this.sh);
        // Vertical
        this.bindTex(blurProg, "uShadow", 0, this.shadowTmpB);
        g.uniform2f(g.getUniformLocation(blurProg, "uStep"), 0, stride / this.sh);
        const dst = isLast ? this.shadowMaps[slot] : this.shadowTmpA;
        this.drawTo(dst, this.sw, this.sh);
        src = dst;
      }
    }
    this.shadowKeys[slot] = key;
  }

  private softenField(rawTex: WebGLTexture, outTex: WebGLTexture, isSpec: boolean, ambient: number) {
    const g = this.gl;
    const prog = this.programs.box;
    g.useProgram(prog);
    this.bindTex(prog, "uSource", 0, rawTex);
    this.bindTex(prog, "uRaw", 1, rawTex);
    this.bindTex(prog, "uGeo", 2, this.uGeo);
    g.uniform1i(g.getUniformLocation(prog, "uRadius"), this.softRadius);
    g.uniform1f(g.getUniformLocation(prog, "uAmbient"), ambient);
    // Weighted horizontal average
    g.uniform2f(g.getUniformLocation(prog, "uAxis"), 1 / this.sw, 0);
    g.uniform1i(g.getUniformLocation(prog, "uStage"), 1);
    this.drawTo(this.boxTmp, this.sw, this.sh);
    // Vertical average + confidence bokeh lerp
    this.bindTex(prog, "uSource", 0, this.boxTmp);
    g.uniform2f(g.getUniformLocation(prog, "uAxis"), 0, 1 / this.sh);
    g.uniform1i(g.getUniformLocation(prog, "uStage"), isSpec ? 3 : 2);
    this.drawTo(outTex, this.sw, this.sh);
  }

  render(lights: readonly RelightLight[], options: RelightRenderOptions) {
    const g = this.gl;
    const maxDim = Math.max(this.width, this.height);
    const ax = this.width / maxDim;
    const ay = this.height / maxDim;
    const shadowStrength = clamp(options.shadowStrength, 0, 1);
    const shadowSoftness = clamp(options.shadowSoftness ?? SHADOW_SOFTNESS, 0, 1);
    const depthEdge = clamp(options.depthEdge ?? 0, 0, 1);
    const viewMode = options.viewMode ?? "final";
    const activeLights = lights.filter((l) => l.intensity > 0).slice(0, MAX_GPU_LIGHTS);

    // 1. Update cached shadow maps on GPU
    if (shadowStrength > 0 && viewMode !== "original") {
      for (let k = 0; k < activeLights.length; k++) {
        this.updateShadow(k, activeLights[k], shadowSoftness, ax, ay);
      }
    }

    // Prepare uniform arrays for lighting & catchlight passes
    const lightTypes = new Int32Array(MAX_GPU_LIGHTS);
    const lightPos = new Float32Array(MAX_GPU_LIGHTS * 4);
    const lightAim = new Float32Array(MAX_GPU_LIGHTS * 4);
    const lightParam = new Float32Array(MAX_GPU_LIGHTS * 4);
    const lightColor = new Float32Array(MAX_GPU_LIGHTS * 4);
    const lightRawColor = new Float32Array(MAX_GPU_LIGHTS * 4);
    const lightDir = new Float32Array(MAX_GPU_LIGHTS * 4);

    const sampleD = (u: number, v: number) =>
      sampleDepthAt(this.depthBuf, this.sw, this.sh, u, v);

    for (let k = 0; k < activeLights.length; k++) {
      const l = activeLights[k];
      const [lr, lg, lb] = parseHexRgb(l.color);
      const typeId =
        l.type === "area" ? 1 : l.type === "directional" ? 2 : l.type === "spot" ? 3 : 0;
      lightTypes[k] = typeId;
      lightPos[k * 4] = l.x;
      lightPos[k * 4 + 1] = l.y;
      lightPos[k * 4 + 2] = l.z;
      lightPos[k * 4 + 3] = Math.max(0.05, l.radius);

      let aimX = 0;
      let aimY = 0;
      let aimZ = -1;
      let tz = 0.5;
      let outerCos = 0.9;
      if (l.type === "spot") {
        tz = sampleD(l.targetX, l.targetY);
        const adx = (l.targetX - l.x) * ax;
        const ady = (l.targetY - l.y) * ay;
        const adz = tz - l.z;
        const alen = Math.hypot(adx, ady, adz);
        if (alen >= 1e-4) {
          aimX = adx / alen;
          aimY = ady / alen;
          aimZ = adz / alen;
        }
        outerCos = Math.cos((clamp(l.spotAngle, 4, 150) * Math.PI) / 360);
      }
      lightAim[k * 4] = aimX;
      lightAim[k * 4 + 1] = aimY;
      lightAim[k * 4 + 2] = aimZ;
      lightAim[k * 4 + 3] = tz;

      lightParam[k * 4] = l.type === "directional" ? clamp(l.skyMix ?? 0, 0, 1) : outerCos;
      lightParam[k * 4 + 1] = clamp(l.spotBlend, 0, 1);
      lightParam[k * 4 + 2] = clamp(l.areaSize ?? 0.55, 0.05, 2);
      lightParam[k * 4 + 3] = clamp(l.specular ?? 0, 0, 2);

      lightColor[k * 4] = lr * l.intensity;
      lightColor[k * 4 + 1] = lg * l.intensity;
      lightColor[k * 4 + 2] = lb * l.intensity;
      lightColor[k * 4 + 3] = clamp(l.roughness ?? 0.45, 0.05, 1);

      lightRawColor[k * 4] = lr;
      lightRawColor[k * 4 + 1] = lg;
      lightRawColor[k * 4 + 2] = lb;
      lightRawColor[k * 4 + 3] = l.intensity;

      const [ldx, ldy, ldz] =
        l.type === "directional"
          ? directionalVector(l.azimuth ?? 35, l.elevation ?? 40)
          : [0, 0, 1];
      lightDir[k * 4] = ldx;
      lightDir[k * 4 + 1] = ldy;
      lightDir[k * 4 + 2] = ldz;
      lightDir[k * 4 + 3] = shadowStrength > 0 ? 1 : 0;
    }

    const key = JSON.stringify([
      activeLights,
      options.ambient,
      options.normalStrength,
      depthEdge,
      shadowStrength,
      shadowSoftness,
    ]);
    if (viewMode !== "original" && this.lightingKey !== key) {
      this.lightingKey = key;
      // 2. Evaluate diffuse + specular MRT on splat grid
      const prog = this.programs.lighting;
      g.useProgram(prog);
      this.bindTex(prog, "uNormals", 0, this.uNormals);
      this.bindTex(prog, "uGeo", 1, this.uGeo);
      for (let k = 0; k < MAX_GPU_LIGHTS; k++) {
        this.bindTex(prog, `uShadow${k}`, 2 + k, this.shadowMaps[k]);
      }
      g.uniform1i(this.loc(prog, "uLightCount"), activeLights.length);
      g.uniform1iv(this.loc(prog, "uLightType"), lightTypes);
      g.uniform4fv(this.loc(prog, "uLightPos"), lightPos);
      g.uniform4fv(this.loc(prog, "uLightAim"), lightAim);
      g.uniform4fv(this.loc(prog, "uLightParam"), lightParam);
      g.uniform4fv(this.loc(prog, "uLightColor"), lightColor);
      g.uniform4fv(this.loc(prog, "uLightDir"), lightDir);
      g.uniform1f(this.loc(prog, "uAmbient"), Math.max(0, options.ambient));
      g.uniform1f(this.loc(prog, "uNormalStrength"), Math.max(0, options.normalStrength));
      g.uniform1f(this.loc(prog, "uDepthEdge"), depthEdge);
      g.uniform1f(this.loc(prog, "uShadowStrength"), shadowStrength);
      g.uniform1f(this.loc(prog, "uHasConf"), this.hasConf ? 1 : 0);
      g.uniform2f(this.loc(prog, "uAspect"), ax, ay);

      g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, this.diffuseRaw, 0);
      g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT1, g.TEXTURE_2D, this.specRaw, 0);
      g.drawBuffers([g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1]);
      g.viewport(0, 0, this.sw, this.sh);
      g.bindVertexArray(this.vao);
      g.drawArrays(g.TRIANGLES, 0, 3);

      // 3. Apply exact foreground/bokeh confidence-weighted smoothing
      if (this.hasConf) {
        this.softenField(this.diffuseRaw, this.diffuseOut, false, options.ambient);
        this.softenField(this.specRaw, this.specOut, true, options.ambient);
      }
    }

    // 4. Full-res composite + dark-area specular guard + portrait catchlight + view mode
    const fProg = this.programs.final;
    g.useProgram(fProg);

    this.bindTex(fProg, "uDiffuse", 1, this.hasConf ? this.diffuseOut : this.diffuseRaw);
    this.bindTex(fProg, "uSpec", 2, this.hasConf ? this.specOut : this.specRaw);
    g.uniform1f(this.loc(fProg, "uHasConf"), this.hasConf ? 1 : 0);
    g.uniform1i(
      this.loc(fProg, "uViewMode"),
      viewMode === "light" ? 1 : viewMode === "shadow" ? 2 : viewMode === "original" ? 3 : 0,
    );
    g.uniform2f(this.loc(fProg, "uAspect"), ax, ay);

    const eyes = sanitizeEyes(options.eyes);
    const cl = normalizeCatchlight(options.catchlight);
    const eyeArr = new Float32Array(8);
    for (let i = 0; i < eyes.length; i++) {
      eyeArr[i * 4] = eyes[i].x;
      eyeArr[i * 4 + 1] = eyes[i].y;
      eyeArr[i * 4 + 2] = eyes[i].radius;
      eyeArr[i * 4 + 3] = sampleD(eyes[i].x, eyes[i].y);
    }
    let headTx = 1;
    let headTy = 0;
    if (eyes.length >= 2) {
      let e0 = eyes[0];
      let e1 = eyes[1];
      if (e0.x > e1.x) {
        const tmp = e0;
        e0 = e1;
        e1 = tmp;
      }
      const dx = (e1.x - e0.x) * ax;
      const dy = (e1.y - e0.y) * ay;
      const len = Math.max(Math.hypot(dx, dy), 1e-5);
      headTx = dx / len;
      headTy = dy / len;
    }
    const shapeNum =
      cl.shape === "off" ? 0 : cl.shape === "auto" ? 1 : cl.shape === "round" ? 2 : 3;

    g.uniform1i(this.loc(fProg, "uEyeCount"), eyes.length);
    g.uniform4fv(this.loc(fProg, "uEyes"), eyeArr);
    g.uniform4f(this.loc(fProg, "uHeadBasis"), headTx, headTy, -headTy, headTx);
    g.uniform4f(
      this.loc(fProg, "uCatchParams"),
      shapeNum,
      cl.brightness,
      cl.size,
      cl.softness,
    );
    g.uniform1i(this.loc(fProg, "uLightCount"), activeLights.length);
    g.uniform1iv(this.loc(fProg, "uLightType"), lightTypes);
    g.uniform4fv(this.loc(fProg, "uLightPos"), lightPos);
    g.uniform4fv(this.loc(fProg, "uLightDir"), lightDir);
    g.uniform4fv(this.loc(fProg, "uLightRawColor"), lightRawColor);

    const canvas=g.canvas as HTMLCanvasElement;
    const v=options.viewport??{x:0,y:0,width:canvas.width,height:canvas.height,scale:canvas.width/this.width};
    const W=v.width,H=v.height;
    if(canvas.width!==W)canvas.width=W;
    if(canvas.height!==H)canvas.height=H;
    const width=this.width*v.scale,height=this.height*v.scale;
    g.bindFramebuffer(g.FRAMEBUFFER,null);
    g.clearColor(.045,.045,.045,1);
    g.clear(g.COLOR_BUFFER_BIT);
    g.uniform4f(this.loc(fProg,"uCrop"),-v.x/width,-v.y/height,W/width,H/height);
    g.activeTexture(g.TEXTURE0);
    configureTileFilter(g,this.tiles,v.scale);
    g.enable(g.SCISSOR_TEST);
    const px=(p:number)=>Math.round(v.x+p*v.scale);
    const py=(p:number)=>Math.round(v.y+p*v.scale);
    for(const tile of this.tiles){
      const left=px(tile.x),right=px(tile.x+tile.w),top=py(tile.y),bottom=py(tile.y+tile.h);
      if(right<=0||bottom<=0||left>=W||top>=H)continue;
      g.scissor(left,H-bottom,right-left,bottom-top);
      this.bindTex(fProg,"uRgb",0,tile.texture);
      g.uniform4f(this.loc(fProg,"uTile"),tile.origin[0],tile.origin[1],tile.extent[0],tile.extent[1]);
      this.drawTo(null,W,H);
    }
    g.disable(g.SCISSOR_TEST);
  }

  dispose() {
    const g = this.gl;
    for (const t of this.tiles)g.deleteTexture(t.texture);
    for (const tex of this.textures) g.deleteTexture(tex);
    this.textures.length = 0;
    for (const prog of Object.values(this.programs)) g.deleteProgram(prog);
    g.deleteFramebuffer(this.fbo);
    g.deleteVertexArray(this.vao);
  }
}

function glColor0(g: WebGL2RenderingContext) {
  return g.COLOR_ATTACHMENT0;
}

export function readRelightGraph({ workflow, descriptor }: WorkflowDocument) {
  const preview = descriptor.preview;
  const profile =
    descriptor.profiles?.find(
      ({ id }) => id === (preview ? preview.profileId : "nkd-direct"),
    ) ?? (preview ? descriptor.profiles?.[0] : undefined);
  if (
    !profile &&
    !preview &&
    !Object.values(workflow).some((n) => n.class_type === "ComfdexRelight")
  )
    throw new AppError("RELIGHT_WORKFLOW", "缺少打光节点或预览声明。");
  const selected = selectWorkflowProfile(workflow, profile);
  const graph = preview
    ? imagePreviewGraph(selected, preview.inputNode, preview.outputNode, false)
    : selected;
  const find = (type: string) =>
    Object.keys(graph).find((id) => graph[id].class_type === type);
  const input =
    preview?.inputNode ?? find("ComfdexLoadImage16") ?? find("LoadImage");
  const output =
    preview?.outputNode ?? find("ComfdexSaveImage16") ?? find("SaveImage");
  const light =
    preview?.effectNode ?? find("RelightingNode") ?? find("ComfdexRelight");
  if (
    !input ||
    !output ||
    !light ||
    !graph[light] ||
    !graph[input] ||
    !graph[output] ||
    !Array.isArray(graph[light].inputs.rgb) ||
    !Array.isArray(graph[light].inputs.normals) ||
    !Array.isArray(graph[light].inputs.depth) ||
    find("KSampler")
  )
    throw new AppError(
      "RELIGHT_WORKFLOW",
      "二次打光工作流入口已变化，请重新读取。",
    );
  const source = graph[light].inputs.depth;
  const dep = Array.isArray(source) ? graph[String(source[0])] : undefined;
  const geo = dep?.inputs.geometry ?? dep?.inputs.moge_geometry;
  const im = Array.isArray(geo)
    ? graph[String(geo[0])]?.inputs.image
    : undefined;
  if (Array.isArray(im) && graph[String(im[0])]?.class_type === "LMPixelBudget")
    graph[String(im[0])].inputs.megapixels = 2;
  return { graph, input, output, light };
}

export function createRelightRenderer(
  rgb: ImageData,
  normals: ImageData,
  depth: ImageData,
) {
  return createRelightEngine(rgb, normals, depth).render;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("打光预览无法读取，请重新取图。"));
    image.src = url;
  });
}

export interface MountedRelightCanvas {
  backend: "webgl2" | "cpu";
  render: (lights: readonly RelightLight[], options: RelightRenderOptions) => void;
  dispose: () => void;
}

function probeWebGL2FloatSupport(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const probe = document.createElement("canvas");
    probe.width = 2;
    probe.height = 2;
    const gl = probe.getContext("webgl2");
    if (!gl) return false;
    const hasFloat = Boolean(
      gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float"),
    );
    if (!hasFloat) return false;
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 2, 2, 0, gl.RGBA, gl.FLOAT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return ok;
  } catch {
    return false;
  }
}

function cpuViewport(ctx:CanvasRenderingContext2D,data:ImageData,v:RelightRenderOptions["viewport"]){
  if(!v){ctx.putImageData(data,0,0);return;}
  const buffer=document.createElement("canvas");
  buffer.width=data.width;buffer.height=data.height;
  buffer.getContext("2d")!.putImageData(data,0,0);
  ctx.canvas.width=v.width;ctx.canvas.height=v.height;
  ctx.imageSmoothingEnabled=v.scale<.999;
  ctx.drawImage(buffer,v.x,v.y,data.width*v.scale,data.height*v.scale);
  buffer.width=buffer.height=1;
}

export async function loadRelightRenderer(passes: RelightPasses) {
  const canUseWebGL2 = probeWebGL2FloatSupport();
  const [rgb, normals, depth] = await Promise.all([
    readPhoto(passes.rgb),
    loadImage(passes.normals),
    loadImage(passes.depth),
  ]);
  const canvas = document.createElement("canvas");
  if(!passes.confidence){
    canvas.width = rgb.naturalWidth;
    canvas.height = rgb.naturalHeight;
  }
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("当前环境无法显示打光预览。");
  const pixels = (image: HTMLImageElement) => {
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  };
  const width = rgb.naturalWidth;
  const height = rgb.naturalHeight;

  if (!passes.confidence) {
    const full=pixels(rgb);
    const engine = createRelightEngine(full, pixels(normals), pixels(depth));
    const gpuInput: RelightGpuInput = {
      fullRgb: full,
      splatWidth: width,
      splatHeight: height,
      rawNormals: engine.rawNormals,
      depthBuf: engine.depthBuf,
      softRadius: 1,
    };
    const mount = (target: HTMLCanvasElement): MountedRelightCanvas => {
      if (canUseWebGL2) {
        try {
          const gpu = new RelightWebGLRenderer(target, gpuInput);
          return {
            backend: "webgl2",
            render: (lights, options) => gpu.render(lights, options),
            dispose: () => gpu.dispose(),
          };
        } catch {
          /* fall through to CPU 2D fallback */
        }
      }
      const ctx2d = target.getContext("2d");
      return {
        backend: "cpu",
        render: (lights, options) => {
          if (ctx2d) cpuViewport(ctx2d,engine.render(lights, options),options.viewport);
        },
        dispose: () => {},
      };
    };
    return {
      width,
      height,
      render: engine.render,
      sampleDepth: engine.sampleDepth,
      mount,
    };
  }

  const confidence = await loadImage(passes.confidence);
  const scale = Math.min(1, Math.sqrt(900000 / (width * height)));
  const w = (canvas.width = Math.max(1, Math.round(width * scale)));
  const h = (canvas.height = Math.max(1, Math.round(height * scale)));
  const rgbSplat = pixels(rgb);
  const engine = createRelightEngine(
    rgbSplat,
    pixels(normals),
    pixels(depth),
    pixels(confidence),
  );
  const gain = engine.gains!;
  const specGain = engine.specGains!;
  const trust = engine.trust!;
  let full:ImageData|undefined;
  let output:ImageData;
  const radius = Math.max(
    1,
    Math.round(
      7 * Math.sqrt((w * h) / (depth.naturalWidth * depth.naturalHeight)),
    ),
  );
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const contour = relightContour(engine.depthBuf, engine.rawNormals, w, h, radius);
  const highlights = relightHighlights(rgbSplat, contour);
  const softenField = createRelightFilter(w, h, radius, engine.depthBuf, trust, contour, highlights);

  const maxDim = Math.max(width, height);
  const ax = width / maxDim;
  const ay = height / maxDim;

  const renderCpu = (
    lights: readonly RelightLight[],
    options: RelightRenderOptions,
  ) => {
    if(!full){
      canvas.width=width;canvas.height=height;
      full=pixels(rgb);
    }
    output??=new ImageData(width,height);
    const viewMode = options.viewMode ?? "final";
    if (viewMode === "original") {
      output.data.set(full.data);
      return output;
    }
    engine.render(lights, options);
    softenField(gain, false, options.ambient);
    softenField(specGain, true, options.ambient);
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

    for (let y = 0; y < height; y++) {
      const fy = Math.min(h - 1, Math.max(0, ((y + 0.5) * h) / height - 0.5));
      const y0 = Math.floor(fy);
      const y1 = Math.min(h - 1, y0 + 1);
      const vCoord = (y + 0.5) / height;
      for (let x = 0; x < width; x++) {
        const fx = Math.min(w - 1, Math.max(0, ((x + 0.5) * w) / width - 0.5));
        const x0 = Math.floor(fx);
        const x1 = Math.min(w - 1, x0 + 1);
        const uCoord = (x + 0.5) / width;
        const i = 4 * (y * width + x);

        const br = full.data[i] / 255;
        const bg = full.data[i + 1] / 255;
        const bb = full.data[i + 2] / 255;
        const guard = lumaSpecGuard(br, bg, bb);

        if (evalCatch) evalCatch(uCoord, vCoord, catchTmp);
        else {
          catchTmp[0] = 0;
          catchTmp[1] = 0;
          catchTmp[2] = 0;
        }

        const baseArr = [br, bg, bb];
        for (let k = 0; k < 3; k++) {
          const gLo = lerp(gain[3 * (y0 * w + x0) + k], gain[3 * (y0 * w + x1) + k], fx - x0);
          const gHi = lerp(gain[3 * (y1 * w + x0) + k], gain[3 * (y1 * w + x1) + k], fx - x0);
          const gVal = lerp(gLo, gHi, fy - y0);

          const sLo = lerp(specGain[3 * (y0 * w + x0) + k], specGain[3 * (y0 * w + x1) + k], fx - x0);
          const sHi = lerp(specGain[3 * (y1 * w + x0) + k], specGain[3 * (y1 * w + x1) + k], fx - x0);
          const sVal = lerp(sLo, sHi, fy - y0);

          const base = baseArr[k];
          const shadow = clamp(gVal, 0, 1);
          const baseDark = base * shadow;
          const delta = base * Math.max(0, gVal - 1) + sVal * guard + catchTmp[k];
          const room = Math.max(0.08, 1 - baseDark);
          const lightVal = delta > 0 ? clamp(delta / (room + delta), 0, 1) : 0;
          const comp = clamp(baseDark + (1 - baseDark) * lightVal, 0, 1);

          output.data[i + k] = Math.round(
            (viewMode === "shadow" ? shadow : viewMode === "light" ? lightVal : comp) * 255,
          );
        }
        output.data[i + 3] = full.data[i + 3];
      }
    }
    return output;
  };

  const gpuInput: RelightGpuInput = {
    fullRgb: rgb,
    splatWidth: w,
    splatHeight: h,
    rawNormals: engine.rawNormals,
    depthBuf: engine.depthBuf,
    trust,
    contour,
    highlights,
    softRadius: radius,
  };

  const mount = (target: HTMLCanvasElement): MountedRelightCanvas => {
    if (canUseWebGL2) {
      try {
        const gpu = new RelightWebGLRenderer(target, gpuInput);
        return {
          backend: "webgl2",
          render: (lights, options) => gpu.render(lights, options),
          dispose: () => gpu.dispose(),
        };
      } catch {
        /* fall through to CPU 2D fallback */
      }
    }
    const ctx2d = target.getContext("2d");
    return {
      backend: "cpu",
      render: (lights, options) => {
        if (ctx2d) cpuViewport(ctx2d,renderCpu(lights, options),options.viewport);
      },
      dispose: () => {},
    };
  };

  return {
    width,
    height,
    render: renderCpu,
    sampleDepth: engine.sampleDepth,
    mount,
  };
}

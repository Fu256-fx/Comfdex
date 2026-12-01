import { AppError } from "../core/errors";
import { selectWorkflowProfile } from "../core/workflow-document";
import type { WorkflowDocument } from "../types";

export interface RelightPasses {
  rgb: string;
  normals: string;
  depth: string;
}

export type LightType = "point" | "spot";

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
}

export interface RelightRenderOptions {
  ambient: number;
  normalStrength: number;
  shadowStrength: number;
  shadowSoftness?: number;
  depthEdge?: number;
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
            plateau * Math.exp(-(dr * dr + dg * dg + db * db) * FLYING_INV_2SIGMA2) +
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
  const cu = Math.max(0, Math.min(1, u));
  const cv = Math.max(0, Math.min(1, v));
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
  return JSON.stringify({
    version: 2,
    ambientIntensity: options.ambient,
    ambientColor: "#ffffff",
    normalStrength: options.normalStrength,
    depthEdge: Math.max(0, Math.min(1, options.depthEdge ?? 0)),
    shadowStrength: options.shadowStrength,
    shadowSoftness: Math.max(
      0,
      Math.min(1, options.shadowSoftness ?? SHADOW_SOFTNESS),
    ),
    shadowRange: SHADOW_RANGE,
    lights: lights.map((light) => {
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
      };
    }),
  });
}

export function createRelightEngine(
  rgb: ImageData,
  normals: ImageData,
  depth: ImageData,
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
  refineFlyingEdges(rgb.data, rawNormals, depthBuf, width, height);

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
    lx: number,
    ly: number,
    lz: number,
    softness: number,
    slot: number,
  ): Float32Array {
    const key = `${lx}|${ly}|${lz}|${softness}`;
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

    for (let y = 0; y < height; y++) {
      const v = y * yScale;
      const dy = (ly - v) * ay;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const p = rowOff + x;
        const u = x * xScale;
        const d0 = depthBuf[p];
        const dx = (lx - u) * ax;
        const dz = lz - d0;
        const dist = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), 1e-8);
        const invDist = 1 / dist;
        const dirU = dx * invDist * invAx;
        const dirV = dy * invDist * invAy;
        const dirZ = dz * invDist;
        const maxDist = Math.min(SHADOW_RANGE, dist);

        let occ = 0;
        for (let step = 1; step <= SHADOW_STEPS; step++) {
          const tStep = (step / SHADOW_STEPS) * maxDist;
          const su = u + dirU * tStep;
          const sv = v + dirV * tStep;
          const rayZ = d0 + dirZ * tStep;
          const sceneZ = sampleDepthAt(depthBuf, width, height, su, sv);
          const surplus =
            sceneZ - rayZ - (SHADOW_BIAS + SHADOW_SLOPE * tStep);
          if (surplus > 0) {
            const stepOcc = Math.min(1, surplus * invWindow);
            if (stepOcc > occ) {
              occ = stepOcc;
              if (occ >= 1) break;
            }
          }
        }
        out[p] = occ;
      }
    }

    const blurPx = softness * SHADOW_MAX_BLUR_RATIO * maxDim;
    if (blurPx > 0.01 && width >= 2 && height >= 2) {
      if (!shadowTmp) shadowTmp = new Float32Array(pixelCount);
      const maxX = width - 1;
      const maxY = height - 1;
      for (let sIdx = 0; sIdx < SHADOW_STRIDES.length; sIdx++) {
        const stride = SHADOW_STRIDES[sIdx];
        const alpha = Math.max(0, Math.min(1, (blurPx - (stride - 1)) / stride));
        if (alpha <= 0) break;

        // Horizontal depth-aware [1, 2, 1] pass: out -> shadowTmp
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

        // Vertical depth-aware [1, 2, 1] pass: shadowTmp -> out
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
    const depthEdge = Math.max(0, Math.min(1, options.depthEdge ?? 0));
    const shadowStrength = Math.max(0, Math.min(1, options.shadowStrength));
    const shadowSoftness = Math.max(
      0,
      Math.min(1, options.shadowSoftness ?? SHADOW_SOFTNESS),
    );
    const pointZWeight = 0.35 + depthEdge * 0.85;
    const pointZWeightSq = pointZWeight * pointZWeight;

    const lamps = lights
      .filter(({ intensity }) => intensity > 0)
      .map((light, index) => {
        const [lr, lg, lb] = parseHexRgb(light.color);
        const radius = Math.max(0.05, light.radius);
        const invR2 = 1 / (radius * radius);
        const shadowMap =
          shadowStrength > 0
            ? computeShadowMap(light.x, light.y, light.z, shadowSoftness, index)
            : null;
        if (light.type === "spot") {
          const tz = sampleDepth(light.targetX, light.targetY);
          const adx = (light.targetX - light.x) * ax;
          const ady = (light.targetY - light.y) * ay;
          const adz = tz - light.z;
          const alen = Math.hypot(adx, ady, adz);
          const aimX = alen >= 1e-4 ? adx / alen : 0;
          const aimY = alen >= 1e-4 ? ady / alen : 0;
          const aimZ = alen >= 1e-4 ? adz / alen : -1;
          const angle = Math.max(4, Math.min(150, light.spotAngle));
          const outerCos = Math.cos((angle * Math.PI) / 360);
          const blend = Math.max(0, Math.min(1, light.spotBlend));
          const innerCos =
            outerCos + Math.max(blend, 0.002) * (1 - outerCos);
          return {
            spot: true as const,
            x: light.x,
            y: light.y,
            z: light.z,
            targetZ: tz,
            blend,
            red: lr * light.intensity,
            green: lg * light.intensity,
            blue: lb * light.intensity,
            invR2,
            aimX,
            aimY,
            aimZ,
            outerCos,
            invSpotSpan: 1 / (innerCos - outerCos),
            shadowMap,
          };
        }
        return {
          spot: false as const,
          x: light.x,
          y: light.y,
          z: light.z,
          red: lr * light.intensity,
          green: lg * light.intensity,
          blue: lb * light.intensity,
          invR2,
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

        for (let k = 0; k < lamps.length; k++) {
          const lamp = lamps[k];
          const dx = (lamp.x - u) * ax;
          const dy = (lamp.y - v) * ay;
          const dz = lamp.z - d0;
          const zWSq = lamp.spot ? 0.1225 : pointZWeightSq;
          const dFallSq = dx * dx + dy * dy + dz * dz * zWSq;
          const f = 1 - dFallSq * lamp.invR2;
          if (f <= 0) continue;
          const distAtt = f * f;

          const dist = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), 1e-8);
          const invDist = 1 / dist;
          const lx = dx * invDist;
          const ly = dy * invDist;
          const lz = dz * invDist;

          let diffuse: number;
          if (lamp.spot) {
            const cosTheta =
              -lx * lamp.aimX - ly * lamp.aimY - lz * lamp.aimZ;
            if (cosTheta <= lamp.outerCos) continue;
            let spotAtt: number;
            if (depthEdge > 0) {
              const dzFocus = Math.abs(d0 - lamp.targetZ);
              const effBlend = Math.min(
                1,
                Math.max(0.002, lamp.blend + depthEdge * dzFocus * 1.4),
              );
              const innerCos = lamp.outerCos + effBlend * (1 - lamp.outerCos);
              const tSpot = (cosTheta - lamp.outerCos) / (innerCos - lamp.outerCos);
              spotAtt = tSpot >= 1 ? 1 : tSpot * tSpot * (3 - 2 * tSpot);
              const ratio = dzFocus / 0.28;
              spotAtt *= 1 - depthEdge * 0.72 * (1 - Math.exp(-(ratio * ratio)));
            } else {
              const tSpot = (cosTheta - lamp.outerCos) * lamp.invSpotSpan;
              spotAtt = tSpot >= 1 ? 1 : tSpot * tSpot * (3 - 2 * tSpot);
            }
            const dot = nx * lx + ny * ly + nz * lz;
            const nd = (dot + SPOT_WRAP) / (1 + SPOT_WRAP);
            if (nd <= 0) continue;
            diffuse = nd * distAtt * spotAtt;
          } else {
            const dot = nx * lx + ny * ly + nz * lz;
            const nd = (dot + POINT_WRAP) / (1 + POINT_WRAP);
            if (nd <= 0) continue;
            diffuse = nd * distAtt;
          }

          if (lamp.shadowMap) {
            diffuse *= 1 - shadowStrength * lamp.shadowMap[p];
          }

          red += diffuse * lamp.red;
          green += diffuse * lamp.green;
          blue += diffuse * lamp.blue;
        }

        image.data[i] = rgb.data[i] * red;
        image.data[i + 1] = rgb.data[i + 1] * green;
        image.data[i + 2] = rgb.data[i + 2] * blue;
        image.data[i + 3] = rgb.data[i + 3];
      }
    }

    return image;
  };

  return { render, sampleDepth };
}

export function readRelightGraph({ workflow, descriptor }: WorkflowDocument) {
  const profile = descriptor.profiles?.find(({ id }) => id === "nkd-direct");
  if (!profile)
    throw new AppError("RELIGHT_WORKFLOW", "所选工作流缺少 NKD 直接打光模式。");
  const graph = selectWorkflowProfile(workflow, profile);
  const find = (type: string) =>
    Object.keys(graph).find((id) => graph[id].class_type === type);
  const input = find("LoadImage");
  const output = find("SaveImage");
  const light = find("RelightingNode") ?? find("ComfdexRelight");
  if (
    !input ||
    !output ||
    !light ||
    !Array.isArray(graph[light].inputs.rgb) ||
    !Array.isArray(graph[light].inputs.normals) ||
    !Array.isArray(graph[light].inputs.depth) ||
    find("KSampler")
  )
    throw new AppError(
      "RELIGHT_WORKFLOW",
      "二次打光工作流入口已变化，请重新读取。",
    );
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

export async function loadRelightRenderer(passes: RelightPasses) {
  const [rgb, normals, depth] = await Promise.all([
    loadImage(passes.rgb),
    loadImage(passes.normals),
    loadImage(passes.depth),
  ]);
  const canvas = document.createElement("canvas");
  canvas.width = rgb.naturalWidth;
  canvas.height = rgb.naturalHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("当前环境无法显示打光预览。");
  const pixels = (image: HTMLImageElement) => {
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  };
  const engine = createRelightEngine(
    pixels(rgb),
    pixels(normals),
    pixels(depth),
  );
  return {
    width: canvas.width,
    height: canvas.height,
    render: engine.render,
    sampleDepth: engine.sampleDepth,
  };
}

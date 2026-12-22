import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createRelightEngine,
  directionalAnglesFromPin,
  directionalPinFromAngles,
  readRelightGraph,
  relightConfig,
} from "../../src/ui/relight-preview";
import {
  restoreWorkflowOutputSize,
  upgradeRelightGraphTo16Bit,
} from "../../src/core/workflow-output-size";
import { encodePng16, placePixels16 } from "../../src/core/image-input";
import { decodePng, prepareResult } from "../../src/core/image-result";
import { renderRelightLayerPair } from "../../src/core/relight-render";
import { putDocumentPixels } from "../../src/host/document-pixels";
import type { RelightLight } from "../../src/ui/relight-preview";
import type { WorkflowDocument } from "../../src/types";

function makeImageData(width: number, height: number, fill: [number, number, number, number]): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill[0];
    data[i + 1] = fill[1];
    data[i + 2] = fill[2];
    data[i + 3] = fill[3];
  }
  return { data, width, height, colorSpace: "srgb" } as ImageData;
}

function encodeNormal(nx: number, ny: number, nz: number): [number, number, number, number] {
  const len = Math.hypot(nx, ny, nz);
  return [
    Math.round(((nx / len + 1) / 2) * 255),
    Math.round(((-ny / len + 1) / 2) * 255),
    Math.round(((nz / len + 1) / 2) * 255),
    255,
  ];
}

function baseLight(overrides: Partial<RelightLight> = {}): RelightLight {
  return {
    type: "point",
    x: 0.5,
    y: 0.5,
    z: 0.9,
    targetX: 0.5,
    targetY: 0.5,
    intensity: 1.8,
    color: "#ffffff",
    radius: 0.95,
    spotAngle: 28,
    spotBlend: 0.35,
    ...overrides,
  };
}

test("point light maintains circular falloff on 16:9 canvas and supports high intensity up to 6.0", () => {
  const width = 65;
  const height = 37;
  const rgb = makeImageData(width, height, [100, 100, 100, 200]);
  const normals = makeImageData(width, height, encodeNormal(0, 0, 1));
  const depth = makeImageData(width, height, [128, 128, 128, 255]);
  const { render } = createRelightEngine(rgb, normals, depth);

  const lamp = baseLight({ x: 0.5, y: 0.5, z: 0.8, radius: 0.5, intensity: 1.0 });
  const out = new Uint8ClampedArray(
    render([lamp], { ambient: 0, normalStrength: 1.0, shadowStrength: 0 }).data,
  );

  const centerIdx = ((18 * width) + 32) * 4;
  assert.ok(out[centerIdx] > 80, `center brightness should stay strong, got ${out[centerIdx]}`);
  assert.equal(out[centerIdx + 3], 200, "alpha must be preserved");

  // Physical distance 0.25 from center: du = 0.25 -> 16px in X; dv = 0.25 * (64/36) -> 16px in Y
  const rightIdx = ((18 * width) + (32 + 16)) * 4;
  const downIdx = (((18 + 16) * width) + 32) * 4;
  assert.ok(
    Math.abs(out[rightIdx] - out[downIdx]) <= 2,
    `expected circular falloff on 16:9, got right=${out[rightIdx]}, down=${out[downIdx]}`,
  );

  const high = render([baseLight({ intensity: 6.0, radius: 1.0 })], {
    ambient: 0,
    normalStrength: 1.0,
    shadowStrength: 0,
  });
  assert.equal(high.data[centerIdx], 255);
});

test("normalStrength 0/100/200/400% monotonically amplifies tilted surface contrast", () => {
  const width = 16;
  const height = 16;
  const rgb = makeImageData(width, height, [128, 128, 128, 255]);
  const flatNormals = makeImageData(width, height, encodeNormal(0, 0, 1));
  const normals = makeImageData(width, height, [128, 128, 255, 255]);
  const leftN = encodeNormal(-0.22, 0, 1);
  const rightN = encodeNormal(0.22, 0, 1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const src = x < width / 2 ? leftN : rightN;
      normals.data[i] = src[0];
      normals.data[i + 1] = src[1];
      normals.data[i + 2] = src[2];
    }
  }
  const depth = makeImageData(width, height, [128, 128, 128, 255]);
  const flatEngine = createRelightEngine(rgb, flatNormals, depth);
  const { render } = createRelightEngine(rgb, normals, depth);
  const sideLamp = baseLight({ x: 1.0, y: 0.5, z: 0.55, radius: 2.0, intensity: 1.0 });

  const flatOut = new Uint8ClampedArray(
    flatEngine.render([sideLamp], { ambient: 0, normalStrength: 1, shadowStrength: 0 }).data,
  );
  const zeroOut = new Uint8ClampedArray(
    render([sideLamp], { ambient: 0, normalStrength: 0, shadowStrength: 0 }).data,
  );
  for (let i = 0; i < zeroOut.length; i++) {
    assert.ok(
      Math.abs(zeroOut[i] - flatOut[i]) <= 1,
      `0% normalStrength must match flat normals within 1/255 at byte ${i}: ${zeroOut[i]} vs ${flatOut[i]}`,
    );
  }

  // Compare two adjacent pixels across the normal seam (x=7 faces away, x=8 faces toward lamp)
  const contrasts = [0, 1, 2, 4].map((strength) => {
    const out = render([sideLamp], { ambient: 0, normalStrength: strength, shadowStrength: 0 }).data;
    const leftVal = out[(8 * width + 7) * 4];
    const rightVal = out[(8 * width + 8) * 4];
    return rightVal - leftVal;
  });

  assert.ok(
    contrasts[0] < contrasts[1] && contrasts[1] < contrasts[2] && contrasts[2] < contrasts[3],
    `expected strictly increasing contrast across 0/100/200/400%, got ${contrasts.join(", ")}`,
  );
});

test("spot light / snoot respects cone angle, soft vs hard edge blend, oblique aim, and v2 JSON config", () => {
  const width = 41;
  const height = 41;
  const rgb = makeImageData(width, height, [128, 128, 128, 255]);
  const normals = makeImageData(width, height, encodeNormal(0, 0, 1));
  const depth = makeImageData(width, height, [128, 128, 128, 255]);
  const { render, sampleDepth } = createRelightEngine(rgb, normals, depth);

  const hardSpot = baseLight({
    type: "spot",
    x: 0.5,
    y: 0.5,
    z: 1.1,
    targetX: 0.5,
    targetY: 0.5,
    intensity: 1.5,
    radius: 2.5,
    spotAngle: 24,
    spotBlend: 0,
  });
  const softSpot = { ...hardSpot, spotBlend: 1 };

  const outHard = new Uint8ClampedArray(
    render([hardSpot], { ambient: 0, normalStrength: 1, shadowStrength: 0 }).data,
  );
  const outSoft = new Uint8ClampedArray(
    render([softSpot], { ambient: 0, normalStrength: 1, shadowStrength: 0 }).data,
  );

  const center = (20 * width + 20) * 4;
  const corner = 0;
  assert.ok(outHard[center] > 140);
  assert.equal(outHard[corner], 0, "outside snoot cone must be unlit");

  let maxDiff = 0;
  for (let i = 0; i < outHard.length; i += 4) {
    maxDiff = Math.max(maxDiff, Math.abs(outHard[i] - outSoft[i]));
  }
  assert.ok(maxDiff > 15, `hard vs soft spotBlend should differ significantly, got maxDiff=${maxDiff}`);

  const oblique = new Uint8ClampedArray(
    render(
      [{ ...hardSpot, x: 0.2, y: 0.2, targetX: 0.8, targetY: 0.8, spotBlend: 0.35 }],
      { ambient: 0, normalStrength: 1, shadowStrength: 0 },
    ).data,
  );
  const targetPx = (Math.round(0.8 * (height - 1)) * width + Math.round(0.8 * (width - 1))) * 4;
  const oppPx = (Math.round(0.2 * (height - 1)) * width + Math.round(0.2 * (width - 1))) * 4;
  assert.ok(oblique[targetPx] > oblique[oppPx] + 80);

  const cfg = JSON.parse(
    relightConfig([hardSpot], {
      ambient: 0.45,
      normalStrength: 1.5,
      shadowStrength: 0.25,
      sampleDepth,
    }),
  );
  assert.equal(cfg.version, 2);
  assert.equal(cfg.normalStrength, 1.5);
  assert.equal(cfg.shadowStrength, 0.25);
  assert.equal(cfg.lights[0].type, "spot");
  assert.ok(Math.abs(cfg.lights[0].targetZ - 128 / 255) < 1e-4);
});

test("depth-marched cast shadows darken occluded background pixels when shadowStrength > 0", () => {
  const width = 32;
  const height = 16;
  const rgb = makeImageData(width, height, [128, 128, 128, 255]);
  const normals = makeImageData(width, height, encodeNormal(0, 0, 1));
  const depth = makeImageData(width, height, [0, 0, 0, 255]);
  for (let y = 0; y < height; y++) {
    for (let x = width / 2; x < width; x++) {
      const i = (y * width + x) * 4;
      depth.data[i] = 255;
      depth.data[i + 1] = 255;
      depth.data[i + 2] = 255;
    }
  }
  const { render } = createRelightEngine(rgb, normals, depth);
  const lamp = baseLight({ x: 0.95, y: 0.5, z: 0.65, radius: 2.0, intensity: 1.2 });

  const noShadow = new Uint8ClampedArray(
    render([lamp], { ambient: 0, normalStrength: 1, shadowStrength: 0 }).data,
  );
  const withShadow = new Uint8ClampedArray(
    render([lamp], { ambient: 0, normalStrength: 1, shadowStrength: 0.85 }).data,
  );

  const occluded = (8 * width + (width / 2 - 1)) * 4;
  assert.ok(
    withShadow[occluded] < noShadow[occluded] - 20,
    `expected shadow darkening next to foreground wall, got off=${noShadow[occluded]}, on=${withShadow[occluded]}`,
  );

  // Feathered shadow softens the background penumbra edge compared to 0% hard shadow
  const hard = new Uint8ClampedArray(
    render([lamp], { ambient: 0, normalStrength: 1, shadowStrength: 1.0, shadowSoftness: 0 }).data,
  );
  const soft = new Uint8ClampedArray(
    render([lamp], { ambient: 0, normalStrength: 1, shadowStrength: 1.0, shadowSoftness: 0.9 }).data,
  );
  let hardMaxStep = 0;
  let softMaxStep = 0;
  for (let x = 1; x < width / 2; x++) {
    const cur = (8 * width + x) * 4;
    const prev = (8 * width + x - 1) * 4;
    hardMaxStep = Math.max(hardMaxStep, Math.abs(hard[cur] - hard[prev]));
    softMaxStep = Math.max(softMaxStep, Math.abs(soft[cur] - soft[prev]));
  }
  assert.ok(
    softMaxStep < hardMaxStep,
    `expected soft shadow to have gentler gradient than hard shadow, got hard=${hardMaxStep}, soft=${softMaxStep}`,
  );
  // Foreground wall itself must not receive leaked shadow from background
  const wallCenter = (8 * width + (width - 4)) * 4;
  assert.ok(
    Math.abs(soft[wallCenter] - hard[wallCenter]) <= 1,
    `occluder must stay unshaded, got hard=${hard[wallCenter]}, soft=${soft[wallCenter]}`,
  );
});

test("readRelightGraph accepts both RelightingNode and ComfdexRelight and rejects KSampler", () => {
  const makeDoc = (lightType: string, includeSampler = false): WorkflowDocument => ({
    workflow: {
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "2": { class_type: "MoGeRender", inputs: { output: "depth" } },
      "3": { class_type: "MoGeRender", inputs: { output: "normal_opengl" } },
      "7": {
        class_type: lightType,
        inputs: { rgb: ["1", 0], normals: ["3", 0], depth: ["2", 0], lights_config: "{}" },
      },
      ...(includeSampler
        ? {
            "21": { class_type: "KSampler", inputs: {} },
            "11": { class_type: "SaveImage", inputs: { images: ["21", 0] } },
          }
        : {
            "11": { class_type: "SaveImage", inputs: { images: ["7", 0] } },
          }),
    },
    descriptor: {
      profiles: [{ id: "nkd-direct", model: "NKD", mode: "direct", selectors: [], controls: [] }],
    },
  });

  assert.equal(readRelightGraph(makeDoc("RelightingNode")).light, "7");
  assert.equal(readRelightGraph(makeDoc("ComfdexRelight")).light, "7");
  assert.throws(() => readRelightGraph(makeDoc("ComfdexRelight", true)), /入口已变化/);
});

test("depthEdge refines spot light separation across depth planes and skipResize avoids redundant ImageScale", () => {
  const width = 32;
  const height = 16;
  const rgb = makeImageData(width, height, [128, 128, 128, 255]);
  const normals = makeImageData(width, height, encodeNormal(0, 0, 1));
  const depth = makeImageData(width, height, [26, 26, 26, 255]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width / 2; x++) {
      const i = (y * width + x) * 4;
      depth.data[i] = 204;
      depth.data[i + 1] = 204;
      depth.data[i + 2] = 204;
    }
  }
  const { render, sampleDepth } = createRelightEngine(rgb, normals, depth);
  const spot = baseLight({
    type: "spot",
    x: 0.5,
    y: 0.5,
    z: 1.4,
    targetX: 0.25,
    targetY: 0.5,
    intensity: 1.5,
    radius: 2.5,
    spotAngle: 60,
    spotBlend: 0.1,
  });

  const noDepthEdge = new Uint8ClampedArray(
    render([spot], { ambient: 0, normalStrength: 1, shadowStrength: 0, depthEdge: 0 }).data,
  );
  const highDepthEdge = new Uint8ClampedArray(
    render([spot], { ambient: 0, normalStrength: 1, shadowStrength: 0, depthEdge: 0.8 }).data,
  );
  const bgPixel = (8 * width + (width / 2 + 2)) * 4;
  assert.ok(
    highDepthEdge[bgPixel] < noDepthEdge[bgPixel] - 15,
    `expected depthEdge to attenuate off-plane background, got off=${noDepthEdge[bgPixel]}, on=${highDepthEdge[bgPixel]}`,
  );

  const cfg = JSON.parse(
    relightConfig([spot], {
      ambient: 0.4,
      normalStrength: 1.5,
      depthEdge: 0.45,
      shadowStrength: 0,
      sampleDepth,
    }),
  );
  assert.equal(cfg.depthEdge, 0.45);

  const restored = restoreWorkflowOutputSize(
    {
      "1": { class_type: "LoadImage", inputs: { image: "full.png" } },
      "7": { class_type: "ComfdexRelight", inputs: { rgb: ["1", 0] } },
      "11": { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "out" } },
    },
    "1",
    "11",
    { JoinImageWithAlpha: {} },
    true,
    true,
  );
  assert.equal(Object.values(restored).some((n) => n.class_type === "ImageScale"), false);
  assert.equal(restored.comfdex_return_alpha.class_type, "JoinImageWithAlpha");
  assert.deepEqual(restored.comfdex_return_alpha.inputs.image, ["7", 0]);
  assert.deepEqual(restored.comfdex_return_alpha.inputs.alpha, ["1", 1]);
  assert.deepEqual(restored["11"].inputs.images, ["comfdex_return_alpha", 0]);
});

test("16-bit PNG encode/decode, prepareResult, putDocumentPixels, and graph upgrade preserve full 16-bit precision", async () => {
  // 1. Consecutive 1-LSB 16-bit values (all map to identical 8-bit value 64, proving zero 8-bit quantization)
  const w = 8;
  const h = 2;
  const src = new Uint16Array(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    src[p * 4] = 16384 + p; // 16384..16399 (every single value would collapse to 64 in 8-bit!)
    src[p * 4 + 1] = 32768 + p * 3;
    src[p * 4 + 2] = 50000 - p * 7;
    src[p * 4 + 3] = p === 0 ? 0 : p === 1 ? 32769 : 65535;
  }
  const bounds = { x: 0, y: 0, width: w, height: h };
  const placed = placePixels16(src, w, h, 4, bounds, bounds);
  assert.deepEqual(placed, src);

  const pngRgba16 = encodePng16(placed, w, h, 4);
  assert.equal(pngRgba16[24], 16, "IHDR bit depth must be 16");
  assert.equal(pngRgba16[25], 6, "Translucent 16-bit PNG must use RGBA colorType 6");

  const decoded = decodePng(pngRgba16);
  assert.ok(decoded.pixels16, "decodePng must populate pixels16 for 16-bit PNG");
  assert.deepEqual(decoded.pixels16, src);

  // prepareResult exact-copy keeps 16-bit values untouched
  const prepared = prepareResult(decoded, bounds, bounds);
  assert.ok(prepared.pixels16);
  // Alpha 0 pixel is zeroed by prepareResult; non-zero alpha pixels retain exact 16-bit LSBs
  for (let p = 1; p < w * h; p++) {
    for (let c = 0; c < 4; c++) {
      assert.equal(prepared.pixels16[p * 4 + c], src[p * 4 + c]);
    }
  }

  // Opaque 16-bit encodes compactly as RGB (colorType 2) and decodes with alpha = 65535
  const opaque = new Uint16Array(src);
  for (let p = 0; p < w * h; p++) opaque[p * 4 + 3] = 65535;
  const pngRgb16 = encodePng16(opaque, w, h, 4);
  assert.equal(pngRgb16[24], 16);
  assert.equal(pngRgb16[25], 2, "Opaque 16-bit PNG should omit redundant alpha channel");
  assert.deepEqual(decodePng(pngRgb16).pixels16, opaque);

  // putDocumentPixels writes native 16-bit Uint16Array directly without 8-bit * 257 quantization
  const writes: Uint16Array[] = [];
  const ps: any = {
    imaging: {
      async createImageDataFromBuffer(data: any, options: any) {
        assert.ok(data instanceof Uint16Array);
        assert.equal(options.fullRange, true);
        writes.push(data);
        return { data, dispose() {} };
      },
      async putPixels() {},
    },
  };
  await putDocumentPixels(ps, { id: 1, bitsPerChannel: "bitDepth16" }, 2, decoded, { x: 0, y: 0 });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], src);

  // Graph upgrade swaps LoadImage/SaveImage -> ComfdexLoadImage16/ComfdexSaveImage16 & strips LoadImage upload widget
  const baseGraph = {
    "1": { class_type: "LoadImage", inputs: { image: "in16.png", upload: "image" } },
    "7": { class_type: "ComfdexRelight", inputs: { rgb: ["1", 0] } },
    "11": { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "out16" } },
  };
  const upgraded = upgradeRelightGraphTo16Bit(baseGraph, "1", "11", {
    ComfdexLoadImage16: {},
    ComfdexSaveImage16: {},
  });
  assert.equal(upgraded["1"].class_type, "ComfdexLoadImage16");
  assert.deepEqual(upgraded["1"].inputs, { image: "in16.png" });
  assert.equal(upgraded["11"].class_type, "ComfdexSaveImage16");
  assert.deepEqual(upgraded["11"].inputs, { images: ["7", 0], filename_prefix: "out16" });

  // Without 16-bit nodes in catalog, safely stays on standard 8-bit LoadImage/SaveImage
  const fallback = upgradeRelightGraphTo16Bit(baseGraph, "1", "11", {});
  assert.equal(fallback["1"].class_type, "LoadImage");
  assert.equal(fallback["11"].class_type, "SaveImage");
});

test("relight supports softbox, directional sun/moon, dark-guarded specular, portrait catchlight, and Multiply+Screen layers", () => {
  const width = 48;
  const height = 48;
  const rgb = makeImageData(width, height, [160, 160, 160, 255]);
  // Dark left half (RGB=10, e.g. black hair) vs bright right half (RGB=180, e.g. skin)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const v = x < width / 2 ? 10 : 180;
      rgb.data[i] = rgb.data[i + 1] = rgb.data[i + 2] = v;
    }
  }
  const normals = makeImageData(width, height, encodeNormal(0, 0, 1));
  const depth = makeImageData(width, height, [128, 128, 128, 255]);
  const { render, sampleDepth } = createRelightEngine(rgb, normals, depth);

  // 1. Dark-area anti-gray guard suppresses specular lift on dark hair vs bright skin
  const sun = baseLight({
    type: "directional",
    azimuth: 0,
    elevation: 0,
    intensity: 1.0,
    specular: 1.0,
    roughness: 0.25,
    color: "#ffffff",
  });
  const lightOnly = new Uint8ClampedArray(
    render([sun], {
      ambient: 0.4,
      normalStrength: 1.0,
      shadowStrength: 0,
      viewMode: "light",
    }).data,
  );
  const shadowOnly = new Uint8ClampedArray(
    render([sun], {
      ambient: 0.4,
      normalStrength: 1.0,
      shadowStrength: 0,
      viewMode: "shadow",
    }).data,
  );
  const comp = new Uint8ClampedArray(
    render([sun], {
      ambient: 0.4,
      normalStrength: 1.0,
      shadowStrength: 0,
      viewMode: "final",
    }).data,
  );
  const darkPx = (24 * width + 10) * 4;
  const brightPx = (24 * width + 36) * 4;
  assert.ok(
    lightOnly[darkPx] < lightOnly[brightPx] * 0.5,
    `dark-area anti-gray guard should limit specular on dark pixels: dark=${lightOnly[darkPx]}, bright=${lightOnly[brightPx]}`,
  );

  // 2. Exact Multiply + Screen PS layer identity: Screen(base * shadow, light) == composite
  for (const idx of [darkPx, brightPx]) {
    const b = rgb.data[idx] / 255;
    const s = shadowOnly[idx] / 255;
    const l = lightOnly[idx] / 255;
    const recomposed = Math.round((b * s + (1 - b * s) * l) * 255);
    assert.ok(
      Math.abs(recomposed - comp[idx]) <= 2,
      `Screen(base*shadow, light) must match composite: got ${recomposed} vs ${comp[idx]}`,
    );
  }

  // 3. Softbox (area) widens diffuse wrap smoothly past the point-light terminator
  const grazingNormals = makeImageData(width, height, encodeNormal(0.28, 0, 0.96));
  const softEngine = createRelightEngine(
    makeImageData(width, height, [160, 160, 160, 255]),
    grazingNormals,
    depth,
  );
  const sidePoint = baseLight({ type: "point", x: 0.0, y: 0.5, z: 0.56, radius: 2.0, intensity: 1.5 });
  const sideArea = baseLight({
    type: "area",
    x: 0.0,
    y: 0.5,
    z: 0.56,
    radius: 2.0,
    areaSize: 1.4,
    intensity: 1.5,
  });
  const ptVal = softEngine.render([sidePoint], { ambient: 0, normalStrength: 1, shadowStrength: 0 }).data[(24 * width + 24) * 4];
  const areaVal = softEngine.render([sideArea], { ambient: 0, normalStrength: 1, shadowStrength: 0 }).data[(24 * width + 24) * 4];
  assert.ok(areaVal > ptVal + 5, `softbox wrap should illuminate grazing angles more smoothly: area=${areaVal}, point=${ptVal}`);

  // 4. Portrait catchlight brightens inside iris and stays clipped above the upper eyelid
  const darkIris = makeImageData(width, height, [20, 20, 20, 255]);
  const eyeEngine = createRelightEngine(darkIris, normals, depth);
  const eyes = [
    { x: 0.35, y: 0.5, radius: 0.16 },
    { x: 0.7, y: 0.5, radius: 0.16 },
  ];
  const keyLamp = baseLight({ type: "area", x: 0.4, y: 0.35, z: 1.2, intensity: 1.5, areaSize: 0.6 });
  const withEye = new Uint8ClampedArray(
    eyeEngine.render([keyLamp], {
      ambient: 0.5,
      normalStrength: 1,
      shadowStrength: 0,
      eyes,
      catchlight: { shape: "auto", brightness: 1.4, size: 0.3, softness: 0.1 },
      viewMode: "light",
    }).data,
  );
  const withoutEye = new Uint8ClampedArray(
    eyeEngine.render([keyLamp], {
      ambient: 0.5,
      normalStrength: 1,
      shadowStrength: 0,
      viewMode: "light",
    }).data,
  );
  let maxEyeBoost = 0;
  for (let y = 18; y <= 30; y++) {
    for (let x = 11; x <= 23; x++) {
      const idx = (y * width + x) * 4;
      maxEyeBoost = Math.max(maxEyeBoost, withEye[idx] - withoutEye[idx]);
    }
  }
  assert.ok(maxEyeBoost > 40, `expected bright catchlight inside iris, got maxEyeBoost=${maxEyeBoost}`);
  // Outside the iris (far corner) must be untouched by catchlight
  assert.equal(withEye[0], withoutEye[0]);

  // 5. Directional 2D pin <-> angle round-trip and config serialization
  const pin = directionalPinFromAngles(35, 40);
  const back = directionalAnglesFromPin(pin.x, pin.y);
  assert.ok(Math.abs(back.azimuth - 35) <= 1 && Math.abs(back.elevation - 40) <= 1);
  const cfg = JSON.parse(
    relightConfig([sideArea, sun], {
      ambient: 0.45,
      normalStrength: 1.1,
      shadowStrength: 0.3,
      eyes,
      catchlight: { shape: "box", brightness: 1.1, size: 0.25, softness: 0.12 },
      sampleDepth,
    }),
  );
  assert.equal(cfg.lights[0].type, "area");
  assert.equal(cfg.lights[0].areaSize, 1.4);
  assert.equal(cfg.lights[1].type, "directional");
  assert.equal(cfg.lights[1].specular, 1.0);
  assert.equal(cfg.eyes.length, 2);
  assert.equal(cfg.catchlight.shape, "box");
});

test("client-side renderRelightLayerPair produces exact 8-bit and 16-bit Multiply+Screen layers with bokeh protection and catchlights", () => {
  const w = 32;
  const h = 32;
  const px8 = new Uint8Array(w * h * 4);
  const px16 = new Uint16Array(w * h * 4);
  const normPx = new Uint8Array(w * h * 4);
  const depthPx = new Uint8Array(w * h * 4);
  const confPx = new Uint8Array(w * h * 4);
  const flatN = encodeNormal(0, 0, 1);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      // Left half dark (hair), right half mid-bright (skin), with fine 16-bit ramp
      const v16 = x < w / 2 ? 2570 + x * 7 : 40000 + y * 23;
      const v8 = Math.round((v16 * 255) / 65535);
      const a16 = x === 0 && y === 0 ? 32768 : 65535;
      px16[i] = px16[i + 1] = px16[i + 2] = v16;
      px16[i + 3] = a16;
      px8[i] = px8[i + 1] = px8[i + 2] = v8;
      px8[i + 3] = Math.round((a16 * 255) / 65535);

      // Sharp normal step on top half vs flat bottom half
      const n = x < w / 2 ? encodeNormal(-0.4, 0, 0.9) : flatN;
      normPx[i] = n[0];
      normPx[i + 1] = n[1];
      normPx[i + 2] = n[2];
      normPx[i + 3] = 255;

      depthPx[i] = depthPx[i + 1] = depthPx[i + 2] = 128;
      depthPx[i + 3] = 255;

      // Low confidence (bokeh foreground) on top half, high confidence on bottom half
      const confVal = y < h / 2 ? 12 : 245;
      confPx[i] = confPx[i + 1] = confPx[i + 2] = confVal;
      confPx[i + 3] = 255;
    }
  }

  const sun = baseLight({
    type: "directional",
    azimuth: 45,
    elevation: 25,
    intensity: 1.5,
    specular: 0.9,
    roughness: 0.25,
    color: "#fff4e0",
  });
  const eyes = [{ x: 0.72, y: 0.72, radius: 0.14 }];
  const opts = {
    ambient: 0.35,
    normalStrength: 1.2,
    shadowStrength: 0,
    eyes,
    catchlight: { shape: "round" as const, brightness: 1.3, size: 0.3, softness: 0.1 },
  };

  // 1. 16-bit with confidence bokeh protection
  const res16 = renderRelightLayerPair(
    { width: w, height: h, pixels: px8, pixels16: px16 },
    {
      normals: { width: w, height: h, pixels: normPx },
      depth: { width: w, height: h, pixels: depthPx },
      confidence: { width: w, height: h, pixels: confPx },
    },
    [sun],
    opts,
  );
  assert.ok(res16.shadowLayer.pixels16, "shadowLayer must preserve 16-bit buffer");
  assert.ok(res16.lightLayer.pixels16, "lightLayer must preserve 16-bit buffer");
  assert.equal(res16.shadowLayer.pixels16[3], 32768, "16-bit alpha must be preserved");
  assert.equal(res16.lightLayer.pixels16[3], 32768, "16-bit alpha must be preserved");

  // Confidence-weighted bokeh smoothing softens the seam jump on low-confidence rows (y=6) vs high-confidence rows (y=24)
  const lowConfLeft = res16.lightLayer.pixels16[(6 * w + (w / 2 - 2)) * 4];
  const lowConfRight = res16.lightLayer.pixels16[(6 * w + (w / 2 + 1)) * 4];
  const highConfLeft = res16.lightLayer.pixels16[(24 * w + (w / 2 - 2)) * 4];
  const highConfRight = res16.lightLayer.pixels16[(24 * w + (w / 2 + 1)) * 4];
  assert.ok(
    Math.abs(lowConfRight - lowConfLeft) < Math.abs(highConfRight - highConfLeft),
    `low-confidence bokeh region should have gentler seam transition: low=${Math.abs(lowConfRight - lowConfLeft)}, high=${Math.abs(highConfRight - highConfLeft)}`,
  );

  // Dark left hair pixel stays protected against specular gray wash compared to bright right skin
  const darkIdx = (24 * w + 6) * 4;
  const brightIdx = (24 * w + 26) * 4;
  assert.ok(res16.lightLayer.pixels16[darkIdx] < res16.lightLayer.pixels16[brightIdx] * 0.5);

  // Portrait catchlight boosts inside the eye marker on full-res light layer
  const eyeCenter = (Math.round(0.72 * (h - 1)) * w + Math.round(0.72 * (w - 1))) * 4;
  const noEye16 = renderRelightLayerPair(
    { width: w, height: h, pixels: px8, pixels16: px16 },
    {
      normals: { width: w, height: h, pixels: normPx },
      depth: { width: w, height: h, pixels: depthPx },
      confidence: { width: w, height: h, pixels: confPx },
    },
    [sun],
    { ...opts, eyes: [] },
  );
  let maxEyeDelta = 0;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const idx = eyeCenter + (dy * w + dx) * 4;
      maxEyeDelta = Math.max(
        maxEyeDelta,
        res16.lightLayer.pixels16[idx] - noEye16.lightLayer.pixels16![idx],
      );
    }
  }
  assert.ok(maxEyeDelta > 5000, `expected strong 16-bit portrait catchlight boost, got ${maxEyeDelta}`);

  // 2. 8-bit without confidence returns 8-bit layers matching Multiply + Screen reconstruction
  const res8 = renderRelightLayerPair(
    { width: w, height: h, pixels: px8 },
    {
      normals: { width: w, height: h, pixels: normPx },
      depth: { width: w, height: h, pixels: depthPx },
    },
    [sun],
    { ...opts, eyes: [] },
  );
  assert.equal(res8.shadowLayer.pixels16, undefined);
  assert.equal(res8.lightLayer.pixels16, undefined);
  assert.equal(res8.shadowLayer.pixels[3], Math.round((32768 * 255) / 65535));
  assert.ok(res8.lightLayer.pixels[brightIdx] > 0);
  assert.ok(res8.shadowLayer.pixels[darkIdx] < 255);
});

test("a strong side light stays on the near surface without a bright background fringe", () => {
  const width = 96, height = 32;
  const image = (color: [number, number, number, number]) => ({
    width, height, pixels: new Uint8Array(makeImageData(width, height, color).data),
  });
  const base = image([100, 100, 100, 255]);
  const normals = image(encodeNormal(0, 0, 1));
  const depth = image([20, 20, 20, 255]);
  const confidence = image([255, 255, 255, 255]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (x < 48) {
        normals.pixels.set(encodeNormal(0.93, 0, 0.36), i);
        depth.pixels.set([185, 185, 185, 255], i);
        if (x >= 43) base.pixels.set([240, 240, 240, 255], i);
      }
      if (x >= 45 && x <= 50) confidence.pixels.set([64, 64, 64, 255], i);
    }
  }
  const lamp = baseLight({type: "directional", azimuth: 90, elevation: 0,
    intensity: 4, specular: 0.8});
  const passes = { normals, depth, confidence };
  const options = { ambient: 0.45, normalStrength: 1, shadowStrength: 0 };
  const {lightLayer, shadowLayer} = renderRelightLayerPair(base, passes, [lamp], options);
  const pixel = (x: number) => {
    const i = (width * 16 + x) * 4;
    const dark = base.pixels[i] * shadowLayer.pixels[i] / 255;
    return dark + (255 - dark) * lightLayer.pixels[i] / 255;
  };
  assert.ok(Math.abs(pixel(48) - pixel(82)) < 2, "background must not borrow light");
  assert.ok(pixel(47) < 240 && pixel(47) > 180, "bright rim rolls off gradually");
  assert.ok(pixel(10) > 150, "interior lighting remains strong");
  const neutral = renderRelightLayerPair(base, passes, [], {...options, ambient: 1});
  assert.ok(neutral.lightLayer.pixels.every((v,i) => i%4 === 3 || v === 0));
  assert.ok(neutral.shadowLayer.pixels.every(v => v === 255));
  normals.pixels.set(image(encodeNormal(0, 0, 1)).pixels);
  const front = renderRelightLayerPair(base, passes, [{...lamp, azimuth: 0, specular: 0}], options);
  assert.equal(front.lightLayer.pixels[48*4], front.lightLayer.pixels[82*4],
    "no dark outline on a front-facing backdrop");
});



test("environment lighting reaches the unlit side and preserves legacy parallel lights", () => {
  const rgb = makeImageData(4, 2, [130, 130, 130, 255]);
  const normals = makeImageData(4, 2, encodeNormal(-1, 0, 0));
  normals.data.set(encodeNormal(1, 0, 0), 4);
  const depth = makeImageData(4, 2, [100,100,100,255]);
  const e = createRelightEngine(rgb, normals, depth);
  const sun = baseLight({ type: "directional", intensity: 1, azimuth: 90, elevation: 0 });
  const options = { ambient: 0, normalStrength: 1, shadowStrength: 0 };
  assert.equal(e.render([sun], options).data[0], 0);
  const sky = { ...sun, skyMix: 0.7 };
  const frame = e.render([sky], options);
  assert.ok(frame.data[0] >= 14 && frame.data[0] <= 16);
  assert.ok(frame.data[4] > frame.data[0]);
  assert.equal(JSON.parse(relightConfig([sky], options)).lights[0].skyMix, 0.7);
  assert.equal(JSON.parse(relightConfig([sun], options)).lights[0].skyMix, undefined);
});


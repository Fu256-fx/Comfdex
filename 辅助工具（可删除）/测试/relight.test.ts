import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createRelightEngine,
  readRelightGraph,
  relightConfig,
} from "../../src/ui/relight-preview";
import {
  restoreWorkflowOutputSize,
  upgradeRelightGraphTo16Bit,
} from "../../src/core/workflow-output-size";
import { encodePng16, placePixels16 } from "../../src/core/image-input";
import { decodePng, prepareResult } from "../../src/core/image-result";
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

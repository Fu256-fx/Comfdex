import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defaultState, restoreState } from "../../src/core/config";
import { encodePng } from "../../src/core/image-input";
import { analyzePair } from "../../src/vendor/natural-color/algorithm.js";
import {
  captureColorReference,
  readColorSample,
} from "../../src/host/natural-color";
import { writeResult } from "../../src/host/write-result";
import { writeCloudSelection } from "../../src/host/write-cloud-selection";
import { CloudJobs } from "../../src/host/cloud-jobs";
import { BasicJobs, LocalJob } from "../../src/host/basic-jobs";
import type { ApiWorkflow } from "../../src/types";
import type { NaturalColorResult } from "../../src/core/natural-color";
import {
  DEFAULT_NATURAL_COLOR_SETTINGS,
  normalizeNaturalColorSettings,
  naturalColorMessage,
} from "../../src/core/natural-color";
import { SdpppPhotoshop } from "../../src/host/sdppp";
import { encodeBase64 } from "../../src/core/base64";

const region = { x: 24, y: 16, width: 64, height: 64 };
function sample(shift = 0, alpha = true) {
  const data = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y++)
    for (let x = 0; x < 64; x++) {
      const v = 45 + Math.floor(x * 1.8 + y * 0.8);
      data.set(
        [
          v + shift,
          v + 3 - Math.floor(shift / 2),
          v - 2 + Math.floor(shift / 3),
          alpha ? 255 : 0,
        ],
        (y * 64 + x) * 4,
      );
    }
  return data;
}

function host(
  options: {
    failMake?: number;
    failRollback?: boolean;
    transparent?: boolean;
    noReference?: boolean;
    wrapModal?: boolean;
    flatReference?: boolean;
    dropCurvesOnMake?: boolean;
    dropCurvesOnSet?: boolean;
    dropCurvesOnMaskDelete?: boolean;
  } = {},
) {
  const calls: any[] = [];
  const layers: any[] = [{ id: 1, name: "原图", pixels: sample() }];
  let id = 1,
    made = 0;
  let saved: any[] = [];
  const selection = { bounds: { left: 24, top: 16, right: 88, bottom: 80 } };
  const document: any = {
    id: 7,
    title: "验收副本",
    width: 128,
    height: 96,
    mode: "RGB",
    layers,
    activeLayers: [layers[0]],
    selection,
    async createLayer({ name }: any) {
      const layer = { id: ++id, name };
      layers.push(layer);
      document.activeLayers = [layer];
      calls.push({ type: "result", id: layer.id });
      return layer;
    },
  };
  const source = {
    id: 7,
    name: document.title,
    width: 128,
    height: 96,
    sessionId: "test",
    layerIds: [1],
  };
  const ps: any = {
    app: { documents: [document], activeDocument: document },
    constants: {
      DocumentMode: { RGB: "RGB" },
      BlendMode: { COLOR: "color", LUMINOSITY: "luminosity" },
    },
    core: {
      async executeAsModal(run: any) {
        calls.push({ type: "modal" });
        try {
          return await run({
            hostControl: {
              async suspendHistory() {
                saved = layers.slice();
                calls.push({ type: "suspend" });
                return 99;
              },
              async resumeHistory(_token: number, commit: boolean) {
                calls.push({ type: "resume", commit });
                if (!commit) {
                  if (options.failRollback) throw Error("rollback rejected");
                  layers.splice(0, layers.length, ...saved);
                  document.activeLayers = [layers[0]];
                }
              },
            },
          });
        } catch (error) {
          if (options.wrapModal) throw Error("UXP wrapped error");
          throw error;
        }
      },
    },
    imaging: {
      async putLayerMask({ layerID, imageData, targetBounds, replace }: any) {
        calls.push({
          type: "mask",
          layerID,
          targetBounds,
          replace,
          pixels: imageData.pixels.slice(),
        });
      },
      async getPixels(request: any) {
        calls.push({ type: "read", request, layerCount: layers.length });
        if (request.layerID === undefined && options.noReference)
          throw Error("read denied");
        const data =
          request.layerID === undefined
            ? options.flatReference
              ? new Uint8Array(64 * 64 * 4).map((_, index) =>
                  index % 4 === 3 ? 255 : 128,
                )
              : sample(0, !options.transparent)
            : layers.find((l) => l.id === request.layerID).pixels;
        return {
          sourceBounds: request.sourceBounds,
          imageData: {
            width: 64,
            height: 64,
            components: 4,
            async getData() {
              return data;
            },
            dispose() {
              calls.push({ type: "dispose-read" });
            },
          },
        };
      },
      async getSelection(request: any) {
        return {
          sourceBounds: request.sourceBounds,
          imageData: {
            width: 64,
            height: 64,
            components: 1,
            async getData() {
              const mask = new Uint8Array(4096).fill(255);
              mask[0] = 0;
              mask[1] = 128;
              return mask;
            },
            dispose() {},
          },
        };
      },
      async createImageDataFromBuffer(pixels: Uint8Array) {
        return {
          pixels,
          dispose() {
            calls.push({ type: "dispose-write" });
          },
        };
      },
      async putPixels({ layerID, imageData }: any) {
        layers.find((l) => l.id === layerID).pixels = imageData.pixels.slice();
      },
    },
    action: {
      async batchPlay(commands: any[]) {
        const c = commands[0];
        calls.push(c);
        if (c._obj === "select")
          document.activeLayers = [
            layers.find((l) => l.id === c._target[0]._id),
          ];
        if (c._obj === "make" && c.new?._class === "channel") {
          document.activeLayers[0].hasUserMask = true;
          return [{ _obj: "make" }];
        }
        if (c._obj === "make") {
          made++;
          if (made === options.failMake)
            return [{ _obj: "error", message: "test correction failed" }];
          const layer = {
            id: ++id,
            name: c.using.name,
            grouped: c.using.group,
            hasUserMask: true,
            adjustment:
              c.using.type._obj === "curves" && options.dropCurvesOnMake
                ? [{ _obj: "curves", adjustment: [] }]
                : [structuredClone(c.using.type)],
          };
          layers.push(layer);
          document.activeLayers = [layer];
        }
        if (c._obj === "set") {
          const layer = layers.find((l) => l.id === c._target[0]._id);
          if (!options.dropCurvesOnSet)
            layer.adjustment = [structuredClone(c.to)];
        }
        if (c._obj === "get") {
          const layer = layers.find((l) => l.id === c._target[0]._id);
          const adjustment = structuredClone(layer.adjustment);
          for (const type of adjustment ?? [])
            for (const channel of type.adjustment ?? [])
              if (channel.channel._value === "green")
                channel.channel._value = "grain";
          return [{ hasUserMask: layer.hasUserMask, adjustment }];
        }
        if (c._obj === "delete") {
          const layer = document.activeLayers[0];
          layer.hasUserMask = false;
          if (
            options.dropCurvesOnMaskDelete &&
            layer.adjustment?.[0]?._obj === "curves"
          )
            layer.adjustment = [{ _obj: "curves", adjustment: [] }];
        }
        return [{ _obj: c._obj }];
      },
    },
  };
  return { ps, document, source, calls, layers, selection };
}

test("natural color preserves the author's algorithm hash and restores default-on while retaining explicit off", () => {
  const algorithm = readFileSync(
    path.resolve(process.cwd(), "../src/vendor/natural-color/algorithm.js"),
  );
  assert.equal(
    createHash("sha256").update(algorithm).digest("hex"),
    "7449779be22d379c1244062e1f42fdfe8187d9a99d81c1d6c07b6826d6c5a4b0",
  );
  assert.equal(defaultState().config.naturalColor, true);
  const old = defaultState();
  delete old.config.naturalColor;
  assert.equal(restoreState(old).config.naturalColor, true);
  old.config.naturalColor = false;
  assert.equal(restoreState(old).config.naturalColor, false);
});

test("real natural-color algorithm reduces known aligned RGB cast without changing source buffers", () => {
  const reference = { data: sample(), width: 64, height: 64, components: 4 };
  const target = { ...reference, data: sample(12) };
  const original = target.data.slice();
  const analysis = analyzePair(reference, target, {
    fullFrame: false,
    includeActionAnalysis: false,
    edgeSides: { left: true, top: true, right: true, bottom: true },
  });
  let before = 0,
    after = 0;
  for (let p = 0; p < target.data.length; p += 4)
    for (let c = 0; c < 3; c++) {
      const value = target.data[p + c],
        curve = analysis.curves[c];
      const upper = Math.max(
        1,
        curve.findIndex((point) => point.horizontal >= value),
      );
      const a = curve[upper - 1],
        b = curve[upper];
      const fixed =
        a.vertical +
        ((b.vertical - a.vertical) * (value - a.horizontal)) /
          (b.horizontal - a.horizontal);
      before += Math.abs(value - reference.data[p + c]);
      after += Math.abs(fixed - reference.data[p + c]);
    }
  assert.ok(analysis.stableCount >= 350);
  assert.ok(after < before * 0.5, `cast error ${before} -> ${after}`);
  assert.deepEqual(target.data, original);
});

test("enabled write freezes composite before insertion, creates two clipped editable curves and commits once", async () => {
  const h = host();
  const pixels = sample(12),
    original = pixels.slice();
  let color: NaturalColorResult | undefined;
  const result = await writeResult(
    h.ps,
    "test",
    h.source,
    region,
    { width: 64, height: 64, pixels },
    "test",
    {
      naturalColor: true,
      onNaturalColor: (r) => {
        color = r;
      },
    },
  );
  assert.equal(result, 2);
  assert.equal(color?.status, "applied");
  assert.equal(h.calls.filter((c) => c.type === "modal").length, 1);
  assert.deepEqual(
    h.calls.filter((c) => c.type === "resume"),
    [{ type: "resume", commit: true }],
  );
  const reads = h.calls.filter((c) => c.type === "read");
  assert.equal(reads[0].request.layerID, undefined);
  assert.equal(reads[0].layerCount, 1);
  assert.equal(reads[1].request.layerID, 2);
  assert.deepEqual(
    reads[0].request.sourceBounds,
    reads[1].request.sourceBounds,
  );
  assert.equal(h.layers.length, 4);
  assert.deepEqual(
    h.layers.slice(2).map((l) => [l.grouped, l.blendMode, l.hasUserMask]),
    [
      [true, "color", false],
      [true, "luminosity", false],
    ],
  );
  assert.equal(h.document.activeLayers[0].id, result);
  assert.equal(h.document.selection, h.selection);
  assert.deepEqual(h.layers[1].pixels, original);
  assert.deepEqual(pixels, original);
  assert.equal(h.calls.filter((c) => c.type === "dispose-read").length, 2);
});

test("curve write verifies Photoshop's stored channels and points, including its green/grain alias", async () => {
  const h = host();
  await writeResult(
    h.ps,
    "test",
    h.source,
    region,
    { width: 64, height: 64, pixels: sample(12) },
    "test",
    { naturalColor: true },
  );
  assert.equal(h.calls.filter((c) => c._obj === "set").length, 0);
  const makes = h.calls.filter((c) => c._obj === "make");
  for (const make of makes) {
    const layer = h.layers.find((l) => l.name === make.using.name);
    assert.deepEqual(layer.adjustment, [make.using.type]);
    assert.ok(
      h.calls.filter((c) => c._obj === "get" && c._target[0]._id === layer.id)
        .length >= 2,
    );
  }
});

test("empty curves on creation or after mask removal are explicitly repaired and read back", async () => {
  for (const options of [
    { dropCurvesOnMake: true },
    { dropCurvesOnMaskDelete: true },
  ]) {
    const h = host(options);
    let color: NaturalColorResult | undefined;
    await writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { width: 64, height: 64, pixels: sample(12) },
      "test",
      {
        naturalColor: true,
        onNaturalColor: (r) => {
          color = r;
        },
      },
    );
    assert.equal(color?.status, "applied");
    assert.equal(h.calls.filter((c) => c._obj === "set").length, 2);
    for (const make of h.calls.filter((c) => c._obj === "make")) {
      const layer = h.layers.find((l) => l.name === make.using.name);
      assert.deepEqual(layer.adjustment, [make.using.type]);
    }
  }
});

test("persistent empty curves roll back the result instead of reporting a successful calibration", async () => {
  const h = host({ dropCurvesOnMake: true, dropCurvesOnSet: true });
  let reported = false;
  await assert.rejects(
    writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { width: 64, height: 64, pixels: sample(12) },
      "test",
      {
        naturalColor: true,
        onNaturalColor: () => {
          reported = true;
        },
      },
    ),
    /未保存计算出的曲线点/,
  );
  assert.equal(reported, false);
  assert.equal(h.layers.length, 1);
  assert.deepEqual(
    h.calls.filter((c) => c.type === "resume").map((c) => c.commit),
    [false],
  );
});

test("outpaint feedback stays concise even when curve diagnostics are available", () => {
  const message = naturalColorMessage({
    status: "applied",
    layerIds: [3, 4],
    mode: "precisionCurves",
    curveAdjustment: { color: 2, tone: 1 },
  });
  assert.equal(message, "已完成自然校色。");
});

test("off performs no reference reads or color mutations; transparent references skip while keeping returned pixels", async () => {
  const off = host();
  let state: NaturalColorResult | undefined;
  await writeResult(
    off.ps,
    "test",
    off.source,
    region,
    { width: 64, height: 64, pixels: sample(12) },
    "test",
    {
      naturalColor: false,
      onNaturalColor: (r) => {
        state = r;
      },
    },
  );
  assert.equal(state?.status, "off");
  assert.equal(off.layers.length, 2);
  assert.equal(
    off.calls.filter((c) => c.type === "read" || c._obj === "make").length,
    0,
  );
  for (const settings of [{ transparent: true }, { noReference: true }]) {
    const h = host(settings);
    await writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { width: 64, height: 64, pixels: sample(12) },
      "test",
      {
        naturalColor: true,
        onNaturalColor: (r) => {
          state = r;
        },
      },
    );
    assert.equal(state?.status, "skipped");
    assert.equal(h.layers.length, 2);
    assert.deepEqual(
      h.calls.filter((c) => c.type === "resume"),
      [{ type: "resume", commit: true }],
    );
  }
});

test("correction write failure rolls back result and first curve; retry creates only one stack", async () => {
  const h = host({ failMake: 2 });
  const run = () =>
    writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { width: 64, height: 64, pixels: sample(12) },
      "test",
      { naturalColor: true },
    );
  await assert.rejects(run, /回写失败/);
  assert.equal(h.layers.length, 1);
  assert.deepEqual(
    h.calls.filter((c) => c.type === "resume"),
    [{ type: "resume", commit: false }],
  );
  await run();
  assert.equal(h.layers.length, 4);
  const blocked = host({ failMake: 2, failRollback: true, wrapModal: true });
  await assert.rejects(
    () =>
      writeResult(
        blocked.ps,
        "test",
        blocked.source,
        region,
        { width: 64, height: 64, pixels: sample(12) },
        "test",
        { naturalColor: true },
      ),
    (error: any) => error.code === "PS_ROLLBACK",
  );
});

test("wrong-document writes do not read or mutate color and post-commit feedback cannot turn success into retry", async () => {
  const h = host();
  await assert.rejects(
    () =>
      writeResult(
        h.ps,
        "test",
        { ...h.source, id: 999 },
        region,
        { width: 64, height: 64, pixels: sample(12) },
        "test",
        { naturalColor: true },
      ),
    /文档已切换/,
  );
  assert.equal(h.layers.length, 1);
  assert.equal(h.calls.filter((c) => c.type === "read").length, 0);
  await writeResult(
    h.ps,
    "test",
    h.source,
    region,
    { width: 64, height: 64, pixels: sample(12) },
    "test",
    {
      naturalColor: true,
      onNaturalColor() {
        throw Error("feedback error");
      },
    },
  );
  assert.equal(h.layers.length, 4);
});

test("bounded sampling pads trimmed native coordinates with transparency and disposes buffers", async () => {
  let disposed = 0;
  const ps = {
    imaging: {
      async getPixels(request: any) {
        assert.ok(request.targetSize.width <= 360);
        assert.ok(request.targetSize.height <= 360);
        return {
          sourceBounds: { left: 500, top: 0, right: 1000, bottom: 1000 },
          imageData: {
            width: 180,
            height: 360,
            components: 3,
            getData: async () => new Uint8Array(180 * 360 * 3).fill(100),
            dispose() {
              disposed++;
            },
          },
        };
      },
    },
  };
  const result = await readColorSample(ps, 7, {
    x: 0,
    y: 0,
    width: 1000,
    height: 1000,
  });
  assert.equal(result.width, 360);
  assert.equal(result.height, 360);
  assert.equal(result.data[3], 0);
  assert.equal(result.data[359 * 4 + 3], 255);
  assert.equal(disposed, 1);
});

test("cloud return uses same correction transaction, preserves selection alpha and deduplicates both result and curves", async () => {
  const h = host();
  const pixels = sample(12);
  const png = encodePng(pixels, 64, 64, 4);
  const receipt = await writeCloudSelection(
    h.ps,
    "test",
    {} as any,
    png,
    "image/png",
    true,
  );
  assert.equal(receipt.naturalColor?.status, "applied");
  assert.equal(h.layers[1].pixels[3], 0);
  assert.equal(h.layers[1].pixels[7], 128);
  assert.equal(h.document.selection, h.selection);
  assert.equal(h.calls.filter((c) => c.type === "modal").length, 1);
  const second = host();
  const name = "comfdex-01234567-89ab-cdef-0123-456789abcdef-cloud.png";
  const jobs = new CloudJobs(
    second.ps,
    {
      folder: async () => ({
        getEntries: async () => [
          { name, isFile: true, getMetadata: async () => ({}) },
        ],
      }),
      read: async () => ({ file: {}, bytes: png }),
    } as any,
    async () => ({}) as any,
  );
  const restored = await jobs.restoreLatest();
  const first = await jobs.writeSelection(
    restored!.id,
    "one-click",
    "test",
    true,
  );
  const duplicate = await jobs.writeSelection(
    restored!.id,
    "one-click",
    "test",
    false,
  );
  assert.deepEqual(duplicate, first);
  assert.equal(second.layers.length, 4);
  assert.equal(second.calls.filter((c) => c.type === "modal").length, 1);
});

test("cloud color matching does not fit generated detail to a uniform gray placeholder", async () => {
  const h = host({ flatReference: true });
  const image = sample(12);
  const receipt = await writeCloudSelection(
    h.ps,
    "test",
    {} as any,
    encodePng(image, 64, 64, 4),
    "image/png",
    {
      naturalColor: true,
      naturalColorSettings: DEFAULT_NATURAL_COLOR_SETTINGS,
    },
  );
  assert.equal(receipt.naturalColor?.status, "skipped");
  assert.match(receipt.naturalColor?.reason ?? "", /纯色|变化|参考/);
  assert.equal(
    h.layers.length,
    2,
    "keep the result without incorrect color or tone layers",
  );
  assert.equal(h.layers[1].pixels[4], image[4]);
});

test("cloud result targets the original document and retains its captured selection after editing", async () => {
  const h = host();
  const another = { id: 44, width: 128, height: 96 };
  h.ps.app.documents.push(another);
  h.ps.app.activeDocument = another;
  h.document.selection = null;
  const mask = new Uint8Array(64 * 64).fill(255);
  mask[0] = 0;
  mask[1] = 128;
  const source = {
    document: h.source,
    bounds: { x: 24, y: 16, width: 64, height: 64 },
    mask,
    colorReference: {
      sample: { data: sample(0), width: 64, height: 64, components: 4 },
    },
  };
  const png = encodePng(sample(12), 64, 64, 4);
  const receipt = await writeCloudSelection(
    h.ps,
    "test",
    {} as any,
    png,
    "image/png",
    true,
    source,
  );
  assert.equal(receipt.documentId, h.document.id);
  assert.deepEqual(receipt.bounds, source.bounds);
  assert.equal(receipt.naturalColor?.status, "applied");
  assert.deepEqual([h.layers[1].pixels[3], h.layers[1].pixels[7]], [0, 128]);
  assert.equal(h.ps.app.activeDocument, another);
  assert.equal(h.document.selection, null);
  assert.equal(
    h.calls.filter(
      (call) => call.type === "read" && call.request.layerID === undefined,
    ).length,
    0,
  );
  h.ps.app.documents = [another];
  await assert.rejects(
    writeCloudSelection(
      h.ps,
      "test",
      {} as any,
      png,
      "image/png",
      true,
      source,
    ),
    {
      code: "PS_DOCUMENT_CHANGED",
    },
  );
  assert.equal(h.layers.length, 4);
});

test("basic outpaint without real generated overlap skips rather than creating empty curves", async () => {
  const h = host();
  const output = sample(12);
  const canvas = { x: 0, y: 0, width: 128, height: 96 };
  const original = (x: number, y: number) =>
    x >= region.x &&
    x < region.x + region.width &&
    y >= region.y &&
    y < region.y + region.height
      ? [128, 128, 128, 255]
      : [
          40 + ((x * 3 + y) % 140),
          43 + ((x * 3 + y) % 140),
          38 + ((x * 3 + y) % 140),
          255,
        ];
  h.ps.imaging.getPixels = async (request: any) => {
    h.calls.push({ type: "read", request });
    const b = request.sourceBounds;
    const width = request.targetSize?.width ?? b.right - b.left;
    const height = request.targetSize?.height ?? b.bottom - b.top;
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const px = Math.floor(
          b.left + ((x + 0.5) * (b.right - b.left)) / width,
        );
        const py = Math.floor(
          b.top + ((y + 0.5) * (b.bottom - b.top)) / height,
        );
        const localX = px - region.x,
          localY = py - region.y;
        const inside = localX >= 0 && localY >= 0 && localX < 64 && localY < 64;
        const resultLayer = h.layers.find((layer: any) =>
          layer.name?.startsWith("Comfdex"),
        );
        data.set(
          inside && resultLayer
            ? [
                ...resultLayer.pixels.subarray(
                  (localY * 64 + localX) * 4,
                  (localY * 64 + localX) * 4 + 4,
                ),
              ]
            : original(px, py),
          (y * width + x) * 4,
        );
      }
    return {
      sourceBounds: b,
      level: 0,
      imageData: {
        width,
        height,
        components: 4,
        getData: async () => data,
        dispose() {},
      },
    };
  };
  const jobs = new LocalJob(h.ps, "test", undefined, async () => ({
    naturalColor: true,
    naturalColorSettings: DEFAULT_NATURAL_COLOR_SETTINGS,
  }));
  const excluded = new Uint8Array(canvas.width * canvas.height);
  for (let y = region.y; y < region.y + region.height; y++)
    excluded.fill(
      255,
      y * canvas.width + region.x,
      y * canvas.width + region.x + region.width,
    );
  Object.assign(jobs, {
    job: { id: "outpaint-color", toolId: "outpaint", status: "writing" },
    captured: { document: h.source, region: canvas, mask: excluded },
    target: region,
    result: { width: 64, height: 64, pixels: output },
  });
  await (jobs as any).write("智能扩图");
  assert.equal(jobs.get()?.status, "completed");
  assert.equal(h.calls.filter((call: any) => call._obj === "make").length, 0);
  assert.match(jobs.get()?.message ?? "", /真实校色参考未加载/);
  assert.deepEqual(h.layers[1].pixels, output);
  const reads = h.calls.filter((call: any) => call.type === "read");
  assert.equal(
    reads.length,
    0,
    "unchanged original pixels must not become a self-calibration source",
  );
});

test("real generated overlap produces nonidentity outpaint curves; neutral pairs and disabled color preserve the workflow result", async () => {
  for (const [shift, enabled, deep] of [
    [12, true],
    [12, true, true],
    [0, true],
    [12, false],
  ] as const) {
    const h = host();
    const main = sample(3),
      raw = sample(shift),
      reference = sample();
    const pair = new Uint8Array(128 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      pair.set(reference.subarray(y * 64 * 4, (y + 1) * 64 * 4), y * 128 * 4);
      pair.set(raw.subarray(y * 64 * 4, (y + 1) * 64 * 4), (y * 128 + 64) * 4);
    }
    const downloads: string[] = [];
    const jobs = new LocalJob(h.ps, "test", undefined, async () => ({
      naturalColor: enabled,
      naturalColorSettings: deep
        ? deepSettings
        : DEFAULT_NATURAL_COLOR_SETTINGS,
    }));
    Object.assign(jobs, {
      job: { id: "generated-overlap", toolId: "outpaint", status: "writing" },
      captured: {
        document: h.source,
        region: { x: 0, y: 0, width: 128, height: 96 },
      },
      target: region,
      result: { width: 64, height: 64, pixels: main },
      outpaintCalibration: {
        rawNode: "raw",
        pairNode: "pair",
        rawAsset: { filename: "raw.png" },
        pairAsset: { filename: "pair.png" },
      },
      client: {
        download: async (asset: any) => {
          downloads.push(asset.filename);
          return asset.filename === "raw.png"
            ? encodePng(raw, 64, 64, 4)
            : encodePng(pair, 128, 64, 4);
        },
      },
    });
    await (jobs as any).write("智能扩图");
    assert.equal(jobs.get()?.status, "completed");
    const adjustments = h.calls.filter((call: any) => call._obj === "make");
    if (enabled && shift) {
      assert.ok(adjustments.length > 0);
      const tone = adjustments.find((call: any) =>
        call.using.name.includes("明暗"),
      );
      assert.equal(
        tone.using.type.adjustment[0].channel._value,
        "composite",
        "show the actual outpaint tone adjustment in Photoshop's RGB master curve",
      );
      assert.ok(
        adjustments.some((call: any) =>
          call.using.type.adjustment.some((channel: any) =>
            channel.curve.some(
              (point: any) => Math.abs(point.vertical - point.horizontal) > 0.5,
            ),
          ),
        ),
      );
      assert.deepEqual(
        h.layers[1].pixels,
        raw,
        "adjustments use the raw generation, avoiding double correction with the baked seam match",
      );
      assert.equal(jobs.get()?.naturalColorResults?.[0].status, "applied");
      assert.equal(
        jobs.get()?.naturalColorResults?.[0].mode,
        "precisionCurves",
      );
    } else {
      assert.equal(adjustments.length, 0);
      assert.deepEqual(h.layers[1].pixels, main);
      assert.equal(
        jobs.get()?.naturalColorResults?.[0].status,
        enabled ? "skipped" : "off",
      );
    }
    assert.equal(downloads.length, enabled ? 2 : 0);
    assert.equal(h.calls.filter((call: any) => call.type === "read").length, 0);
  }
});

test("basic outpaint requests pre-composite generated overlap and writes actual corrections through the owned task", async () => {
  const h = host();
  const graph = {
    input: {
      class_type: "LoadImage",
      inputs: { image: "old.png" },
      _meta: { title: "#主图" },
    },
    prepare: {
      class_type: "LMSelectionOutpaintPrepare",
      inputs: { image: ["input", 0], mask: ["input", 1], mode: "4MP处理" },
    },
    generated: { class_type: "Generated", inputs: { image: ["prepare", 0] } },
    composite: {
      class_type: "LMSelectionOutpaintComposite",
      inputs: {
        image: ["generated", 0],
        original: ["input", 0],
        region: ["prepare", 4],
        color_strength: 0.35,
      },
    },
    save: {
      class_type: "SaveImage",
      inputs: { images: ["composite", 0], filename_prefix: "original" },
    },
  };
  const catalog: any = {
    LoadImage: {
      input: { required: { image: ["STRING"] } },
      output: ["IMAGE", "MASK"],
    },
    LoadImageMask: {
      input: { required: { image: ["STRING"], channel: [["red"]] } },
      output: ["MASK"],
    },
    LMSelectionOutpaintPrepare: {
      input: {
        required: { image: ["IMAGE"], mask: ["MASK"], mode: [["4MP处理"]] },
      },
      output: ["IMAGE", "MASK", "INT", "INT", "LM_SELECTION_OUTPAINT", "MASK"],
    },
    Generated: { input: { required: { image: ["IMAGE"] } }, output: ["IMAGE"] },
    LMSelectionOutpaintComposite: {
      input: {
        required: {
          image: ["IMAGE"],
          original: ["IMAGE"],
          region: ["LM_SELECTION_OUTPAINT"],
          color_strength: ["FLOAT"],
        },
      },
      output: ["IMAGE", "IMAGE"],
    },
    ComfdexSelectionOutput: {
      input: {
        required: {
          image: ["IMAGE"],
          mask: ["MASK"],
          x: ["INT"],
          y: ["INT"],
          width: ["INT"],
          height: ["INT"],
        },
      },
      output: ["IMAGE"],
    },
    ComfdexOutpaintColorProbe: {
      input: {
        required: {
          image: ["IMAGE"],
          original: ["IMAGE"],
          region: ["LM_SELECTION_OUTPAINT"],
          x: ["INT"],
          y: ["INT"],
          width: ["INT"],
          height: ["INT"],
        },
      },
      output: ["IMAGE", "IMAGE"],
    },
    SaveImage: {
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
      output_node: true,
    },
    PreviewImage: {
      input: { required: { images: ["IMAGE"] } },
      output_node: true,
    },
  };
  const ref = sample(),
    raw = sample(12),
    pair = new Uint8Array(128 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    pair.set(ref.subarray(y * 256, (y + 1) * 256), y * 512);
    pair.set(raw.subarray(y * 256, (y + 1) * 256), y * 512 + 256);
  }
  let submitted: any,
    uploads = 0;
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url: any, init?: any) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/object_info") return Response.json(catalog);
    if (parsed.pathname === "/upload/image")
      return Response.json({
        name: `outpaint-${++uploads}.png`,
        subfolder: "",
      });
    if (parsed.pathname === "/prompt") {
      submitted = JSON.parse(init.body).prompt;
      return Response.json({ prompt_id: "outpaint-owned" });
    }
    if (parsed.pathname === "/history/outpaint-owned")
      return Response.json({
        "outpaint-owned": {
          status: { completed: true, status_str: "success" },
          outputs: {
            save: {
              images: [{ filename: "main.png", subfolder: "", type: "output" }],
            },
            comfdex_outpaint_color_raw: {
              images: [{ filename: "raw.png", subfolder: "", type: "temp" }],
            },
            comfdex_outpaint_color_pair: {
              images: [{ filename: "pair.png", subfolder: "", type: "temp" }],
            },
          },
        },
      });
    if (parsed.pathname === "/view")
      return new Response(
        parsed.searchParams.get("filename") === "pair.png"
          ? encodePng(pair, 128, 64, 4)
          : encodePng(
              parsed.searchParams.get("filename") === "raw.png"
                ? raw
                : sample(3),
              64,
              64,
              4,
            ),
      );
    throw Error(`Unexpected test endpoint ${parsed.pathname}`);
  };
  try {
    const jobs = new BasicJobs(h.ps, "test", undefined, async () => true);
    jobs.start({
      requestId: "outpaint-probe",
      toolId: "outpaint",
      url: "http://localhost:8189",
      path: "",
      workflowText: JSON.stringify(graph),
      profileId: "",
      values: [],
      fullReference: false,
      repairGrid: false,
    });
    await waitForJob(jobs, "completed");
    assert.deepEqual(submitted.comfdex_outpaint_color_probe.inputs.image, [
      "generated",
      0,
    ]);
    assert.deepEqual(submitted.comfdex_outpaint_color_probe.inputs.original, [
      "input",
      0,
    ]);
    assert.deepEqual(submitted.comfdex_outpaint_color_probe.inputs.region, [
      "prepare",
      4,
    ]);
    assert.equal(submitted.composite.inputs.color_strength, 0.35);
    assert.equal(jobs.get()?.naturalColorResults?.[0].status, "applied");
    assert.deepEqual(h.layers[1].pixels, raw);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("cloud normal references preserve both correction modes and all saved strengths", async () => {
  for (const mode of ["precisionCurves", "actionLayers"] as const) {
    const h = host();
    const receipt = await writeCloudSelection(
      h.ps,
      "test",
      {} as any,
      encodePng(sample(12), 64, 64, 4),
      "image/png",
      {
        naturalColor: true,
        naturalColorSettings: {
          mode,
          colorStrength: 37,
          toneStrength: 62,
          atmosphere: 0,
          selectAdjustment: true,
        },
      },
    );
    assert.equal(receipt.naturalColor?.status, "applied");
    assert.equal(receipt.naturalColor?.mode, mode);
    assert.equal(
      h.layers.find((layer: any) => layer.blendMode === "color").opacity,
      37,
    );
    assert.equal(
      h.layers.find((layer: any) => layer.blendMode === "luminosity").opacity,
      62,
    );
    assert.equal(
      h.document.activeLayers[0].id,
      receipt.naturalColor?.layerIds?.at(-1),
    );
  }
});

test("outpaint excludes new pixels even when the gray extension covers most of the canvas", async () => {
  const width = 128,
    height = 96;
  const original = new Uint8Array(width * height * 4);
  const generated = new Uint8Array(original.length);
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const known = x < 8 || y < 8;
      const value = 50 + ((x * 3 + y) % 120);
      original.set(
        known ? [value, value + 3, value - 2, 255] : [128, 128, 128, 255],
        offset,
      );
      generated.set(
        known
          ? [value, value + 3, value - 2, 255]
          : [100 + ((x + y) % 55), 112 + (x % 30), 105 + (y % 35), 255],
        offset,
      );
      mask[y * width + x] = known ? 0 : 255;
    }
  const bounds = { x: 0, y: 0, width, height };
  const ps = {
    imaging: {
      getPixels: async (request: any) => ({
        sourceBounds: request.sourceBounds,
        imageData: {
          width,
          height,
          components: 4,
          getData: async () => original,
          dispose() {},
        },
      }),
    },
  };
  const reference = await captureColorReference(ps, { id: 7 }, bounds, mask);
  const analysis = analyzePair(
    reference.sample!,
    { data: generated, width, height, components: 4 },
    { fullFrame: true, includeActionAnalysis: false, edgeSides: {} },
  );
  assert.ok(
    Math.max(
      ...analysis.tone.curve.map((point) =>
        Math.abs(point.vertical - point.horizontal),
      ),
    ) <= 2,
  );
  assert.ok(
    analysis.stableCount > 350,
    "known original context supplies the evidence",
  );
});

function customFixture(switchDocument = false) {
  const h = host();
  const graph: ApiWorkflow = {
    main: {
      class_type: "LoadImage",
      inputs: { image: "old-main.png" },
      _meta: { comfdex_mask: "old-mask.png" },
    },
    reference: {
      class_type: "LoadImage",
      inputs: { image: "keep-reference.png" },
    },
    comfdex_mask_main: {
      class_type: "LoadImageMask",
      inputs: { image: "old-mask.png", channel: "red" },
      _meta: { title: ".Comfdex 图像遮罩" },
    },
    alpha: {
      class_type: "JoinImageWithAlpha",
      inputs: { image: ["main", 0], alpha: ["comfdex_mask_main", 0] },
    },
    a: {
      class_type: "SaveImage",
      inputs: { images: ["reference", 0], filename_prefix: "keep-prefix" },
    },
    z: {
      class_type: "SaveImage",
      inputs: { images: ["alpha", 0], filename_prefix: "original-prefix" },
    },
  };
  const catalog = {
    GetImageSize: {
      input: { required: { image: ["IMAGE"] } },
      output: ["INT", "INT"],
    },
    ImageScale: {
      input: {
        required: {
          image: ["IMAGE"],
          upscale_method: [["lanczos"]],
          width: ["INT"],
          height: ["INT"],
          crop: [["disabled"]],
        },
      },
      output: ["IMAGE"],
    },
    LoadImage: {
      input: { required: { image: ["STRING"] } },
      output: ["IMAGE", "MASK"],
    },
    LoadImageMask: {
      input: { required: { image: ["STRING"], channel: [["red"]] } },
      output: ["MASK"],
    },
    JoinImageWithAlpha: {
      input: { required: { image: ["IMAGE"], alpha: ["MASK"] } },
      output: ["IMAGE"],
    },
    SaveImage: {
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
      output_node: true,
    },
  };
  let submitted: any,
    submissions = 0,
    uploads = 0;
  const downloads: string[] = [];
  const png = encodePng(sample(12), 64, 64, 4);
  const fetcher = async (url: any, init?: any) => {
    const address = new URL(String(url));
    if (address.pathname === "/object_info") return Response.json(catalog);
    if (address.pathname === "/upload/image") {
      uploads++;
      return Response.json({ name: `upload-${uploads}.png`, subfolder: "" });
    }
    if (address.pathname === "/prompt") {
      submissions++;
      submitted = JSON.parse(init.body).prompt;
      return Response.json({ prompt_id: "custom-owned" });
    }
    if (address.pathname === "/history/custom-owned") {
      if (switchDocument) h.ps.app.activeDocument = { ...h.document, id: 999 };
      return Response.json({
        "custom-owned": {
          status: { completed: true, status_str: "success" },
          outputs: {
            a: {
              images: [
                { filename: "wrong.png", subfolder: "", type: "output" },
              ],
            },
            z: {
              images: [
                { filename: "selected.png", subfolder: "", type: "output" },
              ],
            },
          },
        },
      });
    }
    if (address.pathname === "/view") {
      downloads.push(address.searchParams.get("filename")!);
      return new Response(png);
    }
    throw Error(`unexpected endpoint ${address.pathname}`);
  };
  return {
    ...h,
    graph,
    fetcher,
    inspect: () => ({ submitted, submissions, uploads, downloads }),
  };
}
async function waitForJob(jobs: BasicJobs, status: string) {
  const deadline = Date.now() + 3000;
  while (jobs.get()?.status !== status && Date.now() < deadline) {
    if (jobs.get()?.status === "failed") throw Error(jobs.get()?.message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(jobs.get()?.status, status, jobs.get()?.message);
}

test("custom editing runs the selected output, refreshes PS main and mask, preserves other references and applies natural color", async () => {
  const h = customFixture();
  const originalFetch = globalThis.fetch;
  const source = JSON.stringify(h.graph);
  globalThis.fetch = h.fetcher;
  try {
    const jobs = new BasicJobs(h.ps, "test", undefined, async () => true);
    const request = {
      requestId: "custom-on",
      toolId: "workflow",
      url: "http://localhost:8189",
      path: "",
      workflowText: source,
      profileId: "",
      values: [],
      fullReference: false,
      workflowInputNodes: ["main"],
      workflowOutputNode: "z",
    };
    const first = jobs.start(request);
    assert.equal(jobs.start(request).id, first.id);
    await waitForJob(jobs, "completed");
    const calls = h.inspect();
    assert.equal(calls.submissions, 1);
    assert.equal(calls.uploads, 2);
    assert.equal(calls.submitted.main.inputs.image, "upload-1.png");
    assert.equal(
      calls.submitted.comfdex_mask_main.inputs.image,
      "upload-2.png",
    );
    assert.deepEqual(calls.submitted.reference, h.graph.reference);
    assert.deepEqual(calls.submitted.a, h.graph.a);
    assert.equal(calls.submitted.z.inputs.filename_prefix, "Comfdex/workflow");
    assert.deepEqual(calls.downloads, ["selected.png"]);
    assert.equal(JSON.stringify(h.graph), source);
    assert.equal(h.layers.length, 4);
    assert.match(jobs.get()!.message, /已完成自然校色/);
    assert.equal(h.layers[1].pixels[3], 0);
    assert.equal(h.layers[1].pixels[7], 128);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("selection-required imported workflows honor natural color for selection and document returns", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const outputRange of ["selection", "document"] as const) {
      for (const { enabled, mode, preserveColor } of [
        { enabled: true, mode: "precisionCurves", preserveColor: false },
        { enabled: true, mode: "actionLayers", preserveColor: false },
        { enabled: false, mode: "precisionCurves", preserveColor: false },
        { enabled: true, mode: "precisionCurves", preserveColor: true },
      ] as const) {
        const h = customFixture();
        const getPixels = h.ps.imaging.getPixels;
        h.ps.imaging.getPixels = async (request: any) => {
          const result = await getPixels(request);
          if (outputRange === "document" && request.layerID !== undefined) {
            result.imageData.width = h.document.width;
            result.imageData.height = h.document.height;
          }
          return result;
        };
        globalThis.fetch = h.fetcher;
        const jobs = new BasicJobs(h.ps, "test", undefined, async () => ({
          naturalColor: enabled,
          naturalColorSettings: { ...DEFAULT_NATURAL_COLOR_SETTINGS, mode },
        }));
        jobs.start({
          requestId: `selection-required-${outputRange}-${enabled}-${mode}-${preserveColor}`,
          toolId: "workflow",
          url: "http://localhost:8189",
          path: "",
          workflowText: JSON.stringify(h.graph),
          profileId: "",
          values: [],
          fullReference: true,
          workflowSelectionRequired: true,
          workflowOutputRange: outputRange,
          workflowPreserveColor: preserveColor,
          workflowInputNodes: ["main"],
          workflowOutputNode: "z",
        });
        await waitForJob(jobs, "completed");
        const applied = enabled && !preserveColor;
        const color = jobs.get()!.naturalColorResults?.[0];
        assert.equal(
          color?.status,
          applied ? "applied" : "off",
          `${outputRange} return must honor the saved natural color switch: ${jobs.get()!.message}`,
        );
        if (applied) assert.equal(color?.mode, mode);
        // v1.8.3 fits B=0/C=0 for the full-document action fixture.
        // A neutral brightness layer would have no effect.
        const balanceOnly =
          mode === "actionLayers" && outputRange === "document";
        assert.equal(h.layers.length, applied ? (balanceOnly ? 3 : 4) : 2);
        if (balanceOnly) {
          assert.equal(h.layers[2].adjustment[0]._obj, "colorBalance");
          assert.ok(
            h.layers[2].adjustment[0].midtoneLevels.some(
              (n: number) => n !== 0,
            ),
          );
        }
        assert.equal(h.inspect().submissions, 1);
        assert.deepEqual(h.inspect().submitted.reference, h.graph.reference);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("custom result retry honors latest off preference without resubmitting or adding color layers", async () => {
  const h = customFixture(true);
  const originalFetch = globalThis.fetch;
  let enabled = true;
  globalThis.fetch = h.fetcher;
  try {
    const jobs = new BasicJobs(h.ps, "test", undefined, async () => enabled);
    const job = jobs.start({
      requestId: "custom-retry",
      toolId: "workflow",
      url: "http://localhost:8189",
      path: "",
      workflowText: JSON.stringify(h.graph),
      profileId: "",
      values: [],
      fullReference: false,
      workflowInputNodes: ["main"],
      workflowOutputNode: "z",
    });
    await waitForJob(jobs, "write-pending");
    assert.equal(h.layers.length, 1);
    enabled = false;
    h.ps.app.activeDocument = h.document;
    await jobs.retry(job.id);
    await waitForJob(jobs, "completed");
    assert.equal(h.inspect().submissions, 1);
    assert.equal(h.layers.length, 2);
    assert.doesNotMatch(jobs.get()!.message, /已完成自然校色/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("custom workflows can retain all original inputs and reject invalid return targets before PS mutation", async () => {
  const h = customFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = h.fetcher;
  try {
    const jobs = new BasicJobs(h.ps, "test");
    const request = {
      requestId: "custom-original",
      toolId: "workflow",
      url: "http://localhost:8189",
      path: "",
      workflowText: JSON.stringify(h.graph),
      profileId: "",
      values: [],
      fullReference: false,
      workflowInputNodes: [],
      workflowOutputNode: "z",
    };
    jobs.start(request);
    await waitForJob(jobs, "completed");
    assert.equal(h.inspect().uploads, 0);
    assert.equal(h.inspect().submitted.main.inputs.image, "old-main.png");
    assert.equal(h.layers.length, 2);
    const before = h.layers.length;
    jobs.start({
      ...request,
      requestId: "bad-output",
      workflowOutputNode: "reference",
    });
    await waitForJob(jobs, "failed");
    assert.equal(h.layers.length, before);
    assert.equal(h.inspect().submissions, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("color detail preferences normalize safely and survive config restore without shared default mutations", () => {
  const defaults = defaultState();
  assert.deepEqual(
    defaults.config.naturalColorSettings,
    DEFAULT_NATURAL_COLOR_SETTINGS,
  );
  defaults.config.naturalColorSettings!.colorStrength = 7;
  assert.equal(defaultState().config.naturalColorSettings!.colorStrength, 100);
  const input = {
    mode: "actionLayers",
    colorStrength: 24,
    toneStrength: 63,
    atmosphere: 45,
    selectAdjustment: true,
  } as const;
  defaults.config.naturalColorSettings = { ...input };
  assert.deepEqual(restoreState(defaults).config.naturalColorSettings, input);
  assert.deepEqual(
    normalizeNaturalColorSettings({
      mode: "invalid",
      colorStrength: Infinity,
      toneStrength: -5,
      atmosphere: 151,
    }),
    { ...DEFAULT_NATURAL_COLOR_SETTINGS, toneStrength: 0, atmosphere: 100 },
  );
});

test("both correction modes honor individual strengths and select-adjustment preference without changing returned bytes", async () => {
  for (const mode of ["precisionCurves", "actionLayers"] as const) {
    const h = host();
    const pixels = sample(12);
    await writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { width: 64, height: 64, pixels },
      "settings",
      {
        naturalColor: true,
        naturalColorSettings: {
          ...DEFAULT_NATURAL_COLOR_SETTINGS,
          mode,
          colorStrength: 25,
          toneStrength: 65,
          selectAdjustment: true,
        },
      },
    );
    const types = h.calls
      .filter((c) => c._obj === "make")
      .map((c) => c.using.type._obj);
    for (const layer of h.layers.slice(2))
      assert.match(layer.name, /^吻君 · 自然校色 · .+ \[T2\]$/);
    assert.deepEqual(
      types,
      mode === "precisionCurves"
        ? ["curves", "curves"]
        : ["brightnessEvent", "colorBalance"],
    );
    assert.deepEqual(
      h.layers.slice(2).map((l) => l.opacity),
      mode === "precisionCurves" ? [25, 65] : [65, 25],
    );
    assert.equal(h.document.activeLayers[0].id, h.layers[3].id);
    assert.deepEqual(h.layers[1].pixels, pixels);
  }
  const onlyTone = host();
  await writeResult(
    onlyTone.ps,
    "test",
    onlyTone.source,
    region,
    { width: 64, height: 64, pixels: sample(12) },
    "tone",
    {
      naturalColor: true,
      naturalColorSettings: {
        ...DEFAULT_NATURAL_COLOR_SETTINGS,
        colorStrength: 0,
        atmosphere: 100,
      },
    },
  );
  assert.equal(onlyTone.layers.length, 3);
  assert.equal(onlyTone.layers[2].blendMode, "luminosity");
  assert.ok(onlyTone.layers[2].opacity < 100);
  const none = host();
  let color: NaturalColorResult | undefined;
  await writeResult(
    none.ps,
    "test",
    none.source,
    region,
    { width: 64, height: 64, pixels: sample(12) },
    "none",
    {
      naturalColor: true,
      naturalColorSettings: {
        ...DEFAULT_NATURAL_COLOR_SETTINGS,
        colorStrength: 0,
        toneStrength: 0,
      },
      onNaturalColor: (result) => {
        color = result;
      },
    },
  );
  assert.equal(none.layers.length, 2);
  assert.match(color?.reason ?? "", /均为 0%/);
});

test("lossless custom single and batch returns honor color switch and preserve raw result pixels and batch reference", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const count of [1, 2]) {
      const h = customFixture();
      globalThis.fetch = async (url: any, init?: any) => {
        const response = await h.fetcher(url, init);
        if (String(url).includes("/history/") && count === 2) {
          const body = await response.json();
          body["custom-owned"].outputs.z.images.push({
            filename: "second.png",
            subfolder: "",
            type: "output",
          });
          return Response.json(body);
        }
        return response;
      };
      const jobs = new BasicJobs(h.ps, "test", undefined, async () => ({
        naturalColor: true,
        naturalColorSettings: {
          ...DEFAULT_NATURAL_COLOR_SETTINGS,
          colorStrength: 40,
        },
      }));
      jobs.start({
        requestId: `lossless-color-${count}`,
        toolId: "workflow",
        url: "http://localhost:8189",
        path: "",
        workflowText: JSON.stringify(h.graph),
        profileId: "",
        values: [],
        fullReference: false,
        workflowInputNodes: ["main"],
        workflowOutputNode: "z",
        workflowPrimaryInputNode: "main",
        losslessWorkflow: true,
      });
      await waitForJob(jobs, "completed");
      assert.equal(h.layers.length, 1 + count * 3);
      assert.equal(jobs.get()!.naturalColorResults!.length, count);
      assert.ok(
        jobs
          .get()!
          .naturalColorResults!.every((color) => color.status === "applied"),
      );
      const resultLayers = h.layers.filter((layer) =>
        layer.name?.startsWith("Comfdex"),
      );
      assert.equal(resultLayers.length, count);
      for (const layer of resultLayers)
        assert.deepEqual(layer.pixels, sample(12));
      // One initial PS capture plus exactly one frozen batch reference.
      assert.equal(
        h.calls.filter(
          (c) => c.type === "read" && c.request.layerID === undefined,
        ).length,
        2,
      );
      assert.equal(h.inspect().submissions, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SDPPP direct image return creates editable correction layers for each new result and rolls back all on write failure", async () => {
  const params = {
    document_identify: "### Active Document ###",
    new_layer_name: "Comfdex · SDPPP",
    layer_identifies: ["### New Layer ###", "### New Layer ###"],
    image_blobs: [0, 1].map(() => ({
      pngData: {
        comfdexBase64: encodeBase64(encodePng(sample(12), 64, 64, 4)),
      },
    })),
    boundaries: [0, 1].map(() => ({
      left: region.x,
      top: region.y,
      width: region.width,
      height: region.height,
    })),
  };
  const h = host();
  const reports: NaturalColorResult[] = [];
  const direct = new SdpppPhotoshop(h.ps, async () => ({
    naturalColor: true,
    onNaturalColor: (color) => reports.push(color),
  }));
  const receipt = (await direct.call("sendImages", params)) as any;
  assert.equal(receipt.layers.length, 2);
  assert.equal(h.layers.length, 7);
  assert.ok(reports.every((color) => color.status === "applied"));
  assert.equal(reports.length, 2);
  assert.equal(
    h.calls.filter((c) => c.type === "read" && c.request.layerID === undefined)
      .length,
    1,
  );
  assert.deepEqual(
    h.calls.filter((c) => c.type === "resume"),
    [{ type: "resume", commit: true }],
  );
  const fail = host({ failMake: 3 });
  const deepHost = host();
  const deepReports: NaturalColorResult[] = [];
  const deepDirect = new SdpppPhotoshop(deepHost.ps, async () => ({
    naturalColor: true,
    naturalColorSettings: deepSettings,
    onNaturalColor: (color) => deepReports.push(color),
  }));
  await deepDirect.call("sendImages", params);
  assert.deepEqual(
    deepReports.map((r) => r.mode),
    ["deepMatch", "deepMatch"],
  );
  assert.equal(
    deepHost.calls.filter(
      (c) => c.type === "read" && c.request.layerID === undefined,
    ).length,
    1,
  );
  const failedReports: NaturalColorResult[] = [];
  const failing = new SdpppPhotoshop(fail.ps, async () => ({
    naturalColor: true,
    onNaturalColor: (color) => failedReports.push(color),
  }));
  await assert.rejects(
    () => failing.call("sendImages", params),
    /test correction failed/,
  );
  assert.equal(fail.layers.length, 1);
  assert.deepEqual(failedReports, []);
  const cancelled = host();
  let allowed = true;
  const read = cancelled.ps.imaging.getPixels;
  cancelled.ps.imaging.getPixels = async (request: any) => {
    const response = await read(request);
    if (request.layerID === undefined) allowed = false;
    return response;
  };
  const guarded = new SdpppPhotoshop(
    cancelled.ps,
    async () => ({ naturalColor: true }),
    () => allowed,
  );
  await assert.rejects(() => guarded.call("sendImages", params), /任务已取消/);
  assert.equal(cancelled.layers.length, 1);
  assert.deepEqual(
    cancelled.calls.filter((c) => c.type === "resume"),
    [{ type: "resume", commit: false }],
  );
});

function pyramidFixture() {
  const bounds = { x: 1072, y: 864, width: 3336, height: 2272 };
  const width = 360,
    height = Math.round((bounds.height * width) / bounds.width);
  const pixels = (cast: boolean) => {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const v = 40 + Math.floor(x / 4 + y / 5);
        data.set(
          [
            v + (cast ? 12 : 0),
            v + 3 - (cast ? 6 : 0),
            v - 2 + (cast ? 4 : 0),
            255,
          ],
          (y * width + x) * 4,
        );
      }
    return data;
  };
  let disposed = 0;
  const reference = pixels(false),
    target = pixels(true);
  const ps = {
    imaging: {
      async getPixels(request: any) {
        const level = request.layerID === undefined ? 3 : 0;
        const factor = 2 ** level,
          b = request.sourceBounds;
        assert.deepEqual(request.targetSize, { width, height });
        return {
          level,
          sourceBounds: {
            left: b.left / factor,
            top: b.top / factor,
            right: b.right / factor,
            bottom: b.bottom / factor,
          },
          imageData: {
            width,
            height,
            components: 4,
            getData: async () =>
              request.layerID === undefined ? reference : target,
            dispose() {
              disposed++;
            },
          },
        };
      },
    },
  };
  return {
    ps,
    bounds,
    width,
    height,
    reference,
    target,
    disposed: () => disposed,
  };
}

test("Photoshop cache-level coordinates at a large offset preserve every reference sample instead of yielding an empty image", async () => {
  const f = pyramidFixture();
  const reference = await readColorSample(f.ps, 7, f.bounds);
  assert.deepEqual(reference.data, f.reference);
  assert.equal(reference.width, f.width);
  assert.equal(reference.height, f.height);
  assert.equal(
    reference.data.filter(
      (_, index) => index % 4 === 3 && reference.data[index] === 255,
    ).length,
    f.width * f.height,
  );
  assert.equal(f.disposed(), 1);
});

test("cached composite and full-resolution new layer align in document coordinates for the real author's matching algorithm", async () => {
  const f = pyramidFixture();
  const reference = await readColorSample(f.ps, 7, f.bounds);
  const target = await readColorSample(f.ps, 7, f.bounds, 9);
  assert.deepEqual(target.data, f.target);
  const result = analyzePair(reference, target, {
    fullFrame: false,
    includeActionAnalysis: false,
    edgeSides: { left: true, top: true, right: true, bottom: true },
  });
  assert.ok(result.stableCount >= 350);
  assert.equal(f.disposed(), 2);
});

test("trimmed cached layer keeps transparent padding in the correct half of the requested document rectangle", async () => {
  let disposed = false;
  const ps = {
    imaging: {
      async getPixels() {
        return {
          level: 2,
          sourceBounds: { left: 512, top: 192, right: 768, bottom: 704 },
          imageData: {
            width: 180,
            height: 360,
            components: 4,
            getData: async () => new Uint8Array(180 * 360 * 4).fill(255),
            dispose() {
              disposed = true;
            },
          },
        };
      },
    },
  };
  const sample = await readColorSample(
    ps,
    7,
    { x: 1024, y: 768, width: 2048, height: 2048 },
    9,
  );
  for (let y = 0; y < sample.height; y++)
    for (let x = 0; x < sample.width; x++)
      assert.equal(
        sample.data[(y * sample.width + x) * 4 + 3],
        x < 180 ? 0 : 255,
      );
  assert.equal(disposed, true);
});
const deepSettings = {
  ...DEFAULT_NATURAL_COLOR_SETTINGS,
  mode: "deepMatch",
} as const;

test("deep match aligns trimmed cache levels and writes each local mask at the actual return position", async () => {
  const h = host();
  const state = defaultState();
  state.config.naturalColorSettings = deepSettings;
  assert.equal(
    restoreState(state).config.naturalColorSettings?.mode,
    "deepMatch",
  );
  const getPixels = h.ps.imaging.getPixels;
  const requestBounds = { x: 8, y: 4, width: 112, height: 88 };
  h.ps.imaging.getPixels = async (request: any) => {
    const read = await getPixels(request);
    const level = request.layerID ? 1 : 2;
    const scale = 2 ** level;
    assert.equal(request.applyAlpha, false);
    assert.equal(request.componentSize, undefined);
    const data = request.layerID ? sample(12) : sample();
    read.imageData.getData = async ({ fullRange }: any) => {
      assert.equal(fullRange, false);
      return Uint16Array.from(data, (v) => Math.round((v * 32768) / 255));
    };
    return {
      ...read,
      level,
      sourceBounds: {
        left: region.x / scale,
        top: region.y / scale,
        width: region.width / scale,
        height: region.height / scale,
      },
    };
  };
  h.document.bitsPerChannel = 16;
  let result: NaturalColorResult | undefined;
  const pixels = new Uint8Array(requestBounds.width * requestBounds.height * 4);
  await writeResult(
    h.ps,
    "test",
    h.source,
    requestBounds,
    { ...requestBounds, pixels },
    "deep",
    {
      naturalColor: true,
      naturalColorSettings: {
        ...deepSettings,
        toneStrength: 0,
        colorStrength: 0,
      },
      onNaturalColor: (value) => {
        result = value;
      },
    },
  );
  assert.equal(result?.status, "applied", result?.reason);
  assert.equal(result?.mode, "deepMatch");
  assert.deepEqual(
    result?.layerIds,
    h.layers.slice(2).map((layer) => layer.id),
  );
  assert.ok(
    h.layers.slice(2).every((layer) => layer.grouped && layer.opacity === 100),
  );
  for (const layer of h.layers.slice(2))
    assert.match(layer.name, /^吻君｜深度 .+ \[T2\]$/);
  const masks = h.calls.filter((c) => c.type === "mask");
  assert.ok(masks.length > 0);
  for (const mask of masks) {
    assert.deepEqual(mask.targetBounds, { left: region.x, top: region.y });
    assert.equal(mask.pixels.length, 64 * 64);
    assert.ok(mask.pixels.some((v: number) => v > 0));
    assert.equal(mask.replace, false);
  }
  assert.equal(h.document.activeLayers[0].id, 2);
  assert.equal(h.calls.filter((c) => c.type === "dispose-read").length, 2);
  assert.deepEqual(
    h.calls.filter((c) => c.type === "resume").map((c) => c.commit),
    [true],
  );
});

test("deep match rejects uncovered, shifted, mismatched and HDR samples while retaining the returned layer", async () => {
  for (const [issue, message] of [
    ["coverage", /未覆盖/],
    ["offset", /超出请求/],
    ["profile", /颜色配置不同/],
    ["hdr", /8\/16/],
    ["missing", /实读范围/],
    ["small", /32 × 32/],
  ] as const) {
    const h = host();
    if (issue === "hdr") h.document.bitsPerChannel = 32;
    const getPixels = h.ps.imaging.getPixels;
    h.ps.imaging.getPixels = async (request: any) => {
      const read = await getPixels(request);
      read.sourceBounds = { ...request.sourceBounds };
      if (issue === "coverage" && !request.layerID) read.sourceBounds.left++;
      if (issue === "offset" && request.layerID) read.sourceBounds.right++;
      if (issue === "small" && request.layerID) read.sourceBounds.right -= 40;
      if (issue === "missing") delete read.sourceBounds;
      if (issue === "profile")
        read.imageData.colorProfile = request.layerID ? "sRGB" : "Display P3";
      return read;
    };
    let result: NaturalColorResult | undefined;
    await writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { ...region, pixels: sample(12) },
      "deep",
      {
        naturalColor: true,
        naturalColorSettings: deepSettings,
        onNaturalColor: (value) => {
          result = value;
        },
      },
    );
    assert.equal(result?.status, "skipped");
    assert.match(result?.reason ?? "", message);
    assert.equal(h.layers.length, 2);
    assert.deepEqual(
      h.calls.filter((c) => c.type === "resume").map((c) => c.commit),
      [true],
    );
  }
});

test("deep match accepts a frozen cloud selection and honors select-adjustment", async () => {
  const h = host({ noReference: true });
  const receipt = await writeCloudSelection(
    h.ps,
    "test",
    {} as any,
    encodePng(sample(12), 64, 64, 4),
    "image/png",
    {
      naturalColor: true,
      naturalColorSettings: { ...deepSettings, selectAdjustment: true },
    },
    {
      document: h.source,
      bounds: region,
      colorReference: {
        sample: { width: 64, height: 64, components: 4, data: sample() },
      },
    },
  );
  assert.equal(
    receipt.naturalColor?.mode,
    "deepMatch",
    receipt.naturalColor?.reason,
  );
  assert.equal(
    h.document.activeLayers[0].id,
    receipt.naturalColor?.layerIds?.at(-1),
  );
  const reads = h.calls.filter((c) => c.type === "read");
  assert.equal(reads.length, 1);
  assert.equal(reads[0].request.colorProfile, "sRGB IEC61966-2.1");
});

test("deep cloud matching skips flat and partially covered frozen references", async () => {
  for (const flat of [true, false]) {
    const h = host({ flatReference: flat });
    const receipt = await writeCloudSelection(
      h.ps,
      "test",
      {} as any,
      encodePng(sample(12), 64, 64, 4),
      "image/png",
      { naturalColor: true, naturalColorSettings: deepSettings },
      flat
        ? undefined
        : {
            document: h.source,
            bounds: region,
            colorReference: {
              sample: { width: 64, height: 64, components: 4, data: sample() },
              sourceBounds: { ...region, width: 60 },
            },
          },
    );
    assert.equal(receipt.naturalColor?.status, "skipped");
    assert.match(receipt.naturalColor?.reason ?? "", flat ? /纯色/ : /未覆盖/);
    assert.equal(h.layers.length, 2);
  }
});

test("deep local mask failures roll back the entire result transaction", async () => {
  const h = host();
  h.ps.imaging.putLayerMask = async () => {
    throw Error("mask rejected");
  };
  await assert.rejects(
    writeResult(
      h.ps,
      "test",
      h.source,
      region,
      { ...region, pixels: sample(12) },
      "deep",
      { naturalColor: true, naturalColorSettings: deepSettings },
    ),
    /mask rejected/,
  );
  assert.equal(h.layers.length, 1);
  assert.deepEqual(
    h.calls.filter((c) => c.type === "resume").map((c) => c.commit),
    [false],
  );
});

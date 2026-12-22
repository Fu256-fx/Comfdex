import { test } from "node:test";
import assert from "node:assert/strict";
import { zlibSync } from "fflate";
import { encodePng, encodePng16 } from "../../src/core/image-input";
import { decodePng, prepareResult } from "../../src/core/image-result";
import { extractScreenLayer } from "../../src/core/layer-extract";
import { ImageCache } from "../../src/host/image-cache";
import { memoryFolder } from "./memory-storage";
import { BasicJobs } from "../../src/host/basic-jobs";
import { comboOptions } from "../../src/core/workflows";
import { outpaintMask } from "../../src/core/outpaint-mask";
import { ComfyClient } from "../../src/services/comfy-client";
import {
  prepareBasicWorkflow,
  parseWorkflowDocument,
} from "../../src/core/workflow-document";

test("cutout restores three output tiers and preserves saved 4MP alpha and edge matting", () => {
  const workflow = {
    "1": {
      class_type: "LMCutoutPreset",
      inputs: { mode: "原图尺寸输出（4MP生成透明通道）" },
      _meta: { title: "#抠图模式" },
    },
    "2": {
      class_type: "LMRestoreCutout",
      inputs: { rgb_mode: "edge_matted", native_output: ["1", 1] },
    },
  };
  const document = prepareBasicWorkflow(
    parseWorkflowDocument(JSON.stringify(workflow)),
    "cutout",
  );
  assert.equal(document.workflow["1"].inputs.mode, workflow["1"].inputs.mode);
  assert.deepEqual(document.workflow["2"], workflow["2"]);
  assert.deepEqual(document.descriptor.controls![0].options, [
    "2MP输出",
    "4MP输出",
    workflow["1"].inputs.mode,
  ]);
  const legacy = JSON.parse(JSON.stringify(workflow));
  legacy["1"].inputs.mode = "2MP输出";
  const catalog = {
    LMCutoutPreset: {
      input: {
        required: {
          mode: [
            "COMBO",
            { options: ["2MP输出", "原图尺寸输出（2MP生成透明通道）"] },
          ],
        },
      },
    },
  };
  assert.equal(
    prepareBasicWorkflow(
      parseWorkflowDocument(JSON.stringify(legacy)),
      "cutout",
      catalog,
    ).workflow["1"].inputs.mode,
    "2MP输出",
  );
});

test("long client identifiers keep multipart boundaries within the server limit", async () => {
  const client = new ComfyClient(
    "http://localhost:8189",
    "a".repeat(200),
    async (_url, init) => {
      const boundary = (init?.headers as Record<string, string>)[
        "Content-Type"
      ].split("boundary=")[1];
      assert.ok(boundary.length <= 70);
      return Response.json({ name: "ok.png", subfolder: "" });
    },
  );
  assert.equal(await client.uploadImage(new Uint8Array(4), "ok.png"), "ok.png");
});
test("outpaint masks preserve known pixels and reject context-free selections", () => {
  const pixels = new Uint8Array(10 * 10 * 4).fill(255);
  for (let y = 0; y < 10; y++)
    for (let x = 8; x < 10; x++) pixels[(y * 10 + x) * 4 + 3] = 0;
  const mask = outpaintMask(pixels, 10, 10);
  assert.equal(
    mask.reduce((a, v) => a + (v > 0 ? 1 : 0), 0),
    20,
  );
  assert.equal(mask[0], 0);
  assert.equal(mask[9], 255);
  assert.throws(
    () => outpaintMask(new Uint8Array(10 * 10 * 4), 10, 10),
    /原图/,
  );
});
test("outpaint accepts gray canvas colors and uses a partial explicit selection with full-image context", () => {
  const pixels = new Uint8Array(20 * 20 * 4).fill(255);
  for (let y = 0; y < 20; y++)
    for (let x = 15; x < 20; x++) {
      const p = (y * 20 + x) * 4;
      pixels[p] = pixels[p + 1] = pixels[p + 2] = 96;
    }
  const selection = new Uint8Array(400);
  for (let y = 0; y < 20; y++)
    for (let x = 15; x < 20; x++) selection[y * 20 + x] = 255;
  const mask = outpaintMask(pixels, 20, 20, selection);
  assert.equal(mask.filter((value) => value > 0).length, 100);
  assert.equal(mask[0], 0);
  assert.deepEqual(
    outpaintMask(new Uint8Array(20 * 20 * 4).fill(255), 20, 20, selection),
    selection,
  );
});

test("outpaint ignores stray 128 gray pixels when the selected extension uses 96 gray", () => {
  const width = 30,
    height = 20;
  const pixels = new Uint8Array(width * height * 4).fill(200);
  const selection = new Uint8Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const value = x >= 20 ? 96 : x < 6 && y < 6 ? 128 : 200;
      pixels.set([value, value, value, 255], (y * width + x) * 4);
      if (x >= 10) selection[y * width + x] = 255;
    }
  pixels.set([128, 128, 128, 255], ((height - 1) * width + 14) * 4);
  const mask = outpaintMask(pixels, width, height, selection);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      assert.equal(mask[y * width + x], x >= 20 ? 255 : 0);
});

test("V1 and V3 model combos both expose dropdown options", () => {
  assert.deepEqual(comboOptions([["a", "b"]]), ["a", "b"]);
  assert.deepEqual(comboOptions(["COMBO", { options: ["a", "b"] }]), [
    "a",
    "b",
  ]);
  assert.equal(comboOptions(["STRING", {}]), undefined);
});
function pngWithFilter(filter: number) {
  const png = encodePng(
    new Uint8Array([
      10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 64, 100, 110, 120, 0,
    ]),
    2,
    2,
    4,
  );
  const rows = new Uint8Array([
    filter,
    10,
    20,
    30,
    255,
    40,
    50,
    60,
    128,
    filter,
    70,
    80,
    90,
    64,
    100,
    110,
    120,
    0,
  ]);
  const original = new Uint8Array(rows);
  for (let y = 0; y < 2; y++)
    for (let x = 0; x < 8; x++) {
      const a = x >= 4 ? original[y * 9 + 1 + x - 4] : 0,
        b = y ? original[1 + x] : 0,
        c = y && x >= 4 ? original[1 + x - 4] : 0;
      const p = a + b - c,
        pa = Math.abs(p - a),
        pb = Math.abs(p - b),
        pc = Math.abs(p - c);
      const predictors = [
        0,
        a,
        b,
        Math.floor((a + b) / 2),
        pa <= pb && pa <= pc ? a : pb <= pc ? b : c,
      ];
      rows[y * 9 + 1 + x] -= predictors[filter];
    }
  const compressed = zlibSync(rows);
  // Replace IDAT payload. The decoder consumes pixel data independently of encoder filters.
  const result = new Uint8Array(33 + 12 + compressed.length + 12);
  result.set(png.subarray(0, 33));
  new DataView(result.buffer).setUint32(33, compressed.length);
  result.set([73, 68, 65, 84], 37);
  result.set(compressed, 41);
  result.set(png.subarray(png.length - 12), result.length - 12);
  return result;
}
test("PNG decoding supports all five scanline filters and rejects oversized or malformed images", () => {
  for (let filter = 0; filter < 5; filter++)
    assert.deepEqual(
      [...decodePng(pngWithFilter(filter)).pixels],
      [10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 64, 100, 110, 120, 0],
    );
  assert.throws(() => decodePng(new Uint8Array(10)), /PNG/);
  const oversized = pngWithFilter(0);
  new DataView(oversized.buffer).setUint32(16, 50000000);
  assert.throws(() => decodePng(oversized), /PNG/);
});
test("result placement crops full-reference coordinates, keeps feathered alpha, and resizes without dark transparent edges", () => {
  const image = {
    width: 2,
    height: 1,
    pixels: new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0]),
  };
  const resized = prepareResult(
    image,
    { x: 0, y: 0, width: 4, height: 1 },
    { x: 1, y: 0, width: 2, height: 1 },
    new Uint8Array([255, 128, 255, 255]),
  );
  assert.deepEqual([...resized.pixels], [255, 0, 0, 96, 255, 0, 0, 64]);
});
async function waitFor(jobs: BasicJobs, status: string) {
  for (let i = 0; i < 100; i++) {
    if (jobs.get()?.status === status) return jobs.get()!;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(JSON.stringify(jobs.get()));
}
test("normal run captures fresh selection, submits once, defers changed-document writes, retries without GPU resubmission, and rolls back failed writes", async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [],
    commits: boolean[] = [],
    writes: any[] = [];
  let submits = 0,
    disposed = 0,
    failWrite = false,
    holdOutput = false;
  const interrupted: string[] = [];
  const doc: any = {
    id: 7,
    title: "fixture",
    width: 10,
    height: 8,
    activeLayers: [{ id: 9 }],
    layers: [{ id: 9 }],
    selection: { bounds: { left: 2, top: 1, right: 5, bottom: 3 } },
    createLayer: async () => ({ id: 42 }),
  };
  const ps: any = {
    app: { documents: [doc], activeDocument: doc },
    core: {
      executeAsModal: async (run: any) =>
        run({
          hostControl: {
            suspendHistory: async () => 1,
            resumeHistory: async (_: number, commit: boolean) =>
              commits.push(commit),
          },
        }),
    },
    imaging: {
      getPixels: async (options: any) => bitmap(options, 4),
      getSelection: async (options: any) => bitmap(options, 1),
      createImageDataFromBuffer: async (pixels: Uint8Array, options: any) => ({
        pixels,
        ...options,
        dispose: () => disposed++,
      }),
      putPixels: async (options: any) => {
        if (failWrite) throw Error("mock write failure");
        writes.push(options);
      },
    },
  };
  function bitmap(options: any, components: number) {
    const b = options.sourceBounds,
      width = b.right - b.left,
      height = b.bottom - b.top;
    return {
      sourceBounds: b,
      imageData: {
        width,
        height,
        components,
        getData: async () =>
          new Uint8Array(width * height * components).fill(255),
        dispose: () => disposed++,
      },
    };
  }
  const workflow = {
    "1": {
      class_type: "LoadImage",
      inputs: { image: "old.png" },
      _meta: { title: "#输入" },
    },
    "2": {
      class_type: "SaveImage",
      inputs: { images: ["1", 0], filename_prefix: "test" },
    },
  };
  const catalog = {
    LoadImage: {
      input: { required: { image: [["old.png"]] } },
      output: ["IMAGE", "MASK"],
    },
    SaveImage: {
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
      output_node: true,
    },
    JoinImageWithAlpha: {
      input: { required: { image: ["IMAGE"], alpha: ["MASK"] } },
      output: ["IMAGE"],
    },
    LoadImageMask: {
      input: { required: { image: ["STRING"], channel: [["red"]] } },
      output: ["MASK"],
    },
    GH_MaskCropV2: {
      input: { required: { image: ["IMAGE"], mask: ["MASK"] } },
      output: ["SEAM", "IMAGE", "MASK"],
    },
    GH_CropRestore: {
      input: { required: { seam: ["SEAM"], image: ["IMAGE"] } },
      output: ["IMAGE"],
    },
    LMSelectionOutpaintPrepare: {
      input: {
        required: { image: ["IMAGE"], mask: ["MASK"], mode: [["4MP处理"]] },
      },
      output: ["IMAGE", "MASK", "INT", "INT", "LM_SELECTION_OUTPAINT", "MASK"],
    },
    LMSelectionOutpaintComposite: {
      input: {
        required: {
          image: ["IMAGE"],
          original: ["IMAGE"],
          region: ["LM_SELECTION_OUTPAINT"],
        },
      },
      output: ["IMAGE", "IMAGE"],
    },
    ComfdexGridRepair: {
      input: { required: { image: ["IMAGE"], enabled: ["BOOLEAN"] } },
      output: ["IMAGE"],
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
  };
  globalThis.fetch = async (url: any, init: any) => {
    requests.push(String(url));
    if (String(url).includes("/userdata?"))
      return Response.json([{ path: "Qwen抠图.json" }]);
    if (String(url).includes("/userdata/")) return Response.json(workflow);
    if (String(url).endsWith("/object_info")) return Response.json(catalog);
    if (String(url).endsWith("/upload/image"))
      return Response.json({ name: "new.png", subfolder: "" });
    if (String(url).endsWith("/prompt")) {
      submits++;
      const graph = JSON.parse(init.body).prompt;
      assert.equal(graph["1"].inputs.image, "new.png");
      if (submits === 3) {
        assert.deepEqual(graph["3"].inputs.alpha, ["1", 1]);
        assert.equal(graph.comfdex_mask_1, undefined);
      }
      if (submits === 4) {
        assert.deepEqual(graph["2"].inputs.images, ["comfdex_crop_2", 0]);
        assert.deepEqual(graph.comfdex_crop_2.inputs, {
          image: ["4", 0],
          mask: ["comfdex_selection", 0],
          x: 2,
          y: 1,
          width: 3,
          height: 2,
        });
      }
      if (submits === 5) {
        assert.deepEqual(graph["3"].inputs.mask, ["comfdex_selection", 0]);
        assert.deepEqual(graph.comfdex_crop_2.inputs.image, ["4", 1]);
        assert.deepEqual(graph.comfdex_crop_2.inputs.mask, ["3", 5]);
        assert.equal(graph.comfdex_grid_5, undefined);
        assert.equal(graph["5"].inputs.enabled, true);
      }
      ps.app.activeDocument = { ...doc, id: 99 };
      return Response.json({ prompt_id: `own-${submits}` });
    }
    if (/\/api\/jobs\/[^/]+\/cancel$/.test(String(url))) {
      interrupted.push(String(url));
      return Response.json({ cancelled: true });
    }
    if (String(url).includes("/history/"))
      return Response.json(
        holdOutput
          ? {}
          : {
              [`own-${submits}`]: {
                status: { completed: true, status_str: "success" },
                outputs: {
                  "2": {
                    images: [
                      { filename: "result.png", subfolder: "", type: "output" },
                    ],
                  },
                },
              },
            },
      );
    if (String(url).includes("/view?"))
      return new Response(
        encodePng(new Uint8Array(2 * 2 * 4).fill(255), 2, 2, 4),
      );
    throw Error(`unexpected ${url}`);
  };
  try {
    const jobs = new BasicJobs(ps, "session");
    const request = {
      requestId: "click-1",
      url: "http://localhost:8189",
      path: "Qwen抠图.json",
      toolId: "cutout",
      profileId: "",
      fullReference: false,
      values: [],
    };
    const first = jobs.start(request);
    assert.equal(jobs.start(request).id, first.id);
    const queued = jobs.start({ ...request, requestId: "click-2" });
    assert.equal(queued.status, "queued");
    assert.equal((await jobs.cancel(queued.id)).status, "cancelled");
    await waitFor(jobs, "write-pending");
    assert.equal(writes.length, 0);
    ps.app.activeDocument = doc;
    await jobs.retry(first.id);
    await waitFor(jobs, "completed");
    assert.equal(submits, 1);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].targetBounds, { left: 2, top: 1 });
    assert.deepEqual(
      [writes[0].imageData.width, writes[0].imageData.height],
      [3, 2],
    );
    assert.deepEqual(commits, [true]);
    assert.equal(jobs.start(request).status, "completed");
    const second = jobs.start({
      ...request,
      requestId: "click-3",
      fullReference: true,
    });
    await waitFor(jobs, "write-pending");
    ps.app.activeDocument = doc;
    failWrite = true;
    await jobs.retry(second.id);
    await waitFor(jobs, "write-pending");
    assert.equal(commits.at(-1), false);
    failWrite = false;
    await jobs.retry(second.id);
    await waitFor(jobs, "completed");
    assert.equal(submits, 2);
    assert.equal(writes.length, 2);
    const previousDirectoryReads = requests.filter((url) =>
      url.includes("/userdata"),
    ).length;
    const imported = jobs.start({
      ...request,
      requestId: "imported-upscale",
      path: "自选增强.json",
      workflowText: JSON.stringify({
        ...workflow,
        "2": {
          ...workflow["2"],
          inputs: { ...workflow["2"].inputs, images: ["3", 0] },
        },
        "3": {
          class_type: "JoinImageWithAlpha",
          inputs: { image: ["1", 0], alpha: ["1", 1] },
        },
      }),
      toolId: "upscale",
    });
    await waitFor(jobs, "write-pending");
    ps.app.activeDocument = doc;
    await jobs.retry(imported.id);
    await waitFor(jobs, "completed");
    assert.equal(submits, 3);
    assert.equal(writes.length, 3);
    assert.equal(
      requests.filter((url) => url.includes("/userdata")).length,
      previousDirectoryReads,
    );
    assert.ok(disposed >= 7);
    assert.ok(
      requests.every((url) => url.startsWith("http://localhost:8189/")),
    );
    const green = jobs.start({
      ...request,
      requestId: "green-removal",
      toolId: "remove",
      fullReference: true,
      workflowText: JSON.stringify({
        ...workflow,
        "2": {
          ...workflow["2"],
          inputs: { ...workflow["2"].inputs, images: ["4", 0] },
        },
        "3": {
          class_type: "GH_MaskCropV2",
          inputs: { image: ["1", 0], mask: ["1", 1] },
        },
        "4": {
          class_type: "GH_CropRestore",
          inputs: { seam: ["3", 0], image: ["3", 1] },
        },
      }),
    });
    await waitFor(jobs, "write-pending");
    ps.app.activeDocument = doc;
    await jobs.retry(green.id);
    await waitFor(jobs, "completed");
    assert.equal(submits, 4);
    assert.equal(writes.length, 4);
    assert.deepEqual(writes[3].targetBounds, { left: 2, top: 1 });
    const outpaint = jobs.start({
      ...request,
      requestId: "selection-outpaint",
      toolId: "outpaint",
      workflowText: JSON.stringify({
        ...workflow,
        "2": {
          ...workflow["2"],
          inputs: { ...workflow["2"].inputs, images: ["4", 0] },
        },
        "3": {
          class_type: "LMSelectionOutpaintPrepare",
          inputs: { image: ["1", 0], mask: ["1", 1], mode: "4MP处理" },
        },
        "4": {
          class_type: "LMSelectionOutpaintComposite",
          inputs: { image: ["5", 0], original: ["1", 0], region: ["3", 4] },
        },
        "5": {
          class_type: "ComfdexGridRepair",
          inputs: { image: ["1", 0], enabled: true },
        },
      }),
    });
    await waitFor(jobs, "write-pending");
    ps.app.activeDocument = doc;
    await jobs.retry(outpaint.id);
    await waitFor(jobs, "completed");
    assert.equal(submits, 5);
    assert.equal(writes.length, 5);
    assert.deepEqual(writes[4].targetBounds, { left: 2, top: 1 });
    holdOutput = true;
    const cancelling = jobs.start({
      ...request,
      requestId: "interrupt-running",
    });
    await waitFor(jobs, "running");
    await jobs.interrupt(cancelling.id);
    assert.equal(jobs.get()!.status, "cancelling");
    assert.equal(
      interrupted.at(-1),
      "http://localhost:8189/api/jobs/own-6/cancel",
    );
    await new Promise((resolve) => setTimeout(resolve, 1600));
    assert.equal(writes.length, 5);
    const beforeEarly = submits;
    const early = jobs.start({
      ...request,
      requestId: "interrupt-before-submit",
    });
    await jobs.interrupt(early.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(submits, beforeEarly);
    assert.equal(writes.length, 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("declarative extra.comfdex outputs & outputGroup parse cleanly and write blended layers and PASSTHROUGH groups in one history step", async () => {
  const declaredDoc = parseWorkflowDocument(
    JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "17": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      "18": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      extra: {
        comfdex: {
          schemaVersion: 1,
          outputGroup: "Comfdex · 分层测试",
          outputs: [
            { nodeId: "18", name: "阴影层", blendMode: "multiply", opacity: 85 },
            { nodeId: "17", name: "灯光层", blendMode: "screen" },
          ],
        },
      },
    }),
  );
  assert.equal(declaredDoc.descriptor.outputGroup, "Comfdex · 分层测试");
  assert.deepEqual(declaredDoc.descriptor.outputs, [
    { nodeId: "18", name: "阴影层", blendMode: "multiply", opacity: 85 },
    { nodeId: "17", name: "灯光层", blendMode: "screen" },
  ]);
  assert.throws(
    () =>
      parseWorkflowDocument(
        JSON.stringify({
          "1": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
          extra: {
            comfdex: {
              outputs: [{ nodeId: "1", blendMode: "invalidMode" }],
            },
          },
        }),
      ),
    /混合模式/,
  );

  const originalFetch = globalThis.fetch;
  const createdLayers: any[] = [];
  const batchCommands: any[] = [];
  let historyStarts = 0;
  let historyCommits = 0;
  let nextLayerId = 100;
  let submits = 0;
  let failGroupWrite = false;
  const pngBytes = encodePng(new Uint8Array([120, 80, 40, 255, 200, 150, 100, 255]), 2, 1, 4);

  const doc: any = {
    id: 11,
    title: "layered",
    width: 2,
    height: 1,
    activeLayers: [{ id: 1 }],
    layers: [{ id: 1 }],
    selection: null,
    createLayer: async ({ name }: { name: string }) => {
      const layer: any = { id: nextLayerId++, name, blendMode: "NORMAL", opacity: 100 };
      createdLayers.push(layer);
      doc.layers.unshift(layer);
      doc.activeLayers = [layer];
      return layer;
    },
  };
  const ps: any = {
    app: { documents: [doc], activeDocument: doc },
    constants: {
      BlendMode: {
        NORMAL: "BM_NORMAL",
        SCREEN: "BM_SCREEN",
        MULTIPLY: "BM_MULTIPLY",
        PASSTHROUGH: "BM_PASSTHROUGH",
      },
    },
    action: {
      batchPlay: async (commands: any[]) => {
        batchCommands.push(...commands);
        const group: any = { id: nextLayerId++, name: "Group 1", blendMode: "BM_NORMAL", layers: [] };
        doc.layers.unshift(group);
        doc.activeLayers = [group];
        createdLayers.push(group);
        return [];
      },
    },
    core: {
      executeAsModal: async (run: any) =>
        run({
          isCancelled: false,
          hostControl: {
            suspendHistory: async () => {
              historyStarts++;
              return historyStarts;
            },
            resumeHistory: async (_id: number, commit: boolean) => {
              if (commit) historyCommits++;
            },
          },
        }),
    },
    imaging: {
      getPixels: async () => ({
        imageData: {
          width: 2,
          height: 1,
          components: 4,
          getData: async () => new Uint8Array(8).fill(255),
          dispose() {},
        },
      }),
      createImageDataFromBuffer: async () => ({ dispose() {} }),
      putPixels: async () => {
        if (failGroupWrite) throw new Error("simulated write failure");
      },
    },
  };

  let outputsPayload: Record<string, any> = {};
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/object_info")) {
      return Response.json({
        LoadImage: {},
        SaveImage: { output_node: true },
        JoinImageWithAlpha: {},
      });
    }
    if (url.endsWith("/prompt")) {
      submits++;
      return Response.json({ prompt_id: `job-${submits}` });
    }
    if (url.includes("/history/")) {
      const id = url.split("/history/")[1];
      return Response.json({
        [id]: {
          status: { completed: true, status_str: "success" },
          outputs: outputsPayload,
        },
      });
    }
    if (url.includes("/view?")) {
      return new Response(pngBytes, { headers: { "Content-Type": "image/png" } });
    }
    if (url.endsWith("/upload/image")) {
      return Response.json({ name: "in.png", subfolder: "" });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  try {
    const data = memoryFolder("LayerCache");
    const cache = new ImageCache({
      formats: { binary: "binary" },
      localFileSystem: { getDataFolder: async () => data },
    });
    const jobs = new BasicJobs(ps, "sess-layers", cache);

    // 1. Glow-style single black-background Screen layer
    outputsPayload = {
      "17": { images: [{ filename: "glow.png", subfolder: "", type: "output" }] },
    };
    const glowGraph = {
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "17": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
    };
    jobs.start({
      requestId: "glow-screen",
      toolId: "glow",
      url: "http://localhost:8189",
      path: "",
      profileId: "",
      values: [],
      fullReference: true,
      losslessWorkflow: true,
      workflowPreserveColor: true,
      workflowText: JSON.stringify(glowGraph),
      workflowPrimaryInputNode: "1",
      workflowOutputNode: "17",
      workflowOutputLayers: [
        { nodeId: "17", name: "Comfdex · 影视辉光（滤色）", blendMode: "screen" },
      ],
      workflowInputNodes: [],
    });
    await waitFor(jobs, "completed");
    assert.equal(createdLayers.length, 1);
    assert.equal(createdLayers[0].name, "Comfdex · 影视辉光（滤色）");
    assert.equal(createdLayers[0].blendMode, "BM_SCREEN");

    // 2. Relight-style atomic PASSTHROUGH group (Multiply bottom + Screen top) with retry without resubmission
    createdLayers.length = 0;
    batchCommands.length = 0;
    historyStarts = 0;
    historyCommits = 0;
    failGroupWrite = true;
    outputsPayload = {
      "18": { images: [{ filename: "shadow.png", subfolder: "", type: "output" }] },
      "17": { images: [{ filename: "light.png", subfolder: "", type: "output" }] },
    };
    const relightGraph = {
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "18": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      "17": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
    };
    const relightJob = jobs.start({
      requestId: "relight-group",
      toolId: "relight",
      url: "http://localhost:8189",
      path: "",
      profileId: "",
      values: [],
      fullReference: true,
      losslessWorkflow: true,
      workflowPreserveColor: true,
      workflowText: JSON.stringify(relightGraph),
      workflowPrimaryInputNode: "1",
      workflowOutputNode: "17",
      workflowOutputGroup: "Comfdex · 二次打光",
      workflowOutputLayers: [
        { nodeId: "18", name: "阴影层（正片叠底）", blendMode: "multiply" },
        { nodeId: "17", name: "灯光层（滤色）", blendMode: "screen" },
      ],
      workflowInputNodes: [],
    });
    await waitFor(jobs, "write-pending");
    assert.equal(submits, 2);
    failGroupWrite = false;
    createdLayers.length = 0;
    historyStarts = 0;
    historyCommits = 0;
    await jobs.retry(relightJob.id);
    const doneRelight = await waitFor(jobs, "completed");
    assert.equal(submits, 2, "retry must reuse cached layers without GPU resubmission");
    assert.equal(historyStarts, 1, "entire layer group must commit in ONE suspendHistory step");
    assert.equal(historyCommits, 1);
    assert.equal(createdLayers[0].name, "阴影层（正片叠底）");
    assert.equal(createdLayers[0].blendMode, "BM_MULTIPLY");
    assert.equal(createdLayers[1].name, "灯光层（滤色）");
    assert.equal(createdLayers[1].blendMode, "BM_SCREEN");
    assert.equal(createdLayers[2].name, "Comfdex · 二次打光");
    assert.equal(createdLayers[2].blendMode, "BM_PASSTHROUGH");
    assert.equal(doneRelight.layerIds?.length, 2);

    // 3. Generic multi-layer batch workflow (e.g. AI Layer Split single SaveImage emitting 3 RGBA layers)
    createdLayers.length = 0;
    outputsPayload = {
      "17": {
        images: [
          { filename: "layer_0.png", subfolder: "", type: "output" },
          { filename: "layer_1.png", subfolder: "", type: "output" },
          { filename: "layer_2.png", subfolder: "", type: "output" },
        ],
      },
    };
    jobs.start({
      requestId: "ai-layer-split",
      toolId: "workflow",
      url: "http://localhost:8189",
      path: "AI分层.json",
      profileId: "",
      values: [],
      fullReference: true,
      workflowText: JSON.stringify(glowGraph),
      workflowInputNodes: ["1"],
      workflowOutputNode: "17",
      workflowOutputGroup: "吻君 · 自然光雾",
      workflowOutputLayers: [{ nodeId: "17", name: "图层", blendMode: "normal" }],
    });
    const doneSplit = await waitFor(jobs, "completed");
    assert.equal(doneSplit.layerIds?.length, 3);
    for (const i of [1, 2, 3]) {
      const file = await cache.read(`comfdex-${doneSplit.id}-result-${i}.png`);
      assert.deepEqual(file.bytes, new Uint8Array(pngBytes));
    }
    assert.deepEqual(
      createdLayers.slice(0, 3).map((l) => l.name),
      ["图层 1", "图层 2", "图层 3"],
    );
    assert.equal(createdLayers[3].name, "吻君 · 自然光雾");
    assert.equal(createdLayers[3].blendMode, "BM_PASSTHROUGH");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("extractScreenLayer and BasicJobs extractMode 'screen-diff' extract exact 8/16-bit black-background Screen layers client-side", async () => {
  // 1. Declarative parser accepts screen-diff and rejects unknown extractMode
  const parsed = parseWorkflowDocument(
    JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      extra: {
        comfdex: {
          outputs: [
            {
              nodeId: "2",
              name: "Comfdex · 影视辉光（滤色）",
              blendMode: "screen",
              extractMode: "screen-diff",
            },
          ],
        },
      },
    }),
  );
  assert.equal(parsed.descriptor.outputs?.[0].extractMode, "screen-diff");
  assert.throws(
    () =>
      parseWorkflowDocument(
        JSON.stringify({
          "1": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
          extra: {
            comfdex: {
              outputs: [{ nodeId: "1", extractMode: "bad-mode" }],
            },
          },
        }),
      ),
    /提取模式/,
  );

  // 2. Pure 8-bit Screen inverse: Screen(base, G) == composite, zero glow -> black, near-white safe, alpha preserved
  const base8 = {
    width: 3,
    height: 1,
    pixels: new Uint8Array([
      64, 64, 64, 255, // normal mid-dark pixel
      200, 120, 80, 128, // unchanged -> zero glow
      255, 254, 255, 200, // near-white -> smoothstep safe
    ]),
  };
  const comp8 = {
    width: 3,
    height: 1,
    pixels: new Uint8Array([
      160, 112, 64, 255,
      200, 120, 80, 128,
      255, 255, 255, 200,
    ]),
  };
  const screen8 = extractScreenLayer(base8, comp8);
  assert.equal(screen8.pixels[3], 255);
  assert.equal(screen8.pixels[7], 128);
  assert.equal(screen8.pixels[11], 200);
  // Pixel 0: R=(160-64)/(255-64)=96/191≈0.5026 -> 128; G=(112-64)/191≈0.2513 -> 64; B=0
  assert.ok(Math.abs(screen8.pixels[0] - 128) <= 1);
  assert.ok(Math.abs(screen8.pixels[1] - 64) <= 1);
  assert.equal(screen8.pixels[2], 0);
  // Pixel 1: no brightening -> pure black
  assert.deepEqual([...screen8.pixels.slice(4, 7)], [0, 0, 0]);
  // Recompose Screen(base, screen8) matches comp8 within 1 LSB
  for (let c = 0; c < 3; c++) {
    const b = base8.pixels[c] / 255;
    const g = screen8.pixels[c] / 255;
    const recomposed = Math.round((b + (1 - b) * g) * 255);
    assert.ok(Math.abs(recomposed - comp8.pixels[c]) <= 1);
  }

  // 3. Pure 16-bit Screen inverse preserves full 16-bit precision
  const base16Px = new Uint16Array([16384, 32768, 8192, 40000]);
  const glowTrue = [0.25, 0.5, 0.125];
  const comp16Px = new Uint16Array([
    Math.round((16384 / 65535 + (1 - 16384 / 65535) * glowTrue[0]) * 65535),
    Math.round((32768 / 65535 + (1 - 32768 / 65535) * glowTrue[1]) * 65535),
    Math.round((8192 / 65535 + (1 - 8192 / 65535) * glowTrue[2]) * 65535),
    40000,
  ]);
  const screen16 = extractScreenLayer(
    { width: 1, height: 1, pixels: new Uint8Array([64, 128, 32, 156]), pixels16: base16Px },
    { width: 1, height: 1, pixels: new Uint8Array([112, 192, 60, 156]), pixels16: comp16Px },
  );
  assert.ok(screen16.pixels16);
  assert.equal(screen16.pixels16[3], 40000);
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(screen16.pixels16[c] / 65535 - glowTrue[c]) < 1e-4);
  }

  // 4. End-to-end BasicJobs with extractMode: "screen-diff" against unmodified ComfyUI slot 0 output
  const originalFetch = globalThis.fetch;
  const writtenBuffers: Uint8Array[] = [];
  const created: any[] = [];
  const baseCanvas = new Uint8Array([64, 64, 64, 255, 64, 64, 64, 255]);
  const compPng = encodePng(new Uint8Array([160, 112, 64, 255, 64, 64, 64, 255]), 2, 1, 4);
  const doc: any = {
    id: 21,
    title: "glow-client-diff",
    width: 2,
    height: 1,
    activeLayers: [{ id: 1 }],
    layers: [{ id: 1 }],
    selection: null,
    createLayer: async ({ name }: { name: string }) => {
      const layer: any = { id: 200, name, blendMode: "BM_NORMAL", opacity: 100 };
      created.push(layer);
      doc.layers.unshift(layer);
      doc.activeLayers = [layer];
      return layer;
    },
  };
  const ps: any = {
    app: { documents: [doc], activeDocument: doc },
    constants: { BlendMode: { NORMAL: "BM_NORMAL", SCREEN: "BM_SCREEN" } },
    core: {
      executeAsModal: async (run: any) =>
        run({
          isCancelled: false,
          hostControl: {
            suspendHistory: async () => 1,
            resumeHistory: async () => {},
          },
        }),
    },
    imaging: {
      getPixels: async () => ({
        imageData: {
          width: 2,
          height: 1,
          components: 4,
          getData: async () => new Uint8Array(baseCanvas),
          dispose() {},
        },
      }),
      createImageDataFromBuffer: async (buf: Uint8Array) => {
        writtenBuffers.push(new Uint8Array(buf));
        return { dispose() {} };
      },
      putPixels: async () => {},
    },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/object_info")) {
      return Response.json({ LoadImage: {}, SaveImage: { output_node: true } });
    }
    if (url.endsWith("/upload/image")) return Response.json({ name: "in.png", subfolder: "" });
    if (url.endsWith("/prompt")) return Response.json({ prompt_id: "glow-diff-1" });
    if (url.includes("/history/")) {
      return Response.json({
        "glow-diff-1": {
          status: { completed: true, status_str: "success" },
          outputs: { "2": { images: [{ filename: "comp.png", subfolder: "", type: "output" }] } },
        },
      });
    }
    if (url.includes("/view?")) return new Response(compPng);
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;

  try {
    const jobs = new BasicJobs(ps, "sess-diff");
    jobs.start({
      requestId: "glow-client-diff",
      toolId: "glow",
      url: "http://localhost:8189",
      path: "",
      profileId: "",
      values: [],
      fullReference: true,
      losslessWorkflow: true,
      workflowPreserveColor: true,
      workflowText: JSON.stringify({
        "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
      }),
      workflowPrimaryInputNode: "1",
      workflowOutputNode: "2",
      workflowOutputLayers: [
        {
          nodeId: "2",
          name: "Comfdex · 影视辉光（滤色）",
          blendMode: "screen",
          extractMode: "screen-diff",
        },
      ],
      workflowInputNodes: [],
    });
    await waitFor(jobs, "completed");
    assert.equal(created.length, 1);
    assert.equal(created[0].blendMode, "BM_SCREEN");
    assert.equal(writtenBuffers.length, 1);
    assert.ok(Math.abs(writtenBuffers[0][0] - 128) <= 1);
    assert.ok(Math.abs(writtenBuffers[0][1] - 64) <= 1);
    assert.equal(writtenBuffers[0][2], 0);
    assert.deepEqual([...writtenBuffers[0].slice(4, 7)], [0, 0, 0]);
    void encodePng16;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { zlibSync } from "fflate";
import { encodePng } from "../../src/core/image-input";
import { decodePng, prepareResult } from "../../src/core/image-result";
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

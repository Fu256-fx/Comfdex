import { memoryFolder } from "./测试/memory-storage.ts";
import { build } from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "测试结果/选区运行");
await mkdir(out, { recursive: true });
const bundle = path.join(here, "临时/run-verification.mjs");
await build({
  stdin: {
    contents:
      'export * from "../src/core/image-result"; export * from "../src/core/image-input"; export * from "../src/core/workflow-document";',
    resolveDir: here,
  },
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  nodePaths: [path.join(here, "node_modules")],
});
const { decodePng, encodePng, parseWorkflowDocument } = await import(
  pathToFileURL(bundle)
);
const source = decodePng(
  new Uint8Array(await readFile(path.join(out, "原图.png"))),
);
const originalCode = await readFile(
  path.join(here, "../Comfdex/host.js"),
  "utf8",
);
const reports = [];
const graySelection = process.argv.includes("--gray-selection");
const tests = process.argv.slice(2).filter((value) => !value.startsWith("--"));
if (!tests.length)
  throw Error("Explicitly select tests: remove cutout outpaint image-edit");
const queue = await (await fetch("http://127.0.0.1:8189/queue")).json();
assert.equal(
  queue.queue_running.length + queue.queue_pending.length,
  0,
  "Shared queue must be idle",
);
for (const toolId of tests) {
  const caseName = (toolId === "outpaint" && graySelection ? "outpaint-gray-selection" : toolId) + (process.argv.includes("--native") ? "-native" : "");
  let pixels = source.pixels,
    width = source.width,
    height = source.height;
  let region = { x: 40, y: 238, width: 143, height: 92 };
  if (toolId === "cutout")
    region = { x: 0, y: 60, width: width, height: height - 60 };
  if (toolId === "image-edit")
    region = { x: 130, y: 180, width: 440, height: 500 };
  if (toolId === "outpaint") {
    width = source.width + 192;
    pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
      pixels.set(
        source.pixels.subarray(
          y * source.width * 4,
          (y + 1) * source.width * 4,
        ),
        y * width * 4,
      );
    region = { x: 0, y: 0, width, height };
    if (graySelection) {
      for (let y = 0; y < height; y++) for (let x = source.width; x < width; x++)
        pixels.set([96, 96, 96, 255], (y * width + x) * 4);
      region = { x: source.width, y: 0, width: width-source.width, height };
    }
  }
  const doc = {
    id: 77,
    title: "Comfdex 后台运行验证",
    width,
    height,
    layers: [{ id: 9 }],
    activeLayers: [{ id: 9 }],
    selection: {
      bounds: {
        left: region.x,
        top: region.y,
        right: region.x + region.width,
        bottom: region.y + region.height,
      },
    },
    createLayer: async () => ({ id: 42 }),
  };
  const responses = [],
    writes = [],
    commits = [],
    calls = [];
  let listener, setup;
  const bitmap = (options, components) => {
    const b = options.sourceBounds,
      w = b.right - b.left,
      h = b.bottom - b.top;
    const data = new Uint8Array(w * h * components);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const xx = b.left + x,
          yy = b.top + y,
          to = (y * w + x) * components;
        if (components === 4)
          data.set(
            pixels.subarray((yy * width + xx) * 4, (yy * width + xx) * 4 + 4),
            to,
          );
        else
          data[to] =
            xx >= region.x &&
            xx < region.x + region.width &&
            yy >= region.y &&
            yy < region.y + region.height
              ? 255
              : 0;
      }
    return {
      sourceBounds: b,
      imageData: {
        width: w,
        height: h,
        components,
        getData: async () => data,
        dispose() {},
      },
    };
  };
  const ps = {
    app: { version: "26.10", documents: [doc], activeDocument: doc },
    core: {
      executeAsModal: async (run) =>
        run({
          hostControl: {
            suspendHistory: async () => 1,
            resumeHistory: async (_, commit) => commits.push(commit),
          },
        }),
    },
    imaging: {
      getPixels: async (options) => {
        calls.push({ type: "getPixels", ...options });
        return bitmap(options, 4);
      },
      getSelection: async (options) => bitmap(options, 1),
      createImageDataFromBuffer: async (data, options) => ({
        pixels: data,
        ...options,
        dispose() {},
      }),
      putPixels: async (options) => writes.push(options),
    },
  };
  const cacheFolder = memoryFolder("PluginData");
  const view = {
    postMessage: (message) => responses.push(message),
    addEventListener() {},
    setAttribute() {},
  };
  vm.runInNewContext(originalCode, {
    require(name) {
      if (name === "photoshop") return ps;
      if (name === "uxp")
        return {
          entrypoints: {
            setup(value) {
              setup = value;
            },
          },
          storage: {
            formats: { binary: "binary" },
            localFileSystem: { getDataFolder: async () => cacheFolder },
          },
          shell: {},
        };
      throw Error(name);
    },
    document: { getElementById: () => view },
    window: {
      addEventListener: (_, fn) => {
        listener = fn;
      },
      removeEventListener() {},
    },
    URL,
    WebSocket,
    TextEncoder,
    Uint8Array,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    fetch: async (url, options) => {
      if (process.argv.includes("--diagnostics") && String(url).endsWith("/prompt") && options?.body) {
        const body = JSON.parse(options.body);
        body.prompt["990"] = { class_type: "PreviewImage", inputs: { images: ["30", 0] } };
        body.prompt["991"] = { class_type: "PreviewImage", inputs: { images: ["30", 1] } };
        options = { ...options, body: JSON.stringify(body) };
      }
      return fetch(url, options);
    },
    module: { exports: {} },
    exports: {},
  });
  setup.panels["comfdex-panel"].create();
  let sequence = 0;
  async function rpc(op, payload) {
    const id = `cd-${Date.now()}-${++sequence}`;
    await listener({
      source: view,
      data: { channel: "comfdex:v1", direction: "request", id, op, payload },
    });
    const response = responses.find((x) => x.id === id);
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.result;
  }
  const names = {
    remove: "Qwen一键移除.json",
    cutout: "Qwen抠图.json",
    outpaint: "Qwen一键扩图.json",
    "image-edit": "Comfdex统一编辑_FLUX3_Qwen.json",
  };
  const catalog = await (
    await fetch("http://127.0.0.1:8189/object_info")
  ).json();
  const canvas = await (
    await fetch(
      `http://127.0.0.1:8189/userdata/${encodeURIComponent("workflows/" + names[toolId])}`,
    )
  ).text();
  const workflow = parseWorkflowDocument(canvas, catalog);
  const values = [];
  if (toolId === "outpaint" && process.argv.includes("--native")) {
    const control = workflow.descriptor.controls.find((value) =>
      workflow.workflow[value.nodeId]?.class_type === "LMOutpaintPreset" && value.field === "mode");
    assert.ok(control, "Native outpaint mode must be declared");
    values.push({ nodeId: control.nodeId, field: control.field,
      value: "原图尺寸输出（分块扩图）" });
  }
  if (toolId === "image-edit") {
    for (const control of workflow.descriptor.profiles.find(
      (p) => p.id === "qwen-single",
    ).controls)
      if (/编辑要求/.test(control.label))
        values.push({
          nodeId: control.nodeId,
          field: control.field,
          value:
            "Change the background to pale blue. Preserve the same person, costume, pose, face and accessories.",
        });
  }
  const start = Date.now();
  const job = await rpc("job.start", {
    requestId: `verify-${toolId}-${start}`,
    url: "http://localhost:8189",
    path: names[toolId],
    toolId,
    profileId: toolId === "image-edit" ? "qwen-single" : "",
    fullReference: toolId === "image-edit",
    values,
  });
  let state = job,
    last = "";
  const progressSamples = [];
  while (!["completed", "failed", "write-pending", "cancelled"].includes(state.status)) {
    progressSamples.push({ progress: state.progress, phase: state.progressPhase });
    if (process.argv.includes("--interrupt") && state.progressPhase === "采样生成" && state.progress > 35) {
      state = await rpc("job.interrupt", { id: job.id });
      while (state.status === "cancelling") {
        await new Promise((resolve) => setTimeout(resolve, 250));
        state = await rpc("job.get");
      }
      break;
    }
    if (state.status !== last) {
      console.log(`${toolId} ${state.status}: ${state.message}`);
      last = state.status;
    }
    if (Date.now() - start > 20 * 60 * 1000)
      throw Error(`Deadline ${JSON.stringify(state)}`);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    state = await rpc("job.get");
  }
  if (process.argv.includes("--interrupt")) {
    assert.equal(state.status, "cancelled", JSON.stringify(state));
    assert.equal(writes.length, 0);
    await writeFile(path.join(out, "打断实测.json"), JSON.stringify({ status: state.status,
      promptId: state.promptId, writes: writes.length, progressSamples }, null, 2));
    console.log(JSON.stringify({ status: state.status, writes: writes.length, progressSamples }));
    continue;
  }
  assert.equal(state.status, "completed", JSON.stringify(state));
  assert.equal(writes.length, 1);
  assert.deepEqual(commits, [true]);
  const written = writes[0];
  assert.equal(written.targetBounds.left, region.x);
  assert.equal(written.targetBounds.top, region.y);
  assert.equal(written.imageData.width, region.width);
  assert.equal(written.imageData.height, region.height);
  if (toolId === "remove")
    assert.equal(
      calls[0].sourceBounds.right,
      width,
      "Removal must receive full-document context",
    );
  const png = encodePng(
    written.imageData.pixels,
    region.width,
    region.height,
    4,
  );
  await writeFile(path.join(out, `${caseName}-回写图层.png`), png);
  if (process.argv.includes("--diagnostics")) {
    const history = await (await fetch(`http://127.0.0.1:8189/history/${state.promptId}`)).json();
    for (const [node, name] of [["990", "生成未合成"], ["991", "生成参考"]]) {
      const diagnostic = history[state.promptId].outputs[node].images[0];
      const response = await fetch(`http://127.0.0.1:8189/view?${new URLSearchParams(diagnostic)}`);
      await writeFile(path.join(out, `${caseName}-${name}.png`), new Uint8Array(await response.arrayBuffer()));
    }
  }
  const asset = state.output;
  const result = await fetch(
    `http://127.0.0.1:8189/view?filename=${encodeURIComponent(asset.filename)}&subfolder=${encodeURIComponent(asset.subfolder)}&type=${asset.type}`,
  );
  const serverBytes = new Uint8Array(await result.arrayBuffer());
  const serverImage = decodePng(serverBytes);
  if (["outpaint", "remove"].includes(toolId)) {
    assert.equal(serverImage.width, region.width);
    assert.equal(serverImage.height, region.height);
  }
  await writeFile(path.join(out, `${caseName}-服务原始结果.png`), serverBytes);
  const composite = new Uint8Array(pixels);
  for (let y = 0; y < region.height; y++)
    for (let x = 0; x < region.width; x++) {
      const from = (y * region.width + x) * 4,
        to = ((region.y + y) * width + region.x + x) * 4,
        a = written.imageData.pixels[from + 3] / 255;
      for (let c = 0; c < 3; c++)
        composite[to + c] = Math.round(
          written.imageData.pixels[from + c] * a + composite[to + c] * (1 - a),
        );
      composite[to + 3] = 255;
    }
  let outsideDifference = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (
        x < region.x ||
        x >= region.x + region.width ||
        y < region.y ||
        y >= region.y + region.height
      )
        for (let c = 0; c < 4; c++)
          outsideDifference = Math.max(
            outsideDifference,
            Math.abs(
              pixels[(y * width + x) * 4 + c] -
                composite[(y * width + x) * 4 + c],
            ),
          );
  assert.equal(outsideDifference, 0);
  await writeFile(
    path.join(out, `${caseName}-合成预览.png`),
    encodePng(composite, width, height, 4),
  );
  const report = {
    toolId,
    status: state.status,
    seconds: (Date.now() - start) / 1000,
    promptId: state.promptId,
    source: { width, height },
    region,
    capture: calls[0].sourceBounds,
    outsideDifference,
    output: asset,
    outputSize: { width: serverImage.width, height: serverImage.height },
    nativePhotoshop: false,
    progressSamples,
  };
  reports.push(report);
  await writeFile(
    path.join(out, `${caseName}-运行记录.json`),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report));
}

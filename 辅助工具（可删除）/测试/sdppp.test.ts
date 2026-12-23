import { test } from "node:test";
import assert from "node:assert/strict";
import { SdpppPhotoshop } from "../../src/host/sdppp";
import { decodePng } from "../../src/core/image-result";
import { decodeBase64, encodeBase64 } from "../../src/core/base64";
import { encodePng } from "../../src/core/image-input";
import { captureInput } from "../../src/host/images";
import {
  parseWorkflowDocument,
  readWorkflowDescriptor,
  selectWorkflowProfile,
} from "../../src/core/workflow-document";
import { BasicJobs } from "../../src/host/basic-jobs";
import { ImageCache } from "../../src/host/image-cache";
import { memoryFolder } from "./memory-storage";
import { parseWorkflow, validateWorkflow } from "../../src/core/workflows";
import { isSdpppCanvas } from "../../src/core/sdppp-runtime";
import { ComfyClient } from "../../src/services/comfy-client";
import { SdpppClientRuntimes } from "../../src/host/sdppp-runtime";

test("only the selected runtime Photoshop image may be deferred while references and dependencies remain required", () => {
  const graph = {
    "1": { class_type: "LoadImage", inputs: { image: "" } },
    "2": { class_type: "LoadImage", inputs: { image: "" } },
    "3": {
      class_type: "SaveImage",
      inputs: { images: ["1", 0], filename_prefix: "test" },
    },
  };
  const catalog = {
    LoadImage: {
      input: { required: { image: ["STRING"] } },
      output: ["IMAGE", "MASK"],
    },
    SaveImage: {
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
      output_node: true,
    },
  };
  const before = structuredClone(graph);
  const result = validateWorkflow(graph, catalog, {
    deferredImageNodes: new Set(["1"]),
  });
  assert.deepEqual(result.errors, ["节点 2 尚未选择输入图片。"]);
  assert.equal(validateWorkflow(graph, catalog).errors.length, 2);
  assert.equal(
    validateWorkflow(graph, { ...catalog, LoadImage: undefined } as any, {
      deferredImageNodes: new Set(["1", "2"]),
    }).valid,
    false,
  );
  assert.deepEqual(graph, before);
});

test("runtime authorization uses the native validated endpoint and reports an outdated backend explicitly", async () => {
  const token = "12345678-1234-1234-1234-123456789abc";
  const calls: any[] = [];
  const client = new ComfyClient(
    "http://127.0.0.1:8189",
    "test",
    async (url, init) => {
      calls.push({ url, init });
      return Response.json({ authorized: true });
    },
  );
  await assert.rejects(client.authorizeRuntime("bad-token"));
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.authorizeRuntime(token), { authorized: true });
  assert.equal(calls[0].url, "http://localhost:8189/comfdex/runtime/authorize");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { token });
  for (const status of [404, 405]) {
    const old = new ComfyClient(
      "http://localhost:8189",
      "test",
      async () => new Response("", { status }),
    );
    await assert.rejects(old.authorizeRuntime(token), {
      code: "RUNTIME_EXTENSION",
      message: new RegExp(
        `HTTP ${status}.*POST /comfdex/runtime/authorize.*安装或更新 comfdex_workflows`,
      ),
    });
  }

  const denied = new ComfyClient(
    "http://localhost:8189",
    "test",
    async () => new Response("", { status: 403 }),
  );
  await assert.rejects(denied.authorizeRuntime(token), {
    code: "COMFY_HTTP",
    message: /HTTP 403/,
  });
});

test("other ComfyUI 405 responses identify the failed request without query parameters", async () => {
  const client = new ComfyClient(
    "http://localhost:8189",
    "test",
    async () => new Response("", { status: 405 }),
  );
  await assert.rejects(client.listWorkflows(), {
    code: "COMFY_HTTP",
    message: /HTTP 405，GET \/userdata）/,
  });
});

test("the Windows client isolates workflow views and relays editor and Photoshop messages", async () => {
  const plugin = memoryFolder("plugin");
  const temp = memoryFolder("temp");
  const runtime = await plugin.createFolder("runtime");
  for (const name of [
    "ComfdexSdpppRuntime.exe",
    "Microsoft.Web.WebView2.Core.dll",
    "Microsoft.Web.WebView2.WinForms.dll",
    "WebView2Loader.dll",
    "runtime.js",
  ])
    await (await runtime.createFile(name)).write(new Uint8Array([1]));

  const storage = {
    formats: { binary: "binary" },
    localFileSystem: {
      async getPluginFolder() { return plugin; },
      async getTemporaryFolder() { return temp; },
    },
  };
  let starts = 0;
  let folder: any;
  let mail: any;
  let token: string;
  const shell = {
    async openPath(path: string) {
      assert.match(path, /ComfdexSdpppRuntime\.exe$/);
      starts++;
      folder = (await temp.getEntries()).find((entry: any) => path.startsWith(`${entry.nativePath}\\`));
      mail = await folder.getEntry("messages");
      const request = JSON.parse(await (await folder.getEntry("request.json")).read());
      assert.equal(request.origin, "http://127.0.0.1:8188");
      token = request.token;
      await (await folder.createFile("status.json")).write('{"phase":"ready"}');
      return "";
    },
  };
  const psCalls: string[] = [];
  const reports: string[] = [];
  const sessions = new SdpppClientRuntimes(storage, shell, async (op) => {
    psCalls.push(op);
    return { documents: {} };
  }, (_url, _scope, message) => reports.push(message));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async <T,>(check: () => Promise<T | undefined>): Promise<T> => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      await pause(10);
    }
    throw new Error("Timed out waiting for the runtime mailbox");
  };
  const readCommand = async (name: string) => {
    const entries = await mail.getEntries();
    if (!entries.some((entry: any) => entry.name === `${name}.ready`)) return;
    return JSON.parse(await (await mail.getEntry(`${name}.json`)).read());
  };
  try {
    assert.deepEqual(await Promise.all([
      sessions.open("http://127.0.0.1:8188", "workflow"),
      sessions.open("http://localhost:8188", "workflow"),
    ]), [true, true]);
    assert.equal(starts, 1);
    const response = sessions.call("http://localhost:8188", "workflow", "hello", {}, 2000);
    const command = await waitFor(() => readCommand("in-000000000001"));
    assert.equal(command.action, "hello");
    assert.equal(command.token, token!);
    await (await mail.createFile("out-000000000001.json")).write(JSON.stringify({
      id: "native-request",
      channel: "comfdex:sdppp:v1",
      token: token!,
      nativeRequest: true,
      op: "sdppp.inspect",
    }));
    const reply = await waitFor(() => readCommand("in-000000000002"));
    assert.equal(reply.nativeResult, true);
    assert.deepEqual(reply.result, { documents: {} });
    await (await mail.createFile("out-000000000002.json")).write(JSON.stringify({
      id: command.id,
      channel: "comfdex:sdppp:v1",
      token: token!,
      ok: true,
      result: { ready: true },
    }));
    assert.deepEqual(await response, { ready: true });
    assert.deepEqual(psCalls, ["sdppp.inspect"]);
    assert.deepEqual(reports, []);
    const workflowToken = token!;
    await sessions.open("http://localhost:8188", "basic");
    assert.equal(starts, 2);
    assert.notEqual(token!, workflowToken);
    const basicToken = token!;
    await sessions.open("http://localhost:8188", "basic", true);
    assert.equal(starts, 3);
    assert.notEqual(token!, basicToken);
  } finally {
    sessions.close();
  }
  assert.equal(await waitFor(async () => {
    const entries = await folder.getEntries();
    return entries.find((entry: any) => entry.name === "stop")?.read();
  }), "stop");
});

test("Comfdex profile and control declarations keep their own loader despite shared SDPPP markers", () => {
  const nodes = [
    {
      id: 1,
      type: "LoadImage",
      title: "#主图",
      properties: {
        sdppp_widgetable_title: "#主图",
        "#sdppp_label": "PS 选区",
      },
    },
    { id: 2, type: "SaveImage", title: ".输出" },
  ];
  for (const declaration of [{ controls: [] }, { profiles: [] }]) {
    const canvas = {
      nodes,
      extra: { comfdex: { schemaVersion: 1, ...declaration } },
    };
    const before = structuredClone(canvas);
    assert.equal(isSdpppCanvas(canvas), false);
    assert.deepEqual(canvas, before);
    // A canvas preset saved by the old SDPPP path keeps the same routing.
    assert.equal(isSdpppCanvas(JSON.parse(JSON.stringify(canvas))), false);
  }
  assert.equal(isSdpppCanvas({ nodes }), true);
});

test("SDPPP uses its loader only when Comfdex declarations are absent", () => {
  for (const type of ["SDPPP_GetImage", "sd-ppp.SendImage"]) {
    assert.equal(isSdpppCanvas({ nodes: [{ type }] }), true);
    assert.equal(
      isSdpppCanvas({
        nodes: [{ type }],
        extra: { comfdex: { schemaVersion: 1, controls: [] } },
      }),
      false,
    );
  }
  assert.equal(
    isSdpppCanvas({ nodes: [{ type: "LoadImage", title: "#原图" }] }),
    true,
  );
  assert.equal(
    isSdpppCanvas({
      nodes: [
        { type: "LoadImage", properties: { sdppp_widgetable_title: "#原图" } },
      ],
    }),
    true,
  );
  assert.equal(isSdpppCanvas({ nodes: [{ type: "LoadImage" }] }), false);
  assert.equal(
    isSdpppCanvas({ "1": { class_type: "LoadImage", inputs: {} } }),
    false,
  );
});

test("explicit Comfdex controls override SDPPP titles and retain metadata without needing a hash title", () => {
  const canvas = {
    nodes: [
      { id: 1, type: "Text", title: "普通节点", widgets_values: ["first"] },
      {
        id: 2,
        type: "Text",
        title: "#SDPPP 专用参数",
        widgets_values: ["second"],
      },
    ],
    links: [],
    extra: {
      comfdex: {
        schemaVersion: 1,
        controls: [
          {
            nodeId: "1",
            field: "value",
            label: "Comfdex 参数",
            hint: "自有提示",
          },
        ],
      },
    },
  };
  const catalog = { Text: { input: { required: { value: ["STRING"] } } } };
  const document = parseWorkflowDocument(JSON.stringify(canvas), catalog);
  assert.equal(isSdpppCanvas(canvas), false);
  assert.equal(document.descriptor.declaration, "comfdex");
  assert.equal(document.descriptor.sdppp, false);
  assert.deepEqual(document.descriptor.controls, canvas.extra.comfdex.controls);
  assert.equal(
    document.workflow["2"].inputs.value,
    "second",
    "UI precedence does not delete execution nodes",
  );
  const restored = readWorkflowDescriptor(
    { ...document.descriptor, schemaVersion: 1 },
    document.workflow,
    false,
  );
  assert.deepEqual(restored, document.descriptor);
  const sdpppOnly: any = structuredClone(canvas);
  delete sdpppOnly.extra.comfdex;
  assert.equal(isSdpppCanvas(sdpppOnly), true);
  assert.deepEqual(
    parseWorkflowDocument(
      JSON.stringify(sdpppOnly),
      catalog,
    ).descriptor.controls?.map((c) => c.nodeId),
    ["2"],
  );
});

test("Comfdex profile-only declarations expose their own controls and keep branch selectors", () => {
  const canvas = {
    nodes: [
      { id: 1, type: "Text", widgets_values: ["first"] },
      {
        id: 2,
        type: "Text",
        title: "#SDPPP 专用参数",
        widgets_values: ["second"],
      },
      { id: 3, type: "PrimitiveBoolean", widgets_values: [false] },
    ],
    links: [],
    extra: {
      comfdex: {
        schemaVersion: 1,
        profiles: [
          {
            id: "one",
            model: "模型",
            mode: "单图",
            selectors: [{ nodeId: "3", field: "value", value: false }],
            controls: [{ nodeId: "1", field: "value", label: "分支参数" }],
          },
        ],
      },
    },
  };
  const document = parseWorkflowDocument(JSON.stringify(canvas), {
    Text: { input: { required: { value: ["STRING"] } } },
    PrimitiveBoolean: { input: { required: { value: ["BOOLEAN"] } } },
  });
  assert.deepEqual(
    document.descriptor.controls,
    canvas.extra.comfdex.profiles[0].controls,
  );
  assert.deepEqual(document.descriptor.profiles, canvas.extra.comfdex.profiles);
  assert.deepEqual(
    selectWorkflowProfile(document.workflow, document.descriptor.profiles?.[0])[
      "3"
    ].inputs,
    { value: false },
  );
});

test("invalid or empty Comfdex declarations never silently fall back to SDPPP", () => {
  const base = {
    nodes: [{ id: 1, type: "Text", title: "#SDPPP", widgets_values: ["text"] }],
    links: [],
  };
  const catalog = { Text: { input: { required: { value: ["STRING"] } } } };
  for (const comfdex of [
    { schemaVersion: 2, controls: [] },
    { schemaVersion: 1, controls: null },
  ]) {
    const canvas = { ...base, extra: { comfdex } };
    assert.equal(isSdpppCanvas(canvas), false);
    assert.throws(
      () => parseWorkflowDocument(JSON.stringify(canvas), catalog),
      /声明/,
    );
  }
  const empty = {
    ...base,
    extra: { comfdex: { schemaVersion: 1, controls: [] } },
  };
  assert.deepEqual(
    parseWorkflowDocument(JSON.stringify(empty), catalog).descriptor.controls,
    [],
  );
});

test("native ComfyUI subgraph IDs survive API parsing and link validation", () => {
  const graph = {
    "241:216": { class_type: "Source", inputs: {} },
    "254:222": {
      class_type: "PreviewImage",
      inputs: { images: ["241:216", 0] },
    },
  };
  assert.deepEqual(parseWorkflow(JSON.stringify(graph)), graph);
  assert.equal(
    validateWorkflow(graph, {
      Source: { output: ["IMAGE"] },
      PreviewImage: {
        input: { required: { images: ["IMAGE"] } },
        output_node: true,
      },
    }).valid,
    true,
  );
});

test("SDPPP preserves native branches and object controls when only binding an image mask", () => {
  const graph = {
    "1": { class_type: "PrimitiveBoolean", inputs: { value: true } },
    "2": {
      class_type: "ComfySwitchNode",
      inputs: { switch: ["1", 0], on_true: ["3", 0], on_false: ["4", 0] },
    },
    "3": {
      class_type: "Power Lora Loader (rgthree)",
      inputs: { lora_1: { on: true, lora: "a.safetensors", strength: 0.7 } },
    },
    "4": {
      class_type: "LoadImage",
      inputs: { image: "a.png" },
      _meta: { comfdex_mask: "mask.png" },
    },
    "5": {
      class_type: "SaveImage",
      inputs: { images: ["2", 0], filename_prefix: "original" },
    },
  };
  assert.deepEqual(
    selectWorkflowProfile(graph, undefined, { preserveBranches: true }),
    graph,
  );
});

test("SDPPP native bridge keeps RGBA and mask alpha, resolves concrete documents, and does not mutate state while inspecting", async () => {
  const pixels = new Uint8Array([10, 20, 30, 255, 80, 90, 100, 64]);
  let disposed = 0;
  const layer = {
    id: 2,
    name: "画布",
    opacity: 100,
    boundsNoEffects: { left: 0, top: 0, right: 2, bottom: 1 },
    textItem: { contents: "hello" },
  };
  const doc = {
    id: 1,
    title: "当前文档",
    width: 2,
    height: 1,
    layers: [layer],
    activeLayers: [layer],
    selection: { bounds: null },
    activeHistoryState: { id: 5 },
  };
  const host = new SdpppPhotoshop({
    app: { documents: [doc], activeDocument: doc },
    core: { executeAsModal: async (fn: any) => fn({}) },
    imaging: {
      getPixels: async (opts: any) => {
        assert.equal(opts.layerID, 2);
        return {
          sourceBounds: { left: 0, top: 0, right: 2, bottom: 1 },
          imageData: {
            width: 2,
            height: 1,
            components: 4,
            getData: async () => pixels,
            dispose: () => disposed++,
          },
        };
      },
    },
  });
  assert.deepEqual(host.inspect(), host.inspect());
  assert.equal(
    (
      await host.call("getSpecialIdentifierValue", {
        identifier: "### Active Document ###",
      })
    ).value,
    "当前文档 (id:1)",
  );
  const image = await host.call("getImage", {
    document_identify: "当前文档 (id:1)",
    layer_identify: "画布 (id:2)",
  });
  assert.deepEqual(
    decodePng(decodeBase64(image.jpegData.comfdexBase64)).pixels,
    pixels,
  );
  assert.deepEqual(
    decodePng(decodeBase64(image.alphaData.comfdexBase64)).pixels,
    pixels,
  );
  assert.equal(disposed, 1);
  await assert.rejects(
    host.call("getDocumentInfo", { document_identify: "closed (id:9)" }),
    /已关闭/,
  );
});

test("SDPPP non-image workflows complete without reading or changing Photoshop", async () => {
  const previousFetch = globalThis.fetch;
  const previousWebSocket = globalThis.WebSocket;
  let submitted: any;
  let metadata: any;
  globalThis.WebSocket = class {
    close() {}
  } as any;
  globalThis.fetch = async (url: any, init: any) => {
    if (String(url).endsWith("/object_info"))
      return Response.json({
        SaveText: {
          input: { required: { text: ["STRING"] } },
          output_node: true,
        },
      });
    if (String(url).endsWith("/prompt")) {
      const body = JSON.parse(init.body);
      submitted = body.prompt;
      metadata = body.extra_data?.extra_pnginfo?.workflow;
      return Response.json({ prompt_id: "text-result" });
    }
    if (String(url).includes("/history/"))
      return Response.json({
        "text-result": {
          status: { completed: true, status_str: "success" },
          outputs: { 1: { text: ["complete"] } },
        },
      });
    throw Error(`unexpected ${url}`);
  };
  try {
    const graph = {
      "1": { class_type: "SaveText", inputs: { text: "hello" } },
    };
    const canvas = {
      nodes: [{ id: 1, type: "SaveText" }],
      links: [],
      extra: { custom: "preserve" },
    };
    const jobs = new BasicJobs({ app: { documents: [] } }, "session");
    jobs.start({
      requestId: "plain",
      toolId: "workflow",
      url: "http://localhost:8188",
      path: "",
      profileId: "",
      fullReference: false,
      values: [],
      workflowText: JSON.stringify(graph),
      workflowCanvasText: JSON.stringify(canvas),
      losslessWorkflow: true,
    });
    for (
      let index = 0;
      index < 100 && jobs.get()?.status !== "completed";
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(jobs.get()?.status, "completed", jobs.get()?.message);
    assert.deepEqual(submitted, graph);
    assert.deepEqual(metadata, canvas);
    assert.deepEqual(jobs.get()?.workflowOutputs, {
      "1": { text: ["complete"] },
    });
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.WebSocket = previousWebSocket;
  }
});

test("SDPPP LoadImageMask capture preserves feathered selection for the saved alpha channel", async () => {
  const area = { left: 0, top: 0, right: 2, bottom: 1 };
  const native = (data: Uint8Array, components: number) => ({
    sourceBounds: area,
    imageData: {
      width: 2,
      height: 1,
      components,
      getData: async () => data,
      dispose() {},
    },
  });
  const layer = { id: 2, boundsNoEffects: area };
  const doc = {
    id: 1,
    title: "mask",
    width: 2,
    height: 1,
    layers: [layer],
    activeLayers: [layer],
    selection: { bounds: area },
  };
  let uploaded: Uint8Array | undefined;
  const result = await captureInput(
    {
      app: { documents: [doc], activeDocument: doc },
      core: { executeAsModal: async (fn: any) => fn() },
      imaging: {
        getPixels: async () => native(new Uint8Array(8).fill(255), 4),
        getSelection: async () => native(new Uint8Array([255, 64]), 1),
      },
    },
    "session",
    { kind: "document", range: "document", mask: "selection" },
    {
      uploadImage: async (bytes: Uint8Array) => {
        uploaded = bytes;
        return "mask.png";
      },
    } as any,
    undefined,
    "alpha",
  );
  const image = decodePng(uploaded!);
  assert.deepEqual([255 - image.pixels[3], 255 - image.pixels[7]], [255, 64]);
  assert.equal(result.image, "mask.png");
});

test("SDPPP queued writes never inherit a later job or a newly active document", async () => {
  const makeDoc = (id: number) => {
    const layer = {id:1,name:"text",textItem:{contents:"original"}};
    return { id, title:"doc"+id, width:2, height:1, layers:[layer], activeLayers:[layer] };
  };
  const a = makeDoc(1), b = makeDoc(2);
  const app = {documents:[a,b],activeDocument:a};
  let owner = "first", replaceWhileSuspending = false;
  const commits: boolean[] = [];
  const host = new SdpppPhotoshop({
    app, core: {executeAsModal: async (fn:any) => fn({hostControl:{
      suspendHistory: async () => { if (replaceWhileSuspending) owner = "new"; return 1; },
      resumeHistory: async (_id:number,commit:boolean) => commits.push(commit),
    }})},
  }, undefined, () => owner);
  const send = () => host.call("sendText", {document_identify:"### Active Document ###",layer_identify:"### Selected Layer ###",text:"late"});
  const late = send();
  owner = "second";
  await assert.rejects(late, /任务已取消/);
  const switched = send();
  app.activeDocument = b;
  await assert.rejects(switched, /文档/);
  replaceWhileSuspending = true;
  await assert.rejects(send(), /任务已取消/);
  assert.deepEqual(commits,[false]);
  assert.equal(a.layers[0].textItem.contents,"original");
  assert.equal(b.layers[0].textItem.contents,"original");
});

test("SDPPP native send writes unmodified pixels and commits or rolls back one history transaction", async () => {
  const image = new Uint8Array([10, 20, 30, 255, 80, 90, 100, 64]);
  const commits: boolean[] = [];
  let written: Uint8Array | undefined;
  let fail = false;
  const layer = { id: 2, name: "result" };
  const doc = {
    id: 1,
    title: "target",
    width: 2,
    height: 1,
    layers: [],
    activeLayers: [],
    createLayer: async () => layer,
  };
  const host = new SdpppPhotoshop({
    app: { documents: [doc], activeDocument: doc },
    core: {
      executeAsModal: async (fn: any) =>
        fn({
          hostControl: {
            suspendHistory: async () => 1,
            resumeHistory: async (_id: number, commit: boolean) =>
              commits.push(commit),
          },
        }),
    },
    imaging: {
      createImageDataFromBuffer: async (pixels: Uint8Array) => {
        written = pixels;
        return { dispose() {} };
      },
      putPixels: async () => {
        if (fail) throw Error("write error");
      },
    },
  });
  const request = {
    document_identify: "target (id:1)",
    layer_identifies: ["### New Layer ###"],
    boundaries: [null],
    image_blobs: [
      { pngData: { comfdexBase64: encodeBase64(encodePng(image, 2, 1, 4)) } },
    ],
  };
  const result = await host.call("sendImages", request);
  assert.deepEqual(written, image);
  assert.equal(result.layers[0].identify, "result (id:2)");
  assert.deepEqual(commits, [true]);
  fail = true;
  await assert.rejects(host.call("sendImages", request), /write error/);
  assert.deepEqual(commits, [true, false]);
});

test("SDPPP image batches align to captured input despite a changed selection and retry only the unwritten result", async () => {
  const originalFetch = globalThis.fetch,
    originalSocket = globalThis.WebSocket;
  const area = { left: 0, top: 0, right: 2, bottom: 1 };
  const base = { id: 1, boundsNoEffects: area };
  const committed: number[] = [];
  const dimensions: number[][] = [];
  const positions: unknown[] = [];
  let nextLayer = 10,
    fail = true,
    submits = 0;
  const doc: any = {
    id: 7,
    title: "batch",
    width: 20,
    height: 10,
    layers: [base],
    activeLayers: [base],
    selection: { bounds: { left: 10, top: 7, right: 11, bottom: 8 } },
  };
  doc.createLayer = async () => {
    const layer = { id: nextLayer++, boundsNoEffects: area };
    doc.layers.push(layer);
    doc.activeLayers = [layer];
    return layer;
  };
  const ps = {
    app: { documents: [doc], activeDocument: doc },
    core: {
      executeAsModal: async (fn: any) =>
        fn({
          hostControl: {
            suspendHistory: async () => doc.layers.length,
            resumeHistory: async (_id: number, commit: boolean) => {
              if (!commit) doc.layers.pop();
            },
          },
        }),
    },
    imaging: {
      getPixels: async () => {
        throw Error("must not recapture a changed selection");
      },
      createImageDataFromBuffer: async (pixels: Uint8Array, options: any) => ({
        pixels,
        ...options,
        dispose() {},
      }),
      putPixels: async (options: any) => {
        if (options.layerID === 11 && fail) throw Error("second result failed");
        committed.push(options.layerID);
        dimensions.push([options.imageData.width, options.imageData.height]);
        positions.push(options.targetBounds);
      },
    },
  };
  globalThis.WebSocket = class {
    close() {}
  } as any;
  globalThis.fetch = async (url: any, init: any) => {
    const path = String(url);
    if (path.endsWith("/object_info"))
      return Response.json({
        Source: { input: {}, output: ["IMAGE"] },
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
          output: ["IMAGE"],
        },
        SaveImage: {
          input: {
            required: { images: ["IMAGE"], filename_prefix: ["STRING"] },
          },
          output_node: true,
        },
      });
    if (path.endsWith("/prompt")) {
      submits++;
      return Response.json({ prompt_id: "batch-result" });
    }
    if (path.includes("/history/"))
      return Response.json({
        "batch-result": {
          status: { completed: true, status_str: "success" },
          outputs: {
            2: {
              images: [
                { filename: "a.png", subfolder: "", type: "output" },
                { filename: "b.png", subfolder: "", type: "output" },
              ],
            },
          },
        },
      });
    if (path.includes("/view?"))
      return new Response(
        encodePng(
          new Uint8Array(8).fill(255),
          path.includes("a.png") ? 2 : 1,
          path.includes("a.png") ? 1 : 2,
          4,
        ),
      );
    throw Error("unexpected " + url);
  };
  try {
    const data = memoryFolder("BatchImageCache");
    const cache = new ImageCache({
      formats: { binary: "binary" },
      localFileSystem: { getDataFolder: async () => data },
    });
    const jobs = new BasicJobs(ps, "session", cache, async () => false);
    const initial = jobs.start({
      requestId: "batch",
      toolId: "workflow",
      url: "http://localhost:8188",
      path: "",
      profileId: "",
      fullReference: false,
      values: [],
      workflowText: JSON.stringify({
        "1": { class_type: "Source", inputs: {} },
        "3": {
          class_type: "LoadImage",
          inputs: { image: "reference.png" },
          _meta: {
            comfdex_source: {
              documentId: 99,
              bounds: { x: 0, y: 0, width: 1, height: 1 },
            },
          },
        },
        "4": {
          class_type: "LoadImage",
          inputs: { image: "primary.png" },
          _meta: {
            comfdex_source: {
              documentId: 7,
              image: "primary.png",
              bounds: { x: 3, y: 2, width: 4, height: 2 },
              document: {
                id: 7,
                sessionId: "session",
                name: "batch",
                width: 20,
                height: 10,
                layerIds: [1],
              },
            },
          },
        },
        "2": {
          class_type: "SaveImage",
          inputs: { images: ["1", 0], filename_prefix: "original" },
        },
      }),
      workflowOutputNode: "2",
      workflowPrimaryInputNode: "4",
      losslessWorkflow: true,
    });
    for (
      let index = 0;
      index < 100 && jobs.get()?.status !== "write-pending";
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(jobs.get()?.status, "write-pending", jobs.get()?.message);
    assert.deepEqual(committed, [10]);
    assert.equal((await cache.status()).count, 2);
    assert.ok(
      (await cache.read(`comfdex-${initial.id}-result-1.png`)).bytes.length > 0,
    );
    assert.ok(
      (await cache.read(`comfdex-${initial.id}-result-2.png`)).bytes.length > 0,
    );
    fail = false;
    await jobs.retry(initial.id);
    for (
      let index = 0;
      index < 100 && jobs.get()?.status !== "completed";
      index++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(jobs.get()?.status, "completed", jobs.get()?.message);
    assert.deepEqual(committed, [10, 12]);
    assert.deepEqual(dimensions, [
      [4, 2],
      [4, 2],
    ]);
    assert.deepEqual(positions, [
      { left: 3, top: 2 },
      { left: 3, top: 2 },
    ]);
    assert.deepEqual(jobs.get()?.layerIds, [10, 12]);
    assert.equal(submits, 1);
    assert.equal((await cache.status()).count, 2);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalSocket;
  }
});

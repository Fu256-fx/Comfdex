import { test } from "node:test";
import assert from "node:assert/strict";
import {
  analyzeWorkflowInvocation,
  buildWorkflowPreviewSpecFromMatch,
  workflowModeKey,
} from "../../src/core/native-invocation";
import {
  isNativeWindowUrl,
  isStudioPath,
  nativeWindowOrigin,
  nativeWindowTheme,
} from "../../src/core/native-window-target";
import {
  parsePreviewSpec,
  parseWorkflowDocumentForInvocation,
} from "../../src/core/workflow-document";
import { NativeWindows } from "../../src/host/native-window";
import { ComfyClient } from "../../src/services/comfy-client";
import type { NodeCatalog } from "../../src/types";

const baseCatalog: NodeCatalog = {
  ComfdexLoadImage16: {
    input: { required: { image: [["sample.png"], { image_upload: true }] } },
    output: ["IMAGE", "MASK"],
  },
  LoadImage: {
    input: { required: { image: [["sample.png"], { image_upload: true }] } },
    output: ["IMAGE", "MASK"],
  },
  LoadMoGeModel: {
    input: { required: { model_name: [["moge.safetensors"]] } },
    output: ["MOGE_MODEL"],
  },
  ComfdexGlowPrepare: {
    input: { required: { image: ["IMAGE"], moge_model: ["MOGE_MODEL"] } },
    output: ["GLOW_CONTEXT", "IMAGE"],
  },
  ComfdexCinematicGlow: {
    input: { required: { image: ["IMAGE"], glow_context: ["GLOW_CONTEXT"], glow_config: ["STRING"] } },
    output: ["IMAGE"],
  },
  ComfdexRelight: {
    input: { required: { image: ["IMAGE"], lights_config: ["STRING"] } },
    output: ["IMAGE"],
  },
  ComfdexSaveImage16: {
    input: { required: { images: ["IMAGE"] } },
    output_node: true,
  },
  SaveImage: {
    input: { required: { images: ["IMAGE"] } },
    output_node: true,
  },
  BasicFilter: {
    input: { required: { image: ["IMAGE"], strength: ["FLOAT"] } },
    output: ["IMAGE"],
  },
  SplineEditorNode: {
    input: { required: { image: ["IMAGE"], points: ["STRING"] } },
    output: ["IMAGE"],
  },
};

test("third-party Glow workflow auto-matches studio without extra.comfdex annotations", () => {
  const raw = JSON.stringify({
    "1": { class_type: "ComfdexLoadImage16", inputs: { image: "in.png" } },
    "2": { class_type: "LoadMoGeModel", inputs: { model_name: "moge.safetensors" } },
    "3": { class_type: "ComfdexGlowPrepare", inputs: { image: ["1", 0], moge_model: ["2", 0] } },
    "4": {
      class_type: "ComfdexCinematicGlow",
      inputs: { image: ["1", 0], glow_context: ["3", 0], glow_config: "{}" },
    },
    "5": { class_type: "ComfdexSaveImage16", inputs: { images: ["4", 0] } },
  });

  const match = analyzeWorkflowInvocation({ rawText: raw, catalog: baseCatalog });
  assert.equal(match.mode, "studio");
  assert.equal(match.studio, "glow");
  assert.deepEqual(match.availableModes, ["nodes", "studio", "native-window"]);
  assert.equal(match.invocation.inputNode, "1");
  assert.equal(match.invocation.outputNode, "5");
  assert.match(match.reason, /影视辉光/);

  const spec = buildWorkflowPreviewSpecFromMatch(match, JSON.parse(raw));
  assert.equal(spec?.module, "glow");
  if (spec && spec.module === "glow") {
    assert.equal(spec.effectNode, "4");
    assert.equal(spec.inputNode, "1");
    assert.equal(spec.outputNode, "5");
  }
});

test("third-party Relight workflow auto-matches relight studio without declarations", () => {
  const raw = JSON.stringify({
    "10": { class_type: "LoadImage", inputs: { image: "portrait.png" } },
    "20": { class_type: "ComfdexRelight", inputs: { image: ["10", 0], lights_config: "[]" } },
    "30": { class_type: "SaveImage", inputs: { images: ["20", 0] } },
  });

  const match = analyzeWorkflowInvocation({ rawText: raw, catalog: baseCatalog });
  assert.equal(match.mode, "studio");
  assert.equal(match.studio, "relight");
  assert.equal(match.invocation.inputNode, "10");
  assert.equal(match.invocation.outputNode, "30");
  assert.match(match.reason, /二次打光/);
});

test("third-party interactive node auto-matches native-window while preserving nodes and studio options", () => {
  const raw = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "src.png" } },
    "2": { class_type: "SplineEditorNode", inputs: { image: ["1", 0], points: "[]" } },
    "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
  });

  const match = analyzeWorkflowInvocation({ rawText: raw, catalog: baseCatalog });
  assert.equal(match.mode, "native-window");
  assert.equal(match.confidence, "heuristic");
  assert.equal(match.invocation.entryNode, "2");
  assert.ok(match.availableModes.includes("nodes"));
  assert.ok(match.availableModes.includes("studio"));
  assert.ok(match.availableModes.includes("native-window"));

  const overridden = analyzeWorkflowInvocation({
    rawText: raw,
    catalog: baseCatalog,
    preferredMode: "nodes",
  });
  assert.equal(overridden.mode, "nodes");
  assert.equal(overridden.preferredMode, "nodes");
});

test("canvas workflow with unsupported custom JS node falls back to native-window instead of throwing", () => {
  const canvasWorkflow = JSON.stringify({
    last_node_id: 3,
    last_link_id: 2,
    nodes: [
      { id: 1, type: "LoadImage", pos: [0, 0], size: [200, 100], widgets_values: ["photo.png"], outputs: [{ name: "IMAGE", type: "IMAGE", links: [1] }] },
      { id: 2, type: "UnregisteredCustomCanvasNode", pos: [240, 0], size: [320, 260], inputs: [{ name: "image", type: "IMAGE", link: 1 }], outputs: [{ name: "IMAGE", type: "IMAGE", links: [2] }] },
      { id: 3, type: "SaveImage", pos: [600, 0], size: [200, 100], inputs: [{ name: "images", type: "IMAGE", link: 2 }] },
    ],
    links: [
      [1, 1, 0, 2, 0, "IMAGE"],
      [2, 2, 0, 3, 0, "IMAGE"],
    ],
  });

  const doc = parseWorkflowDocumentForInvocation(canvasWorkflow, baseCatalog);
  assert.ok("parseFallbackReason" in doc);
  const match = analyzeWorkflowInvocation({ rawText: canvasWorkflow, document: doc, catalog: baseCatalog });
  assert.equal(match.mode, "native-window");
  assert.equal(match.canUseNativeWindow, true);
  assert.equal(match.invocation.inputNode, "1");
  assert.equal(match.invocation.outputNode, "3");
  assert.ok(match.parseFallbackReason);
});

test("local editors replace the automatic queue preview even for a saved studio preference", () => {
  const studioPath = "/extensions/example/studio.html";
  const rawText = JSON.stringify({
    "1": {class_type:"LoadImage",inputs:{image:"sample.png"}},
    "2": {class_type:"BasicFilter",inputs:{image:["1",0],strength:0.6}},
    "3": {class_type:"SaveImage",inputs:{images:["2",0]}},
    extra:{comfdex:{schemaVersion:1,preview:{studioPath,inputNode:"1",outputNode:"3"}}},
  });
  for (const preferredMode of [undefined,"studio","native-window","nodes"] as const) {
    const match = analyzeWorkflowInvocation({rawText,catalog:baseCatalog,preferredMode});
    assert.equal(match.mode,preferredMode==="nodes"?"nodes":"native-window");
    assert.equal(match.invocation.studioPath,studioPath);
    assert.deepEqual(match.availableModes,["nodes","native-window"]);
    assert.equal(match.preview,undefined);
  }
  assert.throws(()=>parsePreviewSpec({studioPath:"https://example.org/external.html"}));
  assert.throws(()=>parsePreviewSpec({studioPath:"/extensions/../invalid"}));
});

test("plain third-party workflow defaults to nodes mode and unlocks universal image preview studio", () => {
  const raw = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "sample.png" } },
    "2": { class_type: "BasicFilter", inputs: { image: ["1", 0], strength: 0.65 } },
    "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
  });

  const match = analyzeWorkflowInvocation({ rawText: raw, catalog: baseCatalog });
  assert.equal(match.mode, "nodes");
  assert.equal(match.studio, "image");
  assert.deepEqual(match.availableModes, ["nodes", "studio", "native-window"]);
  assert.equal(workflowModeKey("Demo.json", raw), workflowModeKey("demo", raw));
});

test("security validation rejects path traversal, external origins, reboot paths", () => {
  assert.equal(isStudioPath("/extensions/my_studio/index.html"), true);
  assert.equal(isStudioPath("/comfdex/studio/v1/"), true);
  assert.equal(isStudioPath("/extensions/../etc/passwd"), false);
  assert.equal(isStudioPath("/extensions/%2e%2e/secret"), false);
  assert.equal(isStudioPath("https://evil.example/studio.html"), false);
  assert.equal(isStudioPath("//evil.example/studio.html"), false);

  assert.equal(nativeWindowOrigin("http://127.0.0.1:8188/"), "http://127.0.0.1:8188");
  assert.throws(() => nativeWindowOrigin("https://example.com:8188"));
  assert.throws(() => nativeWindowOrigin("http://192.168.1.10:8188"));

  assert.equal(isNativeWindowUrl("http://127.0.0.1:8188/extensions/demo/ui.js", "http://127.0.0.1:8188"), true);
  assert.equal(isNativeWindowUrl("ws://127.0.0.1:8188/ws?clientId=abc", "http://127.0.0.1:8188", true), true);
  assert.equal(isNativeWindowUrl("http://127.0.0.1:8188/manager/reboot", "http://127.0.0.1:8188"), false);
  assert.equal(isNativeWindowUrl("http://127.0.0.1:8188/%2e%2e/manager/reboot", "http://127.0.0.1:8188"), false);
  assert.equal(isNativeWindowUrl("http://127.0.0.1:8189/", "http://127.0.0.1:8188"), false);

  const validNative = parsePreviewSpec({
    version: 1,
    module: "native",
    studioPath: "/extensions/demo/index.html",
    windowSize: { width: 1200, height: 800 },
  });
  assert.equal(validNative?.module, "native");
  assert.throws(() => parsePreviewSpec({ version: 1, module: "native", studioPath: "http://evil.test/x" }));

});

test("NativeWindows manages session lifecycle, theme sync, hello handshake and close events", async () => {
  const sent: any[] = [];
  const published: any[] = [];
  let receiveHandler: ((msg: unknown) => void) | undefined;
  let closedHandler: ((err?: string) => void) | undefined;
  let focusCalls = 0;

  const controller = new NativeWindows(
    async (_target, receive, closed) => {
      receiveHandler = receive;
      closedHandler = closed;
      return {
        send: (msg) => { sent.push(msg); },
        focus: () => { focusCalls++; },
        close: () => { closedHandler?.(); },
      };
    },
    {},
    "test-session",
    {} as any,
    {} as any,
    async () => ({ naturalColor: true }),
    (session) => { published.push(session); },
    () => {},
  );

  const workflowText = JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
    "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
  });
  const opened = await controller.open(
    {
      url: "http://127.0.0.1:8188",
      title: "测试原生大窗",
      workflowText,
      workflowFormat: "api",
      autoCapture: false,
    },
    "http://127.0.0.1:8188",
    nativeWindowTheme(),
  );
  assert.equal(opened.open, true);
  assert.equal(opened.state, "ready");
  assert.ok(published.some((s) => s.state === "ready"));

  // Re-opening same workflow focuses instead of recreating
  await controller.focus(nativeWindowTheme({ background: "#121214", accent: "#34d399" }));
  assert.equal(focusCalls, 1);
  assert.ok(sent.some((m) => m.type === "theme" && m.theme?.background === "#121214"));

  // Handshake returns workflow & matched PS nodes
  receiveHandler?.({ channel: "comfdex:native-window:v1", type: "hello", id: "native-1" });
  await new Promise((r) => setTimeout(r, 15));
  const helloReply = sent.find((m) => m.type === "response" && m.id === "native-1");
  assert.equal(helloReply?.ok, true);
  assert.equal(helloReply?.result?.inputNode, "1");
  assert.equal(helloReply?.result?.outputNode, "2");

  // Window close updates session state cleanly
  receiveHandler?.({ channel: "comfdex:native-window:v1", type: "window-closed" });
  assert.equal(controller.status().open, false);
  assert.equal(controller.status().state, "closed");
});

test("native handshake, capture and submission substitute unavailable 16-bit I/O on stock ComfyUI", async (t) => {
  const url = "http://localhost:8188";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (endpoint: string) => {
    calls.push(endpoint);
    if (endpoint === url + "/object_info")
      return Response.json({ LoadImage: baseCatalog.LoadImage, SaveImage: baseCatalog.SaveImage });
    if (endpoint === url + "/upload/image") return Response.json({ name: "capture.png" });
    throw Error(endpoint);
  });
  let receive!: (msg: unknown) => void;
  let reply!: (message: any) => void;
  let depth: boolean | undefined;
  let submitted: any;
  const controller = new NativeWindows(
    async (_, handle) => {
      receive = handle;
      return {
        send: (msg: any) => { if (msg.type === "response") reply(msg); },
        focus: () => {}, close: () => {},
      };
    },
    { external: { capture: async (_id: string, _options: unknown, _required: boolean, preserve: boolean) => {
      depth = preserve;
      return { document: {}, region: { width: 1, height: 1 }, image: new Uint8Array(4), bitDepth: 8 };
    } } },
    "stock",
    { enqueueNative: async (request: unknown) => {
      submitted = request;
      return { id: "job", status: "completed" };
    }, getById: () => undefined } as any,
    { write: async () => {} } as any,
    async () => ({}), () => {}, () => {},
  );
  const call = (type: string, payload?: unknown) => new Promise<any>((resolve) => {
    reply = resolve;
    receive({ channel: "comfdex:native-window:v1", id: "request", type, payload });
  });
  const original = {
    "1": { class_type: "ComfdexLoadImage16", inputs: { image: "capture.png", file_path: "local" } },
    "2": { class_type: "ComfdexSaveImage16", inputs: { images: ["1", 0], direct_output_path: "local" } },
  };
  const request = { url, title: "stock", workflowText: JSON.stringify(original), workflowFormat: "api" as const };
  await controller.open(request, url);
  const hello = await call("hello");
  assert.equal(hello.ok, true);
  const expected = {
    "1": { class_type: "LoadImage", inputs: { image: "capture.png" } },
    "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "Comfdex" } },
  };
  assert.deepEqual(hello.result.workflow, expected);
  assert.equal((await controller.syncPs()).image, "capture.png");
  assert.equal(depth, false);
  const submission = await call("submitWorkflow", { workflow: original });
  assert.equal(submission.ok, true, submission.error);
  assert.deepEqual(JSON.parse(submitted.workflowText), expected);
  assert.equal(submitted.preserve16Bit, false);
  await controller.open({ ...request, workflowFormat: "canvas", workflowText: JSON.stringify({
    nodes: [{ id: 1, type: "ComfdexLoadImage16", widgets_values: ["photo.png", "local"] },
      { id: 2, type: "ComfdexSaveImage16", widgets_values: ["Test", "png16", "local"] }], links: [],
  }) }, url);
  assert.deepEqual((await call("hello")).result.workflow.nodes, [
    { id: 1, type: "LoadImage", widgets_values: ["photo.png"] },
    { id: 2, type: "SaveImage", widgets_values: ["Test"] },
  ]);
  await controller.close();
  await assert.rejects(controller.open({ ...request, workflowText: "{}" }, url));
  await controller.open({ ...request, workflowText: "{}", studioPath: "/extensions/demo/index.html" }, url);
  assert.equal((await call("hello")).result.studioPath, "/extensions/demo/index.html");
  assert.equal((await call("submitWorkflow")).ok, false);
  assert.ok(calls.every((path) => !path.includes("/comfdex/")));
  await controller.close();
});


import { test } from "node:test";
import "./image-input.test";
import "./native-depth.test";
import "./document-pixels.test";
import "./basic-run.test";
import "./cache-cloud.test";
import "./agent.test";
import "./agent-update.test";
import "./cli-bridge.test";
import "./network.test";
import "./task-progress.test";
import "./task-queue.test";
import "./workflow-canvas.test";
import "./natural-color.test";
import "./sdppp.test";
import "./sdppp-return.test";
import "./workflow-output-size.test";
import "./relight.test";
import "./glow.test";
import "./studio.test";
import "./updates.test";
import "./numeric-stepper.test";
import "./native-invocation.test";
import { quickPackage } from "../../src/core/local-comfy";
import { tools, resolveToolWorkflow } from "../../src/ui/catalog";
import assert from "node:assert/strict";
test("秋叶快速连接只自动复用唯一运行实例或上次选中的整合包", () => {
  const a = {root: "D:\\low memory", port: 8189, status: "online"} as const;
  const b = {root: "E:\\ComfyUI-aki", port: 8188, status: "offline"} as const;
  assert.equal(quickPackage([b]), undefined);
  assert.equal(quickPackage([b, a]), a);
  assert.equal(quickPackage([a, {...b, status: "starting"}]), undefined);
  assert.equal(quickPackage([a, b], b.root.toLowerCase()), b);
  assert.equal(quickPackage([a], b.root), undefined);
});
test("吻君白棚匹配原工作流文件名并优先根目录", () => {
  const tool = tools.find(item => item.id === "white-studio")!;
  const path = "Comfdex_吻君 一键白棚.json";
  const file = {path, size: 1, modified: 1};
  assert.equal(resolveToolWorkflow(tool, [{...file, path: "旧版/" + path}, file])?.path, path);
});
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  parseWorkflow,
  validateWorkflow,
  inferBindings,
  applyBindings,
} from "../../src/core/workflows";
import {
  normalizeComfyUrl,
  defaultState,
  restoreState,
} from "../../src/core/config";
import { ComfyClient } from "../../src/services/comfy-client";
import {
  parseWorkflowDocument,
  selectWorkflowProfile,
} from "../../src/core/workflow-document";
import {
  ApiCenter,
  ApiDiscoveryAdapter,
  credentialStorageKey,
  normalizeApiUrl,
  validateApiService,
} from "../../src/services/api-center";
import { canWriteToDocument, stopWaiting } from "../../src/services/tasks";
import type {
  ApiWorkflow,
  ComfdexTask,
  DocumentRef,
  NodeCatalog,
} from "../../src/types";
const workflow: ApiWorkflow = {
  "1": { class_type: "LoadImage", inputs: { image: "input.png" } },
  "2": {
    class_type: "SaveImage",
    inputs: { images: ["1", 0], filename_prefix: "Comfdex" },
  },
};
const catalog: NodeCatalog = {
  LoadImage: {
    input: { required: { image: ["STRING"] } },
    output: ["IMAGE", "MASK"],
  },
  SaveImage: {
    input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
    output_node: true,
  },
};
test("saved workflow discovery confines JSON reads to the workflow directory", async () => {
  const calls: string[] = [];
  const client = new ComfyClient(
    "http://localhost:8189",
    "discovery",
    async (url) => {
      calls.push(url);
      return Response.json(
        url.includes("?dir=")
          ? [
              { path: "folder/图像.json", size: 100, modified: 1 },
              { path: "../secret.json" },
              { path: "%2e%2e/secret.json" },
              { path: "C:/secret.json" },
              { path: "settings.txt" },
            ]
          : workflow,
      );
    },
  );
  assert.deepEqual(
    (await client.listWorkflows()).map((file) => file.path),
    ["folder/图像.json"],
  );
  await assert.rejects(client.readWorkflow("../secret.json"));
  await assert.rejects(client.readWorkflow("%2e%2e/secret.json"));
  assert.equal(calls.length, 1);
  assert.deepEqual(
    JSON.parse(await client.readWorkflow("folder/图像.json")),
    workflow,
  );
  assert.ok(
    calls[1].endsWith(encodeURIComponent("workflows/folder/图像.json")),
  );
});
test("canvas conversion keeps seed controls out of API inputs and recognizes SDPPP declarations", () => {
  const canvas = {
    nodes: [
      {
        id: 1,
        type: "KSampler",
        title: "采样",
        widgets_values: [42, "fixed", 16],
        properties: { sdppp_widgetable_title: "#采样" },
        inputs: [
          { name: "seed", widget: { name: "seed" } },
          { name: "steps", widget: { name: "steps" } },
        ],
      },
    ],
    links: [],
  };
  const document = parseWorkflowDocument(JSON.stringify(canvas), {
    KSampler: {
      input: {
        required: {
          seed: ["INT", { control_after_generate: true }],
          steps: ["INT"],
        },
      },
    },
  });
  assert.deepEqual(document.workflow["1"].inputs, { seed: 42, steps: 16 });
  assert.equal(document.descriptor.sdppp, true);
  assert.throws(() => parseWorkflowDocument(JSON.stringify(canvas)), /先连接/);
});
test("model selection removes inactive model and PE dependencies before validation without changing the source", () => {
  const graph: ApiWorkflow = {
    "1": { class_type: "PrimitiveBoolean", inputs: { value: true } },
    "2": { class_type: "QwenBranch", inputs: {} },
    "3": { class_type: "PEBranch", inputs: {} },
    "4": {
      class_type: "ComfySwitchNode",
      inputs: { switch: ["1", 0], on_false: ["2", 0], on_true: ["3", 0] },
    },
    "5": { class_type: "SaveImage", inputs: { images: ["4", 0] } },
  };
  const profile = {
    id: "qwen",
    model: "Qwen",
    mode: "single",
    controls: [],
    selectors: [{ nodeId: "1", field: "value", value: false }],
  };
  const selected = selectWorkflowProfile(graph, profile);
  assert.ok(selected["2"]);
  assert.equal(selected["3"], undefined);
  assert.equal(selected["4"].inputs.on_true, undefined);
  assert.ok(graph["3"]);
  assert.equal(graph["1"].inputs.value, true);
});
test("version-dependent boolean switches prune inactive PE and model branches", () => {
  const graph: ApiWorkflow = {
    "1": { class_type: "PrimitiveBoolean", inputs: { value: false } },
    "2": { class_type: "PrimitiveBoolean", inputs: { value: false } },
    "3": { class_type: "PrimitiveBoolean", inputs: { value: true } },
    "4": {
      class_type: "ComfySwitchNode",
      inputs: { switch: ["1", 0], on_false: ["2", 0], on_true: ["3", 0] },
    },
    "5": { class_type: "OriginalPrompt", inputs: {} },
    "6": { class_type: "PEPrompt", inputs: {} },
    "7": {
      class_type: "ComfySwitchNode",
      inputs: { switch: ["4", 0], on_false: ["5", 0], on_true: ["6", 0] },
    },
    "8": { class_type: "SaveImage", inputs: { images: ["7", 0] } },
  };
  for (const full of [false, true]) {
    const selected = selectWorkflowProfile(graph, {
      id: "version",
      model: "Qwen",
      mode: "single",
      controls: [],
      selectors: [{ nodeId: "1", field: "value", value: full }],
    });
    assert.equal(Boolean(selected["6"]), full);
    assert.equal(Boolean(selected["5"]), !full);
    assert.equal(Boolean(selected["3"]), full);
    assert.equal(Boolean(selected["2"]), !full);
  }
  assert.ok(graph["7"].inputs.on_true);
  assert.ok(graph["7"].inputs.on_false);
  graph["4"].inputs.on_false = ["4", 0];
  assert.throws(() => selectWorkflowProfile(graph), /循环选择器/);
});

test("health check is independent of node discovery and fails fast even if fetch ignores abort", async () => {
  const calls: string[] = [];
  const client = new ComfyClient(
    "http://localhost:8189",
    "health-test",
    async (url) => {
      calls.push(url);
      return Response.json({ system: {}, devices: [] });
    },
  );
  assert.deepEqual(await client.health(), { ok: true });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith("/system_stats"));
  const hanging = new ComfyClient(
    "http://localhost:8189",
    "deadline-test",
    () => new Promise(() => {}),
  );
  const started = Date.now();
  await assert.rejects(
    hanging.health(),
    (error: any) => error.code === "COMFY_TIMEOUT",
  );
  assert.ok(
    Date.now() - started < 9500,
    "health deadline must not wait for the old 12/30 second timers",
  );
});
test("cold health checks retry one transport failure and never retry permission errors", async () => {
  let calls = 0;
  const cold = new ComfyClient(
    "http://localhost:8189",
    "cold-health",
    async () => {
      calls++;
      if (calls === 1) throw new TypeError("Network request failed");
      return Response.json({ system: {}, devices: [] });
    },
  );
  assert.deepEqual(await cold.health(), { ok: true });
  assert.equal(calls, 2);
  calls = 0;
  const denied = new ComfyClient(
    "http://localhost:8189",
    "denied-health",
    async () => {
      calls++;
      throw new Error(
        "Permission denied to the url. Manifest entry not found.",
      );
    },
  );
  await assert.rejects(
    denied.health(),
    (error: any) => error.code === "COMFY_PERMISSION",
  );
  assert.equal(calls, 1);
});
test("generated images may exceed the 100 MiB reference-image limit", async () => {
  const body = new ArrayBuffer(100 * 1024 * 1024 + 1);
  const client = new ComfyClient("http://localhost:8189", "large-output", async () => {
    const response = new Response(null);
    response.arrayBuffer = async () => body;
    return response;
  });
  const image = await client.download({
    filename: "result.png",
    subfolder: "",
    type: "output",
    nodeId: "7",
  });
  assert.equal(image.buffer, body);
  await assert.rejects(client.inputImage("reference.png"), {
    code: "OUTPUT_SIZE",
    message: /参考图超过 100 MiB/,
  });
});
test("known oversized generated images are refused before reading the response body", async () => {
  let readBody = false;
  const client = new ComfyClient("http://localhost:8189", "oversized-output", async () => {
    const response = new Response(null, {
      headers: { "content-length": String(512 * 1024 * 1024 + 1) },
    });
    response.arrayBuffer = async () => {
      readBody = true;
      return new ArrayBuffer(0);
    };
    return response;
  });
  await assert.rejects(client.download({
    filename: "result.png",
    subfolder: "",
    type: "output",
    nodeId: "7",
  }), { code: "OUTPUT_SIZE", message: /ComfyUI 成图超过 512 MiB/ });
  assert.equal(readBody, false);
});
test("UXP manifest denial is actionable and distinct from a network failure", async () => {
  const cause = {
    name: "f",
    message:
      "Permission denied to the url http://127.0.0.1:8189/system_stats. Manifest entry not found.",
  };
  for (const [original, expected] of [
    [cause, "COMFY_PERMISSION"],
    [new TypeError("Network request failed"), "COMFY_NETWORK"],
  ] as const) {
    const client = new ComfyClient(
      "http://127.0.0.1:8189",
      "uxp-test",
      async () => {
        throw original;
      },
    );
    await assert.rejects(client.health(), (error: any) => {
      assert.equal(error.code, expected);
      assert.equal(error.cause, original);
      assert.equal(error.retryable, expected !== "COMFY_PERMISSION");
      if (expected === "COMFY_PERMISSION")
        assert.match(error.message, /Comfdex.*授权未生效/);
      assert.ok(!error.message.includes(original.message));
      return true;
    });
  }
});

test("rejects UI JSON, oversized imports, prototype keys, credentials and dangling links", () => {
  assert.throws(() => parseWorkflow('{"nodes":[],"links":[]}'), /API/);
  assert.throws(() => parseWorkflow(" ".repeat(2 * 1024 * 1024 + 1)), /2 MB/);
  assert.throws(
    () => parseWorkflow('{"__proto__":{"class_type":"x","inputs":{}}}'),
    /字段/,
  );
  assert.throws(
    () =>
      parseWorkflow(
        '{"1":{"class_type":"x","inputs":{"api_key":"test-only-placeholder"}}}',
      ),
    /凭据/,
  );
  const missing = parseWorkflow(JSON.stringify({ "2": workflow["2"] }));
  assert.equal(validateWorkflow(missing, catalog).valid, false);
});
test("dependency validation checks missing nodes, required fields, enum models and outputs", () => {
  assert.equal(validateWorkflow(workflow, catalog).valid, true);
  assert.ok(validateWorkflow(workflow).warnings.length);
  assert.deepEqual(
    validateWorkflow(workflow, { SaveImage: catalog.SaveImage }).missingNodes,
    ["LoadImage"],
  );
  const modelFlow = {
    "1": { class_type: "Loader", inputs: { ckpt_name: "missing.safetensors" } },
  };
  assert.equal(
    validateWorkflow(modelFlow, {
      Loader: {
        input: {
          required: { ckpt_name: [["installed.safetensors"]], other: ["INT"] },
        },
      },
    }).valid,
    false,
  );
});
test("parameter mapping preserves links/source and rejects nonexistent, duplicate or invalid fields", () => {
  const bindings = inferBindings(workflow);
  assert.equal(bindings.length, 1);
  const changed = applyBindings(workflow, [
    { ...bindings[0], value: "next.png" },
  ]);
  assert.equal(changed["1"].inputs.image, "next.png");
  assert.equal(workflow["1"].inputs.image, "input.png");
  assert.deepEqual(changed["2"].inputs.images, ["1", 0]);
  assert.throws(() =>
    applyBindings(workflow, [{ ...bindings[0], field: "invalid" }]),
  );
  assert.throws(() => applyBindings(workflow, [bindings[0], bindings[0]]));
  assert.throws(
    () =>
      applyBindings(workflow, [{ ...bindings[0], source: "photoshop-layer" }]),
    /待接入|尚未接入/,
  );
});
test("local configuration keeps migration data and rejects unpermitted URLs without touching SDPPP", () => {
  assert.equal(
    normalizeComfyUrl("http://localhost:8189/"),
    "http://localhost:8189",
  );
  for (const port of [8188, 8189, 8198, 1024, 65535]) {
    assert.equal(
      normalizeComfyUrl(`http://127.0.0.1:${port}/`),
      `http://localhost:${port}`,
    );
  }
  for (const url of [
    "http://example.com:8188",
    "http://127.0.0.1:1023",
    "http://localhost:65536",
    "http://localhost",
    "http://u:p@localhost:8188",
    "http://localhost:8188/?key=private",
    "http://localhost.example.com:8189",
    "http://127.0.0.1:8189/path",
  ])
    assert.throws(() => normalizeComfyUrl(url));
  assert.throws(() => restoreState({ schemaVersion: 2 }));
  const restored = restoreState({
    schemaVersion: 1,
    config: defaultState().config,
    favorites: [],
    presets: [],
  });
  assert.deepEqual(restored.apiServices.map((service) => service.id), ["deepseek-default", "grsai-default"]);
  assert.equal(
    restoreState({ ...restored, apiServices: [] }).apiServices.length,
    0,
  );
  assert.equal(restored.config.theme, "ps-blue");
  assert.equal(
    restoreState({
      schemaVersion: 1,
      config: { ...defaultState().config, comfyUrl: "http://127.0.0.1:8189" },
    }).config.comfyUrl,
    "http://localhost:8189",
  );
});

test("numeric loopback input works when the UXP transport only permits localhost for HTTP and WebSocket", async () => {
  const calls: string[] = [];
  const client = new ComfyClient(
    "http://127.0.0.1:8189",
    "uxp-loopback",
    async (url) => {
      calls.push(url);
      if (new URL(url).hostname !== "localhost")
        throw {
          name: "f",
          message: `Permission denied to the url ${url}. Manifest entry not found.`,
        };
      if (url.endsWith("/system_stats"))
        return Response.json({ system: {}, devices: [] });
      if (url.endsWith("/object_info")) return Response.json(catalog);
      if (url.endsWith("/prompt"))
        return Response.json({ prompt_id: "own-task" });
      throw Error("Unexpected endpoint");
    },
    (url) => {
      assert.equal(url, "ws://localhost:8189/ws?clientId=uxp-loopback");
      return { close() {} } as WebSocket;
    },
  );
  assert.deepEqual(await client.health(), { ok: true });
  const nodes = await client.getNodes();
  assert.deepEqual(nodes, catalog);
  await client.submit(workflow, nodes);
  client.subscribe("own-task", () => {})();
  assert.equal(calls.length, 3);
});
test("client owns only its submissions; completed history verifies outputs and filters other jobs", async () => {
  const calls: string[] = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url.endsWith("/prompt")) {
      const request = JSON.parse(init!.body as string);
      assert.equal(request.client_id, "comfdex-test");
      return Response.json({ prompt_id: "owned", node_errors: {} });
    }
    return Response.json({
      owned: {
        status: { completed: true, status_str: "success" },
        outputs: {
          "2": {
            images: [
              { filename: "result.png", subfolder: "", type: "output" },
              { filename: "../invalid.png", subfolder: "", type: "output" },
            ],
          },
        },
      },
      foreign: { outputs: {} },
    });
  };
  const client = new ComfyClient(
    "http://localhost:8188",
    "comfdex-test",
    fakeFetch,
  );
  await assert.rejects(client.getOutputs("foreign"), /本客户端/);
  await client.submit(workflow, catalog);
  assert.equal((await client.getOutputs("owned")).length, 1);
  assert.ok(calls.every((url) => !/interrupt|queue/.test(url)));
});
test("websocket ignores foreign IDs, malformed data, unowned jobs; unsubscribe closes only own socket", async () => {
  const socket: any = {
    close() {
      this.closed = true;
    },
  };
  const client = new ComfyClient(
    "http://localhost:8188",
    "unique",
    async () => Response.json({ prompt_id: "owned" }),
    (url) => {
      assert.ok(url.includes("clientId=unique"));
      return socket;
    },
  );
  await client.submit(workflow, catalog);
  const events: unknown[] = [];
  assert.throws(() => client.subscribe("foreign", () => {}));
  const unsubscribe = client.subscribe("owned", (event) => events.push(event));
  socket.onmessage({
    data: JSON.stringify({
      type: "progress",
      data: { prompt_id: "foreign", value: 99 },
    }),
  });
  socket.onmessage({ data: "bad json" });
  socket.onmessage({
    data: JSON.stringify({
      type: "progress",
      data: { prompt_id: "owned", value: 1, max: 3 },
    }),
  });
  assert.equal(events.length, 1);
  unsubscribe();
  assert.equal(socket.closed, true);
});
test("unfinished/cached or failed histories cannot masquerade as completed images", async () => {
  let history: any = {
    status: { completed: false, status_str: "success" },
    outputs: {
      "2": { images: [{ filename: "x.png", subfolder: "", type: "output" }] },
    },
  };
  const client = new ComfyClient("http://localhost:8188", "one", async (url) =>
    Response.json(
      url.endsWith("/prompt") ? { prompt_id: "one" } : { one: history },
    ),
  );
  await client.submit(workflow, catalog);
  assert.deepEqual(await client.getOutputs("one"), []);
  history = { status: { completed: true, status_str: "error" } };
  await assert.rejects(client.getOutputs("one"), /执行失败/);
  history.status.messages = [["execution_interrupted", {}]];
  await assert.rejects(client.getOutputs("one"), /在 ComfyUI 中被打断/);
  history.status.messages = [
    [
      "execution_error",
      {
        exception_message:
          "Comfdex 选区过小，请扩大选区。 Bearer private-value",
      },
    ],
  ];
  await assert.rejects(client.getOutputs("one"), (error: any) => {
    assert.match(error.message, /选区过小/);
    assert.ok(!error.message.includes("private-value"));
    return true;
  });
  history = { status: { completed: true, status_str: "success" }, outputs: {} };
  await assert.rejects(client.getOutputs("one"), /图片输出/);
});
test("write target includes session, document identity, geometry and source layer existence", () => {
  const doc: DocumentRef = {
    id: 7,
    sessionId: "session1",
    name: "a.psd",
    width: 50,
    height: 80,
    layerIds: [2],
  };
  assert.equal(canWriteToDocument(doc, { ...doc }), true);
  for (const changed of [
    { ...doc, id: 8 },
    { ...doc, sessionId: "new" },
    { ...doc, width: 100 },
    { ...doc, layerIds: [] },
    null,
  ])
    assert.equal(canWriteToDocument(doc, changed), false);
  assert.equal(canWriteToDocument(undefined, doc), false);
  const task = { status: "running", providerTaskId: "owned" } as ComfdexTask;
  assert.equal(stopWaiting(task).status, "cancelled");
});
const service = {
  id: "test-service",
  name: "Test",
  baseUrl: "https://api.example.invalid/v1",
  protocol: "openai-compatible" as const,
  models: [
    {
      id: "test-model",
      label: "Test model",
      capabilities: ["chat", "image-generate"] as ("chat" | "image-generate")[],
    },
  ],
};
test("unified model directory routes by explicit capabilities; endpoint identity pins credentials", () => {
  const registry = new ApiCenter([service]);
  assert.equal(registry.modelsFor("chat").length, 1);
  assert.equal(registry.modelsFor("image-generate").length, 1);
  assert.equal(registry.modelsFor("vision").length, 0);
  assert.notEqual(
    credentialStorageKey("test-service", service.baseUrl),
    credentialStorageKey("test-service", "https://other.example.invalid/v1"),
  );
  assert.throws(() =>
    normalizeApiUrl("https://user:secret@example.invalid/v1"),
  );
  assert.throws(() => normalizeApiUrl("https://example.invalid/v1?key=secret"));
  assert.throws(() => normalizeApiUrl("http://example.invalid/v1"));
  assert.equal(
    "apiKey" in validateApiService({ ...service, apiKey: "fake-placeholder" }),
    false,
  );
});
test("model discovery enforces domain before auth, refuses redirects and never guesses model capabilities", async () => {
  let calls = 0;
  const fake = async (url: any, init: any) => {
    calls++;
    assert.equal(url, `${service.baseUrl}/models`);
    assert.equal(init.headers.Authorization, "Bearer test-placeholder");
    assert.equal(init.redirect, "error");
    return Response.json({ data: [{ id: "image-model" }] });
  };
  await assert.rejects(
    new ApiDiscoveryAdapter(service, "test-placeholder", [], fake).listModels(),
    /保存服务配置/,
  );
  assert.equal(calls, 0);
  const models = await new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    fake,
  ).listModels();
  assert.equal(calls, 1);
  assert.deepEqual(models[0].capabilities, []);
  await assert.rejects(
    new ApiDiscoveryAdapter(
      service,
      "test-placeholder",
      ["https://api.example.invalid"],
      fake,
    ).execute({
      kind: "image-generate",
      modelId: "image-model",
      prompt: "x",
      uploadConsent: true,
    }),
    /尚未接入/,
  );
  assert.equal(calls, 1);
});
test("provider errors are sanitized and do not expose raw credential-bearing responses", async () => {
  const adapter = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    async () =>
      new Response("server body with sensitive text", { status: 401 }),
  );
  await assert.rejects(adapter.listModels(), (error) => {
    assert.ok(!String(error).includes("test-placeholder"));
    assert.ok(!String(error).includes("sensitive"));
    return true;
  });
});
test("LLM adapters execute saved text models with the correct OpenAI and Google request shapes", async () => {
  const request = {
    kind: "chat" as const,
    modelId: "test-model",
    messages: [
      { role: "system" as const, text: "编辑提示词" },
      { role: "user" as const, text: "红色布料" },
    ],
    uploadConsent: false,
  };
  const adapter = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    async (url, init) => {
      assert.equal(url, `${service.baseUrl}/chat/completions`);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.stream, false);
      assert.deepEqual(body.messages, [
        { role: "system", content: "编辑提示词" },
        { role: "user", content: "红色布料" },
      ]);
      return Response.json({
        choices: [{ message: { content: "柔和光线下的红色布料" } }],
      });
    },
  );
  assert.deepEqual(await adapter.execute(request), {
    kind: "text",
    text: "柔和光线下的红色布料",
  });
  const google = new ApiDiscoveryAdapter(
    { ...service, protocol: "google-genai" },
    "test-placeholder",
    ["https://api.example.invalid"],
    async (url, init) => {
      assert.equal(url, `${service.baseUrl}/models/test-model:generateContent`);
      assert.equal(
        (init?.headers as Record<string, string>)["x-goog-api-key"],
        "test-placeholder",
      );
      const body = JSON.parse(String(init?.body));
      assert.equal(body.systemInstruction.parts[0].text, "编辑提示词");
      assert.deepEqual(body.contents, [
        { role: "user", parts: [{ text: "红色布料" }] },
      ]);
      return Response.json({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "private reasoning" },
                { text: "result" },
              ],
            },
          },
        ],
      });
    },
  );
  assert.deepEqual(await google.execute(request), {
    kind: "text",
    text: "result",
  });
  await assert.rejects(
    adapter.execute({ ...request, modelId: "unknown" }),
    /保存模型/,
  );
  await assert.rejects(
    adapter.execute({ ...request, messages: [] }),
    /有效文本/,
  );
  await assert.rejects(
    adapter.execute({ ...request, images: [new Uint8Array(1)] }),
    /仅支持文本/,
  );
  const blocked = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    [],
    async () => {
      throw Error("unexpected request");
    },
  );
  await assert.rejects(blocked.execute(request), /保存服务配置/);
});

test("Qwen-compatible SSE emits replies before completion and preserves UTF-8 split across chunks", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value;
    },
  });
  const encoder = new TextEncoder();
  const adapter = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    async (_, init) => {
      assert.equal(JSON.parse(String(init?.body)).stream, true);
      assert.equal(init?.redirect, "error");
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    },
  );
  const updates: unknown[] = [];
  let received!: () => void;
  const first = new Promise<void>((resolve) => {
    received = resolve;
  });
  let completed = false;
  const result = adapter
    .execute(
      {
        kind: "chat",
        modelId: "test-model",
        messages: [{ role: "user", text: "测试" }],
        uploadConsent: false,
      },
      (update) => {
        updates.push(update);
        if (update.phase === "answer") received();
      },
    )
    .then((value) => {
      completed = true;
      return value;
    });
  controller.enqueue(
    encoder.encode(
      'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\r\n\r\n',
    ),
  );
  const chunk = encoder.encode(
    'data: {"choices":[{"delta":{"content":"中文"}}]}\r\n\r\n',
  );
  const split = chunk.indexOf(0xe4) + 2;
  controller.enqueue(chunk.slice(0, split));
  controller.enqueue(chunk.slice(split));
  await first;
  assert.equal(completed, false);
  assert.deepEqual(updates, [
    { phase: "thinking" },
    { phase: "answer", delta: "中文" },
  ]);
  controller.enqueue(
    encoder.encode(
      'data: {"choices":[{"delta":{"content":"流式。"}}]}\n\ndata: [DONE]\n\n',
    ),
  );
  assert.deepEqual(await result, { kind: "text", text: "中文流式。" });
});

test("streaming chat tolerates a slow first chunk and terminates a stalled response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value;
    },
  });
  const adapter = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    async (_, init) => {
      init?.signal?.addEventListener("abort", () =>
        controller.error(new Error("aborted")),
      );
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  );
  let firstUpdate!: () => void;
  const reached = new Promise<void>((resolve) => {
    firstUpdate = resolve;
  });
  const attempt = adapter.execute(
    {
      kind: "chat",
      modelId: "test-model",
      messages: [{ role: "user", text: "test" }],
      uploadConsent: false,
    },
    firstUpdate,
  );
  const rejected = assert.rejects(attempt, /连续 90 秒/);
  t.mock.timers.tick(120000);
  controller.enqueue(
    new TextEncoder().encode(
      'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
    ),
  );
  await reached;
  t.mock.timers.tick(90000);
  await rejected;
});

test("Google SSE streams visible parts and leaves thought text out of the answer", async () => {
  const adapter = new ApiDiscoveryAdapter(
    { ...service, protocol: "google-genai" },
    "test-placeholder",
    ["https://api.example.invalid"],
    async (url) => {
      assert.equal(
        url,
        `${service.baseUrl}/models/test-model:streamGenerateContent?alt=sse`,
      );
      return new Response(
        [
          'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"private"}]}}]}',
          'data: {"candidates":[{"content":{"parts":[{"text":"完成"}]},"finishReason":"STOP"}]}',
        ].join("\n\n") + "\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  );
  const updates: unknown[] = [];
  const answer = await adapter.execute(
    {
      kind: "chat",
      modelId: "test-model",
      messages: [{ role: "user", text: "test" }],
      uploadConsent: false,
    },
    (update) => updates.push(update),
  );
  assert.deepEqual(answer, { kind: "text", text: "完成" });
  assert.deepEqual(updates, [
    { phase: "thinking" },
    { phase: "answer", delta: "完成" },
  ]);
});

test("official Qwen4 defaults to high, accepts per-request choices and reads UXP-style chunks", async () => {
  const serviceUrl =
    "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1";
  const encoder = new TextEncoder();
  const updates: unknown[] = [];
  const parameters: object[] = [];
  const adapter = new ApiDiscoveryAdapter(
    {
      ...service,
      baseUrl: serviceUrl,
      models: [{ id: "qwen4-max", label: "Qwen4", capabilities: ["chat"] }],
    },
    "test-placeholder",
    [new URL(serviceUrl).origin],
    async (_, init) => {
      const body = JSON.parse(String(init?.body));
      parameters.push({
        effort: body.reasoning_effort,
        enableThinking: body.enable_thinking,
      });
      assert.equal(body.stream, true);
      const chunks: unknown[] = [
        encoder.encode('data: {"choices":[{"delta":{"content":"第一段"}}]}\n')
          .buffer,
        'data: {"choices":[{"delta":{"content":"第二段"}}]}\n',
        "data: [DONE]",
      ];
      return {
        ok: true,
        headers: new Headers({ "Content-Type": "text/event-stream" }),
        body: {
          getReader: () => ({
            async read() {
              return chunks.length
                ? { value: chunks.shift(), done: false }
                : { done: true };
            },
            async cancel() {},
            releaseLock() {},
          }),
        },
      } as unknown as Response;
    },
  );
  const result = await adapter.execute(
    {
      kind: "chat",
      modelId: "qwen4-max",
      messages: [{ role: "user", text: "hello" }],
      uploadConsent: false,
    },
    (update) => updates.push(update),
  );
  assert.deepEqual(result, { kind: "text", text: "第一段第二段" });
  assert.deepEqual(updates, [
    { phase: "answer", delta: "第一段" },
    { phase: "answer", delta: "第二段" },
  ]);
  for (const thinkingLevel of ["off", "low", "xhigh"] as const) {
    await adapter.execute(
      {
        kind: "chat",
        modelId: "qwen4-max",
        thinkingLevel,
        messages: [{ role: "user", text: "hello" }],
        uploadConsent: false,
      },
      () => {},
    );
  }
  assert.deepEqual(parameters, [
    { effort: "high", enableThinking: undefined },
    { effort: undefined, enableThinking: false },
    { effort: "low", enableThinking: undefined },
    { effort: "xhigh", enableThinking: undefined },
  ]);
});

test("models with no known reasoning parameter receive per-message guidance without extra API fields", async () => {
  const adapter = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.enable_thinking, undefined);
      assert.match(
        body.messages[0].content,
        /^保留主体。\n\n本次做简短的必要检查/,
      );
      assert.equal(body.messages[1].content, "改背景");
      return Response.json({ choices: [{ message: { content: "OK" } }] });
    },
  );
  assert.deepEqual(
    await adapter.execute({
      kind: "chat",
      modelId: "test-model",
      thinkingLevel: "low",
      messages: [
        { role: "system", text: "保留主体。" },
        { role: "user", text: "改背景" },
      ],
      uploadConsent: false,
    }),
    { kind: "text", text: "OK" },
  );
});

test("an empty host reader can recover the same response body without resubmitting", async () => {
  let calls = 0;
  const adapter = new ApiDiscoveryAdapter(
    service,
    "test-placeholder",
    ["https://api.example.invalid"],
    async () => {
      calls++;
      return {
        ok: true,
        headers: new Headers({ "Content-Type": "text/event-stream" }),
        body: {
          getReader: () => ({
            async read() {
              return { done: true };
            },
            releaseLock() {},
          }),
        },
        async text() {
          return 'data: {"choices":[{"message":{"content":"完整回复"}}]}\n';
        },
      } as unknown as Response;
    },
  );
  const result = await adapter.execute(
    {
      kind: "chat",
      modelId: "test-model",
      messages: [{ role: "user", text: "hello" }],
      uploadConsent: false,
    },
    () => {},
  );
  assert.deepEqual(result, { kind: "text", text: "完整回复" });
  assert.equal(calls, 1);
});
test("manifest supports configurable API domains while keeping the webview local and string-code permission disabled", () => {
  const manifest = JSON.parse(
    readFileSync(path.resolve("../Comfdex/manifest.json"), "utf8"),
  );
  assert.notEqual(manifest.id, "sd-ppp2");
  assert.equal(manifest.entrypoints.length, 1);
  assert.equal(manifest.entrypoints[0].id, "comfdex-panel");
  assert.equal(manifest.requiredPermissions.network.domains, "all");
  assert.deepEqual(manifest.requiredPermissions.webview.domains, []);
  assert.equal(
    manifest.requiredPermissions.allowCodeGenerationFromStrings,
    undefined,
  );
});

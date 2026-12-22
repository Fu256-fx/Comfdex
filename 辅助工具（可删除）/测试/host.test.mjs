import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { strToU8, zipSync } from "fflate";
const code = await readFile(
  new URL("../../Comfdex/host.js", import.meta.url),
  "utf8",
);
test("host bridge isolates configuration, keeps credentials out of JSON/responses, pins endpoints and blocks unknown calls", async () => {
  const files = new Map(),
    secrets = new Map(),
    responses = [];
  const listeners = new Map();
  const windowListeners = new Map();
  let setup,
    networkCalls = 0;
  let notifyStoppingRequestStarted;
  let reconnectCalls = 0;
  const skillZip = zipSync({
    "custom/SKILL.md": strToU8("---\nname: Custom skill\n---\nPreserve the subject."),
    "custom/notes.txt": strToU8("Ignore this supporting file."),
  });
  const file = (name) => ({
    name,
    async read() {
      return files.get(name);
    },
    async write(value) {
      files.set(name, value);
    },
  });
  const folder = {
    async getEntries() {
      return [...files.keys()].map(file);
    },
    async createFile(name) {
      return file(name);
    },
  };
  const view = {
    addEventListener(name, fn) {
      listeners.set(name, fn);
    },
    removeEventListener() {},
    setAttribute() {},
    postMessage(value) {
      responses.push(value);
    },
  };
  const secureStorage = {
    async setItem(key, value) {
      secrets.set(key, value);
    },
    async getItem(key) {
      if (!secrets.has(key)) throw Error("missing");
      return new TextEncoder().encode(secrets.get(key));
    },
    async removeItem(key) {
      secrets.delete(key);
    },
  };
  const uxp = {
    entrypoints: {
      setup(value) {
        setup = value;
      },
    },
    storage: {
      localFileSystem: {
        async getDataFolder() {
          return folder;
        },
        async getFileForOpening(options) {
          assert.deepEqual(Array.from(options.types), ["md", "txt", "json", "zip"]);
          return [{
            name: "custom.zip",
            getMetadata: async () => ({ size: skillZip.byteLength }),
            read: async ({ format }) => {
              assert.equal(format, "binary");
              return skillZip.buffer;
            },
          }];
        },
        async getFolder() {
          const markdown = "---\nname: Folder skill\n---\nKeep the background unchanged.";
          return {
            getEntries: async () => [{
              isFolder: true,
              getEntries: async () => [
                { name: "support.txt", isFile: true },
                {
                  name: "SKILL.md", isFile: true,
                  getMetadata: async () => ({ size: Buffer.byteLength(markdown) }),
                  read: async () => markdown,
                },
              ],
            }],
          };
        },
      },
      formats: { binary: "binary" },
      secureStorage,
    },
    shell: {
      async openExternal() {
        return "";
      },
    },
  };
  vm.runInNewContext(code, {
    require(name) {
      if (name === "uxp") return uxp;
      if (name === "photoshop")
        return {
          app: { version: "27.0", documents: [], activeDocument: null },
          core: { executeAsModal: async (run) => run() },
        };
      throw Error("unexpected module");
    },
    document: {
      getElementById() {
        return view;
      },
    },
    window: {
      addEventListener(name, fn) {
        windowListeners.set(name, fn);
      },
      removeEventListener(name) {
        windowListeners.delete(name);
      },
    },
    URL,
    Uint8Array,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      networkCalls++;
      if (url === "https://api.deepseek.com/v1/models") {
        assert.equal(init.headers.Authorization, "Bearer fake-test-credential");
        return Response.json({ data: [{ id: "deepseek-chat" }] });
      }
      if (String(url).endsWith("/object_info"))
        return Response.json({ LoadImage: {} });
      if (
        [
          "https://api.minimax.io/v1/models",
          "https://api.example.invalid/v1/models",
          "https://other.example.invalid/v1/models",
        ].includes(url)
      ) {
        assert.equal(init.headers.Authorization, "Bearer fake-test-credential");
        assert.equal(init.redirect, "error");
        return Response.json({ data: [{ id: "test-chat" }] });
      }
      if (url === "https://api.minimax.io/v1/chat/completions") {
        assert.equal(init.headers.Authorization, "Bearer fake-test-credential");
        const body = JSON.parse(init.body);
        assert.equal(body.model, "test-chat");
        if (body.messages[0].content === "reconnect" && ++reconnectCalls === 1)
          return new Response("unavailable",{status:503});
        if (body.messages[0].content === "stop-sandbox") {
          notifyStoppingRequestStarted();
          return new Promise(() => {});
        }
        if (body.stream)
          return new Response('data: {"choices":[{"delta":{"content":"通过"}}]}\n\ndata: [DONE]\n\n',
            { headers: { "Content-Type": "text/event-stream" } });
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      }
      throw Error("unexpected network");
    },
    module: { exports: {} },
    exports: {},
  });
  setup.panels["comfdex-panel"].create();
  assert.equal(listeners.has("message"), false);
  assert.equal(windowListeners.has("message"), true);
  let sequence = 0;
  async function send(op, payload) {
    const id = `cd-${++sequence}-1`;
    await windowListeners.get("message")({
      source: view,
      data: { channel: "comfdex:v1", direction: "request", id, op, payload },
    });
    return responses.find((value) => value.id === id && value.direction === "response");
  }
  const info = await send("hello");
  assert.equal((await send("bridge.ping")).result.ok, true);
  assert.equal(info.result.document, null);
  assert.equal(info.result.version, "27.0");
  assert.equal(networkCalls, 0);
  const service = {
    id: "test-id",
    name: "Test",
    baseUrl: "https://api.example.invalid/v1",
    protocol: "openai-compatible",
    models: [],
  };
  const state = {
    schemaVersion: 1,
    config: { comfyUrl: "http://localhost:8188", localOnly: false },
    presets: [],
    favorites: [],
    apiServices: [service],
  };
  assert.equal(
    (await send("api.models", { id: service.id, baseUrl: service.baseUrl }))
      .error.code,
    "LOCAL_ONLY",
  );
  assert.equal(networkCalls, 0);
  assert.equal((await send("state.save", state)).ok, true);
  const overlappingWrites = await Promise.all([
    send("state.patch", { config: { naturalColor: false } }),
    send("api.configure", { service }),
    send("state.patch", { config: { theme: "claude" } }),
  ]);
  assert.ok(overlappingWrites.every((result) => result.ok));
  const merged = (await send("state.load")).result;
  assert.equal(merged.config.naturalColor, false);
  assert.equal(merged.config.theme, "claude");
  assert.equal(merged.apiServices[0].id, service.id);
  const skillImport = await send("skill.pick");
  assert.equal(skillImport.ok, true, JSON.stringify(skillImport.error));
  assert.equal(skillImport.result.length, 1);
  assert.equal(skillImport.result[0].name, "Custom skill");
  assert.equal(skillImport.result[0].content, "Preserve the subject.");
  const folderImport = await send("skill.pick", { folder: true });
  assert.equal(folderImport.ok, true, JSON.stringify(folderImport.error));
  assert.equal(folderImport.result.length, 1);
  assert.equal(folderImport.result[0].name, "Folder skill");
  assert.equal(
    (
      await send("api.models", {
        id: "unsaved-service",
        baseUrl: service.baseUrl,
      })
    ).error.code,
    "API_CONFIG",
  );
  assert.equal(networkCalls, 0);
  assert.equal(
    (await send("api.key.set", { id: service.id, key: "fake-test-credential" }))
      .ok,
    true,
  );
  assert.equal(secrets.size, 1);
  assert.ok(
    [...files.values()].every(
      (value) => !value.includes("fake-test-credential"),
    ),
  );
  assert.ok(
    responses.every(
      (response) => !JSON.stringify(response).includes("fake-test-credential"),
    ),
  );
  assert.equal(
    (await send("api.key.status", { id: service.id })).result.configured,
    true,
  );
  const discovered = await send("api.models", {
    id: service.id,
    baseUrl: "https://untrusted.invalid",
  });
  assert.equal(discovered.ok, true);
  assert.equal(discovered.result.models[0].id, "test-chat");
  assert.equal(networkCalls, 1);
  await send("state.save", {
    ...state,
    config: { ...state.config, localOnly: true },
  });
  assert.equal(
    (await send("api.models", { id: service.id })).error.code,
    "LOCAL_ONLY",
  );
  assert.equal(networkCalls, 1);
  await send("state.save", {
    ...state,
    apiServices: [{ ...service, baseUrl: "https://other.example.invalid/v1" }],
  });
  assert.equal(secrets.size, 0);
  assert.equal(
    (await send("api.key.status", { id: service.id })).result.configured,
    false,
  );
  assert.equal(
    (await send("api.models", { id: service.id })).error.code,
    "API_CREDENTIAL",
  );
  assert.equal(networkCalls, 1);
  await send("api.key.set", { id: service.id, key: "fake-test-credential" });
  assert.equal((await send("api.models", { id: service.id })).ok, true);
  assert.equal(networkCalls, 2);
  const insecure = await send("state.save", {
    ...state,
    apiServices: [{ ...service, baseUrl: "http://example.invalid/v1" }],
  });
  assert.equal(insecure.error.code, "API_URL");
  assert.equal(
    (await send("state.load")).result.apiServices[0].baseUrl,
    "https://other.example.invalid/v1",
  );
  await send("state.save", { ...state, apiServices: [] });
  assert.equal(secrets.size, 0);
  assert.equal(
    (await send("api.models", { id: service.id })).error.code,
    "API_CONFIG",
  );
  assert.equal(networkCalls, 2);
  assert.equal(await send("eval", { code: "anything" }), undefined);
  const mini = {
    ...service,
    baseUrl: "https://api.minimax.io/v1",
    models: [{ id: "test-chat", label: "Test", capabilities: ["chat"] }],
  };
  const workflow = {
    1: {
      class_type: "LoadImage",
      inputs: { image: "old.png" },
      _meta: { title: "#输入" },
    },
    2: {
      class_type: "SaveImage",
      inputs: { images: ["1", 0], filename_prefix: "test" },
    },
  };
  const imported = { name: "自选.json", text: JSON.stringify(workflow) };
  assert.equal(
    (
      await send("state.save", {
        ...state,
        apiServices: [mini],
        basicWorkflows: { upscale: imported },
      })
    ).ok,
    true,
  );
  assert.equal(
    (await send("state.load")).result.basicWorkflows.upscale.name,
    "自选.json",
  );
  await send("api.key.set", { id: mini.id, key: "fake-test-credential" });
  assert.equal(
    (await send("api.models", { id: mini.id })).result.models[0].id,
    "test-chat",
  );
  const reply = await send("api.chat", {
    id: mini.id,
    modelId: "test-chat",
    baseUrl: "https://untrusted.invalid",
    messages: [{ role: "user", text: "ping" }],
  });
  assert.equal(reply.result.text, "OK");
  const streamed = await send("api.chat", {
    id: mini.id, modelId: "test-chat", stream: true, messages: [{ role: "user", text: "ping" }],
  });
  assert.equal(streamed.result.text, "通过");
  const update = responses.find((value) => value.id === streamed.id && value.direction === "progress");
  assert.equal(update.progress.phase, "answer");
  assert.equal(update.progress.delta, "通过");
  assert.ok(responses.indexOf(update) < responses.indexOf(streamed));
  const recovered = await send("api.chat", {
    id: mini.id, modelId: "test-chat", stream: true, autoReconnect: true,
    messages: [{role:"user",text:"reconnect"}],
  });
  assert.equal(recovered.result.text,"通过");
  assert.equal(reconnectCalls,2);
  const phases = responses.filter(r => r.id === recovered.id && r.direction === "progress").map(r=>r.progress.phase);
  assert.deepEqual(phases,["reconnect","answer"]);
  const startedStoppingRequest = new Promise((resolve) => { notifyStoppingRequestStarted = resolve; });
  const stoppedReply = send("api.chat", {
    id: mini.id, modelId: "test-chat", stream: true, messages: [{ role: "user", text: "stop-sandbox" }],
  });
  const stoppingId = "cd-" + sequence + "-1";
  await startedStoppingRequest;
  await windowListeners.get("message")({
    source: view,
    data: { channel: "comfdex:v1", direction: "cancel", id: stoppingId },
  });
  assert.equal((await stoppedReply).error.code, "CHAT_STOPPED");
  const started = await send("job.start", {
    requestId: "no-browser-globals",
    url: "http://localhost:8189",
    path: imported.name,
    workflowText: imported.text,
    toolId: "upscale",
    profileId: "",
    fullReference: false,
    values: [],
  });
  assert.equal(started.ok, true);
  for (
    let i = 0;
    i < 20 && (await send("job.get")).result.status !== "failed";
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 5));
  const failed = (await send("job.get")).result;
  assert.equal(failed.status, "failed");
  assert.match(failed.message, /请先打开 Photoshop 文档/);
  assert.ok(!failed.message.includes("TextEncoder"));
  const callsBeforeBlockedChat = networkCalls;
  await send("state.save", {
    ...state,
    config: { ...state.config, localOnly: true },
    apiServices: [mini],
  });
  assert.equal(
    (
      await send("api.chat", {
        id: mini.id,
        modelId: "test-chat",
        messages: [{ role: "user", text: "ping" }],
      })
    ).error.code,
    "LOCAL_ONLY",
  );
  assert.equal(networkCalls, callsBeforeBlockedChat);
  const oldDeepSeek = {
    ...service, id: "deepseek-default", name: "DeepSeek", baseUrl: "https://api.deepseek.com",
  };
  const oldDeepSeekKey = `comfdex.api.v1.${oldDeepSeek.id}.${encodeURIComponent(oldDeepSeek.baseUrl)}`;
  const newDeepSeekUrl = oldDeepSeek.baseUrl + "/v1";
  const newDeepSeekKey = `comfdex.api.v1.${oldDeepSeek.id}.${encodeURIComponent(newDeepSeekUrl)}`;
  files.set("comfdex-state-v1.json", JSON.stringify({ ...state, apiServices: [oldDeepSeek] }));
  secrets.set(oldDeepSeekKey, "fake-test-credential");
  assert.equal((await send("state.load")).result.apiServices[0].baseUrl, newDeepSeekUrl);
  assert.equal((await send("api.key.status", { id: oldDeepSeek.id })).result.configured, true);
  assert.equal((await send("api.configure", { service: oldDeepSeek })).result.hasKey, true);
  assert.equal((await send("api.models", { id: oldDeepSeek.id })).result.models[0].id, "deepseek-chat");
  assert.equal((await send("api.key.set", { id: oldDeepSeek.id, key: "fake-test-credential" })).ok, true);
  assert.equal(secrets.has(newDeepSeekKey), true);
  assert.equal((await send("api.key.remove", { id: oldDeepSeek.id })).ok, true);
  assert.equal(secrets.has(oldDeepSeekKey), false);
  assert.equal(secrets.has(newDeepSeekKey), false);
  assert.equal((await send("api.key.status", { id: oldDeepSeek.id })).result.configured, false);
  assert.ok(
    responses.every(
      (response) => !JSON.stringify(response).includes("fake-test-credential"),
    ),
  );
  files.set("comfdex-state-v1.json", '{"schemaVersion":2}');
  assert.equal((await send("state.load")).ok, false);
  assert.equal((await send("state.save", state)).error.code, "STORAGE_LOCKED");
  assert.equal(files.get("comfdex-state-v1.json"), '{"schemaVersion":2}');
  assert.ok([...files.keys()].every((name) => name.startsWith("comfdex-")));
});

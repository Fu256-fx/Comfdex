import { memoryFolder } from "./测试/memory-storage.ts";
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createPreviewServer } from "./preview.mjs";

const code = await readFile(
  new URL("../Comfdex/host.js", import.meta.url),
  "utf8",
);
const cloudFixture = await readFile(new URL("../Comfdex/icons/comfdex-23.png", import.meta.url));
const server = createPreviewServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const checks = [],
  requests = [],
  errors = [];
try {
  browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--disable-gpu"],
  });
  const page = await browser.newPage({
    viewport: { width: 680, height: 1000 },
  });
  page.on("pageerror", (error) => errors.push(error.message));
  const files = new Map(),
    secrets = new Map(),
    writes = [];
  const selectedCacheFolder = memoryFolder("SelectedCache");
  const persistentFolders = new Map();
  const openedImages = [];
  const imported = {
    1: {
      class_type: "LoadImage",
      inputs: { image: "old.png" },
      _meta: { title: "#输入图片" },
    },
    2: {
      class_type: "SaveImage",
      inputs: { images: ["1", 0], filename_prefix: "Comfdex/verification" },
    },
  };
  const pixelRequests = [],
    captureResponses = [];
  let selectionActive = true;
  const psDocument = {
    id: 77,
    title: "Comfdex 读取测试",
    width: 100,
    height: 80,
    layers: [{ id: 9 }],
    createLayer: async () => ({ id: 42 }),
    activeLayers: [
      { id: 9, boundsNoEffects: { left: 0, top: 0, right: 100, bottom: 80 } },
    ],
    get selection() {
      return {
        bounds: selectionActive
          ? { left: 10, top: 20, right: 60, bottom: 70 }
          : null,
      };
    },
  };
  function pixels(options, components) {
    pixelRequests.push({ ...options, components });
    const area = options.sourceBounds;
    const width = area.right - area.left,
      height = area.bottom - area.top;
    return {
      sourceBounds: area,
      imageData: {
        width,
        height,
        components,
        getData: async () =>
          new Uint8Array(width * height * components).fill(128),
        dispose() {},
      },
    };
  }
  const nativeListeners = new Map();
  let mode = "normal",
    setup;
  const folder = memoryFolder("PluginData", files);
  const view = {
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    postMessage(message) {
      if (message.result?.image && message.result?.bounds)
        captureResponses.push(message.result);
      void page
        .evaluate(
          (data) => window.dispatchEvent(new MessageEvent("message", { data })),
          message,
        )
        .catch(() => {});
    },
  };
  vm.runInNewContext(code, {
    require(name) {
      if (name === "photoshop")
        return {
          app: {
            version: "27.0",
            documents: [psDocument],
            activeDocument: psDocument,
            open: async (file) => openedImages.push(file.name),
          },
          core: {
            executeAsModal: async (run) =>
              run({
                hostControl: {
                  suspendHistory: async () => 1,
                  resumeHistory: async () => {},
                },
              }),
          },
          imaging: {
            getPixels: async (options) => pixels(options, 4),
            getSelection: async (options) => pixels(options, 1),
            getLayerMask: async (options) => pixels(options, 1),
            createImageDataFromBuffer: async (pixels, options) => ({
              ...options,
              pixels,
              dispose() {},
            }),
            putPixels: async (options) => writes.push(options),
          },
        };
      if (name === "uxp")
        return {
          entrypoints: {
            setup(value) {
              setup = value;
            },
          },
          storage: {
            formats: { binary: "binary" },
            localFileSystem: {
              async getDataFolder() {
                return folder;
              },
              async getFolder() { return selectedCacheFolder; },
              async createPersistentToken(entry) { persistentFolders.set("cache-token", entry); return "cache-token"; },
              async getEntryForPersistentToken(token) { return persistentFolders.get(token); },
              async getFileForOpening() {
                return {
                  name: "自选增强.json",
                  getMetadata: async () => ({ size: 500 }),
                  read: async () => JSON.stringify(imported),
                };
              },
            },
            secureStorage: {
              async getItem(key) {
                if (!secrets.has(key)) throw Error("missing");
                return secrets.get(key);
              },
              async setItem(key, value) {
                secrets.set(key, value);
              },
              async removeItem(key) {
                secrets.delete(key);
              },
            },
          },
          shell: {},
        };
      throw Error("unexpected dependency");
    },
    document: {
      getElementById() {
        return view;
      },
    },
    window: {
      addEventListener(name, fn) {
        nativeListeners.set(name, fn);
      },
      removeEventListener(name) {
        nativeListeners.delete(name);
      },
    },
    URL,
    Uint8Array,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      requests.push(url);
      if (url.endsWith("/comfdex/cache/clear")) return Response.json({ removed: 0 });
      if (url === "https://grsaiapi.com/v1/api/generate") {
        assert.equal(init.headers.Authorization, "Bearer fake-grs-ui-key");
        assert.equal(JSON.parse(init.body).replyType, "async");
        return Response.json({ id: "grs-ui-task", status: "running" });
      }
      if (url === "https://grsaiapi.com/v1/api/result?id=grs-ui-task")
        return Response.json({ id: "grs-ui-task", status: "succeeded", results: [{ url: "https://cdn.example.invalid/cloud.png" }] });
      if (url === "https://cdn.example.invalid/cloud.png") {
        assert.equal(init?.headers, undefined);
        return new Response(cloudFixture);
      }
      if (url === "https://custom-relay.example.invalid/v1/models") {
        assert.equal(init.headers.Authorization, "Bearer fake-ui-test-key");
        if (mode === "api-empty") return Response.json({ data: [] });
        if (mode === "api-error") return new Response("private response", { status: 401 });
        return Response.json({ data: [{ id: "test-llm" }] });
      }
      if (url === "https://custom-relay.example.invalid/v1/chat/completions") {
        assert.equal(init.headers.Authorization, "Bearer fake-ui-test-key");
        assert.equal(init.redirect, "error");
        return Response.json({
          choices: [{ message: { content: "测试生成的提示词" } }],
        });
      }
      if (mode === "new-workflow" && url.includes("/userdata?")) {
        const response = await fetch(url, init);
        return Response.json([
          ...(await response.json()),
          { path: "自动发现测试.json", size: 100, modified: Date.now() },
        ]);
      }
      if (
        (mode === "slow-health" && url.endsWith("/system_stats")) ||
        (mode === "slow-nodes" && url.endsWith("/object_info"))
      )
        return new Promise(() => {});
      if (mode === "cold-health" && url.endsWith("/system_stats"))
        await new Promise(resolve => setTimeout(resolve, 2300));
      if (mode === "cold-network" && url.endsWith("/system_stats")) {
        mode = "normal";
        throw new TypeError("Network request failed");
      }
      return fetch(url, init);
    },
    module: { exports: {} },
    exports: {},
  });
  setup.panels["comfdex-panel"].create();
  await page.exposeFunction("__comfdexNative", async (message) => {
    if (mode !== "silent-bridge")
      await nativeListeners.get("message")({ source: view, data: message });
  });
  await page.addInitScript(() => {
    window.uxpHost = {
      postMessage(message) {
        void window.__comfdexNative(message);
      },
    };
  });
  await page.goto(origin);
  await page
    .getByRole("button", { name: "切换至 PS 蓝 主题", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const address = page.getByRole("textbox", { name: "服务地址", exact: true });
  await address.fill("http://127.0.0.1:8189");
  const detect = page.getByRole("button", { name: "检测连接", exact: true });
  assert.equal(await detect.isEnabled(), true);
  const connectedAt = Date.now();
  await detect.click();
  await page.locator("dialog .connection-chip.ready").waitFor();
  const healthyMs = Date.now() - connectedAt;

  checks.push({name:"normal connection",milliseconds:healthyMs});
  mode="cold-health";
  let started=Date.now();
  await detect.click();await page.locator("dialog .connection-chip.ready").waitFor();
  let elapsed=Date.now()-started;assert.ok(elapsed>=2300 && elapsed<6000);
  checks.push({name:"cold response after old 1.8s deadline",milliseconds:elapsed});
  mode="cold-network";
  const previous=requests.filter(url=>url.endsWith("/system_stats")).length;
  await detect.click();await page.locator("dialog .connection-chip.ready").waitFor();
  assert.equal(requests.filter(url=>url.endsWith("/system_stats")).length-previous,2);
  checks.push({name:"first transport failure retries once",passed:true});
  mode="slow-health";
  started=Date.now();await detect.click();
  await page.getByRole("status").filter({hasText:"ComfyUI 服务响应超时"}).waitFor();
  elapsed=Date.now()-started;assert.ok(elapsed<9500);
  checks.push({name:"persistent timeout remains bounded and distinct from bridge errors",milliseconds:elapsed});
  mode="normal";await detect.click();await page.locator("dialog .connection-chip.ready").waitFor();
  assert.deepEqual(errors,[]);
  const report={checks,passed:checks.length,errors};
  const target = new URL("./测试结果/", import.meta.url);
  await mkdir(target, { recursive: true });
  await page.screenshot({ path: fileURLToPath(new URL("首次连接校验.png", target)), animations: "disabled" });
  await writeFile(new URL("首次连接校验.json", target), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report,null,2));
} finally {
  await browser?.close();await new Promise(resolve=>server.close(resolve));
}

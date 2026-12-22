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
const panelOnly = process.argv.includes("--panel-only");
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
  if (panelOnly) page.setDefaultTimeout(4500);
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
      if (panelOnly) {
        if (url.endsWith("/system_stats")) return Response.json({system:{},devices:[]});
        if (url.endsWith("/object_info")) return Response.json({SaveImage:{input:{}}});
        if (url.includes("/userdata?")) return Response.json([]);
        throw Error("Unexpected request in offline panel test: " + url);
      }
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
    .getByRole("button", { name: "界面主题", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab",{name:"ComfyUI",exact:true}).click();
  await page.getByText("手动连接",{exact:true}).click();
  const address = page.getByRole("textbox", { name: "服务地址", exact: true });
  await address.fill("http://127.0.0.1:8189");
  const detect = page.getByRole("button", { name: "连接 ComfyUI", exact: true });
  assert.equal(await detect.isEnabled(), true);
  const connectedAt = Date.now();
  await detect.click();
  await page.locator("dialog .connection-chip.ready").waitFor();
  const healthyMs = Date.now() - connectedAt;
  assert.ok(healthyMs < 2200, `live local connection took ${healthyMs}ms`);
  await page.getByRole("status").filter({ hasText: "种节点" }).waitFor();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  if (panelOnly) {
    await page.getByRole("button", {name:"设置",exact:true}).click();
    await page.getByRole("tab",{name:"偏好",exact:true}).click();
    await page.getByRole("button",{name:"清理缓存",exact:true}).click();
    const warning = page.locator(".inline-confirm");
    await warning.getByText(/全部对话和草稿/).waitFor();
    assert.equal(await page.locator("dialog:modal").count(),0);
    await warning.getByRole("button",{name:"取消"}).click();
    await page.keyboard.press("Escape");
    await page.locator("dialog[open]").waitFor({state:"hidden"});
    assert.deepEqual(errors,[]);
    assert.ok(!requests.some(url=>url.includes("cache/clear")));
    console.log("Offline panel passed: manual connection, inline cache cancellation, keyboard return");
  } else {
  assert.equal(await page.locator(".tool-card").count(), 5);
  await page.getByRole("button", { name: /图像编辑.*已匹配/ }).click();
  await page.getByLabel("主模型", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("全图参考", { exact: true }).isChecked(),
    false,
  );
  assert.equal(await page.getByLabel(/^输入来源 · /).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: /^限制图像范围/ }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: /^选取图像遮罩/ }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: "运行", exact: true }).isEnabled(),
    true,
  );
  assert.equal(await page.locator(".binding-panel").count(), 0);
  assert.equal(await page.getByLabel("PE 模型", { exact: true }).count(), 0);
  await page.getByLabel("全图参考", { exact: true }).check();
  await page
    .getByText("使用整图提供上下文，仅回写原选区。", { exact: true })
    .waitFor();
  await page.getByLabel("全图参考", { exact: true }).uncheck();
  await page.setViewportSize({ width: 400, height: 1300 });
  await mkdir(new URL("./测试结果/基础编辑绑定/", import.meta.url), {
    recursive: true,
  });
  await page.screenshot({
    path: fileURLToPath(
      new URL("./测试结果/基础编辑绑定/图像编辑.png", import.meta.url),
    ),
    animations: "disabled",
  });
  assert.equal(
    await page
      .locator(".profile-controls")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    true,
  );
  await page.setViewportSize({ width: 680, height: 1000 });
  await page.getByRole("button", { name: "返回基础编辑", exact: true }).click();
  for (const [toolName, workflowName, field] of [
    ["智能抠图", "Qwen抠图", "输出尺寸"],
    ["智能扩图", "Qwen一键扩图", "扩图模式"],
    ["对象移除", "Qwen一键移除", "移除模式"],
  ]) {
    await page
      .getByRole("button", { name: new RegExp(`${toolName}.*已匹配`) })
      .click();
    await page.getByLabel(field, { exact: true }).waitFor();
    assert.ok(
      (await page.locator(".bound-workflow-readout").textContent()).includes(
        workflowName,
      ),
    );
    assert.equal(await page.getByLabel(/^输入来源 · /).count(), 0);
    assert.equal(
      await page
        .getByLabel(field, { exact: true })
        .evaluate((el) => el.tagName),
      "SELECT",
    );
    if (toolName === "智能抠图") {
      assert.equal(
        await page.getByLabel(field, { exact: true }).locator("option").count(),
        3,
      );
      assert.equal(
        await page.getByLabel(field, { exact: true }).inputValue(),
        "原图尺寸输出（4MP生成透明通道）",
      );
      assert.equal(
        await page.getByLabel(field, { exact: true }).textContent(),
        "2MP输出4MP输出原图尺寸输出",
      );
      await page.getByRole("button", { name: "选择或导入工作流" }).click();
      await page.getByLabel("选择基础编辑工作流").selectOption("Qwen抠图.json");
      await page
        .getByRole("button", { name: "使用所选工作流", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "选择工作流", exact: true })
        .waitFor({ state: "detached" });
      assert.equal(
        JSON.parse(files.get("comfdex-state-v1.json")).basicWorkflows.cutout
          .name,
        "Qwen抠图.json",
      );
    } else
      assert.ok(
        (await page
          .getByLabel(field, { exact: true })
          .locator("option")
          .count()) > 1,
      );
    assert.equal(await page.locator(".binding-panel").count(), 0);
    await page
      .getByRole("button", { name: "返回基础编辑", exact: true })
      .click();
  }
  await page.getByRole("button", { name: /超清增强.*暂未匹配/ }).click();
  assert.equal(await page.locator(".profile-controls").count(), 0);
  await page.getByRole("button", { name: "选择或导入工作流" }).click();
  await page
    .getByRole("button", { name: "导入本地 JSON", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "选择工作流", exact: true })
    .waitFor({ state: "detached" });
  assert.equal(
    JSON.parse(files.get("comfdex-state-v1.json")).basicWorkflows.upscale.name,
    "自选增强.json",
  );
  await page.getByRole("button", { name: "运行", exact: true }).click();
  await page
    .locator(".app-footer [role=status]")
    .filter({ hasText: "已完成，结果已回写到新图层" })
    .waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].targetBounds.left, 10);
  assert.equal(writes[0].targetBounds.top, 20);
  assert.deepEqual(
    [writes[0].imageData.width, writes[0].imageData.height],
    [50, 50],
  );
  assert.equal(requests.filter((url) => url.endsWith("/prompt")).length, 1);
  checks.push(
    "Native JSON picker binds an unmatched tool; CPU LoadImage/SaveImage round trip through the real server writes selection-sized pixels without TextEncoder or AbortController",
  );
  await page.getByRole("button", { name: "返回基础编辑", exact: true }).click();
  checks.push(
    "Five basic tools auto-bind four requested workflows; declared-only controls, simplified automatic selection, full-reference switch, V3 mode dropdowns and enabled native run pass",
  );
  await page.getByRole("tab", { name: /自定义工作流/ }).click();
  const unified = page
    .locator(".server-workflow-item")
    .filter({ hasText: "Comfdex统一编辑_FLUX3_Qwen" });
  await unified.waitFor();
  assert.ok((await page.locator(".server-workflow-item").count()) >= 8);
  await unified.click();
  await page.getByLabel("主模型", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("主模型", { exact: true }).inputValue(),
    "FLUX3",
  );
  await page.getByLabel("提示词增强", { exact: true }).check();
  assert.equal(await page.getByLabel("PE 模型", { exact: true }).count(), 0);
  await page.setViewportSize({ width: 400, height: 1200 });
  assert.equal(
    await page
      .locator(".profile-controls")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    true,
  );
  await page.screenshot({
    path: fileURLToPath(
      new URL("./测试结果/统一工作流/FLUX界面.png", import.meta.url),
    ),
    animations: "disabled",
  });
  await page.getByLabel("主模型", { exact: true }).selectOption("Qwen 2.1");
  assert.equal(await page.getByLabel("PE 模型", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel("提示词增强", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel("输出分辨率", { exact: true }).count(), 1);
  await page.getByLabel("编辑模式", { exact: true }).selectOption("多图编辑");
  assert.equal(
    await page.getByRole("heading", { name: "参考图", exact: true }).count(),
    1,
  );
  await page.getByLabel("使用第三张图", { exact: true }).check();
  assert.equal(
    await page.getByRole("heading", { name: /第三张图/ }).count(),
    1,
  );
  await page.getByLabel("使用第三张图", { exact: true }).uncheck();
  assert.equal(
    await page.getByRole("heading", { name: /第三张图/ }).count(),
    0,
  );
  await page.screenshot({
    path: fileURLToPath(
      new URL("./测试结果/统一工作流/Qwen界面.png", import.meta.url),
    ),
    animations: "disabled",
  });
  await page.setViewportSize({ width: 320, height: 1200 });
  assert.equal(
    await page
      .locator(".profile-controls")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    true,
  );
  await page.setViewportSize({ width: 680, height: 1000 });
  await page.getByLabel("主模型", { exact: true }).selectOption("FLUX3");
  assert.equal(
    await page.getByLabel("编辑模式", { exact: true }).inputValue(),
    "多图编辑",
  );
  assert.equal(await page.getByLabel("提示词增强", { exact: true }).count(), 1);
  await page.getByLabel("预设名称").fill("统一分支回归预设");
  await page.getByRole("button", { name: "保存本地预设", exact: true }).click();
  const savedProfile = JSON.parse(
    files.get("comfdex-state-v1.json"),
  ).presets.find((preset) => preset.name === "统一分支回归预设");
  assert.equal(savedProfile.profileId, "flux3-multi");
  assert.equal(savedProfile.descriptor.profiles.length, 4);
  checks.push(
    "Saved server workflows auto-discovered; SDPPP declaration and model/mode selectors loaded; PE appears only for FLUX; profile preset saves locally",
  );
  mode = "new-workflow";
  const addedWorkflow = page
    .locator(".server-workflow-item")
    .filter({ hasText: "自动发现测试" });
  await addedWorkflow.waitFor({ timeout: 20000 });
  mode = "normal";
  await page.getByRole("button", { name: "刷新列表", exact: true }).click();
  await addedWorkflow.waitFor({ state: "detached" });
  assert.ok(
    JSON.parse(files.get("comfdex-state-v1.json")).presets.some(
      (preset) => preset.name === "统一分支回归预设",
    ),
  );
  checks.push(
    "Automatic directory refresh discovers a newly saved workflow and manual refresh removes stale inventory while preserving local presets",
  );
  await page
    .locator(".server-workflow-item")
    .filter({ hasText: /^FLUX3单图编辑$/ })
    .click();
  await page
    .getByText("SDPPP 声明已识别，参数按原工作流导入。", { exact: true })
    .waitFor();
  checks.push(
    "Original SDPPP-declared workflow loads from the server independently of manual presets",
  );
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await address.fill("http://127.0.0.1:8189");
  await detect.click();
  await page.getByRole("status").filter({ hasText: "种节点" }).waitFor();
  assert.equal(
    JSON.parse(files.get("comfdex-state-v1.json")).config.comfyUrl,
    "http://localhost:8189",
  );
  assert.equal(await address.inputValue(), "http://localhost:8189");
  assert.ok(requests.every((url) => new URL(url).hostname === "localhost"));
  checks.push(
    `Numeric loopback input is visibly normalized to localhost, checked and auto-saved; actual server ready in ${healthyMs}ms`,
  );
  assert.ok(nativeListeners.has("message"));
  checks.push(
    "Native host receives WebView messages on window, matching Adobe event target",
  );
  mode = "silent-bridge";
  const requestCount = requests.length;
  const bridgeStart = Date.now();
  await detect.click();
  await page.getByRole("status").filter({ hasText: "消息桥未响应" }).waitFor();
  const bridgeMs = Date.now() - bridgeStart;
  assert.ok(bridgeMs < 2000);
  assert.equal(requests.length, requestCount);
  assert.equal(await detect.isEnabled(), true);
  checks.push(
    `Missing host bridge fails separately in ${bridgeMs}ms with no network request`,
  );
  mode = "slow-health";
  const serviceStart = Date.now();
  await detect.click();
  await page
    .getByRole("status")
    .filter({ hasText: "ComfyUI 服务响应超时" })
    .waitFor();
  const serviceMs = Date.now() - serviceStart;
  assert.ok(serviceMs < 9500);
  assert.equal(await detect.isEnabled(), true);
  checks.push(
    `Unresponsive service fails separately in ${serviceMs}ms even without AbortController`,
  );
  await detect.click();
  const stop = page.getByRole("button", { name: "停止检测", exact: true });
  await stop.waitFor();
  assert.equal(await stop.isEnabled(), true);
  await stop.click();
  await detect.waitFor();
  mode = "normal";
  await address.fill("http://localhost:8189");
  await detect.click();
  await page.locator("dialog .connection-chip.ready").waitFor();
  await page.getByRole("status").filter({ hasText: "种节点" }).waitFor();
  checks.push(
    "An ongoing check can be stopped; editing and retrying another permitted address succeeds",
  );
  mode = "slow-nodes";
  const nodesStart = Date.now();
  await detect.click();
  await page.locator("dialog .connection-chip.ready").waitFor();
  assert.ok(Date.now() - nodesStart < 2200);
  assert.equal(await detect.isEnabled(), true);
  await page
    .getByRole("status")
    .filter({ hasText: "节点列表未就绪" })
    .waitFor();
  assert.equal(await page.locator("dialog .connection-chip.ready").count(), 1);
  checks.push(
    "Slow node discovery runs in background without locking successful service connection or retry button",
  );
  mode = "normal";
  await address.fill("http://127.0.0.1:8189");
  await detect.click();
  await page.getByRole("status").filter({ hasText: "种节点" }).waitFor();
  await page.getByLabel("服务", { exact: true }).selectOption("new");
  await page.getByLabel("服务名称", { exact: true }).fill("自定义域名 UI 测试");
  await page
    .getByLabel("API Base URL", { exact: false })
    .fill("https://custom-relay.example.invalid/v1");
  await page
    .getByRole("button", { name: "保存服务与模型", exact: true })
    .click();
  await page.getByLabel("API Key", { exact: true }).fill("fake-ui-test-key");
  await page.getByRole("button", { name: "保存 Key", exact: true }).click();
  await page.getByLabel("仅使用本地 ComfyUI", { exact: true }).uncheck();
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  await page.getByRole("heading", { name: /模型目录 ·/ }).waitFor();
  await page
    .getByRole("dialog")
    .last()
    .getByText("test-llm", { exact: true })
    .waitFor();
  await page
    .getByRole("dialog")
    .last()
    .getByRole("button", { name: "添加", exact: true })
    .click();
  await page.getByRole("button", { name: "关闭模型目录", exact: true }).click();
  await page
    .getByRole("button", { name: "将列表模型设为 LLM", exact: true })
    .click();
  await page
    .getByLabel("测试 LLM 模型", { exact: true })
    .selectOption("test-llm");
  await page.getByRole("button", { name: "测试 LLM", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "LLM 连接成功" }).waitFor();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByRole("tab", { name: /AI Agent/ }).click();
  await page
    .getByLabel("对话输入", { exact: true })
    .fill("柔和光线下的红色布料");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.locator(".chat-message.assistant").waitFor();
  assert.equal(
    (await page.locator(".chat-message.assistant .chat-markdown").innerText()).trim(),
    "测试生成的提示词",
  );
  assert.equal(
    await page.getByLabel("对话输入", { exact: true }).inputValue(),
    "",
  );
  assert.ok(
    [...files.values()].every((value) => !value.includes("fake-ui-test-key")),
  );
  checks.push(
    "API configuration, SecureStorage key, model discovery, LLM capability save, connection test and prompt generation pass through the built host bridge with mocked custom-domain responses and automatic authorization in the current session",
  );
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByLabel("服务", { exact: true }).selectOption(
    JSON.parse(files.get("comfdex-state-v1.json")).apiServices.find((service) => service.name === "自定义域名 UI 测试").id,
  );
  mode = "api-empty";
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  await page.getByRole("dialog").last().getByRole("status").filter({ hasText: "空模型目录" }).waitFor();
  await page.getByRole("button", { name: "关闭模型目录", exact: true }).click();
  mode = "api-error";
  await page.getByRole("button", { name: "读取模型列表", exact: true }).click();
  await page.getByRole("dialog").last().getByRole("status").filter({ hasText: "API_HTTP" }).waitFor();
  await page.getByRole("button", { name: "关闭模型目录", exact: true }).click();
  mode = "normal";
  checks.push("Model catalog opens a visible dialog and displays successful, empty and authentication-error results beside the returned models");
  await page.getByRole("button", { name: "选择缓存文件夹", exact: true }).click();
  await page.locator(".cache-path").filter({ hasText: "SelectedCache" }).waitFor();
  await page.getByLabel("服务", { exact: true }).selectOption("grsai-default");
  await page.getByLabel("API Key", { exact: true }).fill("fake-grs-ui-key");
  await page.getByRole("button", { name: "保存 Key", exact: true }).click();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByRole("tab", { name: /云端生图/ }).click();
  await page.getByLabel("云端提示词", { exact: true }).fill("A simple white square");
  await page.getByRole("button", { name: "云端生成", exact: true }).click();
  const cloudImage = page.getByAltText("GRS 云端生成结果", { exact: true });
  await cloudImage.waitFor();
  assert.ok(await cloudImage.evaluate(async (image) => { await image.decode(); return image.naturalWidth > 0; }));
  await page.getByRole("button", { name: "在 Photoshop 中打开结果", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "结果已在 Photoshop 新文档中打开" }).waitFor();
  assert.equal(openedImages.length, 1);
  assert.equal(requests.filter((url) => url === "https://grsaiapi.com/v1/api/generate").length, 1);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "一键清理缓存", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "本机图片 1 张" }).waitFor();
  checks.push("GRS default service submits once, polls the original task, previews and opens the cached image; selected cache folder and owned-image cleanup work through native RPC mocks");
  assert.equal(await page.getByLabel("网纹修复", { exact: true }).isChecked(), true);
  assert.equal(await page.getByLabel("完成音效", { exact: true }).isChecked(), true);
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.evaluate(() => {
    window.fixtureJob = { id: "progress-fixture", toolId: "outpaint", status: "running",
      progress: 52, progressPhase: "采样生成", message: "正在采样生成…" };
    window.fixtureInterrupts = 0;
    window.fixtureSounds = 0;
    const original = window.uxpHost.postMessage;
    window.uxpHost.postMessage = (message) => {
      if (["job.get", "job.interrupt"].includes(message.op)) {
        if (message.op === "job.interrupt") {
          window.fixtureInterrupts++;
          window.fixtureJob = { ...window.fixtureJob, status: "cancelled", message: "已打断" };
        }
        queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { data: {
          channel: "comfdex:v1", direction: "response", id: message.id, ok: true, result: window.fixtureJob,
        } })));
      } else original(message);
    };
    const createSource = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function() {
      const source = createSource.call(this);
      const start = source.start.bind(source);
      source.start = (...args) => { window.fixtureSounds++; return start(...args); };
      return source;
    };
  });
  await page.waitForFunction(() => document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "52");
  assert.equal(await page.getByRole("button", { name: "打断", exact: true }).count(), 1);
  assert.equal(await page.getByRole("button", { name: /^(暂停|继续)$/ }).count(), 0);
  for (const width of [320, 400, 960]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.locator(".app-footer").evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true);
    const boxes = await page.locator(".task-meter").evaluate((element) => {
      const track = element.querySelector(".task-meter-track").getBoundingClientRect();
      const caption = element.querySelector(".task-meter-caption").getBoundingClientRect();
      return { trackBottom: track.bottom, captionTop: caption.top, glow: getComputedStyle(element.querySelector(".task-meter-fill")).boxShadow };
    });
    assert.ok(boxes.captionTop >= boxes.trackBottom);
    assert.notEqual(boxes.glow, "none");
    if (width === 400) await page.locator(".app-footer").screenshot({
      path: fileURLToPath(new URL("./测试结果/0.0.4发光进度条.png", import.meta.url)), animations: "disabled",
    });
  }
  await page.getByRole("button", { name: "打断", exact: true }).click();
  assert.equal(await page.evaluate(() => window.fixtureInterrupts), 1);
  await page.evaluate(() => { window.fixtureJob = { ...window.fixtureJob, id: "sound-fixture", status: "running", progress: 80 }; });
  await page.waitForFunction(() => document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "80");
  await page.evaluate(() => { window.fixtureJob = { ...window.fixtureJob, status: "completed", progress: 100, message: "已完成" }; });
  await page.waitForFunction(() => window.fixtureSounds === 1);
  await page.waitForTimeout(3200);
  assert.equal(await page.evaluate(() => window.fixtureSounds), 1);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByLabel("完成音效", { exact: true }).uncheck();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.evaluate(() => { window.fixtureJob = { ...window.fixtureJob, id: "muted-fixture", status: "running", progress: 30 }; });
  await page.waitForFunction(() => document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow") === "30");
  await page.evaluate(() => { window.fixtureJob = { ...window.fixtureJob, status: "completed", progress: 100 }; });
  await page.waitForTimeout(3200);
  assert.equal(await page.evaluate(() => window.fixtureSounds), 1);
  checks.push("Glow progress is responsive at 320/400/960px, percentage is below the bar, and exactly one interrupt control is shown");
  checks.push("Codex WAV decodes and plays once on completion; repeated polling and muted completion produce no extra playback");
  await page.screenshot({
    path: fileURLToPath(
      new URL("./测试结果/连接检查修复.png", import.meta.url),
    ),
    animations: "disabled",
  });
  assert.deepEqual(errors, []);
  const report = {
    passed: checks.length,
    checks,
    healthyMs,
    bridgeMs,
    serviceMs,
    errors,
    requests,
  };
  await mkdir(new URL("./测试结果/", import.meta.url), { recursive: true });
  await writeFile(
    new URL("./测试结果/连接检查修复验证.json", import.meta.url),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

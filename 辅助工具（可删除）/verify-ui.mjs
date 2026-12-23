import { chromium } from "playwright";
import { strToU8, zipSync } from "fflate";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createPreviewServer } from "./preview.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(here, "测试结果");
await mkdir(output, { recursive: true });
const server = createPreviewServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  channel: "msedge",
  headless: true,
  args: ["--disable-gpu"],
});
const checks = [],
  errors = [],
  unexpected = [];
const context = await browser.newContext({
  viewport: { width: 960, height: 900 },
  deviceScaleFactor: 1,
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(error.message));
page.on("request", (request) => {
  if (!request.url().startsWith(origin)) unexpected.push(request.url());
});
async function tab(label, heading) {
  await page.getByRole("tab", { name: new RegExp(label) }).click();
  await page.getByRole("heading", { name: heading, exact: true }).waitFor();
  await page.locator(".page-content.page-enter").waitFor();
}
try {
  await page.goto(origin);
  await page.getByRole("heading", { name: "基础编辑", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "始终置顶" }).count(), 0);
  const themes = page.getByRole("button", { name: "界面主题", exact: true });
  await themes.click();
  await page.getByRole("button", { name: "切换至 Claude 暖炭 主题", exact: true }).click();
  const logo = page.getByRole("button", { name: "Comfdex 标志", exact: true });
  for (let click = 0; click < 3; click++) await logo.click();
  await page.getByText("You are absolutely right!", { exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭提示", exact: true }).click();
  await themes.click();
  await page.getByRole("button", { name: "切换至 PS 蓝 主题", exact: true }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  assert.equal(await page.getByLabel("API 地址", { exact: true }).inputValue(), "https://api.deepseek.com/v1");
  await page.getByRole("tab", { name: "偏好" }).click();
  await page.getByRole("heading", { name: "自然校色 v1.8.3" }).waitFor();
  const colorMode = page.getByLabel("校色方式", { exact: true });
  assert.equal(await colorMode.inputValue(), "precisionCurves");
  await colorMode.selectOption("deepMatch");
  assert.equal(await page.getByLabel("色彩强度", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "保存校色设置" }).click();
  await page.getByText("偏好已保存。", { exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "偏好" }).click();
  assert.equal(await colorMode.inputValue(), "deepMatch");
  await page.getByRole("button", { name: "恢复校色默认值" }).click();
  await page.getByLabel("明暗强度", { exact: true }).waitFor();
  assert.equal(await colorMode.inputValue(), "precisionCurves");
  checks.push("Natural color 1.8.3 exposes deep matching, persists the choice and restores precision curves");
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  checks.push("The logo shows the corrected Easter egg and the default DeepSeek profile uses /v1");
  assert.deepEqual(await page.getByRole("tab").allTextContents(), [
    "基础编辑",
    "自定义工作流",
    "AI Agent",
    "云端生图",
  ]);
  assert.equal(await page.getByRole("tab", { name: /AI 编辑/ }).count(), 0);
  assert.equal(await page.locator(".tool-card").count(), 10);
  await page.locator('[data-tool-id="white-studio"]').getByText("吻君 · 一键白棚").waitFor();
  assert.deepEqual(
    await page.locator(".tool-grid > li").evaluateAll((rows) => rows.map((row) => {
      const style = getComputedStyle(row);
      return [style.animationName, Math.round(parseFloat(style.animationDelay) * 1000)];
    })),
    Array.from({ length: 10 }, (_, index) => ["list-item-in", 28 * index]),
  );
  await page.getByRole("button", { name: /二次打光.*待匹配/ }).click();
  assert.equal(await page.getByRole("button", { name: "打开打光预览" }).isDisabled(), true);
  await page.getByRole("button", { name: "返回基础编辑" }).click();
  assert.equal(await page.getByRole("button", { name: /一键换衣.*待匹配/ }).count(), 1);
  await tab("自定义工作流", "自定义工作流");
  assert.equal(await page.locator(".workflow-actions button").getByText("二次打光", { exact: true }).count(), 0);
  await tab("基础编辑", "基础编辑");
  checks.push(
    "Ten basic tools share the same staggered entry, including the white studio",
  );
  for (const [width, height] of [
    [320, 400],
    [420, 720],
    [480, 780],
    [960, 900],
  ]) {
    await page.setViewportSize({ width, height });
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    const overflows = await page
      .locator(".tool-card,.app-header,.app-footer,.page-content")
      .evaluateAll(
        (elements) =>
          elements.filter(
            (element) => element.scrollWidth > element.clientWidth + 1,
          ).length,
      );
    assert.equal(overflows, 0, `no overflow at ${width}`);
    const toolBounds = await page.locator(".tool-card").evaluateAll((tools) =>
      tools.map((tool) => tool.getBoundingClientRect().toJSON()),
    );
    const contentBottom = await page.locator(".main-scroll").evaluate(
      (element) => element.getBoundingClientRect().bottom,
    );
    assert.ok(toolBounds.every(({ height }) => height >= 44 && height <= 90));
    if (height >= 720) assert.ok(toolBounds.at(-1).bottom <= contentBottom);
    await page.screenshot({
      path: path.join(
        output,
        width === 960 ? "首版_宽面板.png" : `首版_${width}px.png`,
      ),
      animations: "disabled",
    });
  }
  checks.push("Compact tool rows fit docked, floating and wide panels, with no horizontal overflow at 320px");
  const signature = page.locator(".comfdex-signature");
  assert.equal(
    await signature.evaluate((el) => getComputedStyle(el).opacity),
    "0.28",
  );
  await signature.hover();
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector(".comfdex-signature")).opacity ===
      "1",
  );
  await page.locator(".brand-name").hover();
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector(".comfdex-signature")).opacity ===
      "0.28",
  );
  checks.push("Signature opacity .28 → 1 on hover → .28 on leave");
  await page.getByRole("button", { name: /智能抠图.*待匹配/ }).click();
  await page.getByRole("heading", { name: "智能抠图", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "运行" }).isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "返回基础编辑" }).click();
  await page.getByRole("heading", { name: "基础编辑", exact: true }).waitFor();
  checks.push(
    "Tool detail opens in same panel; unconnected generation disabled",
  );
  await page.setViewportSize({ width: 320, height: 400 });
  const lastTool = page.locator(".tool-card").last();
  const main = page.locator(".main-scroll");
  await main.evaluate((element) => {
    element.addEventListener("click", () => {
      element.dataset.scrollBeforeClick = String(element.scrollTop);
    }, { capture: true, once: true });
  });
  await lastTool.click();
  const previousScroll = Number(await main.getAttribute("data-scroll-before-click"));
  assert.ok(previousScroll > 0);
  const back = page.getByRole("button", { name: "返回基础编辑" });
  await back.waitFor();
  assert.equal(await main.evaluate((element) => element.scrollTop), 0);
  assert.equal(await back.evaluate((element) => document.activeElement === element), true);
  await back.click();
  assert.equal(await main.evaluate((element) => element.scrollTop), previousScroll);
  assert.equal(await lastTool.evaluate((element) => document.activeElement === element), true);
  checks.push("Tool details start at the top and return to the prior scroll and focus");
  await tab("AI Agent", "AI Agent");
  await page.getByRole("button", { name: "SKILL", exact: true }).click();
  assert.equal(await page.locator(".chat-skill-card").count(), 15);
  await page.getByRole("tab", { name: /审美库/ }).click();
  assert.equal(await page.locator(".chat-skill-card").count(), 6);
  await page.getByRole("tab", { name: /全部/ }).click();
  assert.equal(await page.locator(".chat-skill-card").count(), 15);
  await page.getByRole("button", { name: "冻结人物", exact: true }).click();
  assert.match(await page.getByLabel("对话输入", { exact: true }).inputValue(), /冻结人物/);
  await page.getByRole("button", { name: "SKILL", exact: true }).click();
  await page.getByRole("button", { name: "自定义", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "新建 SKILL" });
  await editor.waitFor();
  assert.equal(await page.locator("dialog:modal").count(),0);
  await page.getByLabel("SKILL 名称", { exact: true }).fill("UI 测试模板");
  await page.getByLabel("SKILL 内容", { exact: true }).fill("以摄影写实表现画面。");
  const saveSkill = editor.getByRole("button", { name: "保存 SKILL", exact: true });
  await saveSkill.click({ trial: true });
  assert.equal(await editor.evaluate((element) => element.scrollTop), 0);
  await page.screenshot({ path: path.join(output, "SKILL编辑_320x400.png"), animations: "disabled" });
  await saveSkill.click();
  await page.getByRole("button", { name: /UI 测试模板 自定义/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: "自定义", exact: true }).evaluate((element) => document.activeElement === element), true);
  await page.getByRole("button", { name: "自定义", exact: true }).click();
  await editor.waitFor();
  await page.keyboard.press("Escape");
  await editor.waitFor({ state: "hidden" });
  await page.getByLabel("导入 SKILL 文件", { exact: true }).setInputFiles({
    name: "my-skill.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(zipSync({
      "my-skill/SKILL.md": strToU8("---\nname: 自己的调色模板\n---\n保持人物肤色和服装颜色。"),
      "my-skill/notes.txt": strToU8("辅助文件"),
    })),
  });
  await page.getByRole("button", { name: /自己的调色模板 自定义/ }).waitFor();
  await page.getByLabel("导入 SKILL 文件", { exact: true }).setInputFiles({
    name: "same.md", mimeType: "text/markdown", buffer: Buffer.from("保持人物肤色和服装颜色。"),
  });
  await page.getByRole("status").filter({ hasText: "这些 SKILL 已在库中。" }).waitFor();
  assert.equal(await page.locator(".chat-skill-card").count(), 17);
  await page.getByLabel("导入 SKILL 文件", { exact: true }).setInputFiles({
    name: "bad.json", mimeType: "application/json", buffer: Buffer.from("{bad"),
  });
  await page.getByRole("alert").filter({ hasText: "模板 JSON 格式有误" }).waitFor();
  await page.getByRole("button", { name: "关闭侧栏", exact: true }).click();
  const toastBounds = await page.locator(".toast").boundingBox();
  const scrollBounds = await main.boundingBox();
  assert.ok(scrollBounds.y + scrollBounds.height <= toastBounds.y);
  await page.screenshot({ path: path.join(output, "提示词_320x400.png"), animations: "disabled" });
  checks.push("Short prompt page preserves editor actions, focus return, ZIP import and deduplication without notices covering the editor");
  await page.setViewportSize({ width: 960, height: 900 });
  await tab("自定义工作流", "自定义工作流");
  const [fileChooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "导入工作流", exact: true }).click(),
  ]);
  assert.equal(
    await fileChooser.element().getAttribute("aria-label"),
    "导入 ComfyUI 工作流或 API JSON",
  );
  await page.getByLabel("导入 ComfyUI 工作流或 API JSON").setInputFiles({
    name: "invalid.json",
    mimeType: "application/json",
    buffer: Buffer.from('{"nodes":[],"links":[]}'),
  });
  await page.getByRole("alert").filter({ hasText: "节点画布格式" }).waitFor();
  const workflow = {
    1: { class_type: "LoadImage", inputs: { image: "test.png" } },
    2: {
      class_type: "SaveImage",
      inputs: { images: ["1", 0], filename_prefix: "test" },
    },
    3: { class_type: "CLIPTextEncode", inputs: { text: "初始提示词" } },
  };
  await page.getByLabel("导入 ComfyUI 工作流或 API JSON").setInputFiles({
    name: "test-workflow.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(workflow)),
  });
  await page.getByLabel("预设名称").fill("测试预设");
  await tab("云端生图", "云端生图");
  await tab("自定义工作流", "自定义工作流");
  assert.equal(await page.getByLabel("预设名称").inputValue(), "测试预设");
  await page.getByRole("button", { name: "保存本地预设", exact: true }).click();
  await page.getByRole("button", { name: /测试预设.*点击编辑与运行/ }).waitFor();
  const savedPrompt = await page.evaluate(
    () =>
      JSON.parse(localStorage.getItem("comfdex.preview.v1")).presets.find(
        (p) => p.name === "测试预设",
      ).workflow["3"].inputs.text,
  );
  assert.equal(savedPrompt, "初始提示词");
  checks.push(
    "API JSON import and local preset save preserve source prompt; rejects empty canvas JSON",
  );
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  const keyInput = page.getByRole("textbox", { name: "API Key", exact: true });
  assert.equal(await keyInput.isDisabled(), true);
  await page.getByRole("tab", { name: "ComfyUI", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "连接 ComfyUI", exact: true }).isDisabled(), true);
  await page.getByRole("tab", { name: "模型服务", exact: true }).click();
  checks.push("Browser preview disables credentials and native connection tests with a visible explanation");
  await page.getByLabel("服务", { exact: true }).selectOption("new");
  await page.getByLabel("服务名称", { exact: true }).fill("测试服务");
  await page.getByLabel("API 地址", { exact: true }).fill("https://api.example.invalid/v1");
  await page.getByRole("combobox", { name: "模型 ID", exact: true }).fill("test-model");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("status").filter({ hasText: /^已保存$/ }).waitFor();
  await page.getByLabel("模型用途", { exact: true }).selectOption("image-generate");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("status").filter({ hasText: /^已保存$/ }).waitFor();
  const persisted = await page.evaluate(() =>
    localStorage.getItem("comfdex.preview.v1"),
  );
  const stored = JSON.parse(persisted);
  assert.equal(/apiKey|authorization/i.test(persisted), false);
  assert.ok(
    stored.apiServices.every(
      (service) => !("key" in service) && !("credential" in service),
    ),
  );
  await page.screenshot({
    path: path.join(output, "统一API中心.png"),
    animations: "disabled",
  });
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await tab("云端生图", "云端生图");
  assert.equal(
    await page
      .getByRole("option", { name: "测试服务", exact: true })
      .count(),
    1,
  );
  await page.getByLabel("云端服务", { exact: true }).selectOption(stored.apiServices.find((service) => service.name === "测试服务").id);
  assert.equal(await page.getByLabel("云端图像模型", { exact: true }).inputValue(), "test-model");
  assert.equal(await page.getByLabel("云端画面比例", { exact: true }).inputValue(), "auto");
  await tab("AI Agent", "AI Agent");
  assert.equal(
    await page
      .getByRole("option", { name: "测试服务 / test-model", exact: true })
      .count(),
    1,
  );
  checks.push(
    "Same configured service/model used by LLM and image section; no credentials in localStorage",
  );
  await page.reload();
  await tab("自定义工作流", "自定义工作流");
  await page.getByRole("button", { name: /测试预设.*点击编辑与运行/ }).waitFor();
  await tab("AI Agent", "AI Agent");
  await page.getByRole("button", { name: "SKILL", exact: true }).click();
  await page.getByRole("button", { name: /UI 测试模板 自定义/ }).waitFor();
  await page.getByRole("button", { name: /自己的调色模板 自定义/ }).waitFor();
  await page.getByRole("button", { name: "关闭侧栏", exact: true }).click();
  checks.push("Preset, custom SKILL and service configuration survive reload");
  await page.getByRole("tab", { name: /AI Agent/ }).focus();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("heading", { name: "云端生图", exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("tab", { name: /云端生图/ })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  checks.push("Keyboard arrow navigation and focus");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await signature.evaluate((el) => getComputedStyle(el).transitionDuration),
    "0s",
  );
  assert.equal(await page.locator(".page-enter").evaluate((el) => getComputedStyle(el).animationName), "none");
  checks.push("Reduced-motion removes transitions");

  const native = await context.newPage();
  native.on("pageerror", (error) => errors.push(error.message));
  native.on("request", (request) => {
    if (!request.url().startsWith(origin)) unexpected.push(request.url());
  });
  await native.setViewportSize({ width: 320, height: 400 });
  await native.addInitScript(() => {
    const previewDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0YUAAAAASUVORK5CYII=";
    const reference = { name: "test.png", label: "测试图", previewDataUrl, width: 64, height: 64 };
    const chat = {
      schemaVersion: 1, cacheId: "test-cache", activeId: "draft",
      conversations: [{
        id: "draft", title: "测试对话", modelKey: "", skillId: "xsq-beauty",
        draft: "保留人物造型，调整背景细节。\n".repeat(20), updatedAt: 1,
        images: Array.from({ length: 4 }, (_, index) => ({
          ...reference, name: `comfdex-chat-00000000-0000-0000-0000-00000000000${index}.png`,
        })),
        messages: [],
      }],
    };
    window.simulatedJob = null;
    window.simulatedReferenceCaptures = 0;
    window.simulatedCloudWrites = 0;
    window.uxpHost = {
      postMessage({ id, channel, op, payload }) {
        if (op === "comfy.open") window.simulatedComfyUrl = payload.url;
        if (op === "reference.capture") window.simulatedReferenceCaptures++;
        if (op === "cloud.start") {
          window.simulatedCloudSource = payload;
          window.simulatedJob = {
            id: "test-cloud", toolId: "cloud", engine: "cloud", status: "completed",
            hasImage: true, hasPhotoshopSource: true,
          };
        }
        if (op === "cloud.writeSelection") {
          window.simulatedCloudWrites++;
          if (window.simulatedJob)
            window.simulatedJob = { ...window.simulatedJob, returned: true };
        }
        if (op === "job.interrupt" || op === "job.retry" || op === "tasks.cancel" || op === "tasks.retry") {
          if (payload.id !== window.simulatedJob?.id) throw new Error("Unexpected job ID");
          const isCancel = op === "job.interrupt" || op === "tasks.cancel";
          window.simulatedJob = {
            ...window.simulatedJob,
            ...(isCancel
              ? { status: "cancelled", message: "已打断测试任务" }
              : { status: "completed", progress: 100, message: "已回写测试图层" }),
          };
        }
        if (op === "tasks.detach") {
          if (payload.kind === "local" && payload.id === "stalled-job") {
            window.simulatedJob = { ...window.simulatedJob, status: "cancelled", message: "已结束本地跟踪" };
          }
        }
        if (op === "tasks.clear") window.failedLogs = false;
        const taskSnapshot = {
          local: window.simulatedJob && window.simulatedJob.toolId !== "cloud" ? [window.simulatedJob] : [],
          cloud: window.simulatedJob?.toolId === "cloud" ? [window.simulatedJob] : [],
        };
        if (window.failedLogs) for (const engine of ["local", "cloud"])
          taskSnapshot[engine].push({ id: engine, engine, status: "failed", message: "测试失败" });
        const results = {
          "bridge.ping": { ok: true },
          "comfy.ping": { ok: true },
          "comfy.nodes": { nodeCount: 1, nodes: {} },
          "comfy.workflows": [{ path: "Qwen一键抠图.json", size: 104, modified: 1 }],
          "state.load": {
            schemaVersion: 1, config: { comfyUrl: "http://localhost:8188", localOnly: false },
          },
          "api.key.status": { configured: true },
          "reference.capture": reference,
          "reference.pick": [reference],
          "chat.image": { dataUrl: previewDataUrl },
          "chat.load": chat,
          "tasks.list": taskSnapshot,
          "tasks.cancel": window.simulatedJob,
          "tasks.detach": window.simulatedJob,
          "tasks.retry": window.simulatedJob,
          "tasks.clear": taskSnapshot,
          "job.get": window.simulatedJob,
          "job.interrupt": window.simulatedJob,
          "job.retry": window.simulatedJob,
          "cloud.start": { ...window.simulatedJob, sourceImage: reference },
          "cloud.preview": { dataUrl: previewDataUrl },
          "cloud.writeSelection": { naturalColor: { status: "applied" } },
        };
        queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", {
          data: { id, channel, direction: "response", ok: true, result: results[op] ?? null },
        })));
      },
    };
  });
  await native.goto(origin);
  await native.getByRole("button", { name: "未连接", exact: true }).click();
  const connectionDialog = native.getByRole("dialog");
  assert.equal(
    await connectionDialog.getByRole("tab", { name: "ComfyUI", exact: true }).getAttribute("aria-selected"),
    "true",
  );
  assert.equal(await native.locator(".app-header").getByText(/秋叶/).count(), 0);
  await connectionDialog.getByRole("button", {name:"启动并连接秋叶"}).waitFor();
  assert.equal(await connectionDialog.getByLabel("服务地址").isVisible(), false);
  await connectionDialog.getByText("手动连接", {exact:true}).click();
  await connectionDialog.getByRole("button", { name: "连接 ComfyUI", exact: true }).click();
  await connectionDialog.getByRole("status").filter({ hasText: "已读取 1 种节点" }).waitFor();
  await connectionDialog.getByRole("button", { name: "关闭设置", exact: true }).click();
  await native.getByRole("button", { name: /智能抠图.*已匹配/ }).waitFor();
  await native.getByRole("button", { name: "打开 ComfyUI", exact: true }).click();
  assert.equal(await native.evaluate(() => window.simulatedComfyUrl), "http://localhost:8188");
  checks.push("The connection shortcut, ComfyUI launch and workflow matching work through the existing bridge");
  await native.getByRole("tab", { name: /云端生图/ }).click();
  await native.getByRole("button", { name: "上传参考图" }).click();
  await native.locator(".cloud-reference-card").waitFor();
  await native.getByLabel("云端提示词").fill("测试云端草稿");
  await native.getByLabel("从 Photoshop 取图").uncheck();
  const aspect = native.getByLabel("云端画面比例");
  const chosenAspect = await aspect.locator("option:not([value='auto'])").first().getAttribute("value");
  assert.ok(chosenAspect);
  await aspect.selectOption(chosenAspect);
  await native.getByRole("tab", { name: /基础编辑/ }).click();
  await native.getByRole("tab", { name: /云端生图/ }).click();
  assert.equal(await native.locator(".cloud-reference-card").count(), 1);
  assert.equal(await native.getByLabel("云端提示词").inputValue(), "测试云端草稿");
  assert.equal(await native.getByLabel("从 Photoshop 取图").isChecked(), false);
  assert.equal(await aspect.inputValue(), chosenAspect);
  checks.push("Cloud references, ratio, selection mode and prompt survive a real tab switch");
  await native.getByLabel("从 Photoshop 取图").check();
  await native.getByRole("button", { name: "生成图片", exact: true }).click();
  assert.equal(await native.evaluate(() => window.simulatedReferenceCaptures), 0);
  assert.equal(await native.evaluate(() => window.simulatedCloudSource.useSelection), true);
  await native.locator("button.queue-toggle").click();
  const emptyQueue = native.locator("#task-drawer").getByText("暂无任务");
  const clearLogs = native.getByRole("button", { name: "清理日志", exact: true });
  await emptyQueue.waitFor();
  assert.equal(await clearLogs.isDisabled(), true);
  await native.evaluate(() => { window.failedLogs = true; });
  await native.locator(".queue-toggle").getByText("2 失败").waitFor();
  assert.equal(await native.locator(".queue-row").count(), 2);
  await clearLogs.click();
  await emptyQueue.waitFor();
  await native.locator("button.queue-toggle").click();
  await native.getByRole("button", { name: "回贴到 PS 新图层", exact: true }).click();
  await native.getByText("已回贴到新图层。已完成自然校色。", { exact: true }).waitFor();
  assert.equal(await native.evaluate(() => window.simulatedCloudWrites), 1);
  assert.equal(await native.getByRole("button", { name: "已回贴到新图层", exact: true }).isDisabled(), true);
  checks.push("Generating captures Photoshop once through the job request and exposes a single writeback with color status");
  await native.evaluate(() => {
    window.simulatedJob = { id: "test-job", engine: "local", status: "running", progress: 50, message: "本地工作流正在采样。".repeat(10) };
  });
  await native.getByRole("tab", { name: /AI Agent/ }).click();
  await native.getByRole("progressbar", { name: "生成进度" }).waitFor();
  await native.locator(".chat-attachment").last().waitFor();
  assert.equal(await native.locator(".chat-attachment").count(), 4);
  const send = native.getByRole("button", { name: "发送消息" });
  await send.scrollIntoViewIfNeeded();
  assert.equal(await send.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), true);
  checks.push("Minimum-height chat keeps send reachable with four images, a SKILL and a running task");
  await native.locator("button.queue-toggle").click();
  await native.getByRole("button", { name: "打断", exact: true }).click();
  await emptyQueue.waitFor();
  assert.equal(await native.locator(".queue-caption").count(), 0);
  await native.evaluate(() => {
    window.simulatedJob = { id: "retry-job", engine: "local", status: "write-pending", progress: 95, message: "等待回写测试图层" };
  });
  await native.getByRole("button", { name: "重试", exact: true }).click();
  await emptyQueue.waitFor();
  assert.equal(await native.locator(".queue-caption").count(), 0);
  checks.push("Task interruption and retry writeback remain actionable with the narrow-panel footer");
  await native.evaluate(() => {
    window.simulatedJob = { id: "stalled-job", engine: "local", status: "cancelling", cancelFailed: true, canDetach: true, message: "后端打断未确认" };
  });
  await native.getByText(/后端可能继续运行/).waitFor();
  await native.getByRole("button", { name: "重试打断", exact: true }).waitFor();
  await native.getByRole("button", { name: "结束跟踪并释放队列", exact: true }).click();
  await emptyQueue.waitFor();
  checks.push("Failed interruption offers explicit local release alongside retry with a backend warning");
  await native.close();

  const chatPage = await context.newPage();
  chatPage.on("pageerror", (error) => errors.push(error.message));
  chatPage.on("request", (request) => {
    if (!request.url().startsWith(origin)) unexpected.push(request.url());
  });
  await chatPage.setViewportSize({ width: 420, height: 720 });
  await chatPage.addInitScript(() => {
    const config = {
      schemaVersion: 1,
      config: { comfyUrl: "http://localhost:8188", localOnly: false },
      promptSkills: [
        {
          id: "test-skill",
          name: "人像工作 SKILL",
          content: "请保留肤色。",
          raw: "请保留肤色。",
        },
      ],
      apiServices: [
        {
          id: "test-llm",
          name: "模拟模型",
          baseUrl: "https://api.example.invalid/v1",
          protocol: "openai-compatible",
          models: [
            {
              id: "qwen4-max",
              label: "千问 4",
              capabilities: ["chat", "vision"],
            },
          ],
        },
      ],
    };
    const history = {
      schemaVersion: 1,
      cacheId: "chat-cache",
      activeId: "original",
      conversations: [
        {
          id: "original",
          title: "原对话",
          modelKey: "test-llm:qwen4-max",
          skillId: "test-skill",
          draft: "",
          updatedAt: 1,
          images: [],
          messages: [
            { id: "legacy", role: "user", text: "旧版用户消息", images: [] },
            {
              id: "legacy-answer",
              role: "assistant",
              text: "旧版回复",
              images: [],
            },
          ],
        },
      ],
    };
    window.chatRequests = [];
    window.chatStops = [];
    window.uxpHost = {
      postMessage({ id, channel, direction, op, payload }) {
        if (direction === "cancel") {
          window.chatStops.push(id);
          return;
        }
        const post = (value) =>
          window.dispatchEvent(
            new MessageEvent("message", {
              data: { id, channel, ...value },
            }),
          );
        const reply = (result) =>
          post({ direction: "response", ok: true, result });
        if (op === "api.key.status") return reply({ configured: true });
        if (op === "tasks.list") return reply({ local: [], cloud: [] });
        if (op === "state.load") return reply(config);
        if (op === "state.patch") {
          window.patches ??= [];
          window.patches.push(payload);
          config.config = {...config.config, ...payload.config};
          return reply({favorites:[],basicTools:[],basicWorkflows:{},presets:[],...config});
        }
        if (op === "api.models" && payload.id.startsWith("cli:")) {
          window.probes ??= [];
          window.probes.push(payload.id);
          const ids = payload.id === "cli:agy" ? ["gemini-neon-high","gemini-neon-xhigh","gemini-neon-medium","gemini-neon-low","gemini-carbon-high","gemini-carbon-medium","gemini-carbon-low"] :
            payload.id === "cli:codex" ? ["gpt-astra"] : [];
          return reply({models:ids.map(id=>({id,label:id,capabilities:["chat","vision"]}))});
        }
        if (op === "cli.detect") return reply([{engine:"agy",path:"D:/sample/agy.exe"}]);
        if (op === "network.test") return reply({connected:true});
        if (op === "chat.load")
          return reply(
            JSON.parse(sessionStorage.getItem("mock-chat")) ?? history,
          );
        if (op === "chat.save") {
          sessionStorage.setItem("mock-chat", JSON.stringify(payload));
          return reply(null);
        }
        if (op === "chat.importImage") {
          const png = Uint8Array.from(
            atob(payload.dataUrl.split(",")[1]),
            (char) => char.charCodeAt(0),
          );
          const header = new DataView(png.buffer);
          const image = {
            name: "comfdex-chat-00000000-0000-0000-0000-000000000042.png",
            label: payload.label,
            width: header.getUint32(16),
            height: header.getUint32(20),
          };
          window.droppedChatImage = { ...image, cacheId: payload.cacheId };
          sessionStorage.setItem("mock-chat-image", payload.dataUrl);
          return reply(image);
        }
        if (op === "chat.image")
          return reply({ dataUrl: sessionStorage.getItem("mock-chat-image") });
        if (op === "api.chat" || op === "agent.run") {
          window.latestChatId = id;
          window.chatRequests.push(payload);
          window.chatProgress = (progress) =>
            post({ direction: "progress", progress });
          window.finishChat = (fail) =>
            fail
              ? post({
                  direction: "response",
                  ok: false,
                  error: { code: "API_CHAT_STREAM", message: "模拟断流" },
                })
              : reply({ kind: "text", text: "第一段，第二段。" });
          return;
        }
        reply(null);
      },
    };
  });
  await chatPage.goto(origin);
  await chatPage.getByRole("tab", { name: /自定义工作流/ }).click();
  const headerStyle = () =>
    chatPage
      .locator(".page-content:not([hidden]) .section-heading")
      .evaluate(async (el) => {
        await Promise.all(el.closest(".page-content").getAnimations().map((animation) => animation.finished));
        return {
          fontSize: getComputedStyle(el.querySelector("h1")).fontSize,
          left: el.getBoundingClientRect().left,
        };
      });
  const workflowHeading = await headerStyle();
  await chatPage.getByRole("tab", { name: /AI Agent/ }).click();
  await chatPage.getByRole("heading", { name: "AI Agent", exact: true }).waitFor();
  assert.deepEqual(await headerStyle(), workflowHeading);
  await chatPage.getByText("旧版用户消息", { exact: true }).waitFor();
  assert.equal(await chatPage.getByText("SKILL 未记录").count(), 0);
  const input = chatPage.getByLabel("对话输入");
  const sendChat = chatPage.getByRole("button", { name: "发送消息" });
  const thinkingLevel = chatPage.getByRole("combobox", { name: "思考强度" });
  assert.equal(await thinkingLevel.inputValue(), "high");
  await thinkingLevel.selectOption("low");
  await input.evaluate(async (element) => {
    const source = document.createElement("canvas");
    source.width = 2048;
    source.height = 32;
    const ctx = source.getContext("2d");
    ctx.fillStyle = "#466292";
    ctx.fillRect(0, 0, source.width, source.height);
    const jpeg = await new Promise((resolve) =>
      source.toBlob(resolve, "image/jpeg"),
    );
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([jpeg], "外部照片.jpg", { type: "image/jpeg" }),
    );
    window.mockPhotoDrop = transfer;
    element.dispatchEvent(
      new DragEvent("dragenter", {
        dataTransfer: transfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await chatPage.getByText("松开以加入对话附图", { exact: true }).waitFor();
  await input.evaluate((element) =>
    element.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer: window.mockPhotoDrop,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await chatPage.locator(".chat-attachment img[alt='外部照片.jpg']").waitFor();
  assert.equal(await chatPage.locator(".chat-drawer").count(), 0);
  assert.equal(await chatPage.evaluate(() => window.chatRequests.length), 0);
  assert.deepEqual(await chatPage.evaluate(() => window.droppedChatImage), {
    name: "comfdex-chat-00000000-0000-0000-0000-000000000042.png",
    label: "外部照片.jpg",
    width: 2048,
    height: 32,
    cacheId: "chat-cache",
  });
  checks.push(
    "Dragging an external JPEG adds a normalized attachment without opening SKILL or sending a request",
  );
  await input.fill("修饰背景，保留肤色。");
  await sendChat.click();
  await chatPage.waitForFunction(() => window.chatRequests.length === 1);
  assert.equal(
    await chatPage.evaluate(() => window.chatRequests[0].thinkingLevel),
    "low",
  );
  assert.deepEqual(
    await chatPage.evaluate(
      () => window.chatRequests[0].messages.at(-1).images,
    ),
    ["comfdex-chat-00000000-0000-0000-0000-000000000042.png"],
  );
  assert.equal(await chatPage.evaluate(() => window.chatRequests[0].autoReconnect), true);
  await chatPage.evaluate(() => window.chatProgress({ phase: "reconnect", attempt: 2, max: 5 }));
  await chatPage.getByText("正在重连 2/5", {exact:true}).waitFor();
  await chatPage.evaluate(() => window.chatProgress({ phase: "thinking" }));
  await chatPage.getByText("模型正在推理", { exact: true }).waitFor();
  await chatPage.evaluate(() =>
    window.chatProgress({ phase: "answer", delta: "第一段" }),
  );
  await chatPage
    .locator(".chat-live-reply")
    .getByText("第一段", { exact: true })
    .waitFor();
  assert.equal(
    await chatPage.getByText("第一段，第二段。", { exact: true }).count(),
    0,
  );
  await chatPage.evaluate(() => window.finishChat(false));
  await chatPage.getByText("第一段，第二段。", { exact: true }).waitFor();
  assert.equal(await thinkingLevel.inputValue(), "high");
  const sent = chatPage
    .locator(".chat-message.user")
    .filter({ hasText: "修饰背景，保留肤色。" });
  await sent.locator("summary").click();
  await sent.getByText("请保留肤色。", { exact: true }).waitFor();
  await sent.getByRole("button", { name: "编辑并重发" }).click();
  assert.equal(await input.inputValue(), "修饰背景，保留肤色。");
  assert.equal(await thinkingLevel.inputValue(), "low");
  await thinkingLevel.selectOption("xhigh");
  await chatPage
    .locator(".chat-skill-chip")
    .getByText("人像工作 SKILL")
    .waitFor();
  assert.equal(
    await chatPage.getByText("第一段，第二段。", { exact: true }).count(),
    0,
  );
  await input.fill("修改背景，保留肤色。");
  await sendChat.click();
  await chatPage.waitForFunction(() => window.chatRequests.length === 2);
  assert.equal(
    await chatPage.evaluate(() => window.chatRequests[1].thinkingLevel),
    "xhigh",
  );
  assert.deepEqual(
    await chatPage.evaluate(() =>
      window.chatRequests[1].messages.map((m) => m.text),
    ),
    ["请保留肤色。", "旧版用户消息", "旧版回复", "修改背景，保留肤色。"],
  );
  await chatPage.evaluate(() =>
    window.chatProgress({ phase: "answer", delta: "已经收到了" }),
  );
  await chatPage.locator(".chat-live-reply").getByText("已经收到了").waitFor();
  await chatPage.evaluate(() => window.finishChat(true));
  await chatPage
    .getByText(/^回复中断(?: · .+)?$/)
    .waitFor();
  await chatPage.waitForFunction(() => {
    const entries = JSON.parse(
      sessionStorage.getItem("mock-chat"),
    )?.conversations;
    return (
      entries?.length === 2 &&
      entries[0].messages.at(-1).text === "第一段，第二段。" &&
      entries[1].messages.at(-1).incomplete === true
    );
  });
  await chatPage
    .getByRole("button", { name: "改用完整回复，编辑后重发" })
    .click();
  assert.equal(await input.inputValue(), "修改背景，保留肤色。");
  assert.equal(await chatPage.evaluate(() => window.chatRequests.length), 2);
  await sendChat.click();
  await chatPage.waitForFunction(() => window.chatRequests.length === 3);
  assert.equal(
    await chatPage.evaluate(() => window.chatRequests[2].stream),
    false,
  );
  const stop = chatPage.getByRole("button", { name: "停止回复" });
  await stop.click();
  await sendChat.waitFor();
  assert.equal(
    await chatPage.evaluate(() => window.chatStops[0] === window.latestChatId),
    true,
  );
  await chatPage.getByRole("button", { name: "恢复流式回复" }).click();
  await input.fill("停止回复测试");
  await sendChat.click();
  await chatPage.waitForFunction(() => window.chatRequests.length === 4);
  assert.equal(
    await chatPage.evaluate(() => window.chatRequests[3].thinkingLevel),
    "high",
  );
  await chatPage.evaluate(() =>
    window.chatProgress({ phase: "answer", delta: "停止前的正文" }),
  );
  await chatPage
    .locator(".chat-live-reply")
    .getByText("停止前的正文")
    .waitFor();
  await stop.click();
  await chatPage
    .getByText("已停止，保留已有回复。", { exact: true })
    .waitFor();
  await chatPage.evaluate(() => window.finishChat(false));
  assert.equal(
    await chatPage.getByText("第一段，第二段。", { exact: true }).count(),
    0,
  );
  await chatPage.waitForFunction(() => {
    const chats = JSON.parse(sessionStorage.getItem("mock-chat"));
    return chats.conversations
      .find((chat) => chat.id === chats.activeId)
      .messages.some(
        (message) => message.incomplete && message.text === "停止前的正文",
      );
  });
  checks.push(
    "Explicit compatibility resend, active cancellation and retention of partial text even if a late result arrives",
  );
  await chatPage.reload();
  await chatPage.getByRole("tab", { name: /AI Agent/ }).click();
  await chatPage
    .getByText(/^回复中断(?: · .+)?$/)
    .waitFor();
  const recovered = chatPage
    .locator(".chat-message.user")
    .filter({ hasText: "修改背景" });
  await recovered.locator("summary").click();
  await recovered.getByText("请保留肤色。", { exact: true }).waitFor();
  await recovered.getByText("思考 · 最高", { exact: true }).waitFor();
  checks.push(
    "Any model shows per-message thinking controls, defaults to high on the next send and restores a prior message choice on edit",
  );
  const openSkills = chatPage.getByRole("button",{name:"SKILL",exact:true});
  await openSkills.click();
  const options = chatPage.locator(".chat-skill-use");
  await options.nth(1).click();
  await options.nth(2).click();
  await options.nth(1).click();
  await chatPage.getByText("已选 2",{exact:true}).waitFor();
  await chatPage.getByRole("button",{name:"完成",exact:true}).click();
  const chips = chatPage.locator(".chat-skill-chip");
  const titles = await chips.locator("span").allTextContents();
  assert.equal(titles.length,2);
  await input.fill("组合测试");
  await sendChat.click();
  await chatPage.waitForFunction(() => window.chatRequests.length === 1);
  const combined = await chatPage.evaluate(() => window.chatRequests.at(-1).messages[0].text);
  assert.ok(combined.includes("请保留肤色。"));
  assert.ok(combined.indexOf(titles[0]) >= 0 && combined.indexOf(titles[1]) > combined.indexOf(titles[0]));
  await chatPage.evaluate(() => window.finishChat(false));
  await sendChat.waitFor();
  await chatPage.reload();
  await chatPage.getByRole("tab", { name: /AI Agent/ }).click();
  const multi = chatPage.locator(".chat-message.user").filter({hasText:"组合测试"});
  await multi.getByRole("button", { name: "编辑并重发" }).click();
  assert.deepEqual(await chips.locator("span").allTextContents(),titles);
  await chatPage.setViewportSize({width:320,height:520});
  await openSkills.click();
  await chatPage.screenshot({path:path.join(output,"Skill_320.png"),animations:"disabled"});
  await chatPage.getByRole("button",{name:"完成",exact:true}).click();
  await chips.first().getByRole("button").click();
  assert.deepEqual(await chips.locator("span").allTextContents(),titles.slice(1));
  await openSkills.click();
  await options.first().click();
  await chatPage.getByRole("button",{name:"填入所选",exact:true}).click();
  assert.equal(await chips.count(),0);
  assert.ok((await input.inputValue()).startsWith("组合测试\n\n"));
  assert.ok((await input.inputValue()).endsWith("请保留肤色。"));
  await chatPage.setViewportSize({width:420,height:720});
  checks.push("Multi-SKILL selection, ordering, snapshots, reload, editing and independent removal");
  await chatPage.getByRole("button",{name:"设置",exact:true}).click();
  await chatPage.getByRole("tab",{name:"本地 CLI"}).click();
  await chatPage.getByLabel("启用本地 CLI").check();
  await chatPage.getByRole("button",{name:/AGY/}).click();
  await chatPage.getByRole("button",{name:"检测本机"}).click();
  await chatPage.getByText("D:/sample/agy.exe").waitFor();
  assert.equal(await chatPage.evaluate(() => window.patches.at(-1).config.cliBridge.engine),"codex");
  await chatPage.getByRole("button",{name:"设为默认并保存"}).click();
  await chatPage.getByText("CLI 设置已保存").waitFor();
  assert.equal(await chatPage.evaluate(() => window.patches.at(-1).config.cliBridge.engine),"agy");
  await chatPage.screenshot({path:path.join(output,"CLI_420.png"),animations:"disabled"});
  await chatPage.locator("#settings-cli .cli-network-link").click();
  await chatPage.locator("#settings-network .cli-network-link").click();
  await chatPage.getByRole("button",{name:"检测本机"}).waitFor();
  await chatPage.locator("#settings-cli .cli-network-link").click();
  await chatPage.getByRole("button",{name:"独立代理",exact:true}).click();
  await chatPage.getByRole("button",{name:"7897",exact:true}).click();
  await chatPage.getByRole("button",{name:"测试代理"}).click();
  await chatPage.getByText("连接成功，保存后生效").waitFor();
  assert.equal(await chatPage.evaluate(() => window.patches.some(p => p.config.networkProxy)),false);
  assert.equal(await chatPage.evaluate(()=>window.probes?.length ?? 0),0);
  await chatPage.getByRole("button",{name:"保存代理"}).click();
  await chatPage.getByText("已启用独立代理").waitFor();
  assert.equal(await chatPage.evaluate(() => window.patches.at(-1).config.networkProxy),"http://127.0.0.1:7897");
  await chatPage.getByRole("tab",{name:"模型服务"}).click();
  await chatPage.getByLabel("服务",{exact:true}).selectOption("cli:codex");
  assert.equal(await chatPage.evaluate(()=>window.probes?.length ?? 0),0);
  await chatPage.getByRole("button",{name:"获取模型",exact:true}).click();
  await chatPage.getByText(/已获取 1 个模型/).waitFor();
  await chatPage.getByRole("tab",{name:"模型服务"}).click();
  await chatPage.getByLabel("服务",{exact:true}).selectOption("cli:agy");
  assert.deepEqual(await chatPage.evaluate(()=>window.probes),["cli:codex"]);
  await chatPage.getByRole("button",{name:"获取模型",exact:true}).click();
  await chatPage.getByText(/已获取 2 个模型/).waitFor();
  assert.deepEqual(await chatPage.evaluate(()=>window.probes),["cli:codex","cli:agy"]);
  await chatPage.getByRole("textbox",{name:"搜索模型"}).fill("carbon");
  await chatPage.getByRole("option",{name:"gemini-carbon",exact:true}).click();
  await chatPage.getByRole("button",{name:"保存设置",exact:true}).click();
  await chatPage.getByText("CLI 设置已保存").waitFor();
  await chatPage.screenshot({path:path.join(output,"CLI_420.png"),animations:"disabled"});
  await chatPage.getByRole("button",{name:"关闭设置"}).click();
  await chatPage.getByRole("button",{name:"新建对话",exact:true}).click();
  const modelSelect=chatPage.getByLabel("对话模型");
  assert.equal(await modelSelect.inputValue(),"cli:agy:gemini-carbon");
  const levels = () => thinkingLevel.locator("option").evaluateAll(rows=>rows.map(option=>option.value));
  assert.deepEqual(await levels(),["low","medium","high"]);
  await modelSelect.selectOption("cli:agy:gemini-neon");
  assert.deepEqual(await levels(),["low","medium","high","xhigh"]);
  await thinkingLevel.selectOption("medium");
  await input.fill("验证 AGY 档位");
  await sendChat.click();
  await chatPage.waitForFunction(()=>window.chatRequests.length===1);
  assert.equal(await chatPage.evaluate(()=>window.chatRequests[0].modelId),"gemini-neon-medium");
  await chatPage.evaluate(()=>window.finishChat(false));
  await sendChat.waitFor();
  assert.equal(await thinkingLevel.inputValue(),"medium");
  await chatPage.getByRole("button",{name:"Work",exact:true}).click();
  await thinkingLevel.selectOption("xhigh");
  await input.fill("只验证 Work 档位");
  await sendChat.click();
  await chatPage.waitForFunction(()=>window.chatRequests.length===2);
  assert.equal(await chatPage.evaluate(()=>window.chatRequests[1].modelId),"gemini-neon-xhigh");
  await chatPage.evaluate(()=>window.finishChat(false));
  await sendChat.waitFor();
  await chatPage.getByRole("button",{name:"Chat",exact:true}).click();
  await chatPage.evaluate(()=>window.chatRequests.length=0);
  checks.push("AGY groups tiers, Chat and Work route the chosen level to exact catalog IDs");
  await modelSelect.selectOption("cli:codex:gpt-astra");
  await thinkingLevel.selectOption("xhigh");
  await input.fill("仅验证 CLI 模型选择");
  await sendChat.click();
  await chatPage.waitForFunction(()=>window.chatRequests.length===1);
  const routed=await chatPage.evaluate(()=>window.chatRequests[0]);
  assert.deepEqual([routed.id,routed.modelId,routed.thinkingLevel],["cli:codex","gpt-astra","xhigh"]);
  await chatPage.evaluate(()=>window.finishChat(false));
  await sendChat.waitFor();
  await chatPage.getByRole("button",{name:"设置",exact:true}).click();
  await chatPage.getByRole("tab",{name:"网络",exact:true}).click();
  await chatPage.setViewportSize({width:320,height:480});
  await chatPage.screenshot({path:path.join(output,"Network_320.png"),animations:"disabled"});
  await chatPage.getByRole("button",{name:"默认网络",exact:true}).click();
  await chatPage.getByRole("button",{name:"关闭代理并恢复默认"}).click();
  await chatPage.getByText("已恢复默认网络").waitFor();
  await chatPage.getByLabel("允许云端 API 和联网搜索").uncheck();
  await chatPage.waitForFunction(() => window.patches.at(-1).config.localOnly === true);
  await chatPage.getByRole("button",{name:"关闭设置"}).click();
  await chatPage.getByRole("button",{name:"清理脚本与缓存"}).click();
  const inline = chatPage.locator(".inline-confirm");
  await inline.getByText(/全部对话和草稿/).waitFor();
  assert.equal(await chatPage.locator("dialog:modal").count(),0);
  await inline.getByRole("button",{name:"取消"}).click();
  await inline.waitFor({state:"hidden"});
  checks.push("Cache deletion is cancellable inline, catalogs only load on demand");
  await input.fill("无代理阻断");
  assert.equal(await sendChat.isDisabled(),true);
  assert.equal(await chatPage.evaluate(()=>window.chatRequests.length),1);
  checks.push("CLI discovery, saved default, model and thinking selector use shared controls, no cloud fallback on proxy removal");
  checks.push("CLI detection and proxy probes do not save drafts, explicit save and cloud toggle persist");
  await chatPage.close();
  checks.push(
    "Matching prompt heading, live SSE display, immutable SKILL history, safe edit-and-resend, and partial reply recovery",
  );
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  checks.push("No external requests and no browser runtime errors");
  console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
  await writeFile(
    path.join(output, "UI验证.json"),
    JSON.stringify(
      { passed: checks.length, checks, errors, unexpectedRequests: unexpected },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

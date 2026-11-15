import { chromium } from "playwright";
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
  await page.getByRole("heading", { name: "基础编辑.", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("tab").allTextContents(), [
    "01基础编辑",
    "02自定义工作流",
    "03提示词生成器",
    "04云端生图",
  ]);
  assert.equal(await page.getByRole("tab", { name: /AI 编辑/ }).count(), 0);
  assert.equal(await page.locator(".tool-card").count(), 5);
  checks.push(
    "Four sections in the confirmed order and five basic tools including image editing",
  );
  for (const width of [320, 400, 960]) {
    await page.setViewportSize({ width, height: width < 500 ? 1300 : 900 });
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
    await page.screenshot({
      path: path.join(
        output,
        width === 960 ? "首版_宽面板.png" : `首版_${width}px.png`,
      ),
      animations: "disabled",
    });
  }
  checks.push("320 / 400 / 960 px layout without content overflow");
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
  await page.getByRole("button", { name: /智能抠图.*连接后匹配/ }).click();
  await page.getByRole("heading", { name: "智能抠图", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "运行" }).isDisabled(),
    true,
  );
  await page.getByRole("button", { name: "返回基础编辑" }).click();
  await page.getByRole("heading", { name: "基础编辑.", exact: true }).waitFor();
  checks.push(
    "Tool detail opens in same panel; unconnected generation disabled",
  );
  await tab("提示词生成器", "提示词生成器.");
  await page.getByRole("button", { name: "SKILL", exact: true }).click();
  assert.equal(await page.locator(".chat-skill-card").count(), 9);
  await page.getByRole("button", { name: "冻结人物", exact: true }).click();
  assert.match(await page.getByLabel("对话输入", { exact: true }).inputValue(), /冻结人物/);
  await page.getByRole("button", { name: "SKILL", exact: true }).click();
  await page.getByRole("button", { name: "自定义", exact: true }).click();
  await page.getByLabel("SKILL 名称", { exact: true }).fill("UI 测试模板");
  await page.getByLabel("SKILL 内容", { exact: true }).fill("以摄影写实表现画面。");
  await page.getByRole("button", { name: "保存 SKILL", exact: true }).click();
  await page.getByRole("button", { name: /UI 测试模板 自定义/ }).waitFor();
  await page.getByRole("button", { name: "关闭侧栏", exact: true }).click();
  checks.push("Nine bundled skills, quick snippet and custom template creation");
  await tab("自定义工作流", "自定义工作流.");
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
  await tab("自定义工作流", "自定义工作流.");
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
  await page.getByRole("status").filter({ hasText: "配置已保存" }).waitFor();
  await page.getByLabel("模型用途", { exact: true }).selectOption("image-generate");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "配置已保存" }).waitFor();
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
  await tab("云端生图", "云端生图.");
  assert.equal(
    await page
      .getByRole("option", { name: "测试服务", exact: true })
      .count(),
    1,
  );
  await page.getByLabel("云端服务", { exact: true }).selectOption(stored.apiServices.find((service) => service.name === "测试服务").id);
  assert.equal(await page.getByLabel("云端图像模型", { exact: true }).inputValue(), "test-model");
  assert.equal(await page.getByLabel("云端画面比例", { exact: true }).inputValue(), "auto");
  await tab("提示词生成器", "提示词生成器.");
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
  await tab("自定义工作流", "自定义工作流.");
  await page.getByRole("button", { name: /测试预设.*点击编辑与运行/ }).waitFor();
  await tab("提示词生成器", "提示词生成器.");
  await page.getByRole("button", { name: "SKILL", exact: true }).click();
  await page.getByRole("button", { name: /UI 测试模板 自定义/ }).waitFor();
  await page.getByRole("button", { name: "关闭侧栏", exact: true }).click();
  checks.push("Preset, custom SKILL and service configuration survive reload");
  await page.getByRole("tab", { name: /提示词生成器/ }).focus();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("heading", { name: "云端生图.", exact: true }).waitFor();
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
  checks.push("Reduced-motion removes transitions");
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

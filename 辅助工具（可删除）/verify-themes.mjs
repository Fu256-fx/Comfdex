import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createPreviewServer } from "./preview.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(here, "测试结果/四套主题");
const version = JSON.parse(await readFile(path.resolve(here, "../Comfdex/manifest.json"), "utf8")).version;
await mkdir(output, { recursive: true });
const server = createPreviewServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const variants = [
  {
    id: "codex",
    label: "Codex 墨黑",
    caption: "纯黑石墨 / 翡翠绿",
    color: "#20c988",
  },
  {
    id: "claude",
    label: "Claude 暖炭",
    caption: "温润石炭 / 陶土珊瑚",
    color: "#e07b5a",
  },
  {
    id: "harness",
    label: "DeepSeek Harness 灰黑",
    caption: "极简钛灰",
    color: "#d4d8e2",
  },
  {
    id: "ps-blue",
    label: "PS 蓝",
    caption: "原有 Photoshop 深蓝",
    color: "#79a7ff",
  },
];
const checks = [],
  errors = [],
  external = [],
  palettes = [];
let browser;
try {
  browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--disable-gpu"],
  });
  const context = await browser.newContext({
    viewport: { width: 960, height: 980 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (!request.url().startsWith(origin)) external.push(request.url());
  });
  // Simulate an existing installation whose config predates the theme option.
  await page.addInitScript(() => {
    if (!localStorage.getItem("comfdex.preview.v1"))
      localStorage.setItem(
        "comfdex.preview.v1",
        JSON.stringify({
          schemaVersion: 1,
          config: {
            schemaVersion: 1,
            comfyUrl: "http://localhost:8189",
            localOnly: true,
          },
          favorites: [{ id: "prior", name: "保留的收藏", text: "旧提示词" }],
          presets: [],
          apiServices: [],
        }),
      );
  });
  await page.goto(origin);
  await page.getByRole("heading", { name: "基础编辑", exact: true }).waitFor();
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === "ps-blue",
  );
  const themeToggle = page.getByRole("button", { name: "界面主题", exact: true });
  const themeChoice = (label) =>
    page.getByRole("button", { name: `切换至 ${label} 主题`, exact: true });
  async function selectTheme(label) {
    await themeToggle.click();
    await themeChoice(label).click();
    assert.equal(await themeToggle.getAttribute("aria-expanded"), "false");
  }
  await themeToggle.focus();
  await page.keyboard.press("Enter");
  assert.equal(
    await page
      .getByRole("group", { name: "选择界面主题" })
      .getByRole("button")
      .count(),
    4,
  );
  await page.keyboard.press("Tab");
  assert.equal(await themeChoice("Codex 墨黑").evaluate((el) => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  assert.equal(await themeToggle.evaluate((el) => el === document.activeElement), true);
  assert.equal(await themeToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByRole("tab").count(), 4);
  checks.push(
    "Old configuration defaults to PS Blue; the theme chooser is keyboard accessible",
  );
  for (const theme of variants) {
    await selectTheme(theme.label);
    await page.waitForFunction(
      (id) => document.documentElement.dataset.theme === id,
      theme.id,
    );
    await page.waitForFunction(
      (id) =>
        JSON.parse(localStorage.getItem("comfdex.preview.v1")).config.theme ===
        id,
      theme.id,
    );
    await page.reload();
    await page.waitForFunction(
      (id) => document.documentElement.dataset.theme === id,
      theme.id,
    );
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem("comfdex.preview.v1")),
    );
    assert.equal(stored.config.comfyUrl, "http://localhost:8189");
    assert.equal(stored.favorites[0].text, "旧提示词");
    await page.screenshot({
      path: path.join(output, `${theme.id}.png`),
      animations: "disabled",
    });
    const palette = await page.evaluate(() => ({
      background: getComputedStyle(document.querySelector(".app-shell"))
        .backgroundColor,
      card: getComputedStyle(document.querySelector(".tool-card"))
        .backgroundColor,
      accent: getComputedStyle(document.documentElement)
        .getPropertyValue("--cd-blue")
        .trim(),
      signature: getComputedStyle(document.querySelector(".comfdex-signature"))
        .opacity,
    }));
    assert.equal(palette.signature, "0.28");
    assert.equal(palette.accent, theme.color);
    palettes.push({ theme: theme.id, ...palette });
    for (const width of [320, 400]) {
      await page.setViewportSize({ width, height: 400 });
      await themeToggle.click();
      const overflow = await page
        .locator(
          ".app-header,.theme-toolbar,.theme-switcher,.tool-card,.app-footer",
        )
        .evaluateAll((elements) =>
          elements.some(
            (element) => element.scrollWidth > element.clientWidth + 1,
          ),
        );
      assert.equal(overflow, false, `${theme.id} ${width}px layout`);
      assert.equal(await themeChoice(theme.label).getAttribute("aria-pressed"), "true");
      const bounds = await page.getByRole("group", { name: "选择界面主题" }).boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
      await themeToggle.click();
    }
    await page.setViewportSize({ width: 960, height: 980 });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("dialog").waitFor();
    const dialogColor = await page
      .getByRole("dialog")
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    assert.notEqual(dialogColor, "rgba(0, 0, 0, 0)");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    checks.push(
      `${theme.label}: instant selection, reload persistence, original data preserved, 320/400px and themed dialog`,
    );
  }
  assert.equal(new Set(palettes.map((p) => p.background)).size, 4);
  assert.equal(new Set(palettes.map((p) => p.card)).size, 4);
  checks.push(
    "Four distinct full palettes, including card surfaces and accents; signature opacity unchanged",
  );
  await selectTheme("Claude 暖炭");
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === "claude",
  );
  assert.equal(
    await page
      .getByRole("status")
      .filter({ hasText: "You are absolutely right!" })
      .count(),
    0,
  );
  await page
    .getByRole("button", { name: "Comfdex 标志", exact: true })
    .click({ clickCount: 3 });
  await page
    .getByRole("status")
    .filter({ hasText: "You are absolutely right!" })
    .waitFor();
  await page.screenshot({
    path: path.join(output, "claude-easter-egg.png"),
    animations: "disabled",
  });
  await page.getByRole("button", { name: "关闭提示", exact: true }).click();
  await selectTheme("PS 蓝");
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === "ps-blue",
  );
  await page
    .getByRole("button", { name: "Comfdex 标志", exact: true })
    .click({ clickCount: 3 });
  assert.equal(
    await page
      .getByRole("status")
      .filter({ hasText: "You are absolutely right!" })
      .count(),
    0,
  );
  checks.push(
    "Claude Easter egg is hidden until three logo clicks, exact requested text, absent in PS Blue",
  );
  await page.evaluate(() => {
    for (const id of ["codex", "ps-blue", "claude", "harness"])
      document.querySelector(`.theme-choice[data-theme="${id}"]`).click();
  });
  await page.waitForFunction(
    () =>
      document.documentElement.dataset.theme === "harness" &&
      JSON.parse(localStorage.getItem("comfdex.preview.v1")).config.theme ===
        "harness",
  );
  await page.reload();
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === "harness",
  );
  checks.push("Rapid successive switches persist the final theme");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(
    await page
      .locator(".app-shell")
      .evaluate((element) => getComputedStyle(element).transitionDuration),
    "0s",
  );
  checks.push("Theme transitions respect reduced motion");
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  checks.push("No browser errors and no external requests");
  // Render a standalone comparison sheet from the verified screenshots.
  const cards = await Promise.all(
    variants.map(async (theme) => {
      const png = (
        await readFile(path.join(output, `${theme.id}.png`))
      ).toString("base64");
      return `<article><div class="label"><i style="background:${theme.color}"></i><b>${theme.label}</b><span>${theme.caption}</span></div><img src="data:image/png;base64,${png}"></article>`;
    }),
  );
  const html = `<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><title>Comfdex 四套深色主题</title><style>*{box-sizing:border-box}body{margin:0;padding:28px;background:#101113;color:#eceef1;font:13px "Segoe UI","Microsoft YaHei",sans-serif}header{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:20px}h1{font-size:24px;font-weight:500;margin:0}header p{color:#8c939e;font-size:11px;margin:0}main{display:grid;grid-template-columns:1fr 1fr;gap:16px}article{border:1px solid #33373d;border-radius:8px;overflow:hidden}.label{padding:12px 14px;display:flex;align-items:center;gap:8px;background:#1b1d21}.label i{width:7px;height:7px;border-radius:50%;flex-shrink:0}.label b{font-weight:500;font-size:12px}.label span{margin-left:auto;color:#8c939e;font-size:10px}img{display:block;width:100%;height:auto}footer{font-size:10px;color:#7d8490;margin-top:18px}</style><header><h1>Comfdex · 四套深色主题</h1><p>一键切换 / 本机保存 / 同一个工作台</p></header><main>${cards.join("")}</main><footer>${version} · 界面预览 · Photoshop 未连接</footer></html>`;
  await writeFile(path.join(output, "四套主题预览.html"), html);
  const board = await context.newPage();
  await board.setViewportSize({ width: 1080, height: 1300 });
  await board.setContent(html);
  await board
    .locator("img")
    .evaluateAll((images) =>
      Promise.all(images.map((image) => image.decode())),
    );
  await board.screenshot({
    path: path.join(output, "四套主题对照.png"),
    fullPage: true,
    animations: "disabled",
  });
  const report = {
    passed: checks.length,
    checks,
    palettes,
    errors,
    externalRequests: external,
  };
  await writeFile(
    path.join(output, "主题验证.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { _electron } from "playwright";
import { desktopOutput as output } from "./desktop-paths.mjs";

const release = JSON.parse(await readFile(new URL("../src/release.json", import.meta.url), "utf8"));
const parts = release.version.split(".").map(Number);
const nextVersion = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;

const stage = await mkdtemp(path.join(os.tmpdir(), "comfdex-desktop-ui-"));
const local = path.join(stage, "reference.png");
const saved = path.join(stage, "output.png");
const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0YUAAAAASUVORK5CYII=",
  "base64",
);
await writeFile(local, bytes);
const launch = () =>
  _electron.launch({
    executablePath: path.join(output, "win-unpacked", "Comfdex Desktop.exe"),
    args: [`--user-data-dir=${path.join(stage, "settings")}`],
    env: {
      ...process.env,
      COMFDEX_DESKTOP_BACKGROUND: "1",
      COMFDEX_SKIP_INSTALL_REGISTRY: "1",
    },
    timeout: 30000,
  });
const windowPinned = ({ BrowserWindow }) =>
  BrowserWindow.getAllWindows()[0].isAlwaysOnTop();
let app;
try {
  app = await launch();
  const page = await app.firstWindow();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.getByRole("tab", { name: "云端生图", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.comfdexDesktop), true);
  assert.equal(await page.evaluate(() => typeof window.require), "undefined");

  // Verify titlebar drag region, pin no-drag alignment, wide sidebar and narrow layout.
  const wideLayout = await page.evaluate(() => {
    const titlebar = document.querySelector(".desktop-titlebar");
    const pin = document.querySelector("#window-pin");
    const nav = document.querySelector(".primary-nav");
    const header = document.querySelector(".app-header");
    return {
      titlebarRegion: getComputedStyle(titlebar).getPropertyValue("-webkit-app-region"),
      pinRegion: getComputedStyle(pin).getPropertyValue("-webkit-app-region"),
      titlebarRight: Math.round(titlebar.getBoundingClientRect().right),
      pinRight: Math.round(pin.getBoundingClientRect().right),
      pinWidth: Math.round(pin.getBoundingClientRect().width),
      navWidth: Math.round(nav.getBoundingClientRect().width),
      headerWidth: Math.round(header.getBoundingClientRect().width),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  });
  assert.equal(wideLayout.titlebarRegion, "drag");
  assert.equal(wideLayout.pinRegion, "no-drag");
  assert.ok(Math.abs(wideLayout.pinRight - wideLayout.titlebarRight) <= 1);
  assert.ok(wideLayout.pinWidth >= 40 && wideLayout.pinWidth <= 52);
  assert.ok(wideLayout.navWidth >= 144 && wideLayout.navWidth <= 220);
  assert.equal(wideLayout.scrollWidth, wideLayout.innerWidth);

  assert.equal(await app.evaluate(windowPinned), false);
  await page.getByRole("button", { name: "始终置顶", pressed: false }).click();
  await page.getByRole("button", { name: "始终置顶", pressed: true }).waitFor();
  assert.equal(await app.evaluate(windowPinned), true);

  // Verify narrow window transition without horizontal overflow.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(480, 720);
  });
  await page.waitForFunction(() => window.innerWidth <= 500);
  const narrowLayout = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    tabFlexDir: getComputedStyle(document.querySelector(".nav-tab")).flexDirection,
  }));
  assert.equal(narrowLayout.scrollWidth, narrowLayout.innerWidth);
  assert.equal(narrowLayout.tabFlexDir, "column");
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(1000, 800);
  });

  await app.evaluate(({ dialog }, { local, saved, image, repo, nextVer }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [local] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: saved });
    globalThis.checkedRequests = [];
    globalThis.fetch = async (url, init) => {
      const target = new URL(url);
      if (target.hostname === "api.github.com" && target.pathname === `/repos/${repo}/releases/latest`) {
        return Response.json({
          tag_name: `v${nextVer}`,
          name: `Comfdex ${nextVer}`,
          body: "联合更新测试说明",
          draft: false,
          prerelease: false,
          published_at: "2026-12-01T00:00:00Z",
          assets: [
            {
              name: `Comfdex-${nextVer}-PLUGINS.zip`,
              state: "uploaded",
              size: 1234,
              browser_download_url: `https://github.com/${repo}/releases/download/v${nextVer}/Comfdex-${nextVer}-PLUGINS.zip`,
            },
            {
              name: `Comfdex-${nextVer}-Windows-Update.zip`,
              state: "uploaded",
              size: 567890,
              browser_download_url: `https://github.com/${repo}/releases/download/v${nextVer}/Comfdex-${nextVer}-Windows-Update.zip`,
            },
          ],
        });
      }
      if (target.hostname !== "grsaiapi.com" || !target.pathname.endsWith("/api/generate"))
        throw Error("Unexpected network request in test: " + url);
      const payload = JSON.parse(init.body);
      globalThis.checkedRequests.push({ images: payload.images.length, model: payload.model });
      return Response.json({ id: "mock-1", status: "succeeded", results: [{ dataUrl: image }] });
    };
  }, {
    local,
    saved,
    image: `data:image/png;base64,${bytes.toString("base64")}`,
    repo: release.repository,
    nextVer: nextVersion,
  });

  // Verify unified update check on Desktop exposes the Auto Update button for the shared bundle.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "更新", exact: true }).click();
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await page.getByText(`发现新版本 ${nextVersion}`, { exact: true }).waitFor();
  await page.getByRole("button", { name: "自动更新", exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭设置", exact: true }).click();

  await page.evaluate(async () => {
    let sequence = 0;
    function call(op, payload) {
      return new Promise((resolve, reject) => {
        const id = `cd-123-${++sequence}`;
        const timeout = setTimeout(() => reject(Error(`Desktop IPC timed out at ${op}`)), 8000);
        const listener = ({ data }) => {
          if (data?.id !== id || data.direction !== "response") return;
          clearTimeout(timeout);
          window.removeEventListener("message", listener);
          return data.ok ? resolve(data.result) : reject(Error(data.error.message));
        };
        window.addEventListener("message", listener);
        window.uxpHost.postMessage({ channel: "comfdex:v1", direction: "request", id, op, payload });
      });
    }
    await call("state.patch", { config: { localOnly: false } });
    await call("api.key.set", { id: "grsai-default", key: "mock-desktop-key" });
    const status = await call("api.key.status", { id: "grsai-default" });
    if (!status.configured) throw Error("The desktop credential did not round-trip.");
  });
  await page.reload();
  await page.getByRole("tab", { name: "云端生图", exact: true }).click();
  await page.getByRole("button", { name: "打开本地图片", exact: true }).click();
  await page.locator(".cloud-reference-card").waitFor();
  assert.equal(await page.getByLabel("从 Photoshop 取图").isChecked(), false);
  await page.getByLabel("云端提示词").fill("Comfdex desktop test");
  await page.getByRole("button", { name: "生成图片", exact: true }).click();
  await page.getByAltText("云端生成结果").waitFor();
  await page.getByRole("button", { name: "保存图片", exact: true }).click();
  await page.getByText("图片已保存。", { exact: true }).waitFor();
  assert.deepEqual(await readFile(saved), bytes);
  assert.deepEqual(await app.evaluate(() => globalThis.checkedRequests), [
    { images: 1, model: "nano-banana-2" },
  ]);
  assert.deepEqual(errors, []);
  console.log("Packaged Electron passed startup, titlebar/layout checks, unified update detection, encrypted credential round-trip, local-image generation and file save.");
  await app.close();
  app = undefined;
  app = await launch();
  const reopened = await app.firstWindow();
  const pin = reopened.getByRole("button", { name: "始终置顶", pressed: true });
  await pin.waitFor();
  assert.equal(await app.evaluate(windowPinned), true);
  await pin.click();
  await reopened.getByRole("button", { name: "始终置顶", pressed: false }).waitFor();
  assert.equal(await app.evaluate(windowPinned), false);
  const preference = JSON.parse(await readFile(path.join(stage, "settings", "comfdex-window.json"), "utf8"));
  assert.equal(preference.alwaysOnTop, false);
  console.log("Always on top follows the titlebar pin button and persists across a real restart.");
} finally {
  await app?.close();
  await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPreviewServer } from "./preview.mjs";
import { createUpdateHost, fixtureRelease } from "./测试/update-host.mjs";

const { version } = JSON.parse(
  await readFile(new URL("../src/release.json", import.meta.url), "utf8"),
);
const parts = version.split(".").map(Number);
const newer = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
const server = createPreviewServer();
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser,
  page,
  closing = false,
  mode = "new",
  releaseFetches = 0;
const errors = [],
  checks = [];
const output = new URL("./测试结果/", import.meta.url);
await mkdir(output, { recursive: true });
try {
  browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--disable-gpu"],
  });
  page = await browser.newPage({ viewport: { width: 680, height: 920 } });
  page.on("pageerror", (error) => errors.push(error.message));
  const host = await createUpdateHost({
    fetcher: async () => {
      releaseFetches++;
      if (mode === "offline") throw Error("offline");
      if (mode === "unpublished") return new Response("", { status: 404 });
      const data = fixtureRelease(mode === "current" ? version : newer);
      if (mode === "no-asset") data.assets = [];
      return Response.json(data);
    },
    onResponse: (message) => {
      if (closing || !page || page.isClosed()) return;
      void page
        .evaluate(
          (data) => window.dispatchEvent(new MessageEvent("message", { data })),
          message,
        )
        .catch(() => {});
    },
  });
  await page.exposeFunction("__updatesHost", host.receive);
  await page.addInitScript(() => {
    window.uxpHost = {
      postMessage: (message) => {
        void window.__updatesHost(message);
      },
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("tab", { name: "更新", exact: true }).click();
  assert.equal(releaseFetches, 0);
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await page.getByText(`发现新版本 ${newer}`, { exact: true }).waitFor();
  assert.equal(releaseFetches, 1);
  assert.equal(await page.evaluate(() => window.releaseExecuted), undefined);
  await page.getByRole("button", { name: "自动更新", exact: true }).click();
  await page.getByText("正在启动更新程序…", { exact: true }).waitFor();
  assert.equal(host.launched.length, 1);
  assert.match(host.launched[0].path, /ComfdexUpdater\.exe$/);
  assert.equal(host.opened.length, 0);
  const active = JSON.parse(
    await (await host.folder.getEntry("comfdex-update-active.json")).read(),
  );
  const stage = await host.folder.getEntry(active.folder);
  const setStatus = async (phase, message, percent = 100) =>
    (await stage.getEntry("status.json")).write(
      JSON.stringify({ phase, message, percent, version: newer }),
    );
  await setStatus("downloading", "正在自动下载新版安装包…", 42);
  await page.getByRole("progressbar", { name: "更新下载进度" }).waitFor();
  await setStatus("waiting", "新版已下载并校验，请保存工作并退出 Photoshop。");
  await page
    .getByText("新版已下载并校验，请保存工作并退出 Photoshop。", {
      exact: true,
    })
    .waitFor();
  checks.push(
    "No startup request; real host bridge stages the bundled updater instead of opening a download page; download progress and waiting-for-Photoshop states are shown; notes render as text",
  );
  for (const width of [320, 400, 960]) {
    await page.setViewportSize({ width, height: 760 });
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    assert.equal(
      await page
        .locator(".connection-settings")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      true,
    );
    assert.equal(
      await page
        .locator("#settings-updates .settings-form-scroll")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      true,
    );
    if (width === 400)
      await page.screenshot({
        path: fileURLToPath(new URL(`插件更新_${version}.png`, output)),
        animations: "disabled",
      });
  }
  checks.push(
    "Update tab fits 320/400/960px and scrolls within the settings dialog",
  );
  await setStatus("cancelled", "更新已取消，原插件未改动。");
  await page.getByText("更新已取消，原插件未改动。", { exact: true }).waitFor();
  for (const item of [
    ["current", "当前已是最新版本"],
    ["no-asset", "该版本尚未附带插件安装包，请到发布页查看。"],
    ["unpublished", "暂未找到公开的正式版本，请确认仓库已公开并发布 Release。"],
    ["offline", "无法连接 GitHub，请检查网络，或打开项目主页手动查看。"],
  ]) {
    mode = item[0];
    await page.getByRole("button", { name: "检查更新", exact: true }).click();
    await page.getByText(item[1], { exact: true }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "自动更新", exact: true }).count(),
      0,
    );
  }
  checks.push(
    "Up-to-date, missing installation asset, unpublished release and offline states clear stale download controls",
  );
  const openedBefore = host.opened.length;
  await page.getByRole("button", { name: "项目主页", exact: true }).click();
  for (
    let deadline = Date.now() + 10000;
    host.opened.length === openedBefore && Date.now() < deadline;
  ) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await page.waitForFunction(
    () => !document.querySelector("#settings-updates button.primary-button:disabled"),
  );
  assert.equal(host.opened.at(-1), "https://github.com/Fu256-fx/Comfdex");
  assert.deepEqual(errors, []);
  checks.push(
    "Repository fallback remains available after failure; no page errors",
  );
  await writeFile(
    new URL("插件更新验证.json", output),
    JSON.stringify({ checks, errors, releaseFetches }, null, 2),
  );
  console.log(
    JSON.stringify({ passed: checks.length, checks, errors }, null, 2),
  );
} finally {
  closing = true;
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}

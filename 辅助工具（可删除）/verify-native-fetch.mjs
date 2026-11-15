import { build } from "esbuild";
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const compiled = await build({
  entryPoints: [
    fileURLToPath(new URL("../src/services/comfy-client.ts", import.meta.url)),
  ],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "ComfdexNetworkTest",
  platform: "browser",
  target: "chrome100",
});
const browser = await chromium.launch({
  channel: "msedge",
  headless: true,
  args: ["--disable-gpu"],
});
try {
  const page = await browser.newPage();
  // This one synthetic page exists only inside the headless browser. Backend routes and configuration are unchanged.
  await page.route("http://localhost:8189/comfdex-network-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Comfdex native fetch verification</title>",
    }),
  );
  await page.goto("http://localhost:8189/comfdex-network-test");
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  const result = await page.evaluate(async () => {
    let legacyError = "";
    try {
      const legacy = { fetcher: fetch };
      await legacy.fetcher("/system_stats");
    } catch (error) {
      legacyError = `${error.name}: ${error.message}`;
    }
    const client = new ComfdexNetworkTest.ComfyClient(
      "http://127.0.0.1:8189",
      "comfdex-native-fetch-test",
    );
    const started = performance.now();
    await client.health();
    const healthMs = Math.round(performance.now() - started);
    const nodes = await client.getNodes();
    return { legacyError, healthMs, nodeCount: Object.keys(nodes).length };
  });
  assert.match(result.legacyError, /Illegal invocation/);
  assert.ok(result.nodeCount > 0);
  await writeFile(
    new URL("./测试结果/原生fetch验证.json", import.meta.url),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser.close();
}

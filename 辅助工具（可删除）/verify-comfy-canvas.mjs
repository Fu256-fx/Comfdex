import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";

const graph = JSON.parse(
  await readFile(
    "D:/Comfyui/low memory/ComfyUI/user/default/workflows/Comfdex统一编辑_FLUX3_Qwen.json",
    "utf8",
  ),
);
const browser = await chromium.launch({
  channel: "msedge",
  headless: true,
  args: ["--disable-gpu"],
});
try {
  const page = await browser.newPage();
  await page.goto("http://localhost:8189", {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await page.waitForFunction(
    () =>
      window.comfyAPI?.app?.app?.graph?._nodes?.some((node) =>
        node.widgets?.some((widget) => widget.name === "seed"),
      ),
    undefined,
    { timeout: 60000 },
  );
  const results = await page.evaluate(async (data) => {
    const { app } = await import("/scripts/app.js");
    await app.loadGraphData(data);
    const results = [];
    for (const profile of data.extra.comfdex.profiles) {
      for (const selector of profile.selectors) {
        const node = app.graph.getNodeById(Number(selector.nodeId));
        const widget = node.widgets.find(
          (widget) => widget.name === selector.field,
        );
        if (!widget)
          throw Error(
            JSON.stringify({
              id: node.id,
              type: node.type,
              widgets: node.widgets.map((item) => ({
                name: item.name,
                type: item.type,
              })),
            }),
          );
        widget.value = selector.value;
      }
      const prompt = await app.graphToPrompt();
      const nodes = Object.values(prompt.output);
      results.push({
        id: profile.id,
        nodes: nodes.length,
        models: nodes
          .filter((node) => node.class_type === "UNETLoader")
          .map((node) => node.inputs.unet_name),
        images: nodes.filter((node) => node.class_type === "LoadImage").length,
        pe: nodes.some((node) => node.class_type === "LMFlux3TextGenerate"),
      });
    }
    return results;
  }, graph);
  for (const result of results) {
    assert.equal(result.models.length, 1, result.id);
    assert.match(
      result.models[0],
      result.id.startsWith("flux") ? /flux3/ : /qwen_image_2\.1/,
    );
    assert.equal(result.images, result.id.endsWith("multi") ? 2 : 1);
    assert.equal(
      result.pe,
      false,
      "PE defaults off and is pruned before browser submission",
    );
  }
  await writeFile(
    new URL("./测试结果/统一工作流/ComfyUI网页提交验证.json", import.meta.url),
    JSON.stringify(results, null, 2),
  );
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser.close();
}

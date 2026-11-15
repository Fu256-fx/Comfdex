import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "测试结果/统一工作流");
await mkdir(out, { recursive: true });
const bundle = path.join(here, "临时/workflow-verification.mjs");
await build({
  stdin: {
    contents:
      'export * from "../src/core/workflow-document"; export * from "../src/core/workflows"; export * from "../src/services/comfy-client";',
    resolveDir: here,
  },
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
});
const {
  ComfyClient,
  parseWorkflowDocument,
  selectWorkflowProfile,
  validateWorkflow,
} = await import(pathToFileURL(bundle));
const client = new ComfyClient(
  "http://127.0.0.1:8189",
  "comfdex-profile-verification",
);
await client.health();
const files = await client.listWorkflows();
assert.ok(
  files.some((file) => file.path === "Comfdex统一编辑_FLUX3_Qwen.json"),
);
const images = {};
for (const name of ["primary", "reference"]) {
  const form = new FormData();
  form.append(
    "image",
    new Blob([await readFile(path.join(out, `${name}.png`))], {
      type: "image/png",
    }),
    `comfdex-test-${name}.png`,
  );
  form.append("overwrite", "false");
  const response = await fetch("http://localhost:8189/upload/image", {
    method: "POST",
    body: form,
    redirect: "error",
  });
  assert.equal(response.status, 200);
  images[name] = (await response.json()).name;
}
const catalog = await client.getNodes();
const documents = [];
for (const file of files) {
  const document = parseWorkflowDocument(
    await client.readWorkflow(file.path),
    catalog,
  );
  documents.push({
    path: file.path,
    nodes: Object.keys(document.workflow).length,
    sdppp: document.descriptor.sdppp === true,
    profiles: document.descriptor.profiles?.length ?? 0,
  });
}
const document = parseWorkflowDocument(
  await client.readWorkflow("Comfdex统一编辑_FLUX3_Qwen.json"),
  catalog,
);
const results = [];
await writeFile(
  path.join(out, "发现与声明.json"),
  JSON.stringify(documents, null, 2),
);
for (const profile of document.descriptor.profiles) {
  const base = structuredClone(document.workflow);
  for (const control of profile.controls) {
    const node = base[control.nodeId];
    if (node.class_type === "LoadImage")
      node.inputs.image = /参考|第三/.test(control.label)
        ? images.reference
        : images.primary;
    if (/编辑要求/.test(control.label))
      node.inputs[control.field] =
        "Change the orange shirt to blue. Keep the same person, pose, camera angle and background.";
    if (/提示词增强/.test(control.label))
      node.inputs[control.field] = profile.id === "flux3-single";
  }
  base["6"].inputs.filename_prefix = `Comfdex验证/${profile.id}`;
  const selected = selectWorkflowProfile(base, profile);
  const validation = validateWorkflow(selected, catalog);
  assert.deepEqual(validation.errors, [], profile.id);
  const models = Object.values(selected)
    .filter((node) => node.class_type === "UNETLoader")
    .map((node) => node.inputs.unet_name);
  assert.equal(models.length, 1);
  assert.match(
    models[0],
    profile.id.startsWith("flux") ? /flux3/ : /qwen_image_2\.1/,
  );
  assert.equal(
    Object.values(selected).filter((node) => node.class_type === "LoadImage")
      .length,
    profile.id.endsWith("multi") ? 2 : 1,
  );
  if (profile.id.startsWith("qwen"))
    assert.equal(
      Object.values(selected).some(
        (node) => node.class_type === "LMFlux3TextGenerate",
      ),
      false,
    );
  await writeFile(
    path.join(out, `${profile.id}.json`),
    JSON.stringify(selected, null, 2),
  );
  const result = {
    id: profile.id,
    nodes: Object.keys(selected).length,
    model: models[0],
    validated: true,
  };
  if (process.argv.includes("--gpu")) {
    console.log(`Starting GPU ${profile.id} (${result.nodes} nodes)`);
    const started = Date.now();
    const { promptId } = await client.submit(selected, catalog);
    let outputs = [];
    let lastUpdate = 0;
    while (!outputs.length) {
      if (Date.now() - started > 20 * 60 * 1000)
        throw Error(
          `${profile.id} exceeded the test deadline, prompt ${promptId}`,
        );
      outputs = await client.getOutputs(promptId);
      if (Date.now() - lastUpdate > 30000) {
        console.log(
          `${profile.id} waiting ${Math.round((Date.now() - started) / 1000)}s`,
        );
        lastUpdate = Date.now();
      }
      if (!outputs.length)
        await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    for (const [index, asset] of outputs.entries())
      await writeFile(
        path.join(out, `${profile.id}-${index + 1}.png`),
        await client.download(asset),
      );
    result.promptId = promptId;
    result.elapsedMs = Date.now() - started;
    result.outputs = outputs;
    console.log(
      `Passed GPU ${profile.id} in ${Math.round(result.elapsedMs / 1000)}s`,
    );
  }
  results.push(result);
  await writeFile(
    path.join(out, "四分支验证.json"),
    JSON.stringify(results, null, 2),
  );
}
console.log(JSON.stringify({ discovered: documents, results }, null, 2));

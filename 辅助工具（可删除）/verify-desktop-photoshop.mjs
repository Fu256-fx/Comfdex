import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { desktopOutput } from "./desktop-paths.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const native = path.join(desktopOutput, "app", "native");
const worker = path.join(native, "ComfdexPhotoshopBridge.exe");
const execute = promisify(execFile);
const stage = await mkdtemp(path.join(os.tmpdir(), "comfdex-test-native-"));
const title = `Comfdex fixture ${Date.now()}`;
const other = `${title} alternate`;
let fixtureCreated = false;
const run = async (source) => {
  const script = path.join(stage, "fixture.jsx");
  await writeFile(script, source, "utf8");
  await execute(worker, [script], { windowsHide: true, timeout: 30000 });
};
const focus = (name) => `for (var i = 0; i < app.documents.length; i++) {
  if (app.documents[i].name === ${JSON.stringify(name)}) app.activeDocument = app.documents[i];
}`;
try {
  const bundle = path.join(stage, "bridge.cjs");
  const built = await build({
    stdin: {
      resolveDir: here,
      contents: [
        'export { DesktopPhotoshop } from "../src/desktop/photoshop";',
        'export { CloudJobs } from "../src/host/cloud-jobs";',
        'export { encodePng } from "../src/core/image-input";',
      ].join("\n"),
    },
    outfile: bundle, bundle: true, target: "node22", format: "cjs", platform: "node",
    nodePaths: [path.join(here, "node_modules")],
    write: false,
  });
  await writeFile(bundle, built.outputFiles[0].contents);
  const { DesktopPhotoshop, CloudJobs, encodePng } = createRequire(import.meta.url)(bundle);
  const photoshop = new DesktopPhotoshop(native, async () => stage);
  const previous = await photoshop.inspect("test");
  assert.equal(previous.connected, true, "Open Photoshop before testing this bridge.");
  if (process.env.COMFDEX_BACKGROUND_PS_TEST === "1" && previous.document)
    throw Error("Skipped background Photoshop test while another document is open.");
  fixtureCreated = true;
  await run(`
    var doc = app.documents.add(UnitValue(140,"px"), UnitValue(100,"px"), 72, ${JSON.stringify(title)},
      NewDocumentMode.RGB, DocumentFill.TRANSPARENT);
    doc.bitsPerChannel = BitsPerChannelType.SIXTEEN;
    var ink = new SolidColor();
    for (var x = 0; x < 140; x += 5) {
      ink.rgb.red = 55 + x;
      ink.rgb.green = 70 + Math.floor(x * 0.85);
      ink.rgb.blue = 85 + Math.floor(x * 0.70);
      doc.selection.select([[x,8],[x+5,8],[x+5,92],[x,92]]);
      doc.selection.fill(ink);
    }
    doc.selection.select([[12,12],[120,12],[60,80]]);
    doc.selection.feather(4);
  `);
  const initial = await photoshop.inspect("test");
  assert.equal(initial.document.name, title);
  const capture = await photoshop.capture("test", { kind: "selection", range: "auto", mask: "selection" }, true, true);
  assert.equal(capture.bitDepth, 16);
  assert.deepEqual(capture.region, initial.document.selection);
  assert.ok(capture.image16?.some((value) => value > 255), "Photoshop exports native 16-bit pixels.");
  assert.ok(capture.mask.some((value) => value === 0));
  assert.ok(capture.mask.some((value) => value === 255));
  assert.ok(capture.mask.some((value) => value > 0 && value < 255), "The feathered boundary remains fractional.");
  assert.deepEqual((await photoshop.inspect("test")).document.selection, initial.document.selection);

  const { width, height } = capture.region;
  const corrected = capture.image.slice();
  for (let index = 0; index < corrected.length; index += 4) {
    corrected[index] = Math.min(255, corrected[index] + 16);
    corrected[index + 1] = Math.max(0, corrected[index + 1] - 12);
  }
  await run(`app.documents.add(UnitValue(80,"px"), UnitValue(80,"px"), 72, ${JSON.stringify(other)},
    NewDocumentMode.RGB, DocumentFill.WHITE);`);
  const options = { naturalColor: true, colorReference: {
    sample: { data: capture.image, width, height, components: 4 },
  } };
  for (const mode of ["precisionCurves", "actionLayers"]) {
    let color;
    assert.ok(await photoshop.writeResult("test", capture.document,
      capture.region, { width, height, pixels: corrected }, `Comfdex test ${mode}`,
      { ...options, naturalColorSettings: { mode, colorStrength: 100, toneStrength: 100, atmosphere: 0, selectAdjustment: false },
        onNaturalColor(result) { color = result; } }));
    assert.equal(color.status, "applied", color.reason);
    assert.ok(color.layerIds.length > 0, "The returned correction remains an adjustment layer.");
  }
  assert.equal((await photoshop.inspect("test")).document.name, other, "The unrelated active document is restored.");
  await run(focus(title));
  assert.deepEqual((await photoshop.inspect("test")).document.selection,
    initial.document.selection, "Read and write preserve the Photoshop selection.");
  await run(`
    var doc = app.activeDocument;
    var count = 0;
    var C = charIDToTypeID;
    var resultGroups = 0;
    function checkLayers(layers, insideResult) {
    for (var i = 0; i < layers.length; i++) {
      var layer = layers[i];
      if (layer.typename === "LayerSet") {
        if (insideResult) throw new Error("One result group was inserted inside another.");
        if (String(layer.blendMode) !== "BlendMode.NORMAL") throw new Error("The result group is not isolated.");
        resultGroups++;
        checkLayers(layer.layers, true);
        continue;
      }
      if (String(layer.kind) !== "LayerKind.CURVES") continue;
      if (!insideResult) throw new Error("The adjustment was created outside its result group.");
      var ref = new ActionReference();
      ref.putIdentifier(C("Lyr "), layer.id);
      var descriptor = executeActionGet(ref);
      var values = descriptor.getList(stringIDToTypeID("adjustment")).getObjectValue(0);
      var curves = values.getList(C("Adjs"));
      for (var j = 0; j < curves.count; j++) {
        var points = curves.getObjectValue(j).getList(C("Crv "));
        for (var k = 0; k < points.count; k++) {
          var point = points.getObjectValue(k);
          if (Math.abs(point.getDouble(C("Hrzn")) - point.getDouble(C("Vrtc"))) > 0.5) count++;
        }
      }
    }
    }
    checkLayers(doc.layers, false);
    if (resultGroups !== 2) throw new Error("Both results must have separate adjustment groups.");
    if (!count) throw new Error("Photoshop dropped the computed color curve points.");
  `);
  console.log("Photoshop native bridge passed 16-bit capture, feathered mask, original-document target and both color modes.");
  const countPath = path.join(stage, "layer-count.txt");
  async function countLayers() {
    await run(`
      if (app.activeDocument.name !== ${JSON.stringify(title)}) throw Error("Test document changed");
      var countFile = new File(${JSON.stringify(countPath)});
      countFile.open("w");
      countFile.write(String(app.activeDocument.layers.length));
      countFile.close();
    `);
    const count = Number(await readFile(countPath, "utf8"));
    assert.ok(Number.isSafeInteger(count) && count > 0);
    return count;
  }
  const before = await countLayers();
  const png = encodePng(corrected, width, height, 4);
  const dataUrl = "data:image/png;base64," + Buffer.from(png).toString("base64");
  let reads = 0;
  const pool = new CloudJobs(photoshop, {
    async write(bytes, name) {
      const nativePath = path.join(stage, name);
      await writeFile(nativePath, bytes);
      return { nativePath };
    },
    async readFile(file) {
      reads++;
      return new Uint8Array(await readFile(file.nativePath));
    },
  }, async () => ({
    baseUrl: "https://test.invalid",
    startImage: async ({requestId}) => ({id: requestId, status: "succeeded", results: [{dataUrl}]}),
  }), photoshop.cloudOutput("test"), 1);
  const [old] = ["first", "second", "third"].map(requestId => pool.start({
    requestId, serviceId: "fixture", modelId: "test", prompt: "", aspectRatio: "1:1", imageSize: "1K",
  }, { document: capture.document, bounds: capture.region, mask: capture.mask }));
  for (let i = 0; i < 200 && pool.hasActive(); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(pool.list().map(job => job.status), ["completed", "completed", "completed"]);
  const paste = () => pool.writeSelection(old.id, "return-" + old.id, "test");
  const [a, b] = await Promise.all([paste(), paste()]);
  assert.equal(a.documentId, capture.document.id);
  assert.equal(a.layerId, b.layerId);
  assert.equal((await paste()).layerId, a.layerId);
  assert.equal(reads, 1);
  assert.equal(await countLayers(), before + 1);
  console.log("Evicted cloud result passed disk reload and repeated Photoshop paste with exactly one new layer.");
} finally {
  try {
    if (fixtureCreated) await run(`for (var i = app.documents.length - 1; i >= 0; i--) {
      var doc = app.documents[i];
      if (doc.name === ${JSON.stringify(title)} || doc.name === ${JSON.stringify(other)}) {
        app.activeDocument = doc;
        doc.close(SaveOptions.DONOTSAVECHANGES);
      }
    }`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

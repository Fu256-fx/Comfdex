import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { decodeBase64, encodeBase64 } from "../../src/core/base64";
import {
  captureBounds,
  defaultImageInput,
  encodePng,
  placePixels,
} from "../../src/core/image-input";
import { captureInput, readInput } from "../../src/host/images";
import { AppError, readableError } from "../../src/core/errors";
import {
  bindCapturedInput,
  declaredWorkflowControls,
  hasMissingOutfitReference,
  prepareBasicWorkflow,
  selectWorkflowProfile,
  updateWorkflowInput,
} from "../../src/core/workflow-document";
import { tools, resolveToolWorkflow } from "../../src/ui/catalog";
import { validateWorkflow } from "../../src/core/workflows";
import type { ApiWorkflow, DocumentRef, NodeCatalog } from "../../src/types";

test("Base64 image transport matches native bytes across padding, offset views and chunk boundaries", () => {
  const data = Uint8Array.from({ length: 1024 * 1024 + 25 }, (_, index) => (index * 73) & 255);
  for (const length of [0, 1, 2, 3, 4, 6142, 6143, 6144, 6145, 6146, 12288, 12289, 1048577]) {
    const bytes = data.subarray(17, 17 + length);
    const encoded = encodeBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString("base64"));
    if (length) assert.deepEqual(decodeBase64(encoded), bytes);
  }
});
const document: DocumentRef = {
  id: 7,
  sessionId: "test",
  name: "fixture",
  width: 10,
  height: 8,
  layerIds: [9],
  selection: { x: 2, y: 1, width: 3, height: 2 },
  activeLayerBounds: { x: -1, y: 2, width: 5, height: 3 },
};
function decode(png: Uint8Array) {
  const chunks: Buffer[] = [];
  const input = Buffer.from(png);
  assert.deepEqual(
    [...input.subarray(0, 8)],
    [137, 80, 78, 71, 13, 10, 26, 10],
  );
  let width = 0,
    height = 0,
    color = 0;
  for (let cursor = 8; cursor < input.length; ) {
    const size = input.readUInt32BE(cursor);
    const name = input.toString("ascii", cursor + 4, cursor + 8);
    const data = input.subarray(cursor + 8, cursor + 8 + size);
    if (name === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      color = data[9];
    }
    if (name === "IDAT") chunks.push(data);
    cursor += size + 12;
  }
  return {
    width,
    height,
    color,
    rows: [...inflateSync(Buffer.concat(chunks))],
  };
}
test("image inputs default to current selection and fall back to the canvas without a selection", () => {
  assert.equal(defaultImageInput().kind, "selection");
  assert.deepEqual(
    captureBounds(document, defaultImageInput()),
    document.selection,
  );
  assert.deepEqual(
    captureBounds({ ...document, selection: null }, defaultImageInput()),
    { x: 0, y: 0, width: 10, height: 8 },
  );
  assert.deepEqual(
    captureBounds(document, { ...defaultImageInput(), range: "layer" }),
    { x: 0, y: 2, width: 4, height: 3 },
  );
});
test("trimmed RGBA and feathered grayscale masks retain offsets, color and opacity in valid PNG buffers", () => {
  const target = { x: 2, y: 1, width: 3, height: 1 };
  const pixels = placePixels(
    new Uint8Array([20, 40, 60, 128]),
    1,
    1,
    4,
    { x: 3, y: 1, width: 1, height: 1 },
    target,
  );
  assert.deepEqual([...pixels], [0, 0, 0, 0, 20, 40, 60, 128, 0, 0, 0, 0]);
  const png = decode(encodePng(pixels, 3, 1, 4));
  assert.equal(png.color, 6);
  assert.deepEqual(png.rows, [0, ...pixels]);
  const mask = placePixels(
    new Uint16Array([0, 32768, 65535]),
    3,
    1,
    1,
    target,
    target,
    true,
  );
  assert.deepEqual([...mask], [0, 128, 255]);
  assert.deepEqual(decode(encodePng(mask, 3, 1, 1)).rows, [0, 0, 128, 255]);
});
test("Photoshop capture reads the chosen range and mask, disposes native images, and uploads only aligned PNGs", async () => {
  const uploads: Uint8Array[] = [];
  let disposed = 0;
  const psDocument = {
    id: 7,
    title: "fixture",
    width: 10,
    height: 8,
    selection: { bounds: { left: 2, top: 1, right: 5, bottom: 3 } },
    activeLayers: [
      { id: 9, boundsNoEffects: { left: 0, top: 0, right: 10, bottom: 8 } },
    ],
  };
  const bitmap = (components: number) => ({
    sourceBounds: { left: 2, top: 1, right: 5, bottom: 3 },
    imageData: {
      width: 3,
      height: 2,
      components,
      getData: async () => new Uint8Array(3 * 2 * components).fill(128),
      dispose() {
        disposed++;
      },
    },
  });
  const photoshop = {
    app: { documents: [psDocument], activeDocument: psDocument },
    core: { executeAsModal: async (run: () => Promise<unknown>) => run() },
    imaging: {
      getPixels: async (options: any) => {
        assert.deepEqual(options.sourceBounds, {
          left: 2,
          top: 1,
          right: 5,
          bottom: 3,
        });
        return bitmap(4);
      },
      getSelection: async () => bitmap(1),
    },
  };
  const client: any = {
    uploadImage: async (bytes: Uint8Array, name: string) => {
      uploads.push(bytes);
      return name;
    },
  };
  const result = await captureInput(
    photoshop,
    "test",
    defaultImageInput(),
    client,
  );
  assert.equal(disposed, 2);
  assert.equal(uploads.length, 2);
  assert.deepEqual(
    [decode(uploads[0]).width, decode(uploads[0]).height],
    [3, 2],
  );
  assert.equal(decode(uploads[1]).color, 0);
  assert.equal(result.noSelection, false);
  assert.ok(result.mask?.endsWith("-mask.png"));
});
test("switching documents captures full native context above 40MP with fresh selection coordinates", async () => {
  const small = {
    id: 7,
    title: "small",
    width: 10,
    height: 8,
    activeLayers: [{ id: 9 }],
    selection: { bounds: { left: 2, top: 1, right: 5, bottom: 3 } },
  };
  const large = {
    id: 17,
    title: "large",
    width: 9540,
    height: 5366,
    activeLayers: [{ id: 19 }],
    selection: { bounds: { left: 9535, top: 5359, right: 9539, bottom: 5362 } },
  };
  const calls: number[] = [];
  let disposed = 0;
  const app = { documents: [small, large], activeDocument: small };
  function bitmap(options: any, mask: boolean) {
    const doc = app.activeDocument;
    calls.push(options.documentID);
    assert.equal(options.documentID, doc.id);
    assert.equal(options.targetSize, undefined);
    assert.deepEqual(options.sourceBounds, {
      left: 0,
      top: 0,
      right: doc.width,
      bottom: doc.height,
    });
    const { left, top } = doc.selection.bounds;
    return {
      sourceBounds: { left, top, right: left + 1, bottom: top + 1 },
      imageData: {
        width: 1,
        height: 1,
        components: mask ? 1 : 3,
        getData: async () => new Uint8Array(mask ? [128] : [10, 20, 30]),
        dispose: () => disposed++,
      },
    };
  }
  const photoshop = {
    app,
    core: { executeAsModal: async (run: () => Promise<unknown>) => run() },
    imaging: {
      getPixels: async (options: any) => bitmap(options, false),
      getSelection: async (options: any) => bitmap(options, true),
    },
  };
  const options = { ...defaultImageInput(), range: "document" as const };
  const first = await readInput(photoshop, "test", options);
  app.activeDocument = large;
  const next = await readInput(photoshop, "test", options);
  assert.deepEqual(calls, [7, 7, 17, 17]);
  assert.equal(first.document.id, 7);
  assert.equal(next.document.id, 17);
  assert.deepEqual(next.document.layerIds, [19]);
  assert.deepEqual(next.document.selection, {
    x: 9535,
    y: 5359,
    width: 4,
    height: 3,
  });
  assert.deepEqual(next.region, { x: 0, y: 0, width: 9540, height: 5366 });
  assert.equal(next.image.length, 9540 * 5366 * 4);
  assert.equal(next.mask!.length, 9540 * 5366);
  const offset = 5359 * 9540 + 9535;
  assert.deepEqual(
    [...next.image.subarray(offset * 4, offset * 4 + 4)],
    [10, 20, 30, 255],
  );
  assert.equal(next.mask![offset], 128);
  assert.equal(next.mask![offset - 1], 0);
  assert.equal(disposed, 4);
});
test("capture retains callback errors even when the native modal bridge drops their details", async () => {
  const original = new AppError("PS_PIXELS", "所选来源没有可读取的像素。");
  let disposed = 0;
  const doc = {
    id: 7,
    title: "fixture",
    width: 2,
    height: 2,
    activeLayers: [],
  };
  const photoshop = {
    app: { documents: [doc], activeDocument: doc },
    core: {
      executeAsModal: async (run: () => Promise<unknown>) => {
        try {
          return await run();
        } catch {
          throw undefined;
        }
      },
    },
    imaging: {
      getPixels: async () => ({
        imageData: {
          getData: async () => {
            throw original;
          },
          dispose: () => disposed++,
        },
      }),
    },
  };
  await assert.rejects(
    readInput(photoshop, "test", defaultImageInput()),
    (error) => error === original,
  );
  assert.equal(disposed, 1);
  photoshop.app.documents = [];
  await assert.rejects(
    readInput(photoshop, "test", defaultImageInput()),
    (error: any) => error.code === "PS_DOCUMENT",
  );
  const modalBusy = new Error("Another plugin holds the modal scope");
  photoshop.core.executeAsModal = async () => {
    throw modalBusy;
  };
  await assert.rejects(
    readInput(photoshop, "test", defaultImageInput()),
    (error) => error === modalBusy,
  );
});
test("native string errors keep their diagnostic text and redact credentials", () => {
  assert.equal(
    readableError("  Photoshop pixel read failed  "),
    "Photoshop pixel read failed",
  );
  assert.equal(
    readableError("Bearer secret sk-private123"),
    "Bearer [已隐藏] [Key 已隐藏]",
  );
  assert.equal(readableError(undefined), "操作未完成，请检查连接或重新尝试。");
});
test("basic tools resolve requested workflows and expose only explicitly declared controls", () => {
  const files = [
    "Qwen抠图",
    "Qwen一键扩图",
    "Qwen一键移除",
    "Comfdex统一编辑_FLUX3_Qwen",
    "Comfdex_Qwen2.1二次打光",
    "Comfdex_影视辉光",
    "Comfdex_吻君自然光雾",
    "一键换衣",
  ].map((name) => ({ path: `${name}.json`, size: 1, modified: 1 }));
  assert.equal(tools.length, 10);
  assert.equal(resolveToolWorkflow(tools.find(({id})=>id==="atmosphere")!, files)?.path,"Comfdex_吻君自然光雾.json");
  assert.equal(resolveToolWorkflow(tools.find(({ id }) => id === "relight")!, files)?.path, "Comfdex_Qwen2.1二次打光.json");
  assert.equal(resolveToolWorkflow(tools.find(({ id }) => id === "glow")!, files)?.path, "Comfdex_影视辉光.json");
  assert.equal(resolveToolWorkflow(tools.find(({ id }) => id === "outfit")!, files)?.path, "一键换衣.json");
  assert.equal(
    resolveToolWorkflow(tools.find((tool) => tool.id === "cutout")!, files)
      ?.path,
    "Qwen抠图.json",
  );
  assert.equal(
    resolveToolWorkflow(tools.find((tool) => tool.id === "upscale")!, files),
    undefined,
  );
  const workflow: ApiWorkflow = {
    "1": {
      class_type: "LoadImage",
      inputs: { image: "" },
      _meta: { title: "#01. 输入图片" },
    },
    "2": {
      class_type: "CLIPLoader",
      inputs: { clip_name: "internal" },
      _meta: { title: ".内部编码器" },
    },
  };
  assert.deepEqual(
    declaredWorkflowControls(workflow).map((control) => control.nodeId),
    ["1"],
  );
});
test("outfit captures the person separately from its declared clothing reference", () => {
  const workflow: ApiWorkflow = {
    "1": { class_type: "LoadImage", inputs: { image: "" } },
    "2": { class_type: "LoadImage", inputs: { image: "" } },
    "3": {
      class_type: "ImageCompositeMasked",
      inputs: { destination: ["1", 0], source: ["2", 0], mask: ["1", 1] },
    },
  };
  const prepared = prepareBasicWorkflow({
    workflow,
    descriptor: { controls: [{ nodeId: "2", field: "image", label: "衣服参考图" }] },
  }, "outfit");
  const controls = prepared.descriptor.controls!;
  assert.deepEqual(controls.map(({ nodeId }) => nodeId), ["1", "2"]);
  assert.equal(hasMissingOutfitReference(workflow, controls), true);
  const referenced = updateWorkflowInput(workflow, "2", "image", "clothing.png");
  assert.equal(hasMissingOutfitReference(referenced, controls), false);
  const bound = bindCapturedInput(referenced, controls[0].nodeId, "image", {
    image: "person.png",
    mask: "person-selection.png",
    document,
    bounds: document.selection!,
    noSelection: false,
  });
  const graph = selectWorkflowProfile(bound);
  assert.equal(graph["1"].inputs.image, "person.png");
  assert.equal(graph["2"].inputs.image, "clothing.png");
  assert.deepEqual(graph["3"].inputs.mask, ["comfdex_mask_1", 0]);
});
test("captured masks connect to mask consumers while keeping image RGB and the source graph intact", () => {
  const graph: ApiWorkflow = {
    "1": { class_type: "LoadImage", inputs: { image: "original.png" } },
    "2": {
      class_type: "MaskConsumer",
      inputs: { image: ["1", 0], mask: ["1", 1] },
    },
  };
  const bound = bindCapturedInput(graph, "1", "image", {
    image: "capture.png",
    mask: "selection.png",
    document,
    bounds: document.selection!,
    noSelection: false,
  });
  const prepared = selectWorkflowProfile(bound);
  assert.deepEqual(prepared["2"].inputs.image, ["1", 0]);
  assert.deepEqual(prepared["2"].inputs.mask, ["comfdex_mask_1", 0]);
  assert.equal(prepared.comfdex_mask_1.inputs.channel, "red");
  assert.deepEqual(selectWorkflowProfile(prepared), prepared);
  assert.equal(
    updateWorkflowInput(bound, "1", "image", "other.png")["1"]._meta
      ?.comfdex_mask,
    undefined,
  );
  assert.equal(graph["1"].inputs.image, "original.png");
});
test("ComfdexLoadImage16 accepts newly uploaded filenames and file_path, and ComfdexSaveImage16 counts as output", () => {
  const catalog: NodeCatalog = {
    ComfdexLoadImage16: {
      input: {
        required: { image: [["", "old.png"]] },
        optional: { file_path: ["STRING"] },
      },
      output: ["IMAGE", "MASK"],
    },
    ComfdexSaveImage16: {
      output_node: true,
      input: {
        required: { images: ["IMAGE"], filename_prefix: ["STRING"] },
      },
      output: ["IMAGE"],
    },
  };
  const uploadedGraph: ApiWorkflow = {
    "1": {
      class_type: "ComfdexLoadImage16",
      inputs: { image: "fresh-upload-16bit.png", file_path: "" },
    },
    "2": {
      class_type: "ComfdexSaveImage16",
      inputs: { images: ["1", 0], filename_prefix: "Comfdex/16bit" },
    },
  };
  const resUploaded = validateWorkflow(uploadedGraph, catalog);
  assert.equal(resUploaded.valid, true, resUploaded.errors.join("; "));
  assert.deepEqual(resUploaded.outputs, ["2"]);

  const directPathGraph: ApiWorkflow = {
    "1": {
      class_type: "ComfdexLoadImage16",
      inputs: { image: "", file_path: "D:/photos/master16.tif" },
    },
    "2": {
      class_type: "ComfdexSaveImage16",
      inputs: { images: ["1", 0], filename_prefix: "Comfdex/16bit" },
    },
  };
  const resDirect = validateWorkflow(directPathGraph, catalog);
  assert.equal(resDirect.valid, true, resDirect.errors.join("; "));

  const offlineRes = validateWorkflow(uploadedGraph);
  assert.equal(offlineRes.valid, true);
  assert.deepEqual(offlineRes.outputs, ["2"]);
});

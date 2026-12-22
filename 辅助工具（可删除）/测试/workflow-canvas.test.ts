import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseWorkflowDocument,
  readWorkflowDescriptor,
  selectWorkflowProfile,
} from "../../src/core/workflow-document";
import { validateWorkflow } from "../../src/core/workflows";
import type { ApiWorkflow, NodeCatalog } from "../../src/types";

test("invalid Comfdex controls identify the branch, node and field", () => {
  assert.throws(() => readWorkflowDescriptor({
    declaration: "comfdex",
    schemaVersion: 1,
    profiles: [{ id: "qwen", controls: [{ nodeId: "42", field: "steps", label: "步数" }] }],
  }, {}, false), /profiles\[0\]\.controls.*分支 qwen.*节点 42，字段 steps/);
});

test("selection-mask injection preserves native source transparency for alpha restoration", () => {
  const workflow: ApiWorkflow = {
    "1": {
      class_type: "LoadImage",
      inputs: { image: "captured.png" },
      _meta: { comfdex_mask: "selection.png" },
    },
    "2": {
      class_type: "LMSeedVR2Finish",
      inputs: { image: ["1", 0], reference: ["1", 0], alpha: ["1", 1], strength: .3 },
    },
    "3": {
      class_type: "JoinImageWithAlpha",
      inputs: { image: ["1", 0], alpha: ["1", 1] },
    },
    "4": {
      class_type: "SetLatentNoiseMask",
      inputs: { samples: ["5", 0], mask: ["1", 1] },
    },
    "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  };
  const before = JSON.stringify(workflow);
  for (const preserveBranches of [false, true]) {
    const graph = selectWorkflowProfile(workflow, undefined, { preserveBranches });
    assert.deepEqual(graph["2"].inputs.alpha, ["1", 1]);
    assert.deepEqual(graph["3"].inputs.alpha, ["1", 1]);
    assert.deepEqual(graph["4"].inputs.mask, ["comfdex_mask_1", 0]);
    assert.deepEqual(graph.comfdex_mask_1.inputs, { image: "selection.png", channel: "red" });
    assert.equal(JSON.stringify(workflow), before);
  }
});

test("alpha-only image branches do not load a Photoshop selection mask", () => {
  const workflow: ApiWorkflow = {
    "1": { class_type: "LoadImage", inputs: { image: "rgba.png" }, _meta: { comfdex_mask: "white-selection.png" } },
    "2": { class_type: "LMSeedVR2Finish", inputs: { image: ["1", 0], reference: ["1", 0], alpha: ["1", 1], strength: 0 } },
    "3": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "upscale" } },
  };
  const graph = selectWorkflowProfile(workflow);
  assert.deepEqual(graph["2"].inputs.alpha, ["1", 1]);
  assert.equal(graph.comfdex_mask_1, undefined);
});

const catalog: NodeCatalog = {
  Source: { input: {}, output: ["IMAGE", "MASK"] },
  SaveImage: { input: { required: { images: ["IMAGE"] } }, output_node: true },
  SaveText: { input: { required: { text: ["STRING"] } }, output_node: true },
  "easy showAnything": {
    input: { optional: { anything: ["*"] } },
    output: ["*"],
    output_node: true,
  },
  "Seed (rgthree)": { input: { required: { seed: ["INT"] } }, output: ["INT"] },
  "Power Lora Loader (rgthree)": {
    input: { optional: { model: ["MODEL"], clip: ["CLIP"] } },
    output: ["MODEL", "CLIP"],
  },
};

function parse(
  nodes: unknown[],
  links: unknown[][] = [],
  extraCatalog = catalog,
) {
  return parseWorkflowDocument(JSON.stringify({ nodes, links }), extraCatalog)
    .workflow;
}

const source = { id: 1, type: "Source" };
const output = {
  id: 3,
  type: "SaveImage",
  inputs: [{ name: "images", type: "IMAGE", link: 2 }],
};

test("canvas bypass chains and reroutes reconnect without changing the saved canvas", () => {
  const canvas = {
    nodes: [
      source,
      {
        id: 2,
        type: "MissingBypassedDependency",
        mode: 4,
        inputs: [{ name: "image", type: "IMAGE", link: 1 }],
        outputs: [{ type: "IMAGE" }],
      },
      { id: 4, type: "Reroute", inputs: [{ name: "", type: "*", link: 3 }] },
      output,
      { id: 5, type: "Fast Groups Bypasser (rgthree)", widgets_values: [true] },
      { id: 6, type: "Note", widgets_values: ["help"] },
    ],
    links: [
      [1, 1, 0, 2, 0, "IMAGE"],
      [3, 2, 0, 4, 0, "IMAGE"],
      [2, 4, 0, 3, 0, "IMAGE"],
    ],
  };
  const before = structuredClone(canvas);
  const workflow = parseWorkflowDocument(
    JSON.stringify(canvas),
    catalog,
  ).workflow;
  assert.deepEqual(Object.keys(workflow), ["1", "3"]);
  assert.deepEqual(workflow["3"].inputs.images, ["1", 0]);
  assert.deepEqual(canvas, before);
});

test("bypass prefers the compatible same-index input over earlier matches", () => {
  const workflow = parse(
    [
      source,
      { id: 4, type: "Source" },
      {
        id: 2,
        type: "Bypass",
        mode: 4,
        inputs: [
          { name: "first", type: "IMAGE", link: 1 },
          { name: "second", type: "IMAGE", link: 3 },
        ],
        outputs: [{ type: "MASK" }, { type: "IMAGE" }],
      },
      output,
    ],
    [
      [1, 1, 0, 2, 0, "IMAGE"],
      [3, 4, 0, 2, 1, "IMAGE"],
      [2, 2, 1, 3, 0, "IMAGE"],
    ],
  );
  assert.deepEqual(workflow["3"].inputs.images, ["4", 0]);
});

test("bypass prefers exact target type over a wildcard fallback", () => {
  const workflow = parse(
    [
      source,
      { id: 4, type: "Source" },
      {
        id: 2,
        type: "Bypass",
        mode: 4,
        inputs: [
          { name: "mask", type: "MASK" },
          { name: "any", type: "*", link: 3 },
          { name: "image", type: "IMAGE", link: 1 },
        ],
        outputs: [{ type: "IMAGE" }],
      },
      output,
    ],
    [
      [1, 1, 0, 2, 2, "IMAGE"],
      [3, 4, 0, 2, 1, "IMAGE"],
      [2, 2, 0, 3, 0, "IMAGE"],
    ],
  );
  assert.deepEqual(workflow["3"].inputs.images, ["1", 0]);
});

test("bypass accepts comma-separated compatible types", () => {
  const workflow = parse(
    [
      source,
      {
        id: 2,
        type: "Bypass",
        mode: 4,
        inputs: [
          { name: "mask", type: "MASK" },
          { name: "image", type: "IMAGE,MASK", link: 1 },
        ],
        outputs: [{ type: "IMAGE" }],
      },
      output,
    ],
    [
      [1, 1, 0, 2, 1, "IMAGE"],
      [2, 2, 0, 3, 0, "IMAGE"],
    ],
  );
  assert.deepEqual(workflow["3"].inputs.images, ["1", 0]);
});

test("an unconnected preferred bypass input is not replaced with a different connected input", () => {
  const workflow = parse(
    [
      source,
      {
        id: 2,
        type: "Bypass",
        mode: 4,
        inputs: [
          { name: "preferred", type: "IMAGE" },
          { name: "other", type: "IMAGE", link: 1 },
        ],
        outputs: [{ type: "IMAGE" }],
      },
      output,
    ],
    [
      [1, 1, 0, 2, 1, "IMAGE"],
      [2, 2, 0, 3, 0, "IMAGE"],
    ],
  );
  assert.equal(workflow["3"].inputs.images, undefined);
  assert.equal(workflow["1"], undefined);
});

test("muted inputs and bypassed image loaders produce no dangling reference", () => {
  for (const node of [
    { id: 2, type: "Source", mode: 2 },
    {
      id: 2,
      type: "LoadImage",
      mode: 4,
      inputs: [],
      outputs: [{ type: "IMAGE" }],
    },
  ]) {
    const workflow = parse([node, output], [[2, 2, 0, 3, 0, "IMAGE"]]);
    assert.deepEqual(Object.keys(workflow), ["3"]);
    assert.deepEqual(workflow["3"].inputs, {});
  }
});

test("reachable bypass cycles and missing or misdirected links report an import error", () => {
  const bypass = {
    id: 2,
    type: "Bypass",
    mode: 4,
    inputs: [{ name: "image", type: "IMAGE", link: 1 }],
    outputs: [{ type: "IMAGE" }],
  };
  assert.throws(
    () =>
      parse(
        [bypass, output],
        [
          [1, 2, 0, 2, 0, "IMAGE"],
          [2, 2, 0, 3, 0, "IMAGE"],
        ],
      ),
    /循环/,
  );
  assert.throws(
    () => parse([bypass, output], [[2, 2, 0, 3, 0, "IMAGE"]]),
    /连线不完整/,
  );
  assert.throws(
    () => parse([source, output], [[2, 1, 0, 3, 1, "IMAGE"]]),
    /连线不完整/,
  );
  assert.throws(
    () => parse([output], [[2, 99, 0, 3, 0, "IMAGE"]]),
    /不存在的节点/,
  );
});

test("unreachable helpers and missing dependencies do not pull in orphan branches", () => {
  const workflow = parse(
    [
      source,
      output,
      {
        id: 4,
        type: "MissingDependency",
        inputs: [{ name: "image", link: 99 }],
      },
      { id: 5, type: "Image Comparer (rgthree)", widgets_values: [[]] },
    ],
    [[2, 1, 0, 3, 0, "IMAGE"]],
  );
  assert.deepEqual(Object.keys(workflow), ["1", "3"]);
  assert.throws(
    () =>
      parse(
        [{ id: 1, type: "MissingDependency" }, output],
        [[2, 1, 0, 3, 0, "IMAGE"]],
      ),
    /核对依赖/,
  );
});

test("legacy seed widgets ignore their frontend-only buttons", () => {
  const workflow = parse([
    { id: 1, type: "Seed (rgthree)", widgets_values: [-1, "", "", ""] },
  ]);
  assert.deepEqual(workflow["1"].inputs, { seed: -1 });
});

test("Power Lora Loader serializes dynamic lora objects in saved order", () => {
  const lora = {
    on: true,
    lora: "test.safetensors",
    strength: 0.7,
    strengthTwo: 0.5,
  };
  const disabled = { on: false, lora: "off.safetensors", strength: 1 };
  const workflow = parse([
    {
      id: 1,
      type: "Power Lora Loader (rgthree)",
      widgets_values: [{ type: "header" }, lora, disabled, ""],
    },
  ]);
  assert.deepEqual(workflow["1"].inputs, { lora_1: lora, lora_2: disabled });
});

test("display helper passthrough and non-image output nodes are preserved", () => {
  const workflow = parse(
    [
      source,
      output,
      {
        id: 2,
        type: "easy showAnything",
        widgets_values: ["display"],
        inputs: [{ name: "anything", type: "*", link: 1 }],
      },
      { id: 4, type: "SaveText", widgets_values: ["text"] },
    ],
    [
      [1, 1, 0, 2, 0, "IMAGE"],
      [2, 2, 0, 3, 0, "IMAGE"],
    ],
  );
  assert.deepEqual(workflow["2"].inputs, { anything: ["1", 0] });
  assert.deepEqual(workflow["4"].inputs, { text: "text" });
});

test("API imports retain their existing graph and widget objects", () => {
  const workflow = {
    "1": { class_type: "Custom", inputs: { value: { enabled: true } } },
  };
  assert.deepEqual(
    parseWorkflowDocument(JSON.stringify(workflow)).workflow,
    workflow,
  );
});

test("empty autogrow inputs honor the backend minimum count", () => {
  const workflow = { "1": { class_type: "Generate", inputs: {} } };
  for (const min of [0, 1]) {
    const result = validateWorkflow(workflow, {
      Generate: {
        input: {
          required: { images: ["COMFY_AUTOGROW_V3", { template: { min } }] },
        },
        output_node: true,
      },
    });
    assert.equal(result.valid, min === 0);
  }
});

import { imagePreviewGraph } from "../../src/core/image-preview";

const samplePreview = { version: 1, module: "image", inputNode: "1", outputNode: "3" };
const previewGraph: ApiWorkflow = {
  "1": {class_type: "ComfdexLoadImage16", inputs: {image:"image.png", file_path:"external.png"}},
  "2": {class_type: "ImageInvert", inputs: {image:["1",0]}},
  "3": {class_type: "ComfdexSaveImage16", inputs: {images:["2",0], direct_output_path:"external.png"}},
  "4": {class_type: "SaveImage", inputs: {images:["1",0]}},
  "5": {class_type: "ComfdexRelight", inputs: {rgb:["1",0]}},
};
test("preview declaration survives profile restoration and rejects unknown modules and disconnected effects", () => {
  const read = (preview:unknown) => readWorkflowDescriptor({declaration:"comfdex",schemaVersion:1,
    profiles:[{id:"main",mode:"normal",model:"base",controls:[],selectors:[]}],preview}, previewGraph,false);
  const spec={...samplePreview,profileId:"main"};
  assert.deepEqual(read(spec).preview,spec);
  for(const patch of [{module:"url"}, {script:"alert()"}, {version:2}, {profileId:"missing"},
    {module:"relight", effectNode:"5"}, {outputNode:"2"}])
    assert.throws(()=>read({...spec,...patch}), /预览模块/);
});
test("image preview uses just its upstream nodes and strips direct paths without editing the source", () => {
  const before=JSON.stringify(previewGraph);
  const graph=imagePreviewGraph(previewGraph,"1","3",true);
  assert.deepEqual(Object.keys(graph).sort(),["1","2","3"]);
  assert.equal(graph["1"].inputs.file_path,"");
  assert.equal(graph["3"].class_type,"PreviewImage");
  assert.deepEqual(graph["3"].inputs.images,["2",0]);
  assert.equal(imagePreviewGraph(previewGraph,"1","3",false)["3"].inputs.direct_output_path,"");
  assert.equal(JSON.stringify(previewGraph),before);
  assert.throws(()=>imagePreviewGraph({...previewGraph,"6":previewGraph["1"]},"6","3",true),/主图未连接/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { restoreWorkflowOutputSize } from "../../src/core/workflow-output-size";
import type { ApiWorkflow } from "../../src/types";

const catalog = { GetImageSize: {}, ImageScale: {} };
function graph(): ApiWorkflow {
  return {
    reference: { class_type: "LoadImage", inputs: { image: "reference.png" } },
    primary: { class_type: "LoadImage", inputs: { image: "portrait.png" } },
    sampling: {
      class_type: "Sampler",
      inputs: {
        image: ["primary", 0],
        megapixels: 1.5,
        batch_size: 2,
        seed: 123,
      },
    },
    output: {
      class_type: "SaveImage",
      inputs: { images: ["sampling", 0], filename_prefix: "original" },
    },
    other: { class_type: "PreviewImage", inputs: { images: ["reference", 0] } },
  };
}

test("final output follows the primary input's actual pixel dimensions without changing inference or the original workflow", () => {
  const original = graph(),
    before = JSON.stringify(original);
  const result = restoreWorkflowOutputSize(
    original,
    "primary",
    "output",
    catalog,
  );
  assert.equal(JSON.stringify(original), before);
  assert.deepEqual(result.comfdex_return_size.inputs, {
    image: ["primary", 0],
  });
  assert.deepEqual(result.comfdex_return_image.inputs, {
    image: ["sampling", 0],
    upscale_method: "lanczos",
    width: ["comfdex_return_size", 0],
    height: ["comfdex_return_size", 1],
    crop: "disabled",
  });
  assert.deepEqual(result.output.inputs, {
    images: ["comfdex_return_image", 0],
    filename_prefix: "original",
  });
  assert.equal(result.sampling, original.sampling);
  assert.equal(result.other, original.other);
  assert.equal(result.primary, original.primary);
});

test("preview output uses the same exact-size adapter and existing node IDs are never overwritten", () => {
  const original = graph();
  original.output.class_type = "PreviewImage";
  original.comfdex_return_size = { class_type: "Original", inputs: {} };
  original.comfdex_return_image = { class_type: "Original", inputs: {} };
  const result = restoreWorkflowOutputSize(
    original,
    "primary",
    "output",
    catalog,
  );
  assert.equal(result.comfdex_return_size, original.comfdex_return_size);
  assert.equal(result.comfdex_return_image, original.comfdex_return_image);
  assert.deepEqual(result.output.inputs.images, ["comfdex_return_image_1", 0]);
  assert.deepEqual(result.comfdex_return_image_1.inputs.width, [
    "comfdex_return_size_1",
    0,
  ]);
});

test("non-image workflows remain intact and missing sizing support fails explicitly", () => {
  const original = graph();
  assert.equal(
    restoreWorkflowOutputSize(original, undefined, "output", {}),
    original,
  );
  assert.equal(
    restoreWorkflowOutputSize(original, "primary", undefined, {}),
    original,
  );
  assert.throws(
    () => restoreWorkflowOutputSize(original, "primary", "output", {}),
    /GetImageSize/,
  );
});

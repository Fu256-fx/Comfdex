import { AppError } from "./errors";
import type { ApiWorkflow, NodeCatalog } from "../types";

// Adapt only the submitted prompt. Saved canvases and inference sizes stay intact.
export function restoreWorkflowOutputSize(
  workflow: ApiWorkflow,
  primary: string | undefined,
  output: string | undefined,
  catalog: NodeCatalog,
): ApiWorkflow {
  if (!primary || !output) return workflow;
  const source = workflow[primary];
  const destination = workflow[output];
  if (
    source?.class_type !== "LoadImage" ||
    !["SaveImage", "PreviewImage"].includes(destination?.class_type)
  )
    throw new AppError(
      "OUTPUT_SIZE",
      "主图入口或回传输出已变化，请重新读取工作流。",
    );
  const image = destination.inputs.images;
  if (
    !Array.isArray(image) ||
    image.length !== 2 ||
    typeof image[0] !== "string" ||
    !Number.isInteger(image[1]) ||
    !workflow[image[0]]
  )
    throw new AppError(
      "OUTPUT_SIZE",
      "回传输出缺少有效图片连接，无法匹配主图尺寸。",
    );
  if (!catalog.GetImageSize || !catalog.ImageScale)
    throw new AppError(
      "OUTPUT_SIZE",
      "内核缺少恢复输入尺寸所需的 GetImageSize / ImageScale 节点。",
    );
  const available = (name: string) => {
    let id = name;
    for (let suffix = 1; workflow[id]; suffix++) id = `${name}_${suffix}`;
    return id;
  };
  const sizeId = available("comfdex_return_size");
  const scaleId = available("comfdex_return_image");
  return {
    ...workflow,
    [sizeId]: {
      class_type: "GetImageSize",
      inputs: { image: [primary, 0] },
    },
    [scaleId]: {
      class_type: "ImageScale",
      inputs: {
        image,
        upscale_method: "lanczos",
        width: [sizeId, 0],
        height: [sizeId, 1],
        crop: "disabled",
      },
    },
    [output]: {
      ...destination,
      inputs: { ...destination.inputs, images: [scaleId, 0] },
    },
  };
}

import { AppError } from "./errors";
import type { ApiWorkflow, NodeCatalog } from "../types";

// Adapt only the submitted prompt. Saved canvases and inference sizes stay intact.
export function restoreWorkflowOutputSize(
  workflow: ApiWorkflow,
  primary: string | undefined,
  output: string | undefined,
  catalog: NodeCatalog,
  preserveAlpha = false,
  skipResize = false,
): ApiWorkflow {
  if (!primary || !output) return workflow;
  const source = workflow[primary];
  const destination = workflow[output];
  if (
    !["LoadImage", "ComfdexLoadImage16"].includes(source?.class_type) ||
    !["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(
      destination?.class_type,
    )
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
  if (!skipResize && (!catalog.GetImageSize || !catalog.ImageScale))
    throw new AppError(
      "OUTPUT_SIZE",
      "内核缺少恢复输入尺寸所需的 GetImageSize / ImageScale 节点。",
    );
  if (preserveAlpha && !catalog.JoinImageWithAlpha)
    throw new AppError(
      "OUTPUT_ALPHA",
      "内核缺少保留原图透明度的 JoinImageWithAlpha 节点。",
    );
  if (skipResize && !preserveAlpha) return workflow;
  const available = (name: string) => {
    let id = name;
    for (let suffix = 1; workflow[id]; suffix++) id = `${name}_${suffix}`;
    return id;
  };
  const alphaId = available("comfdex_return_alpha");
  if (skipResize) {
    return {
      ...workflow,
      [alphaId]: {
        class_type: "JoinImageWithAlpha",
        inputs: { image, alpha: [primary, 1] },
      },
      [output]: {
        ...destination,
        inputs: {
          ...destination.inputs,
          images: [alphaId, 0],
        },
      },
    };
  }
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
    ...(preserveAlpha
      ? {
          [alphaId]: {
            class_type: "JoinImageWithAlpha",
            inputs: { image: [scaleId, 0], alpha: [primary, 1] },
          },
        }
      : {}),
    [output]: {
      ...destination,
      inputs: {
        ...destination.inputs,
        images: [preserveAlpha ? alphaId : scaleId, 0],
      },
    },
  };
}

export function upgradeRelightGraphTo16Bit(
  workflow: ApiWorkflow,
  primary: string | undefined,
  output: string | undefined,
  catalog: NodeCatalog,
): ApiWorkflow {
  if (
    !primary ||
    !output ||
    !catalog.ComfdexLoadImage16 ||
    !catalog.ComfdexSaveImage16
  )
    return workflow;
  const source = workflow[primary];
  const destination = workflow[output];
  if (
    !["LoadImage", "ComfdexLoadImage16"].includes(source?.class_type) ||
    !["SaveImage", "ComfdexSaveImage16"].includes(destination?.class_type)
  )
    return workflow;
  return {
    ...workflow,
    [primary]:
      source.class_type === "ComfdexLoadImage16"
        ? source
        : {
            ...source,
            class_type: "ComfdexLoadImage16",
            inputs: { image: source.inputs.image },
          },
    [output]:
      destination.class_type === "ComfdexSaveImage16"
        ? destination
        : {
            ...destination,
            class_type: "ComfdexSaveImage16",
            inputs: {
              images: destination.inputs.images,
              ...(destination.inputs.filename_prefix !== undefined
                ? { filename_prefix: destination.inputs.filename_prefix }
                : {}),
            },
          },
  };
}

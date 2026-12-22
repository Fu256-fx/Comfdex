import { encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import type { ChatStopSignal } from "../core/prompt-chat";
import type { ApiWorkflow, NodeCatalog } from "../types";
import type { ComfyClient } from "../services/comfy-client";

export interface RelightRawGeometry {
  normals: Uint8Array;
  depth: Uint8Array;
  confidence?: Uint8Array;
}

export async function prepareRelightPreview(
  client: ComfyClient,
  image: string,
  bitDepth?: 8 | 16 | 32,
  preloadedCatalog?: NodeCatalog,
) {
  return (await prepareRelightPreviewWithRaw(client, image, bitDepth, preloadedCatalog)).preview;
}

export async function prepareRelightPreviewWithRaw(
  client: ComfyClient,
  image: string,
  bitDepth?: 8 | 16 | 32,
  preloadedCatalog?: NodeCatalog,
  stage?: (bytes:Uint8Array)=>string,
  original?:Uint8Array,
  signal?: ChatStopSignal,
): Promise<{
  preview: { rgb: string; depth: string; normals: string; confidence: string };
  raw: RelightRawGeometry;
}> {
  const catalog = preloadedCatalog ?? (await client.getNodes());
  for (const type of [
    "LoadMoGeModel",
    "MoGeInference",
    "MoGeRender",
    "LMPixelBudget",
    "ComfdexGaussianGeometry",
  ]) {
    if (!catalog[type])
      throw new AppError(
        "RELIGHT_DEPENDENCY",
        `当前 ComfyUI 缺少 ${type}，请连接已安装打光组件的环境。`,
      );
  }
  const loaderType =
    (bitDepth ?? 8) > 8 && catalog.ComfdexLoadImage16
      ? "ComfdexLoadImage16"
      : "LoadImage";
  const graph: ApiWorkflow = {
    "1": { class_type: loaderType, inputs: { image } },
    "2": {
      class_type: "LMPixelBudget",
      inputs: { image: ["1", 0], megapixels: 2 },
    },
    "3": {
      class_type: "LoadMoGeModel",
      inputs: { model_name: "moge_2_vitl_normal_fp16.safetensors" },
    },
    "4": {
      class_type: "MoGeInference",
      inputs: {
        moge_model: ["3", 0],
        image: ["2", 0],
        resolution_level: 7,
        fov_x_degrees: 0,
        batch_size: 1,
        force_projection: true,
        apply_mask: false,
        refine_steps: 3,
      },
    },
    "5": {
      class_type: "MoGeRender",
      inputs: { moge_geometry: ["4", 0], output: "depth" },
    },
    "6": {
      class_type: "MoGeRender",
      inputs: { moge_geometry: ["4", 0], output: "normal_opengl" },
    },
  };
  graph.splats = {
    class_type: "ComfdexGaussianGeometry",
    inputs: {
      rgb: ["2", 0],
      normals: ["6", 0],
      depth: ["5", 0],
      geometry: ["4", 0],
    },
  };
  // Only the splat analysis may use a proxy. Keep source pixels for inspection.
  const passes = {
    normals: ["splats", 0],
    depth: ["splats", 1],
    confidence: ["splats", 2],
  };
  for (const [pass, images] of Object.entries(passes)) {
    graph[pass] = { class_type: "PreviewImage", inputs: { images } };
  }
  if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
  const { promptId } = await client.submit(graph, catalog);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await client.interrupt(promptId).catch(() => {});
      throw new AppError("CHAT_STOPPED", "已停止回复。");
    }
    const assets = await client.getOutputs(promptId);
    if (assets.length) {
      async function loadPassBytes(pass: keyof typeof passes) {
        const asset = assets.find(
          (item) => item.nodeId === pass && item.type === "temp",
        );
        if (!asset)
          throw new AppError(
            "RELIGHT_PREVIEW",
            "打光预览缺少图像、深度或法线。",
          );
        return client.download(asset);
      }
      const [rgbBytes, depthBytes, normalsBytes, confidenceBytes] =
        await Promise.all([
          original ?? client.inputImage(image),
          loadPassBytes("depth"),
          loadPassBytes("normals"),
          loadPassBytes("confidence"),
        ]);
      return {
        preview: {
          rgb: stage ? stage(rgbBytes) : `data:image/png;base64,${encodeBase64(rgbBytes)}`,
          depth: `data:image/png;base64,${encodeBase64(depthBytes)}`,
          normals: `data:image/png;base64,${encodeBase64(normalsBytes)}`,
          confidence: `data:image/png;base64,${encodeBase64(confidenceBytes)}`,
        },
        raw: {
          normals: normalsBytes,
          depth: depthBytes,
          confidence: confidenceBytes,
        },
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  await client.interrupt(promptId).catch(() => {});
  throw new AppError(
    "RELIGHT_TIMEOUT",
    "打光预览等待超时。请检查 ComfyUI 队列后重试。",
  );
}

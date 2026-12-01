import { encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import type { ApiWorkflow, NodeCatalog } from "../types";
import type { ComfyClient } from "../services/comfy-client";

export async function prepareRelightPreview(
  client: ComfyClient,
  image: string,
  bitDepth?: 8 | 16 | 32,
  preloadedCatalog?: NodeCatalog,
) {
  const catalog = preloadedCatalog ?? (await client.getNodes());
  for (const type of [
    "LoadMoGeModel",
    "MoGeInference",
    "MoGeRender",
    "LMPixelBudget",
    "ComfdexRelight",
    "JoinImageWithAlpha",
  ]) {
    if (!catalog[type])
      throw new AppError(
        "RELIGHT_DEPENDENCY",
        type === "ComfdexRelight"
          ? "当前 ComfyUI 缺少 ComfdexRelight，请更新 comfdex_workflows 并重启本地 ComfyUI 服务。"
          : `当前 ComfyUI 缺少 ${type}，请连接已安装打光组件的环境。`,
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
      inputs: { image: ["1", 0], megapixels: 1 },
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
  const passes = { rgb: "2", depth: "5", normals: "6" };
  for (const [pass, nodeId] of Object.entries(passes)) {
    graph[`small_${pass}`] = {
      class_type: "LMPixelBudget",
      inputs: { image: [nodeId, 0], megapixels: 0.45 },
    };
    graph[pass] = {
      class_type: "PreviewImage",
      inputs: { images: [`small_${pass}`, 0] },
    };
  }
  graph.preview_alpha = {
    class_type: "JoinImageWithAlpha",
    inputs: { image: ["small_rgb", 0], alpha: ["1", 1] },
  };
  graph.rgb.inputs.images = ["preview_alpha", 0];
  const { promptId } = await client.submit(graph, catalog);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const assets = await client.getOutputs(promptId);
    if (assets.length) {
      async function loadPass(pass: keyof typeof passes) {
        const asset = assets.find(
          (item) => item.nodeId === pass && item.type === "temp",
        );
        if (!asset)
          throw new AppError(
            "RELIGHT_PREVIEW",
            "打光预览缺少图像、深度或法线。",
          );
        return `data:image/png;base64,${encodeBase64(await client.download(asset))}`;
      }
      const [rgb, depth, normals] = await Promise.all([
        loadPass("rgb"),
        loadPass("depth"),
        loadPass("normals"),
      ]);
      return { rgb, depth, normals };
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  await client.interrupt(promptId).catch(() => {});
  throw new AppError(
    "RELIGHT_TIMEOUT",
    "打光预览等待超时。请检查 ComfyUI 队列后重试。",
  );
}

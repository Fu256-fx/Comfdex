import { encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import type { ApiWorkflow, NodeCatalog } from "../types";
import type { ComfyClient } from "../services/comfy-client";

export interface GlowPreviewPasses {
  rgb: string;
  depth: string;
  normal: string;
  matte: string;
  cacheKey: string;
  width: number;
  height: number;
  matteActive: boolean;
  warnings: string[];
}

export interface GlowPrepareOptions {
  matteMode?: "auto_none" | "sam3_foreground";
  analysisMp?: number;
  maxEdge?: number;
}

export async function prepareGlowPreview(
  client: ComfyClient,
  image: string,
  bitDepth?: 8 | 16 | 32,
  options: GlowPrepareOptions = {},
  preloadedCatalog?: NodeCatalog,
): Promise<GlowPreviewPasses> {
  const catalog = preloadedCatalog ?? (await client.getNodes());
  for (const type of [
    "LoadMoGeModel",
    "ComfdexLoadImage16",
    "ComfdexSaveImage16",
    "ComfdexGlowPrepare",
    "ComfdexCinematicGlow",
  ]) {
    if (!catalog[type])
      throw new AppError(
        "GLOW_DEPENDENCY",
        `当前 ComfyUI 缺少 ${type}，请更新 comfdex_workflows 并重启本地 ComfyUI 服务。`,
      );
  }
  const loaderType =
    (bitDepth ?? 8) > 8 || catalog.ComfdexLoadImage16
      ? "ComfdexLoadImage16"
      : "LoadImage";
  const matteMode =
    options.matteMode === "sam3_foreground" ? "sam3_foreground" : "auto_none";
  const analysisMp = Number.isFinite(options.analysisMp)
    ? Math.max(0.5, Math.min(4, Number(options.analysisMp)))
    : 2.0;
  const maxEdge = Number.isFinite(options.maxEdge)
    ? Math.max(512, Math.min(1600, Math.round(Number(options.maxEdge))))
    : 1024;
  const prepId = `glow_prep_${createUuid().replace(/-/g, "").slice(0, 12)}`;
  const graph: ApiWorkflow = {
    "1": {
      class_type: loaderType,
      inputs:
        loaderType === "ComfdexLoadImage16"
          ? { image, file_path: "" }
          : { image },
    },
    "2": {
      class_type: "LoadMoGeModel",
      inputs: { model_name: "moge_2_vitl_normal_fp16.safetensors" },
    },
    [prepId]: {
      class_type: "ComfdexGlowPrepare",
      inputs: {
        image: ["1", 0],
        analysis_mp: analysisMp,
        depth_edge_model: "none",
        matte_mode: matteMode,
        pymatting_refine: true,
        pymatting_band_px: 24,
        moge_model: ["2", 0],
      },
    },
    done: {
      class_type: "PreviewImage",
      inputs: { images: [prepId, 1] },
    },
  };
  const { promptId } = await client.submit(graph, catalog);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const assets = await client.getOutputs(promptId);
    if (assets.length) {
      const nodeInfo = await client.getGlowNode(prepId, maxEdge);
      const cacheKey = String(nodeInfo?.cache_key ?? "");
      if (!/^[0-9a-f]{64}$/.test(cacheKey))
        throw new AppError(
          "GLOW_PREVIEW",
          "影视辉光预览未返回有效分析缓存，请重启本地 ComfyUI 服务后重试。",
        );
      const [rgbBytes, depthBytes, normalBytes, matteBytes] = await Promise.all([
        client.getGlowPass(cacheKey, "rgb", maxEdge),
        client.getGlowPass(cacheKey, "depth", maxEdge),
        client.getGlowPass(cacheKey, "normal", maxEdge),
        client.getGlowPass(cacheKey, "matte", maxEdge),
      ]);
      const meta = (nodeInfo.meta ?? {}) as Record<string, unknown>;
      return {
        rgb: `data:image/png;base64,${encodeBase64(rgbBytes)}`,
        depth: `data:image/png;base64,${encodeBase64(depthBytes)}`,
        normal: `data:image/png;base64,${encodeBase64(normalBytes)}`,
        matte: `data:image/png;base64,${encodeBase64(matteBytes)}`,
        cacheKey,
        width: Number(meta.width) || 0,
        height: Number(meta.height) || 0,
        matteActive: Boolean(meta.matte_active),
        warnings: Array.isArray(meta.warnings)
          ? meta.warnings.map((item) => String(item))
          : [],
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  await client.interrupt(promptId).catch(() => {});
  throw new AppError(
    "GLOW_TIMEOUT",
    "影视辉光预览准备超时。请检查 ComfyUI 队列后重试。",
  );
}

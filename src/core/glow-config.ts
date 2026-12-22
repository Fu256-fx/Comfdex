import { AppError } from "./errors";
import { imagePreviewGraph } from "./image-preview";
import { bindCapturedInput, selectWorkflowProfile } from "./workflow-document";
import type { ApiWorkflow, CapturedInput, WorkflowDocument } from "../types";

export type GlowPresetId =
  | "cinematic"
  | "pro_mist"
  | "film_halation"
  | "atmospheric";
export type GlowViewMode =
  | "final"
  | "glow_only"
  | "transmission"
  | "surface_only"
  | "volume_only";
export type GlowNumericKey =
  | "exposure"
  | "threshold"
  | "radius"
  | "falloff"
  | "spatial_depth"
  | "halation";
export type LensModel = "photo" | "cine" | "vintage";
export type GlowConfig = Record<GlowNumericKey, number> & {
  version: 2;
  source_mode: "highlights" | "lamps";
  lens_model: LensModel;
  surface: number;
  volume: number;
  dispersion: number;
  pins: [number, number, number][];
  glow_tint: string;
};
export interface GlowStudioState {
  preset: GlowPresetId;
  config: GlowConfig;
}

export interface GlowGraphInfo {
  graph: ApiWorkflow;
  input: string;
  prepare: string;
  glow: string;
  output: string;
}

export const GLOW_PARAMETERS: Record<GlowNumericKey, [number, number, number]> =
  {
    exposure: [1.05, 0, 2.5],
    threshold: [0.4, 0, 2],
    radius: [192, 10, 800],
    falloff: [1, 0.25, 2.5],
    spatial_depth: [0.65, 0, 1],
    halation: [0, 0, 1],
  };

export const DEFAULT_GLOW_CONFIG: Readonly<GlowConfig> = Object.freeze({
  version: 2,
  source_mode: "highlights",
  lens_model: "photo",
  exposure: 1.05,
  threshold: 0.4,
  radius: 192,
  falloff: 1,
  spatial_depth: 0.65,
  halation: 0,
  surface: 0.7,
  volume: 0.58,
  dispersion: 0.48,
  pins: [],
  glow_tint: "#ffffff",
} as GlowConfig);

export const GLOW_PRESETS: Record<GlowPresetId, Partial<GlowConfig>> = {
  cinematic: {},
  pro_mist: {
    exposure: 0.45,
    threshold: 0.48,
    surface: 0.25,
    volume: 0.18,
    dispersion: 0.08,
    radius: 72,
    falloff: 0.68,
    spatial_depth: 0.92,
    halation: 0,
  },
  film_halation: {
    exposure: 0.66,
    threshold: 0.43,
    surface: 0.48,
    volume: 0.32,
    dispersion: 0.5,
    radius: 110,
    falloff: 0.85,
    spatial_depth: 0.78,
    halation: 0,
    glow_tint: "#fff1dc",
  },
  atmospheric: {
    exposure: 1.2,
    threshold: 0.34,
    surface: 0.85,
    volume: 0.93,
    dispersion: 0.18,
    radius: 420,
    falloff: 1.85,
    spatial_depth: 0.8,
    halation: 0,
    glow_tint: "#fff1dc",
  },
};

export const GLOW_VIEW_MODES: readonly GlowViewMode[] = [
  "final",
  "glow_only",
  "transmission",
  "surface_only",
  "volume_only",
];

export const GLOW_VIEW_LABELS: Record<GlowViewMode, string> = {
  final: "成片",
  glow_only: "黑底光效",
  transmission: "光路可见度",
  surface_only: "表面受光",
  volume_only: "空气散射",
};

export const LENS_MODELS: Record<
  LensModel,
  [string, number[], number[], number]
> = {
  photo: ["现代摄影镜头", [0.41, -0.24, 0.53], [-0.096, 0, 0.106], 0.45],
  cine: ["现代电影镜头", [0.14, -0.07, 0.17], [-0.085, 0, 0.09], 0.25],
  vintage: ["复古电影镜头", [0.83, 0.04, -0.74], [0.123, 0, -0.136], 0.85],
};

export function clampGlowConfig(
  input: Partial<GlowConfig>,
  preset: GlowPresetId = "cinematic",
): GlowConfig {
  const merged: GlowConfig = {
    ...DEFAULT_GLOW_CONFIG,
    ...GLOW_PRESETS[preset],
    ...input,
    version: 2,
  };
  if (!/^#[0-9a-fA-F]{6}$/.test(merged.glow_tint)) {
    merged.glow_tint = DEFAULT_GLOW_CONFIG.glow_tint;
  }
  for (const key of Object.keys(GLOW_PARAMETERS) as GlowNumericKey[]) {
    const [def, lo, hi] = GLOW_PARAMETERS[key];
    const value = Number(merged[key]);
    merged[key] = Number.isFinite(value)
      ? Math.max(lo, Math.min(hi, value))
      : def;
  }
  for (const key of ["surface", "volume", "dispersion"] as const) {
    merged[key] = Number.isFinite(merged[key])
      ? Math.max(0, Math.min(1, merged[key]))
      : DEFAULT_GLOW_CONFIG[key];
  }
  merged.halation = 0;
  merged.lens_model =
    input.lens_model === "vintage" || input.lens_model === "cine"
      ? input.lens_model
      : "photo";
  merged.source_mode = input.source_mode === "lamps" ? "lamps" : "highlights";
  merged.pins = Array.isArray(merged.pins)
    ? merged.pins
        .filter(
          (p) =>
            Array.isArray(p) &&
            p.length === 3 &&
            p
              .slice(0, 2)
              .every((x) => Number.isFinite(x) && x >= 0 && x <= 1) &&
            Math.abs(p[2]) === 1,
        )
        .slice(0, 8)
    : [];
  return merged;
}

export function initialGlowState(): GlowStudioState {
  return {
    preset: "cinematic",
    config: { ...DEFAULT_GLOW_CONFIG },
  };
}

export function readGlowGraph(
  document: WorkflowDocument,
  profileId?: string,
): GlowGraphInfo {
  const preview = document.descriptor.preview;
  const profiles = document.descriptor.profiles ?? [];
  const requestedProfile = profileId
    ? profiles.find((p) => p.id === profileId)
    : undefined;
  if (profileId && profiles.length && !requestedProfile) {
    throw new AppError("GLOW_WORKFLOW", "影视辉光分支不存在：" + profileId);
  }
  const profile =
    requestedProfile ??
    profiles.find((p) => p.id === preview?.profileId) ??
    profiles[0];
  const selected = selectWorkflowProfile(document.workflow, profile);
  const usePreviewSubgraph =
    !!preview && (!profileId || profileId === preview.profileId);
  const graph = usePreviewSubgraph
    ? imagePreviewGraph(selected, preview.inputNode, preview.outputNode, false)
    : selected;
  const entries = Object.entries(graph);
  const input =
    preview?.inputNode ??
    entries.find(([, node]) =>
      ["ComfdexLoadImage16", "LoadImage"].includes(node.class_type),
    )?.[0];
  const ctx =
    preview?.effectNode && graph[preview.effectNode]?.inputs.glow_context;
  const prepare = Array.isArray(ctx)
    ? String(ctx[0])
    : entries.find(([, node]) => node.class_type === "ComfdexGlowPrepare")?.[0];
  const glow =
    preview?.effectNode ??
    entries.find(([, node]) =>
      ["CinematicLensGlow", "ComfdexCinematicGlow"].includes(node.class_type),
    )?.[0];
  const output =
    preview?.outputNode ??
    entries.find(([, node]) =>
      ["ComfdexSaveImage16", "SaveImage"].includes(node.class_type),
    )?.[0];
  if (
    !input ||
    !prepare ||
    !glow ||
    !output ||
    !graph[input] ||
    !graph[prepare] ||
    !graph[glow] ||
    !graph[output]
  )
    throw new AppError(
      "GLOW_WORKFLOW",
      "当前工作流缺少影视辉光节点（ComfdexGlowPrepare / ComfdexCinematicGlow），请重新选择 Comfdex_影视辉光。",
    );
  return {
    graph,
    input,
    prepare,
    glow,
    output,
  };
}

// The workflow canvas has localized enum values. The renderer and full-screen
// bridge use stable internal IDs and a single surface / scattering control.
export function glowConfigFromNode(node: ApiWorkflow[string]): GlowConfig {
  const fields = node.inputs;
  if (node.class_type === "CinematicLensGlow") {
    const surface = Number(fields.surface);
    return clampGlowConfig({
      source_mode: fields.source_mode === "识别灯光" ? "lamps" : "highlights",
      lens_model:
        (Object.keys(LENS_MODELS) as LensModel[]).find(
          (k) => LENS_MODELS[k][0] === fields.lens_model,
        ) ?? "photo",
      surface,
      volume: surface * (0.58 / 0.7),
      exposure: Number(fields.exposure),
      threshold: Number(fields.threshold),
      radius: Number(fields.radius),
      spatial_depth: Number(fields.spatial_depth),
      dispersion: Number(fields.dispersion),
      glow_tint: String(fields.glow_tint ?? "#ffffff"),
    });
  }
  const raw = fields.glow_config;
  const cfg = typeof raw === "string" && raw.trim() ? JSON.parse(raw) : null;
  return clampGlowConfig(cfg?.version === 2 ? cfg : {});
}

export function applyGlowConfigToGraph(
  info: GlowGraphInfo,
  state: GlowStudioState,
  options?: { forceInteractive?: boolean },
): ApiWorkflow {
  const bound: ApiWorkflow = { ...info.graph };
  const cfg = clampGlowConfig(state.config, state.preset);
  const glowNode = bound[info.glow];
  bound[info.prepare] = {
    ...bound[info.prepare],
    inputs: { ...bound[info.prepare].inputs, analysis_mp: 4 },
  };
  const direct = glowNode.class_type === "CinematicLensGlow";
  // Manual lamp pins or explicit interactive parameters require the scene JSON input.
  // Both registered nodes use the same renderer and identical output sockets.
  const needsInteractive =
    options?.forceInteractive === true ||
    (cfg.source_mode === "lamps" && cfg.pins.length > 0);
  if (direct && !needsInteractive) {
    bound[info.glow] = {
      ...glowNode,
      inputs: {
        ...glowNode.inputs,
        source_mode: cfg.source_mode === "lamps" ? "识别灯光" : "原图高光",
        lens_model: LENS_MODELS[cfg.lens_model][0],
        exposure: cfg.exposure,
        threshold: cfg.threshold,
        radius: cfg.radius,
        surface: cfg.surface,
        spatial_depth: cfg.spatial_depth,
        dispersion: cfg.dispersion,
        glow_tint: cfg.glow_tint,
      },
    };
  } else {
    bound[info.glow] = {
      ...glowNode,
      class_type: "ComfdexCinematicGlow",
      inputs: {
        ...(direct
          ? {
              image: glowNode.inputs.image,
              glow_context: glowNode.inputs.glow_context,
              tile_size: 1024,
            }
          : glowNode.inputs),
        config_source: "interactive_json",
        preset: state.preset,
        glow_config: JSON.stringify(cfg),
        ...Object.fromEntries(
          Object.keys(GLOW_PARAMETERS).map((key) => [
            key,
            cfg[key as GlowNumericKey],
          ]),
        ),
        glow_tint: cfg.glow_tint,
      },
    };
  }
  const outNode = bound[info.output];
  if (outNode.class_type === "ComfdexSaveImage16") {
    bound[info.output] = {
      ...outNode,
      inputs: {
        ...outNode.inputs,
        output_format: "png16",
        direct_output_path: "",
      },
    };
  }
  return bound;
}

export function buildGlowSubmitGraph(
  info: GlowGraphInfo,
  capture: CapturedInput,
  state: GlowStudioState,
): ApiWorkflow {
  const configured = applyGlowConfigToGraph(info, state);
  return bindCapturedInput(configured, info.input, "image", capture);
}

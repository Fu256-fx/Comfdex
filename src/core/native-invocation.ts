import { isStudioPath } from "./native-window-target";
import { parsePreviewSpec, parseWorkflowDocumentForInvocation } from "./workflow-document";
import { parseWorkflowJson } from "./workflows";
import type {
  ApiWorkflow, BuiltinStudio, BuiltinWorkflowPreviewSpec, CanvasWorkflowDocument,
  InvocationMode,
  NodeCatalog, NodeDefinition, WorkflowDocument, WorkflowInvocationSpec, WorkflowMatchResult,
  WorkflowNodeMatch, WorkflowPreviewSpec,
} from "../types";

const inputTypes = ["ComfdexLoadImage16", "LoadImage", "LoadImageMask", "ComfdexSelectionRegion"];
const outputTypes = ["ComfdexSaveImage16", "SaveImage", "ComfdexSelectionOutput", "PreviewImage"];
const atmosphereTypes = ["LMNaturalAtmosphere"];
const glowTypes = ["ComfdexCinematicGlow", "CinematicLensGlow"];
const relightTypes = ["ComfdexRelight", "RelightingNode"];

function imageUploadField(definition?: NodeDefinition): string | undefined {
  for (const [name, schema] of Object.entries({ ...definition?.input?.required, ...definition?.input?.optional }))
    if ((schema[1] as { image_upload?: boolean } | undefined)?.image_upload === true) return name;
  return definition?.image_upload === true ? "image" : undefined;
}

function studioPreview(graph: ApiWorkflow, studio: BuiltinStudio, nodes: WorkflowNodeMatch[],
  inputs: WorkflowNodeMatch[], outputs: WorkflowNodeMatch[], document: WorkflowDocument | CanvasWorkflowDocument,
): BuiltinWorkflowPreviewSpec | undefined {
  const effects = studio === "image" ? [undefined] : nodes.filter(({ type }) =>
    (studio === "atmosphere" ? atmosphereTypes : studio === "glow" ? glowTypes : relightTypes).includes(type)).map(({ id }) => id);
  for (const effectNode of effects)
    for (const output of outputs.filter(({ type }) => ["SaveImage","ComfdexSaveImage16","PreviewImage"].includes(type)))
      for (const input of inputs.filter(({ type }) => inputTypes.slice(0, 2).includes(type))) {
        const spec = { version: 1, module: studio, inputNode: input.id, outputNode: output.id,
          ...(effectNode && { effectNode }) } as const;
        try {
          parsePreviewSpec(spec, graph, document.descriptor.profiles);
          return spec;
        } catch { /* Try another connected input/output pair. */ }
      }
}

export function analyzeWorkflowInvocation({ rawText, document, catalog, preferredMode }: {
  rawText: string;
  document?: WorkflowDocument | CanvasWorkflowDocument;
  catalog?: NodeCatalog;
  preferredMode?: InvocationMode;
}): WorkflowMatchResult {
  const parsed = document ?? parseWorkflowDocumentForInvocation(rawText, catalog);
  const raw = parseWorkflowJson(rawText) as any;
  const graph = parsed.workflow;
  const canvas = Array.isArray(raw?.nodes);
  // Use active Canvas nodes too: conversion deliberately prunes branches that
  // don't feed an output, including editors that only operate in the frontend.
  const nodes: WorkflowNodeMatch[] = canvas
    ? raw.nodes.filter((node: any) => node.mode !== 2 && node.mode !== 4)
      .map((node: any) => ({ id: String(node.id), type: node.type }))
    : Object.entries(graph ?? {}).map(([id, node]) => ({ id, type: node.class_type }));
  const rank = (types: string[], type: string) => types.includes(type) ? types.indexOf(type) : types.length;
  const psInputNodes = nodes.flatMap((node) => {
    const field = imageUploadField(catalog?.[node.type]);
    return inputTypes.includes(node.type) || field
      ? [{ ...node, inputField: field ?? (node.type === "ComfdexSelectionRegion" ? undefined : "image") }]
      : [];
  }).sort((a, b) => rank(inputTypes, a.type) - rank(inputTypes, b.type));
  const psOutputNodes = nodes.filter(({ type }) =>
    outputTypes.includes(type) || catalog?.[type]?.output_node === true,
  ).sort((a, b) => rank(outputTypes, a.type) - rank(outputTypes, b.type));
  const isInteractive = (type: string) => 
    catalog?.[type]?.comfdex_interactive === true || catalog?.[type]?.interactive === true ||
    [...atmosphereTypes,...glowTypes, ...relightTypes].includes(type) ||
    /(?:interactive|editor|maskeditor|image[\s_-]*compar|canvas[\s_-]*paint|preview[\s_-]*chooser|spline[\s_-]*editor|points[\s_-]*editor|curve[\s_-]*editor|pose[\s_-]*editor|light[\s_-]*studio|color[\s_-]*grad|painter[\s_-]*node)/i.test(type);
  const interactiveNodes = nodes.filter(({ type }) => isInteractive(type));
  const { descriptor } = parsed;
  const explicit = descriptor.preview;
  const explicitNative = descriptor.nativePreview;
  const declaration = descriptor.invocation;
  const previews = new Map<BuiltinStudio, BuiltinWorkflowPreviewSpec>();
  const previewFor = (studio: BuiltinStudio) => {
    if (explicit && explicit.module === studio) return explicit;
    if (!graph) return;
    if (!previews.has(studio)) {
      const spec = studioPreview(graph, studio, nodes, psInputNodes, psOutputNodes, parsed);
      if (spec) previews.set(studio, spec);
    }
    return previews.get(studio);
  };
  const nativeCapable = canvas || !!graph;
  const canUseNodes = !!graph;
  const availableModes: InvocationMode[] = [];
  if (canUseNodes) availableModes.push("nodes");
  const builtinPreview = previewFor("atmosphere") ?? previewFor("glow") ?? previewFor("relight");
  const genericPreview = previewFor("image");
  // A same-origin editor supplies its own live preview. Never auto-create
  // a second full-graph slider workflow for that same preview.
  const dedicated = !!(declaration?.studioPath || explicitNative?.studioPath);
  const preview = explicit ?? (dedicated ? undefined : (builtinPreview ?? genericPreview));
  if (preview) availableModes.push("studio");
  if (nativeCapable) availableModes.push("native-window");
  const explicitMode = declaration?.mode ?? (explicitNative ? "native-window" : explicit ? "studio" : undefined) ??
    (declaration?.studioPath ? "native-window" : undefined);
  if (descriptor.sdppp || (canvas && (explicitMode === "sdppp"))) availableModes.push("sdppp");
  const fallback = "parseFallbackReason" in parsed ? parsed.parseFallbackReason : undefined;

  const studioLabel = (kind?: BuiltinStudio) =>
    kind === "atmosphere" ? "自然光雾工作台" : kind === "glow" ? "影视辉光工作台" : kind === "relight" ? "二次打光工作台" : "预览工作台";

  let mode: InvocationMode = canUseNodes ? "nodes" : "native-window";
  let confidence: WorkflowMatchResult["confidence"] = "default";
  let reason = "自动匹配 · 节点参数模式";
  if (explicitMode && availableModes.includes(explicitMode)) {
    [mode, confidence, reason] = [
      explicitMode,
      "explicit",
      explicitMode === "studio"
        ? `工作流声明 · ${studioLabel(preview?.module)}`
        : explicitMode === "native-window"
          ? "工作流声明 · 原生交互大窗"
          : explicitMode === "sdppp"
            ? "工作流声明 · SDPPP 模式"
            : "工作流声明 · 节点参数模式",
    ];
  } else if (builtinPreview) {
    [mode, confidence, reason] = ["studio", "high", `自动匹配 · ${studioLabel(builtinPreview.module)}`];
  } else if (interactiveNodes.length || fallback || !canUseNodes) {
    [mode, confidence, reason] = [
      "native-window",
      "heuristic",
      interactiveNodes.length
        ? `自动匹配 · 交互节点（${interactiveNodes[0].type}）`
        : "自动匹配 · 含前端自定义控件，已切至原生大窗",
    ];
  } else if (descriptor.sdppp) {
    [mode, confidence, reason] = ["sdppp", "high", "自动匹配 · SDPPP 兼容工作流"];
  }
  // Migrate saved generic preview tabs for workflows that now own an editor.
  const requested = dedicated && !preview && preferredMode === "studio" ? "native-window" : preferredMode;
  const selected = requested && availableModes.includes(requested) ? requested : undefined;
  if (selected) [mode, confidence, reason] = [selected, "explicit", "已锁定模式 · 保留上次选择"];
  const candidatePaths = [declaration?.studioPath, explicitNative?.studioPath];
  const invocation: WorkflowInvocationSpec = {
    mode,
    studioPath: candidatePaths.find(isStudioPath),
    entryNode: declaration?.entryNode ?? explicitNative?.entryNode ?? interactiveNodes[0]?.id,
    inputNode: declaration?.inputNode ?? explicitNative?.inputNode ?? explicit?.inputNode ?? descriptor.photoshopSelection?.inputNode ?? preview?.inputNode ?? psInputNodes[0]?.id,
    outputNode: declaration?.outputNode ?? explicitNative?.outputNode ?? explicit?.outputNode ?? descriptor.photoshopSelection?.outputNode ?? preview?.outputNode ?? psOutputNodes[0]?.id,
    windowSize: declaration?.windowSize ?? explicitNative?.windowSize,
  };
  return { mode, confidence, reason, availableModes, preferredMode: selected, studio: preview?.module,
    preview, interactiveNodes, psInputNodes, psOutputNodes, invocation, canUseNativeWindow: nativeCapable, parseFallbackReason: fallback };
}

export function buildWorkflowPreviewSpecFromMatch(match: WorkflowMatchResult, workflow: ApiWorkflow | WorkflowDocument): WorkflowPreviewSpec | undefined {
  const document = (workflow as WorkflowDocument).descriptor ? workflow as WorkflowDocument : undefined;
  if (match.mode === "native-window") {
    const { mode, ...invocation } = match.invocation;
    return parsePreviewSpec({ version: 1, module: "native", ...invocation });
  }
  if (match.mode === "studio" && match.preview)
    return parsePreviewSpec(match.preview, document?.workflow ?? workflow as ApiWorkflow, document?.descriptor.profiles);
}

const MODE_PREF_PREFIX = "comfdex.invocation.mode.v1:";

export function workflowModeKey(name: string, rawText: string): string {
  const normalized = name.trim().toLowerCase().replace(/\.json$/i, "");
  let hash = 2166136261;
  const sample = `${normalized}|${rawText.slice(0, 4096)}|${rawText.length}`;
  for (let i = 0; i < sample.length; i++) {
    hash ^= sample.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${MODE_PREF_PREFIX}${(hash >>> 0).toString(36)}`;
}

export function readPreferredInvocationMode(key: string): InvocationMode | undefined {
  try {
    const value = globalThis.localStorage?.getItem(key);
    if (value === "nodes" || value === "studio" || value === "native-window" || value === "sdppp") {
      return value;
    }
  } catch { /* Ignore unavailable storage. */ }
  return undefined;
}

export function writePreferredInvocationMode(key: string, mode?: InvocationMode): void {
  try {
    if (!globalThis.localStorage) return;
    if (!mode) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, mode);
  } catch { /* Ignore unavailable storage. */ }
}

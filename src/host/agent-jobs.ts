import { AppError, readableError } from "../core/errors";
import {
  DEFAULT_GLOW_CONFIG,
  GLOW_PARAMETERS,
  GLOW_PRESETS,
  LENS_MODELS,
  applyGlowConfigToGraph,
  clampGlowConfig,
  readGlowGraph,
  type GlowConfig,
  type GlowPresetId,
} from "../core/glow-config";
import { createUuid } from "../core/id";
import { imageMime, MAX_REFERENCE_BYTES } from "../core/image-reference";
import { quickPackage } from "../core/local-comfy";
import type { ChatStopSignal } from "../core/prompt-chat";
import { DEFAULT_RELIGHT_LIGHT } from "../core/relight-render";
import { applyBindings, validateWorkflow } from "../core/workflows";
import {
  declaredWorkflowControls,
  parseWorkflowDocument,
  prepareBasicWorkflow,
  selectWorkflowProfile,
  updateWorkflowInput,
} from "../core/workflow-document";
import type {
  ApiWorkflow,
  BasicJob,
  BasicJobRequest,
  LocalComfyPackage,
  NodeCatalog,
  StoredState,
  WorkflowControl,
  WorkflowDocument,
} from "../types";
import { ComfyClient } from "../services/comfy-client";
import { imageOptions } from "../services/image-api";
import { resolveToolWorkflow, tools } from "../ui/catalog";
import { checkAgentStop } from "./agent";
import { classifyImageSource, validateImagePath } from "./agent-tools";

type Args = Record<string, unknown>;

export type SecondaryImageResolver = (
  rawValue: string,
  control: WorkflowControl,
) => Promise<string>;

export interface LocalPlanOptions {
  details?: boolean;
  nodes?: NodeCatalog;
  resolveImage?: SecondaryImageResolver;
}

const AUX_IMAGE_FIELDS = new Set(["light_file", "alpha_file", "depth_file"]);
const AUX_IMAGE_PASSTHROUGH = new Set([
  "",
  "自动估计",
  "提取原片高光",
  "仅景深雾",
  "无",
  "none",
  "auto",
]);
const RELIGHT_REQUIRED_NODES = [
  "LoadMoGeModel",
  "MoGeInference",
  "MoGeRender",
  "LMPixelBudget",
  "ComfdexGaussianGeometry",
] as const;
const RELIGHT_MOGE_MODEL = "moge_2_vitl_normal_fp16.safetensors";

function isLoadImageNode(graph: ApiWorkflow, nodeId: string): boolean {
  return ["LoadImage", "ComfdexLoadImage16"].includes(graph[nodeId]?.class_type);
}

function isImageControl(graph: ApiWorkflow, control: WorkflowControl): boolean {
  return (
    (isLoadImageNode(graph, control.nodeId) && control.field === "image") ||
    AUX_IMAGE_FIELDS.has(control.field)
  );
}

function cloudModels(state: StoredState) {
  return state.apiServices.flatMap((service) =>
    service.models.flatMap((model) =>
      model.capabilities.some(
        (c) => c === "image-generate" || c === "image-edit",
      )
        ? [
            {
              serviceId: service.id,
              service: service.name,
              modelId: model.id,
              capabilities: model.capabilities,
              ...imageOptions(service, model.id),
            },
          ]
        : [],
    ),
  );
}

export async function readLocalImageBytes(
  storage: any,
  filePath: string,
): Promise<{ bytes: Uint8Array; mime: string; ext: "png" | "jpg" | "webp" }> {
  validateImagePath(filePath);
  const normalized = filePath.replace(/\\/g, "/");
  const url = "file:" + (normalized.startsWith("/") ? "" : "/") + normalized;
  let entry: any;
  try {
    entry = await storage?.localFileSystem?.getEntryWithUrl?.(url);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "PS_FILE",
      "无法访问本地参考图路径，请确认文件存在并已授权访问该目录。",
    );
  }
  if (!entry || entry.isFolder)
    throw new AppError("PS_FILE", "找不到指定的本地参考图文件。");
  if (entry.nativePath) validateImagePath(entry.nativePath);
  const meta = await entry.getMetadata?.();
  if (meta && Number(meta.size) > MAX_REFERENCE_BYTES)
    throw new AppError("REFERENCE_SIZE", "单张参考图最多 20 MB。");
  const raw = await entry.read({ format: storage.formats.binary });
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (!bytes.length || bytes.length > MAX_REFERENCE_BYTES)
    throw new AppError("REFERENCE_SIZE", "参考图为空或超过 20 MB 上限。");
  const mime = imageMime(bytes);
  const ext =
    mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
  return { bytes, mime, ext };
}

async function resolveToolDocument(
  state: StoredState,
  client: ComfyClient,
  toolId: string,
  nodes?: NodeCatalog,
): Promise<{ doc: WorkflowDocument; path: string; text: string; catalog: NodeCatalog }> {
  const tool = tools.find((t) => t.id === toolId);
  if (!tool) throw new AppError("AGENT_TOOL", "未找到内置工具：" + toolId);
  const binding = state.basicWorkflows[tool.id];
  const file = !binding
    ? resolveToolWorkflow(tool, await client.listWorkflows())
    : undefined;
  if (!binding && !file)
    throw new AppError(
      "AGENT_TOOL",
      `工具「${tool.name}」未匹配工作流，请先在基础编辑中绑定。`,
    );
  const path = binding?.name ?? file!.path;
  const text = binding?.text ?? (await client.readWorkflow(path));
  const catalog = nodes ?? (await client.getNodes());
  const doc = prepareBasicWorkflow(
    parseWorkflowDocument(text, catalog),
    tool.id,
    catalog,
  );
  return { doc, path, text, catalog };
}

function relightDetails() {
  return {
    tool: "comfdex_run_relight",
    description:
      "客户端 8/16 位无损渲染二次打光，自动运行 MoGe-2 几何估计并回传「Comfdex · 二次打光」双层组（正片叠底阴影 + 滤色灯光）。",
    lightTypes: ["area", "point", "directional", "spot"],
    defaultLight: DEFAULT_RELIGHT_LIGHT,
    parameters: [
      { key: "lights", label: "灯光列表（1–6 盏）", type: "array" },
      { key: "ambient", label: "环境光（0–1.5，默认 0.65）", type: "number" },
      { key: "normalStrength", label: "法线强度（0–2，默认 1.05）", type: "number" },
      { key: "depthEdge", label: "景深边缘保护（0–1，默认 0.35）", type: "number" },
      { key: "shadowStrength", label: "阴影强度（0–1，默认 0）", type: "number" },
      { key: "shadowSoftness", label: "阴影柔和度（0–1，默认 0.65）", type: "number" },
      { key: "eyes", label: "人像眼睛坐标 [{x,y,radius}]", type: "array" },
      { key: "catchlight", label: "眼神光配置 {shape,brightness,size,softness}", type: "object" },
      { key: "reuseGeometry", label: "同文档复用上次几何分析", type: "boolean" },
    ],
    profiles: [],
  };
}

async function glowDetails(
  state: StoredState,
  client: ComfyClient,
  nodes?: NodeCatalog,
) {
  let profiles: { id: string; model: string; mode: string }[] = [];
  try {
    const { doc } = await resolveToolDocument(state, client, "glow", nodes);
    profiles = (doc.descriptor.profiles ?? []).map(({ id, model, mode }) => ({
      id,
      model,
      mode,
    }));
  } catch {
    profiles = [
      { id: "glow-physical-16bit", model: "物理光学 16-bit", mode: "原图尺寸" },
      { id: "glow-ai-film", model: "AI 辅助胶片光韵", mode: "原图尺寸 · 16-bit" },
    ];
  }
  return {
    tool: "comfdex_run_glow",
    presets: Object.keys(GLOW_PRESETS),
    lensModels: Object.keys(LENS_MODELS),
    sourceModes: ["highlights", "lamps"],
    defaults: DEFAULT_GLOW_CONFIG,
    ranges: GLOW_PARAMETERS,
    parameters: [
      { key: "preset", label: "辉光预设", options: Object.keys(GLOW_PRESETS), type: "string" },
      { key: "profileId", label: "执行分支", options: profiles.map((p) => p.id), type: "string" },
      { key: "source_mode", label: "光源模式", options: ["highlights", "lamps"], type: "string" },
      { key: "lens_model", label: "镜头模型", options: Object.keys(LENS_MODELS), type: "string" },
      { key: "exposure", label: "辉光强度（0–2.5）", type: "number" },
      { key: "threshold", label: "高光阈值（0–2）", type: "number" },
      { key: "radius", label: "扩散半径 px（10–800）", type: "number" },
      { key: "falloff", label: "衰减指数（0.25–2.5）", type: "number" },
      { key: "spatial_depth", label: "光路遮挡（0–1）", type: "number" },
      { key: "surface", label: "表面受光（0–1）", type: "number" },
      { key: "volume", label: "空气散射（0–1）", type: "number" },
      { key: "dispersion", label: "镜头色散（0–1）", type: "number" },
      { key: "glow_tint", label: "辉光色调 #RRGGBB", type: "string" },
      { key: "pins", label: "手动灯光标记 [[u,v,1|-1]]", type: "array" },
      { key: "screenLayer", label: "滤色光效层无损回贴（默认 true）", type: "boolean" },
    ],
    profiles,
  };
}

async function localPlan(
  state: StoredState,
  client: ComfyClient,
  args: Args,
  options: LocalPlanOptions = {},
) {
  const { details = false, nodes, resolveImage } = options;
  const workflowPath =
    typeof args.workflowPath === "string" && args.workflowPath.trim()
      ? args.workflowPath.trim()
      : undefined;
  const preset = args.presetId
    ? state.presets.find((p) => p.id === args.presetId)
    : undefined;
  const custom = args.toolId
    ? state.basicTools.find((t) => t.id === args.toolId)
    : undefined;
  const tool = args.toolId
    ? tools.find((t) => t.id === args.toolId)
    : undefined;

  let doc: WorkflowDocument;
  let path: string;
  let text: string | undefined;

  if (workflowPath) {
    const files = await client.listWorkflows();
    if (!files.some((file) => file.path === workflowPath))
      throw new AppError("AGENT_TOOL", "找不到 ComfyUI 工作流：" + workflowPath);
    path = workflowPath;
    text = await client.readWorkflow(workflowPath);
    const catalog = nodes ?? (await client.getNodes());
    doc = parseWorkflowDocument(text, catalog);
  } else if (args.presetId) {
    if (!preset) throw new AppError("AGENT_PRESET", "找不到已保存的预设。");
    doc = preset.canvasText
      ? parseWorkflowDocument(preset.canvasText, nodes ?? (await client.getNodes()))
      : { workflow: preset.workflow, descriptor: preset.descriptor ?? {} };
    path = preset.name;
  } else if (custom) {
    path = custom.source.name;
    text = custom.source.text;
    const catalog = nodes ?? (await client.getNodes());
    doc = prepareBasicWorkflow(
      parseWorkflowDocument(text, catalog),
      String(args.toolId),
      catalog,
    );
  } else if (tool) {
    const resolved = await resolveToolDocument(state, client, tool.id, nodes);
    doc = resolved.doc;
    path = resolved.path;
    text = resolved.text;
  } else {
    throw new AppError("AGENT_TOOL", "请指定已配置的本地工具、预设或工作流路径。");
  }

  const { descriptor } = doc;
  const profiles = descriptor.profiles ?? [];
  const profileId = String(args.profileId || preset?.profileId || profiles[0]?.id || "");
  const profile = profiles.find((p) => p.id === profileId);
  if (profiles.length && !profile)
    throw new AppError("AGENT_TOOL", "模型分支不存在。");
  let graph = selectWorkflowProfile(doc.workflow, profile);
  const bindings = (preset?.bindings ?? []).filter(
    (b) =>
      graph[b.nodeId] &&
      !profile?.selectors.some((s) => s.nodeId === b.nodeId && s.field === b.field),
  );
  if (bindings.length)
    graph = applyBindings(
      graph,
      bindings.map((b) => ({ ...b, source: "parameter" })),
    );

  const rawControls = descriptor.controls ?? declaredWorkflowControls(graph);
  const psBindings = bindings
    .filter((b) => b.source === "photoshop-layer")
    .map((b) => b.nodeId);
  const primaryInputNode =
    descriptor.photoshopSelection?.inputNode ??
    psBindings[0] ??
    rawControls.find(
      (c) => isLoadImageNode(graph, c.nodeId) && c.field === "image",
    )?.nodeId ??
    Object.keys(graph).find((id) => isLoadImageNode(graph, id));

  const controls: WorkflowControl[] = [
    ...rawControls,
    ...bindings.filter((b) => !b.hidden),
  ].filter(
    (c) =>
      graph[c.nodeId] &&
      !(c.nodeId === primaryInputNode && c.field === "image") &&
      !/filename_prefix|file_path|direct_output_path|api_key|password|token/i.test(
        c.field,
      ),
  );
  const key = (c: WorkflowControl) => c.nodeId + "." + c.field;
  const available = [...new Map(controls.map((c) => [key(c), c])).values()];
  const secondaryImages = available.filter(
    (c) => isLoadImageNode(graph, c.nodeId) && c.field === "image",
  );
  const parameters = available.map((c) => {
    const imgCtrl = isImageControl(graph, c);
    return {
      key: key(c),
      label: c.label,
      ...(c.options && !(isLoadImageNode(graph, c.nodeId) && c.field === "image")
        ? { options: c.options }
        : {}),
      type: typeof graph[c.nodeId].inputs[c.field],
      ...(imgCtrl
        ? {
            kind: "image" as const,
            hint:
              c.hint ??
              "可传本地绝对图片路径、ComfyUI input 文件名，或 ps:document / ps:layer:<ID>",
          }
        : c.hint
          ? { hint: c.hint }
          : {}),
      ...(tool?.id === "outfit" &&
      isLoadImageNode(graph, c.nodeId) &&
      c.field === "image"
        ? { required: true }
        : {}),
    };
  });

  const request: BasicJobRequest = {
    requestId: createUuid(),
    url: state.config.comfyUrl,
    path,
    toolId: tool?.id ?? "workflow",
    profileId: profile?.id ?? "",
    fullReference: args.fullReference === true,
    repairGrid: state.config.repairGrid,
    workflowText: text,
    values: [],
  };
  const info = {
    parameters,
    profiles: profiles.map(({ id, model, mode }) => ({ id, model, mode })),
    ...(descriptor.outputs?.length
      ? {
          layeredSupported: true,
          outputs: descriptor.outputs.map(({ nodeId, name, blendMode }) => ({
            nodeId,
            name,
            blendMode,
          })),
        }
      : {}),
  };
  if (details) return { info, request, graph, deferredImages: new Set<string>() };

  const params =
    typeof args.params === "string"
      ? JSON.parse(args.params)
      : (args.params ?? {});
  if (!params || Array.isArray(params) || typeof params !== "object")
    throw new AppError("AGENT_TOOL", "params 需要 JSON 对象。");

  const deferredImages = new Set<string>(
    primaryInputNode ? [primaryInputNode] : [],
  );

  async function set(c: WorkflowControl, rawValue: unknown) {
    const { nodeId, field } = c;
    const isLoadImg = isLoadImageNode(graph, nodeId) && field === "image";
    const isAuxImg = AUX_IMAGE_FIELDS.has(field);
    let value = rawValue;
    if ((isLoadImg || isAuxImg) && typeof value === "string") {
      const trimmed = value.trim();
      const skipAux = isAuxImg && (AUX_IMAGE_PASSTHROUGH.has(trimmed) || c.options?.includes(trimmed));
      if (!skipAux) {
        const classified = classifyImageSource(trimmed);
        if (resolveImage) {
          value = await resolveImage(trimmed, c);
        } else {
          value = classified.kind === "comfy-input" ? classified.name : trimmed;
          if (classified.kind !== "comfy-input") deferredImages.add(nodeId);
        }
      }
    }
    if (
      (typeof value !== "string" &&
        typeof value !== "boolean" &&
        typeof value !== "number") ||
      typeof graph[nodeId].inputs[field] !== typeof value ||
      (!isLoadImg &&
        !isAuxImg &&
        c.options &&
        !c.options.includes(String(value)))
    )
      throw new AppError("AGENT_TOOL", "参数类型或选项无效 · " + key(c));
    graph = updateWorkflowInput(graph, nodeId, field, value);
    request.values.push({ nodeId, field, value });
  }

  for (const [k, value] of Object.entries(params as Record<string, unknown>)) {
    const matches = available.filter(
      (c) => key(c) === k || c.label === k || c.field === k,
    );
    if (matches.length !== 1)
      throw new AppError("AGENT_TOOL", "请使用唯一声明参数 nodeId.field · " + k);
    await set(matches[0], value);
  }

  if (args.referenceImages && typeof args.referenceImages === "object") {
    for (const [k, value] of Object.entries(
      args.referenceImages as Record<string, unknown>,
    )) {
      let target: WorkflowControl | undefined;
      if (k === "default") {
        target = secondaryImages[0];
        if (!target)
          throw new AppError("AGENT_TOOL", "当前工作流没有额外的次级参考图入口。");
      } else {
        const matches = available.filter(
          (c) =>
            isImageControl(graph, c) &&
            (key(c) === k || c.label === k || c.field === k),
        );
        if (matches.length !== 1)
          throw new AppError(
            "AGENT_TOOL",
            "找不到唯一的次级参考图入口 · " + k,
          );
        target = matches[0];
      }
      await set(target, value);
    }
  }

  if (args.prompt) {
    const field = available.find(
      (c) =>
        typeof graph[c.nodeId].inputs[c.field] === "string" &&
        !/negative|负面|反向/i.test(c.field + c.label) &&
        !c.options &&
        !isImageControl(graph, c) &&
        (/prompt|^text$/i.test(c.field) ||
          /提示词|编辑要求|修图要求|描述/.test(c.label)),
    );
    if (!field)
      throw new AppError(
        "AGENT_TOOL",
        "工具未声明提示词入口，固定工作流请省略 prompt。",
      );
    await set(field, args.prompt);
  }

  // Handle layered / composite output toggle for atmosphere and declared multi-output tools.
  const declaredOutputs = descriptor.outputs?.filter((spec) =>
    ["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(
      graph[spec.nodeId]?.class_type,
    ),
  );
  if (declaredOutputs?.length) {
    if (args.layered === false) {
      const compositeNode =
        descriptor.preview?.outputNode && graph[descriptor.preview.outputNode]
          ? descriptor.preview.outputNode
          : Object.keys(graph).find(
              (id) =>
                ["SaveImage", "ComfdexSaveImage16"].includes(graph[id].class_type) &&
                !declaredOutputs.some((out) => out.nodeId === id),
            ) ?? declaredOutputs[0].nodeId;
      request.workflowOutputLayers = [
        {
          nodeId: compositeNode,
          name: tool?.name ?? path,
          blendMode: "normal",
        },
      ];
      request.workflowOutputGroup = false;
    } else if (args.layered === true || !tool) {
      request.workflowOutputLayers = declaredOutputs.map((spec) => ({ ...spec }));
      if (descriptor.outputGroup !== undefined)
        request.workflowOutputGroup = descriptor.outputGroup;
    }
  }

  if (preset || custom || workflowPath) {
    const selection = descriptor.photoshopSelection;
    const inputs = psBindings;
    const primary = primaryInputNode;
    request.workflowPrimaryInputNode = primary;
    request.workflowInputNodes = [
      ...new Set(primary ? [primary, ...inputs] : inputs),
    ];
    for (const id of request.workflowInputNodes) deferredImages.add(id);
    const saveOutput =
      selection?.outputNode ??
      request.workflowOutputLayers?.[0]?.nodeId ??
      [...(preset?.outputs ?? []), ...Object.keys(graph)].find((id) =>
        ["SaveImage", "ComfdexSaveImage16"].includes(graph[id]?.class_type),
      );
    const previewFallback = !saveOutput
      ? Object.keys(graph).find((id) => graph[id]?.class_type === "PreviewImage")
      : undefined;
    request.workflowOutputNode = saveOutput ?? previewFallback;
    if (previewFallback) request.losslessWorkflow = true;
    request.workflowOutputRange = selection?.outputRange;
    request.workflowSelectionRequired = !!selection;
    request.fullReference ||= !!selection;
    if (
      (primary && graph[primary]?.class_type === "ComfdexLoadImage16") ||
      (request.workflowOutputNode &&
        graph[request.workflowOutputNode]?.class_type === "ComfdexSaveImage16")
    ) {
      request.preserve16Bit = true;
    }
    request.workflowText = JSON.stringify(graph);
    request.values = [];
  }

  return { info, request, graph, deferredImages };
}

export async function glowRequest(
  state: StoredState,
  client: ComfyClient,
  args: Args,
  nodes?: NodeCatalog,
): Promise<{
  request: BasicJobRequest;
  graph: ApiWorkflow;
  info: ReturnType<typeof readGlowGraph>;
  preset: GlowPresetId;
  screenLayer: boolean;
}> {
  const { doc, path } = await resolveToolDocument(state, client, "glow", nodes);
  const profileId =
    typeof args.profileId === "string" && args.profileId.trim()
      ? args.profileId.trim()
      : undefined;
  const info = readGlowGraph(doc, profileId);
  const preset: GlowPresetId =
    args.preset === "pro_mist" ||
    args.preset === "film_halation" ||
    args.preset === "atmospheric"
      ? args.preset
      : "cinematic";
  const overrides: Partial<GlowConfig> = {};
  for (const key of [
    "source_mode",
    "lens_model",
    "exposure",
    "threshold",
    "radius",
    "falloff",
    "spatial_depth",
    "surface",
    "volume",
    "dispersion",
    "glow_tint",
    "pins",
  ] as const) {
    if (args[key] !== undefined) (overrides as Record<string, unknown>)[key] = args[key];
  }
  const config = clampGlowConfig(overrides, preset);
  const forceInteractive =
    args.falloff !== undefined || args.volume !== undefined;
  const graph = applyGlowConfigToGraph(
    info,
    { preset, config },
    { forceInteractive },
  );
  const screenLayer = args.screenLayer !== false;
  const request: BasicJobRequest = {
    requestId: createUuid(),
    toolId: "glow",
    url: state.config.comfyUrl,
    path,
    profileId: profileId ?? "",
    values: [],
    fullReference: true,
    losslessWorkflow: true,
    preserve16Bit: true,
    workflowPreserveColor: true,
    workflowPreserveAlpha: true,
    workflowText: JSON.stringify(graph),
    workflowPrimaryInputNode: info.input,
    workflowOutputNode: info.output,
    workflowOutputRange: "document",
    workflowOutputLayers: screenLayer
      ? [
          {
            nodeId: info.output,
            name: "Comfdex · 影视辉光（滤色）",
            blendMode: "screen",
            extractMode: "screen-diff",
          },
        ]
      : [
          {
            nodeId: info.output,
            name: "Comfdex · 影视辉光",
            blendMode: "normal",
          },
        ],
    workflowInputNodes: [info.input],
  };
  return { request, graph, info, preset, screenLayer };
}

export async function checkLocalWorkflow(
  state: StoredState,
  client: ComfyClient,
  args: Args,
) {
  const [devices, nodes] = await Promise.all([
    client.deviceMemory(),
    client.getNodes(),
  ]);
  if (args.toolId === "relight") {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const type of RELIGHT_REQUIRED_NODES) {
      if (!nodes[type])
        errors.push(`当前 ComfyUI 缺少二次打光节点 ${type}。`);
    }
    const modelSpec = nodes.LoadMoGeModel?.input?.required?.model_name;
    const choices = Array.isArray(modelSpec?.[0]) ? modelSpec[0] : undefined;
    if (choices && !choices.includes(RELIGHT_MOGE_MODEL)) {
      errors.push(`LoadMoGeModel 缺少权重文件 ${RELIGHT_MOGE_MODEL}。`);
    }
    const supports16Bit = Boolean(
      nodes.ComfdexLoadImage16 && nodes.ComfdexSaveImage16,
    );
    if (!supports16Bit)
      warnings.push("未检测到 16 位加载/保存节点，将使用 8 位几何分析。");
    return {
      valid: errors.length === 0,
      errors,
      warnings,
      devices,
      supports16Bit,
      profileId: "relight-client-render",
      nodeCount: RELIGHT_REQUIRED_NODES.length + 3,
      selectionRequired: false,
      scope: "静态检查，未运行模型。设备剩余显存为即时值。",
    };
  }
  if (args.toolId === "glow") {
    const parsedParams =
      typeof args.params === "string"
        ? JSON.parse(args.params)
        : (args.params ?? {});
    const mergedArgs: Args = {
      ...(parsedParams && typeof parsedParams === "object" ? parsedParams : {}),
      ...args,
    };
    const { graph, info, request } = await glowRequest(
      state,
      client,
      mergedArgs,
      nodes,
    );
    const check = validateWorkflow(graph, nodes, {
      deferredImageNodes: new Set([info.input]),
    });
    return {
      ...check,
      devices,
      profileId: request.profileId || "glow-physical-16bit",
      nodeCount: Object.keys(graph).length,
      selectionRequired: false,
      scope: "静态检查，未运行模型。设备剩余显存为即时值。",
    };
  }
  const { graph, request, deferredImages } = await localPlan(
    state,
    client,
    args,
    { details: false, nodes },
  );
  const check = validateWorkflow(graph, nodes, {
    deferredImageNodes: deferredImages,
  });
  return {
    ...check,
    devices,
    profileId: request.profileId,
    nodeCount: Object.keys(graph).length,
    selectionRequired:
      request.workflowSelectionRequired ||
      ["remove", "outpaint"].includes(request.toolId),
    scope: "静态检查，未运行模型。设备剩余显存为即时值。",
  };
}

export async function listCapabilities(
  state: StoredState,
  client: ComfyClient,
  args: Args,
) {
  const comfy = await client.listWorkflows().then(
    (files) => ({
      connected: true,
      url: state.config.comfyUrl,
      workflows: files.map((f) => f.path),
    }),
    (error) => ({
      connected: false,
      url: state.config.comfyUrl,
      error: readableError(error),
      workflows: [] as string[],
    }),
  );
  let details: unknown;
  if (args.toolId === "relight") {
    details = relightDetails();
  } else if (args.toolId === "glow") {
    details = await glowDetails(state, client);
  } else if (args.toolId || args.presetId || args.workflowPath) {
    details = (await localPlan(state, client, args, { details: true })).info;
  }
  return {
    comfy,
    details,
    savedPackageRoot: state.config.comfyPackageRoot,
    tools: [
      ...tools.map(({ id, name }) => ({
        id,
        name,
        binding: state.basicWorkflows[id]?.name,
        available: true,
        ...(id === "relight"
          ? { dedicatedTool: "comfdex_run_relight" }
          : id === "glow"
            ? { dedicatedTool: "comfdex_run_glow" }
            : {}),
      })),
      ...state.basicTools.map(({ id, name }) => ({ id, name, available: true })),
    ],
    presets: state.presets.map((p) => ({
      id: p.id,
      name: p.name,
      format: p.canvasText ? "canvas" : "api",
    })),
    cloudModels: cloudModels(state),
    preferred: state.config.cloudModelKey,
  };
}

export async function localRequest(
  state: StoredState,
  client: ComfyClient,
  args: Args,
  resolveImage?: SecondaryImageResolver,
) {
  return (await localPlan(state, client, args, { resolveImage })).request;
}

export function cloudRequest(state: StoredState, args: Args) {
  const hasImageInput =
    args.useSelection === true ||
    (Array.isArray(args.referenceImagePaths) &&
      args.referenceImagePaths.length > 0);
  const candidates = cloudModels(state).filter(
    (m) =>
      (!args.serviceId || m.serviceId === args.serviceId) &&
      (!args.modelId || m.modelId === args.modelId),
  );
  const selected =
    candidates.find(
      (m) => m.serviceId + ":" + m.modelId === state.config.cloudModelKey,
    ) ??
    candidates.find((m) =>
      m.capabilities.includes(hasImageInput ? "image-edit" : "image-generate"),
    ) ??
    candidates[0];
  if (!selected) throw new AppError("API_MODEL", "未找到匹配的云端生图模型。");
  return {
    requestId: createUuid(),
    serviceId: selected.serviceId,
    modelId: selected.modelId,
    prompt: String(args.prompt),
    useSelection: args.useSelection === true,
    aspectRatio: String(args.aspectRatio ?? "auto"),
    imageSize: String(args.imageSize ?? "auto"),
  };
}

export interface LocalComfyDeps {
  loadState: () => Promise<StoredState>;
  saveComfyConfig: (patch: {
    comfyUrl: string;
    comfyPackageRoot?: string;
  }) => Promise<void>;
  createClient: (url: string) => Pick<ComfyClient, "health" | "deviceMemory">;
  localComfy?: (
    action: "comfyScan" | "comfyStart",
    packageRoot?: string,
  ) => Promise<{ packages: LocalComfyPackage[] }>;
  rememberScanned?: (packages: LocalComfyPackage[]) => void;
  signal?: ChatStopSignal;
  pollIntervalMs?: number;
  startTimeoutMs?: number;
}

export async function runLocalComfy(args: Args, deps: LocalComfyDeps) {
  const action = String(args.action);
  const requestedRoot =
    typeof args.root === "string" && args.root.trim()
      ? args.root.trim()
      : undefined;
  const state = await deps.loadState();
  const savedRoot = state.config.comfyPackageRoot;
  const currentUrl = state.config.comfyUrl;

  if (action === "status") {
    const client = deps.createClient(currentUrl);
    try {
      await client.health();
      const devices = await client.deviceMemory().catch(() => []);
      return {
        connected: true,
        url: currentUrl,
        savedPackageRoot: savedRoot,
        devices,
        message: `ComfyUI 已连接（${currentUrl}）`,
      };
    } catch (error) {
      return {
        connected: false,
        url: currentUrl,
        savedPackageRoot: savedRoot,
        error: readableError(error),
        message: `ComfyUI 未连接（${currentUrl}）`,
      };
    }
  }

  if (!deps.localComfy)
    throw new AppError(
      "LOCAL_COMFY",
      "扫描或启动秋叶整合包需要 Windows 版 Comfdex。",
    );

  const scanned = await deps.localComfy("comfyScan", requestedRoot ?? savedRoot);
  const packages = scanned.packages ?? [];
  deps.rememberScanned?.(packages);
  checkAgentStop(deps.signal);

  if (action === "scan") {
    return {
      packages,
      currentUrl,
      savedPackageRoot: savedRoot,
      message: `扫描到 ${packages.length} 个本机整合包`,
    };
  }

  const findByRoot = (root?: string) =>
    root
      ? packages.find((p) => p.root.toLowerCase() === root.toLowerCase())
      : undefined;
  const packLabel = (pack: LocalComfyPackage) =>
    pack.root.split(/[\\/]/).filter(Boolean).pop() || pack.root;

  if (action === "connect") {
    const explicit = findByRoot(requestedRoot);
    const preferred =
      explicit ??
      quickPackage(packages, savedRoot) ??
      (() => {
        const running = packages.filter(
          (p) => p.status === "online" || p.status === "starting",
        );
        return running.length === 1 ? running[0] : undefined;
      })();
    if (
      !preferred ||
      (preferred.status !== "online" && preferred.status !== "starting")
    ) {
      return {
        connected: false,
        packages,
        savedPackageRoot: savedRoot,
        reason: explicit
          ? `整合包「${packLabel(explicit)}」当前未运行（状态：${explicit.status}）。`
          : "未发现正在运行的本机 ComfyUI 整合包，可用 start 启动已保存的默认整合包或请用户在设置中选择。",
      };
    }
    const url = `http://localhost:${preferred.port}`;
    await deps.saveComfyConfig({
      comfyUrl: url,
      comfyPackageRoot: preferred.root,
    });
    let healthy = preferred.status === "online";
    try {
      await deps.createClient(url).health();
      healthy = true;
    } catch {
      healthy = false;
    }
    return {
      connected: healthy,
      url,
      root: preferred.root,
      port: preferred.port,
      status: preferred.status,
      packages,
      message: healthy
        ? `已连接本机整合包「${packLabel(preferred)}」（${url}）`
        : `已切换到「${packLabel(preferred)}」（${url}），服务正在启动中`,
    };
  }

  if (action === "start") {
    // If the requested or saved package is already online, simply connect without spawning a process.
    const existing = findByRoot(requestedRoot ?? savedRoot);
    if (existing && existing.status === "online") {
      const url = `http://localhost:${existing.port}`;
      await deps.saveComfyConfig({
        comfyUrl: url,
        comfyPackageRoot: existing.root,
      });
      return {
        started: false,
        connected: true,
        url,
        root: existing.root,
        port: existing.port,
        message: `整合包「${packLabel(existing)}」已在运行，已连接（${url}）`,
      };
    }
    // Security invariant: never execute an unselected offline Python binary automatically.
    if (
      !savedRoot ||
      (requestedRoot && requestedRoot.toLowerCase() !== savedRoot.toLowerCase())
    ) {
      return {
        started: false,
        connected: false,
        needsUserSelection: true,
        packages,
        savedPackageRoot: savedRoot,
        reason:
          "为保护本机安全，AI Work 仅允许自动启动用户已在连接设置中选定保存的默认整合包；请先在 Comfdex 连接设置中选择目标整合包。",
      };
    }
    const target = findByRoot(savedRoot);
    if (!target) {
      return {
        started: false,
        connected: false,
        packages,
        savedPackageRoot: savedRoot,
        reason: `未找到已保存的默认整合包目录：${savedRoot}，请重新扫描并在设置中更新。`,
      };
    }
    const launch = await deps.localComfy("comfyStart", target.root);
    const updated =
      launch.packages?.find(
        (p) => p.root.toLowerCase() === target.root.toLowerCase(),
      ) ?? target;
    const url = `http://localhost:${updated.port}`;
    await deps.saveComfyConfig({
      comfyUrl: url,
      comfyPackageRoot: target.root,
    });
    const client = deps.createClient(url);
    const pollMs = deps.pollIntervalMs ?? 1000;
    const deadline = Date.now() + (deps.startTimeoutMs ?? 45_000);
    let ready = false;
    while (Date.now() < deadline) {
      checkAgentStop(deps.signal);
      try {
        await client.health();
        ready = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    }
    return {
      started: true,
      connected: ready,
      url,
      root: target.root,
      port: updated.port,
      message: ready
        ? `已启动并连接默认整合包「${packLabel(target)}」（${url}）`
        : `已启动默认整合包「${packLabel(target)}」（${url}），仍在初始化中，请稍后用 status 复查。`,
    };
  }

  throw new AppError("AGENT_ARGS", "未知的本机 ComfyUI 操作：" + action);
}

export async function awaitAgentJob(
  id: string,
  list: () => BasicJob[],
  cancel: () => unknown,
  signal?: ChatStopSignal,
) {
  const current = () => list().find(item => item.id === id);
  let stopping: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  const stop = () => {
    const job = current();
    // Photoshop writes are atomic. Wait for the result instead of interrupting a modal edit.
    if (job && !stopping && !["writing","completed","failed","cancelled","write-pending","cancelling"].includes(job.status)) {
      stopping = (async () => {
        try { await cancel(); } catch { /* The queue exposes failed interruption and retry. */ }
      })();
    }
    wake?.();
  };
  signal?.addEventListener("abort", stop, {once:true});
  try {
    for (;;) {
      const job = current();
      if (signal?.aborted && job?.status !== "writing") {
        if (!stopping) stop();
        await stopping;
        checkAgentStop(signal);
      }
      if (!job) throw new AppError("AGENT_JOB", "任务已清理。");
      if (job.status === "completed") return job;
      if (["failed", "cancelled", "write-pending"].includes(job.status))
        throw new AppError(job.errorCode ?? "AGENT_JOB", job.message);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 350);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = undefined;
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

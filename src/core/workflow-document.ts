import { imagePreviewGraph } from "./image-preview";
import { AppError } from "./errors";
import { comboOptions, parseWorkflow, parseWorkflowJson } from "./workflows";
import { hasComfdexDeclaration } from "./sdppp-runtime";
import { isNativeNodeId, isStudioPath, isWindowSize } from "./native-window-target";
import type {
  ApiWorkflow,
  CanvasWorkflowDocument,
  InvocationMode,
  NodeCatalog,
  NodeDefinition,
  PsBlendMode,
  WorkflowDescriptor,
  WorkflowDocument,
  WorkflowInvocationSpec,
  WorkflowOutputLayerSpec,
  WorkflowProfile,
  WorkflowPreviewSpec,
  WorkflowControl,
  CapturedInput,
} from "../types";
const IMAGE_LOADERS = new Set(["LoadImage", "ComfdexLoadImage16"]);
const IMAGE_SAVERS = new Set(["SaveImage", "ComfdexSaveImage16", "PreviewImage"]);
export const PS_BLEND_MODES = new Set<PsBlendMode>([
  "normal",
  "screen",
  "multiply",
  "linearDodge",
  "overlay",
  "softLight",
]);

function parseOutputLayers(
  raw: unknown,
  workflow?: ApiWorkflow,
): WorkflowOutputLayerSpec[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || !raw.length || raw.length > 32)
    throw new AppError("WORKFLOW_PROFILE", "工作流的多图层输出声明格式不正确。");
  const layers: WorkflowOutputLayerSpec[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new AppError("WORKFLOW_PROFILE", `outputs[${index}] 格式不正确。`);
    const item = entry as Record<string, unknown>;
    const nodeId = typeof item.nodeId === "string" ? item.nodeId.trim() : "";
    if (!nodeId || (workflow && !IMAGE_SAVERS.has(workflow[nodeId]?.class_type)))
      throw new AppError(
        "WORKFLOW_PROFILE",
        `outputs[${index}] 需要指向有效的 SaveImage / PreviewImage 输出节点。`,
      );
    const name =
      item.name === undefined
        ? undefined
        : typeof item.name === "string" && item.name.trim() && item.name.trim().length <= 120
          ? item.name.trim()
          : (() => {
              throw new AppError("WORKFLOW_PROFILE", `outputs[${index}] 的图层名称格式不正确。`);
            })();
    const blendMode =
      item.blendMode === undefined
        ? undefined
        : typeof item.blendMode === "string" && PS_BLEND_MODES.has(item.blendMode as PsBlendMode)
          ? (item.blendMode as PsBlendMode)
          : (() => {
              throw new AppError("WORKFLOW_PROFILE", `outputs[${index}] 的混合模式不受支持。`);
            })();
    const opacity =
      item.opacity === undefined
        ? undefined
        : typeof item.opacity === "number" && Number.isFinite(item.opacity) && item.opacity >= 0 && item.opacity <= 100
          ? item.opacity
          : (() => {
              throw new AppError("WORKFLOW_PROFILE", `outputs[${index}] 的不透明度需在 0–100 之间。`);
            })();
    const extractMode =
      item.extractMode === undefined
        ? undefined
        : item.extractMode === "screen-diff"
          ? ("screen-diff" as const)
          : (() => {
              throw new AppError("WORKFLOW_PROFILE", `outputs[${index}] 的提取模式不受支持。`);
            })();
    layers.push({
      nodeId,
      ...(name !== undefined && { name }),
      ...(blendMode !== undefined && { blendMode }),
      ...(opacity !== undefined && { opacity }),
      ...(extractMode !== undefined && { extractMode }),
    });
  }
  return layers;
}

function parseOutputGroup(raw: unknown): string | boolean | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  if (raw === true) return true;
  if (typeof raw === "string" && raw.trim() && raw.trim().length <= 120)
    return raw.trim();
  throw new AppError("WORKFLOW_PROFILE", "工作流的图层组声明 outputGroup 格式不正确。");
}
export function updateWorkflowInput(
  workflow: ApiWorkflow,
  nodeId: string,
  field: string,
  value: string | number | boolean,
): ApiWorkflow {
  const node = workflow[nodeId];
  if (!node || !(field in node.inputs))
    throw new AppError("WORKFLOW_FIELD", "工作流参数已更新，请重新读取。");
  const meta = { ...node._meta };
  if (IMAGE_LOADERS.has(node.class_type) && field === "image") {
    delete meta.comfdex_mask;
    delete meta.comfdex_source;
  }
  return {
    ...workflow,
    [nodeId]: {
      ...node,
      inputs: { ...node.inputs, [field]: value },
      _meta: meta,
    },
  };
}
export function bindCapturedInput(
  workflow: ApiWorkflow,
  nodeId: string,
  field: string,
  input: CapturedInput,
): ApiWorkflow {
  const node = workflow[nodeId];
  if (!node || !IMAGE_LOADERS.has(node.class_type) || field !== "image")
    throw new AppError(
      "WORKFLOW_IMAGE",
      "此图片入口已更新，请重新读取工作流。",
    );
  return {
    ...workflow,
    [nodeId]: {
      ...node,
      inputs: { ...node.inputs, [field]: input.image },
      _meta: {
        ...node._meta,
        comfdex_mask: input.mask,
        comfdex_source: {
          documentId: input.document.id,
          bounds: input.bounds,
          document: input.document,
          image: input.image,
        },
      },
    },
  };
}

export function declaredWorkflowControls(
  workflow: ApiWorkflow,
): WorkflowControl[] {
  return Object.entries(workflow).flatMap(([nodeId, node]) => {
    const title = node._meta?.title ?? "";
    if (!title.startsWith("#")) return [];
    const fields = Object.entries(node.inputs).filter(([, value]) =>
      ["string", "number", "boolean"].includes(typeof value),
    );
    const label =
      title.replace(/^#\s*(?:\d+[.．、]\s*)?/, "") || node.class_type;
    return fields.map(([field]) => ({
      nodeId,
      field,
      label: fields.length === 1 ? label : `${label} · ${field}`,
      hint: node._meta?.comfdex_hint,
    }));
  });
}

type CanvasNode = {
  id: number | string;
  type: string;
  title?: string;
  mode?: number;
  inputs?: {
    name: string;
    type?: string | number;
    link?: number | null;
    widget?: { name: string };
  }[];
  outputs?: { type?: string | number }[];
  widgets_values?: unknown[] | Record<string, unknown>;
  properties?: Record<string, unknown>;
};

function canvasTypesMatch(first: unknown, second: unknown): boolean {
  const a = String(first ?? "");
  const b = String(second ?? "");
  return (
    ["", "*", "0"].includes(a) ||
    ["", "*", "0"].includes(b) ||
    a.split(",").some((type) => b.split(",").includes(type))
  );
}

function activeCanvasGraph(canvas: any, catalog: NodeCatalog) {
  const nodes = new Map<string, CanvasNode>(
    canvas.nodes.map((node: CanvasNode) => [String(node.id), node]),
  );
  const links = new Map<number, unknown[]>(
    canvas.links.map((link: unknown[]) => [link[0], link]),
  );
  const frontendOnly = new Set([
    "MarkdownNote",
    "Note",
    "Label (rgthree)",
    "Fast Groups Bypasser (rgthree)",
    "Fast Groups Muter (rgthree)",
    "Fast Bypasser (rgthree)",
    "Fast Muter (rgthree)",
  ]);
  function resolve(
    nodeId: string,
    slot: number,
    type: unknown,
    seen = new Set<string>(),
  ): [string, number] | undefined {
    const node = nodes.get(nodeId);
    if (!node)
      throw new AppError("WORKFLOW_LINK", "画布连线引用了不存在的节点。");
    if (node.mode === 2) return;
    if (node.mode !== 4 && node.type !== "Reroute") return [nodeId, slot];
    const key = `${nodeId}:${slot}`;
    if (seen.has(key))
      throw new AppError("WORKFLOW_CYCLE", "绕过节点的连线包含循环。");
    seen.add(key);
    const inputs = node.inputs ?? [];
    const outputType = node.outputs?.[slot]?.type ?? type;
    let index = inputs[slot] ? slot : 0;
    if (
      node.type !== "Reroute" &&
      type != null &&
      type !== "*" &&
      type !== ""
    ) {
      const sameSlot = inputs[slot];
      if (
        sameSlot &&
        canvasTypesMatch(sameSlot.type, outputType) &&
        canvasTypesMatch(sameSlot.type, type)
      ) {
        index = slot;
      } else {
        index = inputs.findIndex((input) => input.type === type);
        if (index === -1)
          index = inputs.findIndex(
            (input) =>
              canvasTypesMatch(input.type, outputType) &&
              canvasTypesMatch(input.type, type),
          );
      }
    }
    const input = inputs[index];
    if (input?.link == null) return;
    const link = links.get(input.link);
    if (!link || String(link[3]) !== nodeId || Number(link[4]) !== index)
      throw new AppError(
        "WORKFLOW_LINK",
        "绕过节点的连线不完整，请重新保存画布。",
      );
    return resolve(String(link[1]), Number(link[2]), input.type ?? type, seen);
  }
  const active = [...nodes.values()].filter(
    (node) =>
      node.mode !== 2 &&
      node.mode !== 4 &&
      node.type !== "Reroute" &&
      !frontendOnly.has(node.type),
  );
  const connections = new Map<string, Record<string, [string, number]>>();
  // Display-only helpers stay reachable when used as pass-through nodes, but
  // should not pull otherwise unused branches into a saved image workflow.
  const displayOnly = new Set([
    "Image Comparer (rgthree)",
    "easy showAnything",
  ]);
  const outputs = active.filter(
    (node) => catalog[node.type]?.output_node && !displayOnly.has(node.type),
  );
  const outputNodes = outputs.length ? outputs : active;
  const needed = new Set<string>();
  function visit(node: CanvasNode) {
    const id = String(node.id);
    if (needed.has(id)) return;
    needed.add(id);
    const incoming: Record<string, [string, number]> = {};
    for (const [index, input] of (node.inputs ?? []).entries()) {
      if (input.link == null) continue;
      const link = links.get(input.link);
      if (
        !link ||
        String(link[3]) !== String(node.id) ||
        Number(link[4]) !== index
      )
        throw new AppError(
          "WORKFLOW_LINK",
          "画布连线不完整，请重新保存工作流。",
        );
      const source = resolve(
        String(link[1]),
        Number(link[2]),
        input.type ?? link[5],
      );
      if (source) incoming[input.name] = source;
    }
    connections.set(id, incoming);
    for (const [source] of Object.values(incoming)) visit(nodes.get(source)!);
  }
  outputNodes.forEach(visit);
  return {
    nodes: active.filter((node) => needed.has(String(node.id))),
    connections,
  };
}
function canvasNodeTitle(node: CanvasNode): string {
  const properties = node.properties ?? {};
  if (
    properties.sdppp_visible_if &&
    typeof properties.lm_visible_title === "string"
  )
    return `#${properties.lm_visible_title.replace(/^[.#]/, "")}`;
  if (node.title && /^[#.]/.test(node.title)) return node.title;
  return typeof properties.sdppp_widgetable_title === "string"
    ? properties.sdppp_widgetable_title
    : (node.title ?? node.type);
}

export function fieldSchema(
  definition: NodeDefinition | undefined,
  field: string,
  values: Record<string, unknown>,
): unknown[] | undefined {
  const direct =
    definition?.input?.required?.[field] ??
    definition?.input?.optional?.[field];
  if (direct) return direct;
  const [parent, child] = field.split(".");
  const root =
    definition?.input?.required?.[parent] ??
    definition?.input?.optional?.[parent];
  const options = root?.[1] as
    | { options?: { key: string; inputs: NodeDefinition["input"] }[] }
    | undefined;
  const nested = options?.options?.find(
    (option) => option.key === values[parent],
  )?.inputs;
  return nested?.required?.[child] ?? nested?.optional?.[child];
}

export const invocationModes: readonly InvocationMode[] = ["nodes", "studio", "native-window", "sdppp"];

export function parseInvocationSpec(value: unknown): WorkflowInvocationSpec | undefined {
  if (value === undefined) return;
  const spec = value as WorkflowInvocationSpec;
  if (!spec || typeof spec !== "object" || Array.isArray(spec) ||
      Object.keys(spec).some((key) => !["mode", "studioPath", "entryNode", "inputNode", "outputNode", "windowSize"].includes(key)) ||
      (spec.mode !== undefined && !invocationModes.includes(spec.mode)) ||
      (spec.studioPath !== undefined && !isStudioPath(spec.studioPath)) ||
      [spec.entryNode, spec.inputNode, spec.outputNode].some((id) => id !== undefined && !isNativeNodeId(id)) ||
      (spec.windowSize !== undefined && !isWindowSize(spec.windowSize)))
    throw new AppError("WORKFLOW_INVOCATION", "原始调用的模式、节点、窗口尺寸或本机 Studio 路径无效。");
  return { ...spec };
}

/** An imported workflow can choose a built-in view or a same-origin studio. */
export function parsePreviewSpec(spec:unknown,workflow:ApiWorkflow = {},profiles?:WorkflowProfile[]):WorkflowPreviewSpec|undefined{
  if(spec===undefined)return;
  if (spec !== true && (!spec || typeof spec !== "object" || Array.isArray(spec)))
    throw new AppError("WORKFLOW_PREVIEW","预览模块请填写 true 或配置对象。");
  // A third-party page may declare only its local path. Validate it through
  // the same allowlist as explicit native windows, never an external URL.
  const page = typeof spec === "object" && spec !== null && "studioPath" in spec;
  const p={ version:1, module:page ? "native" : "image", ...(spec === true ? {} : spec) } as WorkflowPreviewSpec;
  if(String(p.module)==="live")p.module="image";
  const fail=(message:string):never=>{throw new AppError("WORKFLOW_PREVIEW","预览模块"+message);};
  if(!p||typeof p!=="object"||p.version!==1||!["atmosphere","glow","relight","image","native"].includes(p.module))
    fail("只支持 version 1 的 atmosphere、glow、relight、image/live 或 native。");
  if(p.title!==undefined&&(typeof p.title!=="string"||p.title.length>60))fail("标题无效。");
  if (p.module === "native") {
    if (Object.keys(p).some((key) => !["version", "module", "title", "studioPath", "entryNode", "inputNode", "outputNode", "windowSize"].includes(key)))
      fail("含有未支持的字段。");
    const { module, version, title, ...invocation } = p;
    try { parseInvocationSpec(invocation); }
    catch { fail("的节点、窗口尺寸或本机 Studio 路径无效。"); }
    return { ...p };
  }
  if(Object.keys(p).some(k=>!["version","module","inputNode","outputNode","effectNode","title","profileId","live"].includes(k)))fail("含有未支持的字段。");
  if(p.live!==undefined&&typeof p.live!=="boolean")fail("的 live 需要布尔值。");
  if(p.profileId!==undefined&&(typeof p.profileId!=="string"||!profiles?.some(x=>x.id===p.profileId)))fail("引用了不存在的分支。");
  const node=(key:string|undefined,types:string[])=>typeof key==="string"&&Object.prototype.hasOwnProperty.call(workflow,key)&&types.includes(workflow[key].class_type);
  const loaders = ["ComfdexLoadImage16","LoadImage"];
  const savers = ["ComfdexSaveImage16","SaveImage","PreviewImage"];
  const candidates = (id:string|undefined, types:string[], label:string) => {
    if (id !== undefined) {
      if (!node(id,types)) fail(`的${label}节点「${String(id)}」不存在或类型不符，请指定 ${types.join(" / ")}。`);
      return [id];
    }
    return types.flatMap(type=>Object.keys(workflow).filter(key=>workflow[key].class_type===type));
  };
  const inputs=candidates(p.inputNode,loaders,"输入");
  const outputs=candidates(p.outputNode,savers,"输出");
  if (!inputs.length || !outputs.length) fail("需要 LoadImage 输入和 SaveImage 或 PreviewImage 输出。");
  if(p.module==="atmosphere" && p.effectNode && !node(p.effectNode,["LMNaturalAtmosphere"]))fail("缺少自然光雾节点。");
  if(p.module==="glow"&&!node(p.effectNode,["ComfdexCinematicGlow","CinematicLensGlow"]))fail("缺少影视辉光节点。");
  if(p.module==="relight"&&!node(p.effectNode,["ComfdexRelight","RelightingNode"]))fail("缺少二次打光节点。");
  if(p.module==="image"&&p.effectNode!==undefined)fail("通用预览无需 effectNode。");
  const branch = selectWorkflowProfile(workflow, profiles?.find(x => x.id === p.profileId) ?? profiles?.[0]);
  let reachable:ApiWorkflow | undefined;
  pairs: for(const outputNode of outputs) for(const inputNode of inputs) {
    try {
      const selected=imagePreviewGraph(branch,inputNode,outputNode,false);
      if (p.effectNode && !selected[p.effectNode]) continue;
      if(p.module==="atmosphere"&&!p.effectNode){
        const effect=Object.keys(selected).find(id=>selected[id].class_type==="LMNaturalAtmosphere");
        if(!effect)continue;
        p.effectNode=effect;
      }
      reachable=selected;
      Object.assign(p,{inputNode,outputNode});
      break pairs;
    } catch { /* Another branch may be connected. */ }
  }
  if (!reachable) return fail("的主图或效果节点未连接到指定分支输出，请核对 inputNode 和 outputNode。");
  if (p.module === "glow" && p.effectNode) {
    const ctx = reachable[p.effectNode].inputs.glow_context;
    if (!Array.isArray(ctx) || reachable[String(ctx[0])]?.class_type !== "ComfdexGlowPrepare")
      fail("的辉光节点需要连接 ComfdexGlowPrepare。");
  }
  return {...p};
}

export function readWorkflowDescriptor(
  value: any,
  workflow: ApiWorkflow,
  sdppp: boolean,
): WorkflowDescriptor {
  const explicit = value?.declaration === "comfdex";
  if (explicit && value.schemaVersion !== 1 && !(value.preview && value.schemaVersion === undefined))
    throw new AppError(
      "WORKFLOW_PROFILE",
      `Comfdex 声明的 schemaVersion 为 ${String(value.schemaVersion)}，当前支持版本 1。`,
    );
  const declarations = [
    {
      path: "controls",
      list: explicit
        ? value.controls === undefined
          ? []
          : value.controls
        : (value?.controls ?? declaredWorkflowControls(workflow)),
    },
  ];
  if (explicit) {
    if (value.profiles !== undefined) {
      if (!Array.isArray(value.profiles))
        throw new AppError(
          "WORKFLOW_PROFILE",
          "模型分支声明 profiles 必须是数组。",
        );
      declarations.push(
        ...value.profiles.map((profile: any, index: number) => ({
          path: `profiles[${index}].controls${typeof profile?.id === "string" ? `（分支 ${profile.id}）` : ""}`,
          list: profile?.controls,
        })),
      );
    }
  }
  let controls: WorkflowControl[] = [];
  for (const { path, list } of declarations) {
    if (!Array.isArray(list))
      throw new AppError("WORKFLOW_PROFILE", `控件声明 ${path} 必须是数组。`);
    for (const [index, control] of list.entries()) {
      const location = `${path} 第 ${index + 1} 项`;
      if (
        !control ||
        typeof control.label !== "string" ||
        [control.unit,control.group].some(v=>v!==undefined && typeof v!=="string") ||
        [control.min,control.max,control.step].some(v=>v!==undefined && !Number.isFinite(v)) ||
        (control.step!==undefined && control.step<=0) ||
        (control.min!==undefined && control.max!==undefined && control.min>control.max) ||
        (control.default!==undefined && typeof control.default!==typeof workflow[control.nodeId]?.inputs?.[control.field]) ||
        (control.controlType!==undefined && !["range","slider","seed","color","toggle","select","text"].includes(control.controlType)) ||
        (control.hint !== undefined && typeof control.hint !== "string") ||
        (control.options &&
          (!Array.isArray(control.options) ||
            control.options.some(
              (option: unknown) => typeof option !== "string",
            ))) ||
        !["string", "number", "boolean"].includes(
          typeof workflow[control.nodeId]?.inputs?.[control.field],
        )
      )
        throw new AppError(
          "WORKFLOW_PROFILE",
          `${location} 的控件无效（${describeControlTarget(control)}）。`,
        );
      if (
        control.when &&
        (!workflow[control.when.nodeId]?.inputs ||
          !(control.when.field in workflow[control.when.nodeId].inputs))
      )
        throw new AppError(
          "WORKFLOW_PROFILE",
          `${location} 的显示条件 when 引用无效（${describeControlTarget(control.when)}）。`,
        );
      controls.push(control);
    }
  }
  if (explicit) {
    const unique = new Map<string, WorkflowControl>();
    for (const control of controls)
      unique.set(`${control.nodeId}:${control.field}`, control);
    controls = [...unique.values()];
  }
  const photoshopSelection = explicit ? value.photoshopSelection : undefined;
  if (
    photoshopSelection !== undefined &&
    (typeof photoshopSelection?.inputNode !== "string" ||
      !["LoadImage", "ComfdexLoadImage16"].includes(
        workflow[photoshopSelection.inputNode]?.class_type,
      ) ||
      typeof photoshopSelection?.outputNode !== "string" ||
      !["SaveImage", "ComfdexSaveImage16"].includes(
        workflow[photoshopSelection.outputNode]?.class_type,
      ) ||
      (photoshopSelection.outputRange !== undefined &&
        photoshopSelection.outputRange !== "selection" &&
        photoshopSelection.outputRange !== "document"))
  )
    throw new AppError(
      "WORKFLOW_PROFILE",
      "自动读取 Photoshop 选区需要指定 LoadImage 输入和 SaveImage 输出。",
    );
  const declaration = explicit
    ? {
        declaration: "comfdex" as const,

        ...(photoshopSelection && { photoshopSelection }),
      }
    : {};
  const invocation = parseInvocationSpec(value?.invocation);
  const outputs = parseOutputLayers(value?.outputs, workflow);
  const outputGroup = parseOutputGroup(value?.outputGroup);
  const metadata = {
    ...(invocation && { invocation }),
    ...(outputs && { outputs }),
    ...(outputGroup !== undefined && { outputGroup }),
  };
  const previewFields = (preview?: WorkflowPreviewSpec) => !preview ? {} :
    preview.module === "native" ? { nativePreview: preview } : { preview };
  if (!value?.profiles) {
    const preview = parsePreviewSpec(value?.preview, workflow);
    return { ...declaration, ...metadata, ...previewFields(preview), sdppp, controls };
  }
  if (value.schemaVersion !== 1 || !Array.isArray(value.profiles))
    throw new AppError("WORKFLOW_PROFILE", "工作流的模型分支声明格式不正确。");
  const ids = new Set<string>();
  for (const [index, profile] of (
    value.profiles as WorkflowProfile[]
  ).entries()) {
    const location = `profiles[${index}]${typeof profile?.id === "string" ? `（分支 ${profile.id}）` : ""}`;
    if (
      !profile ||
      typeof profile.id !== "string" ||
      ids.has(profile.id) ||
      typeof profile.model !== "string" ||
      typeof profile.mode !== "string" ||
      !Array.isArray(profile.selectors) ||
      !Array.isArray(profile.controls)
    )
      throw new AppError(
        "WORKFLOW_PROFILE",
        `${location} 缺少有效的 ID、模型、模式、选择器或控件，或分支 ID 重复。`,
      );
    ids.add(profile.id);
    for (const field of [...profile.selectors, ...profile.controls]) {
      if (
        !field ||
        !workflow[field.nodeId]?.inputs ||
        !(field.field in workflow[field.nodeId].inputs)
      )
        throw new AppError(
          "WORKFLOW_PROFILE",
          `${location} 引用了不存在的参数（${describeControlTarget(field)}）。`,
        );
    }
    const invalidSelector = profile.selectors.find(
      (selector) => typeof selector.value !== "boolean",
    );
    if (invalidSelector)
      throw new AppError(
        "WORKFLOW_PROFILE",
        `${location} 的选择器需要布尔值（${describeControlTarget(invalidSelector)}）。`,
      );
    for (const control of profile.controls) {
      if (
        typeof control.label !== "string" ||
        [control.unit,control.group].some(v=>v!==undefined && typeof v!=="string") ||
        [control.min,control.max,control.step].some(v=>v!==undefined && !Number.isFinite(v)) ||
        (control.step!==undefined && control.step<=0) ||
        (control.min!==undefined && control.max!==undefined && control.min>control.max) ||
        (control.default!==undefined && typeof control.default!==typeof workflow[control.nodeId]?.inputs?.[control.field]) ||
        (control.controlType!==undefined && !["range","slider","seed","color","toggle","select","text"].includes(control.controlType)) ||
        !["string", "number", "boolean"].includes(
          typeof workflow[control.nodeId].inputs[control.field],
        ) ||
        (control.options &&
          (!Array.isArray(control.options) ||
            control.options.some((option) => typeof option !== "string")))
      )
        throw new AppError(
          "WORKFLOW_PROFILE",
          `${location} 的控件格式不正确（${describeControlTarget(control)}）。`,
        );
      if (
        control.when &&
        (!workflow[control.when.nodeId]?.inputs ||
          !(control.when.field in workflow[control.when.nodeId].inputs))
      )
        throw new AppError(
          "WORKFLOW_PROFILE",
          `${location} 的显示条件 when 引用无效（${describeControlTarget(control.when)}）。`,
        );
    }
  }
  const preview = parsePreviewSpec(value.preview, workflow, value.profiles);
  const declared = new Set(
    controls.map((control) => `${control.nodeId}:${control.field}`),
  );
  return {
    ...declaration,
    ...metadata,
    ...previewFields(preview),
    profiles: value.profiles.map((profile: WorkflowProfile) => ({
      ...profile,
      controls: profile.controls.filter((control) =>
        declared.has(`${control.nodeId}:${control.field}`),
      ),
    })),
    sdppp,
    controls,
  };
}

function describeControlTarget(value?: {
  nodeId?: unknown;
  field?: unknown;
}): string {
  const nodeId = typeof value?.nodeId === "string" ? value.nodeId : "未填写";
  const field = typeof value?.field === "string" ? value.field : "未填写";
  return `节点 ${nodeId}，字段 ${field}`;
}

export function parseWorkflowDocument(
  text: string,
  catalog?: NodeCatalog,
): WorkflowDocument {
  return readWorkflowDocument(parseWorkflowJson(text), catalog);
}

function readWorkflowDocument(value: any, catalog?: NodeCatalog): WorkflowDocument {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AppError("WORKFLOW_FORMAT", "请选择 ComfyUI 工作流 JSON。");
  const metadata = value.extra?.comfdex;
  if (!Array.isArray(value.nodes)) {
    const graph = { ...value };
    if (metadata && !value.extra.class_type) delete graph.extra;
    const workflow = parseWorkflow(JSON.stringify(graph));
    return {
      workflow,
      descriptor: readWorkflowDescriptor(
        metadata,
        workflow,
        Object.values(workflow).some((node) =>
          /sdppp|sd-ppp/i.test(node.class_type),
        ),
      ),
    };
  }
  if (!isCanvasDocument(value))
    throw new AppError("WORKFLOW_UI_FORMAT", "节点画布格式为空或缺少连线。");
  // Static Canvas widgets include names and primitive types in recent exports.
  // Legacy positional-only custom nodes still require object_info.
  if (!catalog) {
    const fallback:NodeCatalog=Object.create(null);
    for(const node of value.nodes as CanvasNode[]){
      const required:Record<string,unknown[]>=Object.create(null);
      for (const input of node.inputs??[]) if(input.widget){
        if(!input.type)throw new AppError("WORKFLOW_CATALOG",`节点 ${node.type} 缺少控件类型，请先连接 ComfyUI 读取节点列表。`);
        required[input.name]=[input.type];
      }
      if(!Object.keys(required).length){
        const fields: Record<string,string[]>={
          LoadImage:["image"],ComfdexLoadImage16:["image","file_path"],
          SaveImage:["filename_prefix"],ComfdexSaveImage16:["filename_prefix","output_format","direct_output_path","preview_max_edge"],
        };
        const names=Object.prototype.hasOwnProperty.call(fields,node.type)?fields[node.type]:[];
        for (const field of names)required[field]=[field==="preview_max_edge"?"INT":"STRING"];
      }
      fallback[node.type]={input:{required},output_node:IMAGE_SAVERS.has(node.type)};
    }
    catalog=fallback;
  }
  if (value.definitions?.subgraphs?.length)
    throw new AppError("WORKFLOW_WIDGETS", "画布包含需要 ComfyUI 前端展开的子图。");
  const links = (value.links ?? []).map((link: any) => Array.isArray(link) ? link :
    [link.id, link.origin_id, link.origin_slot, link.target_id, link.target_slot, link.type]);
  const graph = activeCanvasGraph({ ...value, links }, catalog);
  const workflow: ApiWorkflow = {};
  for (const node of graph.nodes) {
    if (!catalog[node.type])
      throw new AppError(
        "WORKFLOW_NODE",
        `节点 ${node.type} 无法转换，请核对依赖或改为导入 API JSON。`,
      );
    const inputs: Record<string, unknown> = {};
    const mappedWidgets = node.inputs?.filter((input) => input.widget) ?? [];
    const widgets = mappedWidgets.length
      ? mappedWidgets
      : Object.entries({
          ...catalog[node.type].input?.required,
          ...catalog[node.type].input?.optional,
        })
          .filter(
            ([, schema]) =>
              Array.isArray(schema[0]) ||
              ["INT", "FLOAT", "BOOLEAN", "STRING", "COMBO"].includes(
                String(schema[0]),
              ),
          )
          .map(([name]) => ({ name }));
    const values = node.widgets_values;
    let cursor = 0;
    if (
      Array.isArray(values) &&
      values.length &&
      !widgets.length &&
      ![
        "Power Lora Loader (rgthree)",
        "easy showAnything",
        "Image Comparer (rgthree)",
      ].includes(node.type)
    )
      throw new AppError(
        "WORKFLOW_WIDGETS",
        `节点 ${node.type} 缺少控件映射，请导出 API 格式后导入。`,
      );
    for (const widget of widgets) {
      const canvasType="type" in widget ? String(widget.type) : "";
      const schema = fieldSchema(catalog[node.type], widget.name, inputs) ??
        (["STRING","INT","FLOAT","BOOLEAN","COMBO","GHCOLOR"].includes(canvasType)?[canvasType]:undefined);
      if ((schema?.[1] as { forceInput?: boolean })?.forceInput) continue;
      if (!schema && "widget" in widget && widget.widget &&
          !["Power Lora Loader (rgthree)", "easy showAnything", "Image Comparer (rgthree)"].includes(node.type))
        throw new AppError("WORKFLOW_WIDGETS", `节点 ${node.type} 包含前端自定义控件。`);
      if (
        schema &&
        !Array.isArray(schema[0]) &&
        ![
          "STRING",
          "INT",
          "FLOAT",
          "BOOLEAN",
          "COMBO",
          "COMFY_DYNAMICCOMBO_V3",
          "GHCOLOR",
        ].includes(String(schema[0]))
      )
        continue;
      if (Array.isArray(values)) {
        if (cursor >= values.length)
          throw new AppError(
            "WORKFLOW_WIDGETS",
            `节点 ${node.type} 的控件值不完整，请导出 API 格式。`,
          );
        inputs[widget.name] = values[cursor++];
        if (
          (schema?.[1] as { control_after_generate?: boolean })
            ?.control_after_generate ||
          (/^(noise_)?seed$/.test(widget.name) && ["randomize","fixed","increment","decrement"].includes(String(values[cursor])))
        )
          cursor++;
      } else if (values && widget.name in values)
        inputs[widget.name] = values[widget.name];
    }
    if (node.type === "Power Lora Loader (rgthree)" && Array.isArray(values)) {
      let index = 1;
      for (const value of values) {
        if (
          value &&
          typeof value === "object" &&
          "lora" in value &&
          "on" in value
        )
          inputs[`lora_${index++}`] = value;
      }
    }
    Object.assign(inputs, graph.connections.get(String(node.id)));
    workflow[String(node.id)] = {
      class_type: node.type,
      inputs,
      _meta: {
        title: canvasNodeTitle(node),
        ...(mappedWidgets.length && { comfdex_widgets:Object.fromEntries(mappedWidgets.filter(input=>input.type).map(input=>[input.name,String(input.type)])) }),
        ...(typeof node.properties?.["#sdppp_label"] === "string"
          ? { comfdex_hint: node.properties["#sdppp_label"] as string }
          : {}),
      },
    };
  }
  const parsed = parseWorkflow(JSON.stringify(workflow));
  const controls = declaredWorkflowControls(parsed);
  for (const control of controls) {
    const node = (value.nodes as CanvasNode[]).find(
      (node) => String(node.id) === control.nodeId,
    );
    const condition = node?.properties?.sdppp_visible_if as
      | { node_id?: number; value?: boolean }
      | undefined;
    if (
      condition?.node_id !== undefined &&
      typeof condition.value === "boolean"
    )
      control.when = {
        nodeId: String(condition.node_id),
        field: "value",
        value: condition.value,
      };
  }
  const sdppp = canvasHasSdppp(value.nodes);
  return {
    workflow: parsed,
    descriptor: readWorkflowDescriptor(
      hasComfdexDeclaration(value)
        ? { ...metadata, declaration: "comfdex" }
        : { ...metadata, controls },
      parsed,
      !hasComfdexDeclaration(value) && sdppp,
    ),
  };
}

function isCanvasDocument(value: any): boolean {
  return Array.isArray(value?.nodes) && value.nodes.length > 0 && value.nodes.length <= 2000 &&
    value.nodes.every((node: CanvasNode) => isNativeNodeId(String(node?.id ?? "")) &&
      typeof node?.type === "string" && !!node.type.trim()) &&
    (Array.isArray(value.links) || (Number(value.version) >= 1 && value.links == null));
}

function canvasHasSdppp(nodes: CanvasNode[]): boolean {
  return nodes.some(
    (node: CanvasNode) =>
      /sdppp|sd-ppp/i.test(node.type) ||
      Object.keys(node.properties ?? {}).some((key) => /sdppp/i.test(key)),
  );
}

/** Preserve a valid Canvas document when static graph conversion is unavailable. */
export function parseWorkflowDocumentForInvocation(text: string, catalog?: NodeCatalog): WorkflowDocument | CanvasWorkflowDocument {
  const value = parseWorkflowJson(text) as any;
  try {
    return readWorkflowDocument(value, catalog);
  } catch (error) {
    if (!isCanvasDocument(value) || !(error instanceof AppError) ||
        !["WORKFLOW_CATALOG", "WORKFLOW_NODE", "WORKFLOW_WIDGETS", "WORKFLOW_LINK", "WORKFLOW_CYCLE", "WORKFLOW_COUNT"].includes(error.code)) throw error;
    const metadata = value.extra?.comfdex;
    const preview = metadata?.preview?.module === "native" ? parsePreviewSpec(metadata.preview) : undefined;
    const invocation = parseInvocationSpec(metadata?.invocation);
    return {
      format: "canvas",
      canvas: value,
      parseFallbackReason: error.message,
      descriptor: { nativePreview: preview?.module === "native" ? preview : undefined,
        invocation, sdppp: !hasComfdexDeclaration(value) && canvasHasSdppp(value.nodes) },
    };
  }
}

export function prepareBasicWorkflow(
  document: WorkflowDocument,
  toolId: string,
  catalog?: NodeCatalog,
): WorkflowDocument {
  if (toolId === "outfit") {
    const { workflow, descriptor } = document;
    const controls = descriptor.controls ?? declaredWorkflowControls(workflow);
    const images = Object.entries(workflow)
      .filter(([, node]) => node.class_type === "LoadImage")
      .map(([id]) => id);
    const references = controls.filter(
      ({ nodeId, field }) => field === "image" && images.includes(nodeId),
    );
    const unlisted = images.filter(
      (id) => !references.some(({ nodeId }) => nodeId === id),
    );
    const person =
      descriptor.photoshopSelection?.inputNode ??
      images.find((id) => workflow[id]._meta?.title === "#人物原图选区") ??
      (unlisted.length === 1 ? unlisted[0] : undefined);
    if (!person || !references.some(({ nodeId }) => nodeId !== person))
      throw new AppError(
        "OUTFIT_INPUT",
        "换衣工作流需要人物原图和服装参考图两个入口。",
      );
    return {
      workflow,
      descriptor: {
        ...descriptor,
        controls: [
          { nodeId: person, field: "image", label: "人物原图" },
          ...controls.filter(
            ({ nodeId, field }) => nodeId !== person || field !== "image",
          ),
        ],
      },
    };
  }
  if (toolId !== "cutout") return document;
  const workflow = { ...document.workflow };
  const controls =
    document.descriptor.controls ?? declaredWorkflowControls(workflow);
  const modes = new Map<string, string[]>();
  for (const [id, node] of Object.entries(workflow)) {
    if (node.class_type !== "LMCutoutPreset") continue;
    const options = comboOptions(
      catalog?.LMCutoutPreset?.input?.required?.mode,
    ) ?? ["2MP输出", "4MP输出", "原图尺寸输出（4MP生成透明通道）"];
    const native =
      options.find(
        (option) => option.startsWith("原图尺寸输出") && option.includes("4MP"),
      ) ?? options.find((option) => option.startsWith("原图尺寸输出"));
    if (!native)
      throw new AppError(
        "CUTOUT_MODE",
        "抠图节点缺少原图尺寸输出模式，请更新节点后重新读取。",
      );
    const choices = options.filter((option) =>
      ["2MP输出", "4MP输出", native].includes(option),
    );
    modes.set(id, choices);
    const current = String(node.inputs.mode);
    workflow[id] = {
      ...node,
      inputs: {
        ...node.inputs,
        mode: current.startsWith("原图尺寸输出") ? native : current,
      },
    };
  }
  return {
    workflow,
    descriptor: {
      ...document.descriptor,
      controls: controls.map((control) =>
        modes.has(control.nodeId) && control.field === "mode"
          ? {
              ...control,
              label: "输出尺寸",
              options: modes.get(control.nodeId),
              hint: "2MP、4MP 与原图尺寸三档。原图档沿用透明通道与 edge_matted 边缘优化。",
            }
          : control,
      ),
    },
  };
}

export function hasMissingOutfitReference(
  workflow: ApiWorkflow,
  controls: WorkflowControl[],
): boolean {
  const [, ...referenceControls] = controls;
  return referenceControls.some(({ nodeId, field }) => {
    const node = workflow[nodeId];
    return (
      node?.class_type === "LoadImage" && field === "image" &&
      !String(node.inputs.image ?? "").trim()
    );
  });
}

export function selectWorkflowProfile(
  workflow: ApiWorkflow,
  profile?: WorkflowProfile,
  options?: { preserveBranches?: boolean },
): ApiWorkflow {
  const copy = parseWorkflow(JSON.stringify(workflow));
  for (const [nodeId, node] of Object.entries(copy)) {
    const mask = node._meta?.comfdex_mask;
    if (!mask || !["LoadImage", "ComfdexLoadImage16"].includes(node.class_type)) continue;
    let used = false;
    const maskId = `comfdex_mask_${nodeId}`;
    for (const target of Object.values(copy))
      for (const [field, value] of Object.entries(target.inputs)) {
        if (Array.isArray(value) && value[0] === nodeId && value[1] === 1) {
          // Alpha restoration keeps the source file's transparency.
          if (
            field === "alpha" &&
            ["JoinImageWithAlpha", "LMSeedVR2Finish"].includes(target.class_type)
          )
            continue;
          target.inputs[field] = [maskId, 0];
          used = true;
        }
      }
    if (used && copy[maskId])
      throw new AppError(
        "WORKFLOW_MASK",
        "工作流中的遮罩节点名称冲突，请重新导入。",
      );
    if (used)
      copy[maskId] = {
        class_type: "LoadImageMask",
        inputs: { image: mask, channel: "red" },
        _meta: { title: ".Comfdex 图像遮罩" },
      };
  }
  if (options?.preserveBranches) return copy;
  for (const selector of profile?.selectors ?? []) {
    if (
      !copy[selector.nodeId] ||
      !(selector.field in copy[selector.nodeId].inputs)
    )
      throw new AppError(
        "WORKFLOW_PROFILE",
        "模型选择器已失效，请重新导入工作流。",
      );
    copy[selector.nodeId].inputs[selector.field] = selector.value;
  }
  const visiting = new Set<string>();
  function booleanValue(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (!Array.isArray(value)) return undefined;
    const id = String(value[0]);
    const node = copy[id];
    if (
      !node ||
      !["PrimitiveBoolean", "ComfySwitchNode"].includes(node.class_type)
    )
      return undefined;
    if (visiting.has(id))
      throw new AppError("WORKFLOW_CYCLE", "工作流包含循环选择器。");
    visiting.add(id);
    let result: boolean | undefined;
    if (node.class_type === "PrimitiveBoolean") {
      result = booleanValue(node.inputs.value);
    } else {
      const selected = booleanValue(node.inputs.switch);
      if (selected !== undefined)
        result = booleanValue(node.inputs[selected ? "on_true" : "on_false"]);
    }
    visiting.delete(id);
    return result;
  }
  for (const node of Object.values(copy)) {
    if (node.class_type !== "ComfySwitchNode") continue;
    const selected = booleanValue(node.inputs.switch);
    if (selected !== undefined)
      delete node.inputs[selected ? "on_false" : "on_true"];
  }
  const outputIds = Object.entries(copy)
    .filter(([, node]) =>
      ["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(node.class_type),
    )
    .map(([id]) => id);
  // Generic imports with other output types keep their complete graph.
  if (!profile || !outputIds.length) return copy;
  const needed = new Set<string>();
  function visit(id: string) {
    if (needed.has(id)) return;
    const node = copy[id];
    if (!node) throw new AppError("WORKFLOW_LINK", "分支引用了不存在的节点。");
    needed.add(id);
    for (const value of Object.values(node.inputs)) {
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === "string" &&
        Number.isInteger(value[1])
      )
        visit(value[0]);
    }
  }
  outputIds.forEach(visit);
  return Object.fromEntries(
    Object.entries(copy).filter(([id]) => needed.has(id)),
  );
}

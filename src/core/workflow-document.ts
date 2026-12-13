import { AppError } from "./errors";
import { comboOptions, parseWorkflow, parseWorkflowJson } from "./workflows";
import { hasComfdexDeclaration } from "./sdppp-runtime";
import type {
  ApiWorkflow,
  NodeCatalog,
  NodeDefinition,
  WorkflowDescriptor,
  WorkflowDocument,
  WorkflowProfile,
  WorkflowControl,
  CapturedInput,
} from "../types";
const IMAGE_LOADERS = new Set(["LoadImage", "ComfdexLoadImage16"]);
const IMAGE_SAVERS = new Set(["SaveImage", "ComfdexSaveImage16", "PreviewImage"]);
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

function fieldSchema(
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

export function readWorkflowDescriptor(
  value: any,
  workflow: ApiWorkflow,
  sdppp: boolean,
): WorkflowDescriptor {
  const explicit = value?.declaration === "comfdex";
  if (explicit && value.schemaVersion !== 1)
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
  if (!value?.profiles) return { ...declaration, sdppp, controls };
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
  const declared = new Set(
    controls.map((control) => `${control.nodeId}:${control.field}`),
  );
  return {
    ...declaration,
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
  const value: any = parseWorkflowJson(text);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AppError("WORKFLOW_FORMAT", "请选择 ComfyUI 工作流 JSON。");
  if (!Array.isArray(value.nodes)) {
    const workflow = parseWorkflow(text);
    return {
      workflow,
      descriptor: readWorkflowDescriptor(
        undefined,
        workflow,
        Object.values(workflow).some((node) =>
          /sdppp|sd-ppp/i.test(node.class_type),
        ),
      ),
    };
  }
  if (!value.nodes.length || !Array.isArray(value.links))
    throw new AppError("WORKFLOW_UI_FORMAT", "节点画布格式为空或缺少连线。");
  if (!catalog)
    throw new AppError(
      "WORKFLOW_CATALOG",
      "请先连接 ComfyUI，读取节点列表后再导入节点画布格式。",
    );
  const graph = activeCanvasGraph(value, catalog);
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
      const schema = fieldSchema(catalog[node.type], widget.name, inputs);
      if ((schema?.[1] as { forceInput?: boolean })?.forceInput) continue;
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
            ?.control_after_generate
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
  const sdppp = value.nodes.some(
    (node: CanvasNode) =>
      /sdppp|sd-ppp/i.test(node.type) ||
      Object.keys(node.properties ?? {}).some((key) => /sdppp/i.test(key)),
  );
  return {
    workflow: parsed,
    descriptor: readWorkflowDescriptor(
      hasComfdexDeclaration(value)
        ? { ...value.extra.comfdex, declaration: "comfdex" }
        : { controls },
      parsed,
      !hasComfdexDeclaration(value) && sdppp,
    ),
  };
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

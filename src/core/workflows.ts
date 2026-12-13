import { AppError } from "./errors";
import { strToU8 } from "fflate";
import type {
  ApiWorkflow,
  NodeCatalog,
  ValidationResult,
  WorkflowBinding,
} from "../types";
export const MAX_WORKFLOW_BYTES = 2 * 1024 * 1024;
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
export function comboOptions(schema?: unknown[]): string[] | undefined {
  const values = Array.isArray(schema?.[0])
    ? schema[0]
    : schema?.[0] === "COMBO"
      ? (schema[1] as { options?: unknown[] })?.options
      : undefined;
  return Array.isArray(values)
    ? values.filter((item): item is string => typeof item === "string")
    : undefined;
}
function checkTree(value: unknown, depth = 0): void {
  if (depth > 32)
    throw new AppError(
      "WORKFLOW_DEPTH",
      "JSON 嵌套过深，请导出标准 ComfyUI API JSON。",
    );
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.has(key))
        throw new AppError("WORKFLOW_KEY", "JSON 包含不允许的字段名称。");
      if (
        /^(api[_-]?key|authorization|password|access[_-]?token|secret)$/i.test(
          key,
        ) &&
        item
      )
        throw new AppError(
          "WORKFLOW_CREDENTIAL",
          "工作流中包含凭据字段。请移除 Key 等敏感信息，改在统一 API 中心配置。",
        );
      checkTree(item, depth + 1);
    }
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function parseWorkflowJson(text: string): unknown {
  // UXP does not provide every browser global. fflate also works without TextEncoder.
  if (
    text.length > MAX_WORKFLOW_BYTES ||
    strToU8(text).byteLength > MAX_WORKFLOW_BYTES
  )
    throw new AppError("WORKFLOW_SIZE", "工作流文件不能超过 2 MB。");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppError("WORKFLOW_JSON", "无法解析 JSON，请检查文件格式。");
  }
  checkTree(value);
  return value;
}
export function parseWorkflow(text: string): ApiWorkflow {
  const value = parseWorkflowJson(text);
  if (!isRecord(value))
    throw new AppError("WORKFLOW_FORMAT", "需要 ComfyUI API 格式 JSON 对象。");
  if (Array.isArray(value.nodes) || Array.isArray(value.links))
    throw new AppError(
      "WORKFLOW_UI_FORMAT",
      "这是节点画布格式。请在 ComfyUI 开启开发者选项，使用「导出 API 格式」后重新导入。",
    );
  if ("prompt" in value && isRecord(value.prompt))
    throw new AppError(
      "WORKFLOW_WRAPPER",
      "请导入工作流本身，不要导入包含 prompt 字段的 HTTP 请求封装。",
    );
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 2000)
    throw new AppError("WORKFLOW_COUNT", "工作流需要包含 1–2000 个节点。");
  for (const [id, node] of entries) {
    if (
      !/^[a-zA-Z0-9_.:-]{1,1000}$/.test(id) ||
      !isRecord(node) ||
      typeof node.class_type !== "string" ||
      !node.class_type.trim() ||
      !isRecord(node.inputs)
    ) {
      throw new AppError(
        "WORKFLOW_NODE",
        "部分节点缺少有效的 class_type / inputs，无法作为 API 工作流导入。",
      );
    }
  }
  return value as unknown as ApiWorkflow;
}
export function validateWorkflow(
  workflow: ApiWorkflow,
  catalog?: NodeCatalog,
  validationOptions?: { deferredImageNodes?: ReadonlySet<string> },
): ValidationResult {
  const errors: string[] = [],
    warnings: string[] = [],
    missingNodes: string[] = [],
    outputs: string[] = [];
  for (const [id, node] of Object.entries(workflow)) {
    const def = catalog?.[node.class_type];
    if (catalog && !def) missingNodes.push(node.class_type);
    if (
      def?.output_node ||
      (!catalog &&
        ["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(
          node.class_type,
        ))
    )
      outputs.push(id);
    for (const [field, value] of Object.entries(node.inputs)) {
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === "string" &&
        Number.isInteger(value[1])
      ) {
        if (!workflow[value[0]])
          errors.push(
            `节点 ${id} 的 ${field} 引用了不存在的节点 ${value[0]}。`,
          );
        else if (
          catalog?.[workflow[value[0]].class_type]?.output &&
          ((value[1] as number) < 0 ||
            (value[1] as number) >=
              catalog[workflow[value[0]].class_type].output!.length)
        )
          errors.push(`节点 ${id} 的 ${field} 引用了无效的输出序号。`);
        continue;
      }
      if (
        ["LoadImage", "ComfdexLoadImage16", "LoadImageMask"].includes(
          node.class_type,
        ) &&
        field === "image" &&
        value !== ""
      )
        continue;
      const schema =
        def?.input?.required?.[field] ?? def?.input?.optional?.[field];
      if (
        ["LoadImage", "ComfdexLoadImage16", "LoadImageMask"].includes(
          node.class_type,
        ) &&
        field === "image" &&
        value === ""
      ) {
        if (
          node.class_type === "ComfdexLoadImage16" &&
          typeof node.inputs.file_path === "string" &&
          node.inputs.file_path.trim() !== ""
        )
          continue;
        if (
          ["LoadImage", "ComfdexLoadImage16"].includes(node.class_type) &&
          validationOptions?.deferredImageNodes?.has(id)
        )
          continue;
        errors.push(`节点 ${id} 尚未选择输入图片。`);
        continue;
      }
      const options = comboOptions(schema);
      if (options?.length && !options.includes(String(value)))
        errors.push(
          `节点 ${id} 的 ${field} 当前值不在服务可用列表内，请检查模型或选项。`,
        );
    }
    for (const [field, schema] of Object.entries(def?.input?.required ?? {}))
      if (
        !(field in node.inputs) &&
        !(
          field === "image" &&
          ["LoadImage", "ComfdexLoadImage16"].includes(node.class_type) &&
          validationOptions?.deferredImageNodes?.has(id)
        ) &&
        !Object.keys(node.inputs).some((name) =>
          name.startsWith(`${field}.`),
        ) &&
        !(
          schema[0] === "COMFY_AUTOGROW_V3" &&
          (schema[1] as { template?: { min?: number } })?.template?.min === 0
        )
      )
        errors.push(`节点 ${id} 缺少必填输入 ${field}。`);
  }
  if (!catalog)
    warnings.push(
      "尚未连接 ComfyUI：只完成结构检查，节点依赖、模型与输出能力未核验。",
    );
  if (catalog && !outputs.length)
    errors.push(
      "未检测到输出节点，请在 ComfyUI 中添加 SaveImage / 可用输出节点。",
    );
  if (missingNodes.length)
    errors.push(
      `缺少节点类型：${[...new Set(missingNodes)].join("、")}。请自行核实依赖，不会自动安装。`,
    );
  if (Object.values(workflow).some((n) => /sdppp|sd-ppp/i.test(n.class_type)))
    warnings.push(
      "此工作流引用 SDPPP 节点，尚未适配 Comfdex 的 Photoshop 输入；请改用 LoadImage / SaveImage。",
    );
  return {
    valid: !errors.length,
    errors,
    warnings,
    missingNodes: [...new Set(missingNodes)],
    outputs,
  };
}
export function inferBindings(workflow: ApiWorkflow): WorkflowBinding[] {
  const result: WorkflowBinding[] = [];
  const labels: Record<string, string> = {
    value: "参数",
    mode: "模式",
    clip_name: "编码器",
    unet_name: "主模型",
    vae_name: "VAE",
    text: "提示词",
    prompt: "提示词",
    seed: "随机种子",
    noise_seed: "随机种子",
    width: "宽度",
    height: "高度",
    steps: "步数",
    cfg: "引导系数",
    image: "输入图片",
    ckpt_name: "模型",
    lora_name: "LoRA",
  };
  for (const [nodeId, node] of Object.entries(workflow))
    for (const [field, value] of Object.entries(node.inputs)) {
      if (
        !labels[field] ||
        !["string", "number", "boolean"].includes(typeof value)
      )
        continue;
      result.push({
        key: `${nodeId}:${field}`,
        nodeId,
        field,
        type:
          field === "image"
            ? "image"
            : typeof value === "number"
              ? Number.isInteger(value)
                ? "integer"
                : "number"
              : typeof value === "boolean"
                ? "boolean"
                : "text",
        label: `${labels[field]} · ${node._meta?.title ?? node.class_type}`,
        source: field === "image" ? "file" : "parameter",
        value: value as string | number | boolean,
        hidden: node._meta?.title?.startsWith(".") ?? false,
      });
    }
  return result;
}
export function applyBindings(
  workflow: ApiWorkflow,
  bindings: WorkflowBinding[],
): ApiWorkflow {
  const copy = parseWorkflow(JSON.stringify(workflow));
  const seen = new Set<string>();
  for (const binding of bindings) {
    const identity = `${binding.nodeId}:${binding.field}`;
    if (seen.has(identity))
      throw new AppError("BINDING_DUPLICATE", "同一个节点字段只能绑定一次。");
    seen.add(identity);
    if (
      !copy[binding.nodeId] ||
      forbidden.has(binding.field) ||
      !(binding.field in copy[binding.nodeId].inputs)
    )
      throw new AppError(
        "BINDING_FIELD",
        "绑定字段不存在，请重新选择节点和输入字段。",
      );
    if (binding.source === "photoshop-layer")
      throw new AppError(
        "PS_IO_PENDING",
        "Photoshop 像素导出尚未接入，当前只能保存此绑定配置。",
      );
    const value = binding.value;
    if (value === undefined) continue;
    if (
      (binding.type === "integer" && !Number.isSafeInteger(value)) ||
      (binding.type === "number" &&
        (typeof value !== "number" || !Number.isFinite(value))) ||
      (["image", "text"].includes(binding.type) && typeof value !== "string") ||
      (binding.type === "boolean" && typeof value !== "boolean")
    )
      throw new AppError(
        "BINDING_TYPE",
        `参数「${binding.label}」的值与类型不符。`,
      );
    copy[binding.nodeId].inputs[binding.field] = value;
  }
  return copy;
}

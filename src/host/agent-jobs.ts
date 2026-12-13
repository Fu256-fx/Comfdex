import { AppError, readableError } from "../core/errors";
import { createUuid } from "../core/id";
import type { ChatStopSignal } from "../core/prompt-chat";
import { applyBindings } from "../core/workflows";
import { declaredWorkflowControls, parseWorkflowDocument, prepareBasicWorkflow,
  selectWorkflowProfile, updateWorkflowInput } from "../core/workflow-document";
import type { BasicJob, BasicJobRequest, StoredState, WorkflowControl, WorkflowDocument } from "../types";
import { ComfyClient } from "../services/comfy-client";
import { imageOptions } from "../services/image-api";
import { resolveToolWorkflow, tools } from "../ui/catalog";
import { checkAgentStop } from "./agent";

type Args = Record<string, unknown>;
const localTools = tools.filter(t => t.id !== "relight" && t.id !== "glow");
function cloudModels(state:StoredState) {
  return state.apiServices.flatMap(service => service.models.flatMap(model =>
    model.capabilities.some(c => c === "image-generate" || c === "image-edit")
      ? [{serviceId:service.id, service:service.name, modelId:model.id, capabilities:model.capabilities,
        ...imageOptions(service,model.id)}] : []));
}

async function localPlan(state:StoredState, client:ComfyClient, args:Args, details = false) {
  const preset = state.presets.find(p => p.id === args.presetId);
  const custom = state.basicTools.find(t => t.id === args.toolId);
  const tool = localTools.find(t => t.id === args.toolId);
  let doc: WorkflowDocument, path:string, text:string | undefined;
  if (args.presetId) {
    if (!preset) throw new AppError("AGENT_PRESET","找不到已保存的预设。");
    doc = preset.canvasText
      ? parseWorkflowDocument(preset.canvasText,await client.getNodes())
      : {workflow:preset.workflow, descriptor:preset.descriptor ?? {}};
    path = preset.name;
  } else if (tool || custom) {
    const binding = custom?.source ?? state.basicWorkflows[tool!.id];
    const file = !binding && tool ? resolveToolWorkflow(tool,await client.listWorkflows()) : undefined;
    if (!binding && !file) throw new AppError("AGENT_TOOL","基础工具未匹配工作流，请先在基础编辑中绑定。");
    path = binding?.name ?? file!.path;
    text = binding?.text ?? await client.readWorkflow(path);
    const catalog = await client.getNodes();
    doc = prepareBasicWorkflow(parseWorkflowDocument(text,catalog),String(args.toolId),catalog);
  } else throw new AppError("AGENT_TOOL","请指定已配置的本地工具或预设。");

  const {descriptor} = doc;
  const profiles = descriptor.profiles ?? [];
  const profileId = args.profileId || preset?.profileId || profiles[0]?.id || "";
  const profile = profiles.find(p => p.id === profileId);
  if (profiles.length && !profile) throw new AppError("AGENT_TOOL","模型分支不存在。");
  let graph = selectWorkflowProfile(doc.workflow,profile);
  const bindings = (preset?.bindings ?? []).filter(b => graph[b.nodeId] &&
    !profile?.selectors.some(s => s.nodeId === b.nodeId && s.field === b.field));
  if (bindings.length) graph = applyBindings(graph,bindings.map(b => ({...b,source:"parameter"})));
  const controls: WorkflowControl[] = [...(descriptor.controls ?? declaredWorkflowControls(graph)),
    ...bindings.filter(b => !b.hidden && b.type !== "image")].filter(c =>
      graph[c.nodeId] && c.field !== "image" && !/filename_prefix|api_key|password|token/i.test(c.field));
  const key = (c:WorkflowControl) => c.nodeId + "." + c.field;
  const available = [...new Map(controls.map(c => [key(c),c])).values()];
  const parameters = available.map(c => ({key:key(c),label:c.label,options:c.options,
    type:typeof graph[c.nodeId].inputs[c.field]}));
  const request: BasicJobRequest = {
    requestId:createUuid(), url:state.config.comfyUrl, path, toolId:tool?.id ?? "workflow",
    profileId:profile?.id ?? "", fullReference:args.fullReference === true,
    repairGrid:state.config.repairGrid, workflowText:text, values:[],
  };
  const info = {parameters,profiles:profiles.map(({id,model,mode}) => ({id,model,mode}))};
  if (details) return {info,request};
  const params = typeof args.params === "string" ? JSON.parse(args.params) : args.params ?? {};
  if (!params || Array.isArray(params) || typeof params !== "object")
    throw new AppError("AGENT_TOOL","params 需要 JSON 对象。");
  function set(c:WorkflowControl, value:unknown) {
    const {nodeId,field} = c;
    if ((typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") ||
        typeof graph[nodeId].inputs[field] !== typeof value || (c.options && !c.options.includes(String(value))))
      throw new AppError("AGENT_TOOL","参数类型或选项无效 · " + key(c));
    graph = updateWorkflowInput(graph,nodeId,field,value);
    request.values.push({nodeId,field,value});
  }
  for (const [k,value] of Object.entries(params)) {
    const matches = available.filter(c => key(c) === k || c.label === k || c.field === k);
    if (matches.length !== 1) throw new AppError("AGENT_TOOL","请使用唯一声明参数 nodeId.field · " + k);
    set(matches[0],value);
  }
  if (args.prompt) {
    const field = available.find(c => typeof graph[c.nodeId].inputs[c.field] === "string" &&
      !/negative|负面|反向/i.test(c.field+c.label) && !c.options &&
      (/prompt|^text$/i.test(c.field) || /提示词|编辑要求|修图要求|描述/.test(c.label)));
    if (!field) throw new AppError("AGENT_TOOL","工具未声明提示词入口，固定工作流请省略 prompt。");
    set(field,args.prompt);
  }
  if (preset || custom) {
    const selection = descriptor.photoshopSelection;
    const inputs = bindings.filter(b => b.source === "photoshop-layer").map(b => b.nodeId);
    const primary =
      selection?.inputNode ??
      inputs[0] ??
      Object.keys(graph).find((id) =>
        ["LoadImage", "ComfdexLoadImage16"].includes(graph[id].class_type),
      );
    request.workflowPrimaryInputNode = primary;
    request.workflowInputNodes = [...new Set(primary ? [primary,...inputs] : inputs)];
    request.workflowOutputNode = selection?.outputNode ??
      [...(preset?.outputs ?? []), ...Object.keys(graph)].find((id) =>
        ["SaveImage", "ComfdexSaveImage16"].includes(graph[id]?.class_type),
      );
    request.workflowOutputRange = selection?.outputRange;
    request.workflowSelectionRequired = !!selection;
    request.fullReference ||= !!selection;
    request.workflowText = JSON.stringify(graph);
    request.values = [];
  }
  return {info,request};
}

export async function listCapabilities(state:StoredState, client:ComfyClient, args:Args) {
  const comfy = await client.listWorkflows().then(files => ({
    connected:true,workflows:files.map(f => f.path),
  }),error => ({connected:false,error:readableError(error),workflows:[] as string[]}));
  const details = args.toolId || args.presetId ? (await localPlan(state,client,args,true)).info : undefined;
  return {
    comfy, details,
    tools:[...tools.map(({id,name}) => ({id,name,binding:state.basicWorkflows[id]?.name,available:id !== "relight" && id !== "glow"})),
      ...state.basicTools.map(({id,name}) => ({id,name}))],
    presets:state.presets.map(p => ({id:p.id,name:p.name,format:p.canvasText ? "canvas" : "api"})),
    cloudModels:cloudModels(state), preferred:state.config.cloudModelKey,
  };
}

export async function localRequest(state:StoredState, client:ComfyClient, args:Args) {
  return (await localPlan(state,client,args)).request;
}

export function cloudRequest(state:StoredState, args:Args) {
  const candidates = cloudModels(state).filter(m => (!args.serviceId || m.serviceId === args.serviceId) &&
    (!args.modelId || m.modelId === args.modelId));
  const selected = candidates.find(m => m.serviceId + ":" + m.modelId === state.config.cloudModelKey) ??
    candidates.find(m => m.capabilities.includes(args.useSelection ? "image-edit" : "image-generate")) ?? candidates[0];
  if (!selected) throw new AppError("API_MODEL","未找到匹配的云端生图模型。");
  return {requestId:createUuid(),serviceId:selected.serviceId,modelId:selected.modelId,
    prompt:String(args.prompt),useSelection:args.useSelection === true,
    aspectRatio:String(args.aspectRatio ?? "auto"),imageSize:String(args.imageSize ?? "auto")};
}

export async function awaitAgentJob(id:string, list:()=>BasicJob[], cancel:()=>unknown, signal?:ChatStopSignal) {
  for (;;) {
    const job = list().find(item => item.id === id);
    if (!job) throw new AppError("AGENT_JOB","任务已清理。");
    if (job.status === "completed") return job;
    if (["failed","cancelled","write-pending"].includes(job.status))
      throw new AppError(job.errorCode ?? "AGENT_JOB",job.message);
    if (signal?.aborted) {
      try { await cancel(); } finally { checkAgentStop(signal); }
    }
    await new Promise(resolve => setTimeout(resolve,350));
  }
}

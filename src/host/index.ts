import { normalizeComfyUrl, defaultState, patchState, restoreState } from "../core/config";
import { isCliEngine, requireCli } from "../core/cli-config";
import { CliAdapter } from "../services/cli-adapter";
import { AppError, readableError } from "../core/errors";
import type { ChatProgress, ChatStopSignal } from "../core/prompt-chat";
import { createUuid } from "../core/id";
import {
  MAX_WORKFLOW_BYTES,
  parseWorkflow,
  parseWorkflowJson,
} from "../core/workflows";
import { ComfyClient } from "../services/comfy-client";
import {
  ApiDiscoveryAdapter,
  credentialStorageKey,
} from "../services/api-center";
import type { AppConfig, HostInfo, StoredState } from "../types";
import { captureInput, inspectDocument, readInput } from "./images";
import { defaultImageInput } from "../core/image-input";
import { SdpppPhotoshop } from "./sdppp";
import { SdpppClientRuntimes } from "./sdppp-runtime";
import { BasicJobs } from "./basic-jobs";
import { AgentRunner, checkAgentStop } from "./agent";
import { runWebFetch, runWebSearch } from "./agent-web";
import { uxpAgentAction } from "./uxp-agent";
import { awaitAgentJob, cloudRequest, listCapabilities, localRequest } from "./agent-jobs";
import { withPhotoshop } from "./photoshop-queue";
import { ImageCache } from "./image-cache";
import { CloudJobs, type CloudStartResult } from "./cloud-jobs";
import { ChatCache } from "./chat-cache";
import { ReferenceImages } from "./reference-images";
import { prepareRelightPreview } from "./relight-preview";
import { prepareGlowPreview } from "./glow-preview";
import { imageMime } from "../core/image-reference";
import { encodeBase64 } from "../core/base64";
import { configureApi } from "./api-config";
import {
  decodeStoredCredential,
  readServiceCredential,
  removeServiceCredential,
} from "../services/credentials";
import { parseApiServiceImport } from "../core/api-import";
import { miniMaxBaseUrl, miniMaxRegion } from "../services/minimax";
import { readSkillFiles } from "../core/skill-import";
import { checkForUpdate, PLUGIN_VERSION, repositoryUrl } from "../core/updates";
import type { UpdateRelease } from "../core/updates";
import { AutoUpdater } from "./auto-update";
import { platform } from "./platform";
const { entrypoints, storage, shell, photoshop } = platform;
const autoUpdater = new AutoUpdater(storage, shell, platform.updater);
if (platform.updater?.initiator === "desktop") void autoUpdater.cleanupStaging();
const sdpppRuntimes = new SdpppClientRuntimes(
  storage,
  shell,
  (op, payload) => dispatch(op, payload, () => {}),
  (url, scope, message) => view?.postMessage({ channel: "comfdex:sdppp:host", url, scope, message }, "*"),
);
export const closeSdpppRuntimes = () => sdpppRuntimes.close();
const sdppp = new SdpppPhotoshop(
  photoshop,
  async () => ({
    ...(await colorWriteOptions()),
    onNaturalColor: (result) => jobs.recordNaturalColor(result),
  }),
  () => jobs.canWriteSdppp(),
);
const sessionId = createUuid();
const imageCache = new ImageCache(storage);
const chatCache = new ChatCache(imageCache, storage);
const referenceImages = new ReferenceImages(imageCache, storage);
let chatActive = 0;
let relightPreparing = false;
let glowPreparing = false;
let relightModal: {
  view: any;
  dialog: any;
  payload: any;
  latestState: any;
  action: "back" | "apply";
} | null = null;
let glowModal: {
  view: any;
  dialog: any;
  payload: any;
  latestState: any;
  latestPreview: any;
  action: "back" | "apply";
} | null = null;
const relightFullscreenAllowed = new Set([
  "relight.fullscreen.init",
  "relight.fullscreen.sync",
  "relight.fullscreen.finish",
]);
const glowFullscreenAllowed = new Set([
  "glow.fullscreen.init",
  "glow.fullscreen.sync",
  "glow.fullscreen.finish",
  "glow.prepare",
]);
function chatRequestStop(cli: boolean) {
  let stopped = false;
  const callbacks = new Set<() => void>();
  const signal: ChatStopSignal = {
    get aborted() {
      return stopped;
    },
    addEventListener(_, callback) {
      callbacks.add(callback);
    },
    removeEventListener(_, callback) {
      callbacks.delete(callback);
    },
  };
  return {
    cli,
    signal,
    abort() {
      if (stopped) return;
      stopped = true;
      for (const callback of callbacks) callback();
      callbacks.clear();
    },
  };
}
const chatRequests = new Map<string, ReturnType<typeof chatRequestStop>>();

function cliBridge(config: AppConfig) {
  requireCli(config.cliBridge);
  if (!platform.cliBridge) throw new AppError("CLI_UNAVAILABLE", "当前环境不支持本地 CLI。");
  return platform.cliBridge;
}

function cliAdapter(config: AppConfig) {
  const bridge = cliBridge(config);
  return new CliAdapter(config.cliBridge!, async (request, signal) => {
    const latest = (await loadState()).config;
    requireCli(latest.cliBridge);
    checkAgentStop(signal);
    return bridge.run({ ...request, config: latest.cliBridge }, signal);
  });
}
let cacheChanging = false;
const jobs = new BasicJobs(photoshop, sessionId, imageCache, colorWriteOptions);
const cloudJobs = new CloudJobs(photoshop, imageCache, apiAdapter, platform.cloudOutput?.(sessionId));
let currentEngine: "local" | "cloud" = "local";
const cloudSubmissions = new Map<string, Promise<CloudStartResult>>();
let agentActive = false;
const agent = new AgentRunner({
  photoshop: (action,args,documentId) => withPhotoshop(photoshop, () =>
    photoshop.external?.agentAction
      ? photoshop.external.agentAction(action,args,documentId)
      : uxpAgentAction(photoshop,action,args,documentId)),
  async comfdex(name,args,signal,documentId) {
    const state = await loadState();
    const client = new ComfyClient(state.config.comfyUrl,sessionId);
    if (state.config.localOnly) state.apiServices = [];
    if (name !== "comfdex_run_local_tool") {
      // Built-in catalogs may be present even when no credential was saved.
      const configured = await Promise.all(state.apiServices.map(async service =>
        service.models.some(m => m.capabilities.some(c => c.startsWith("image-"))) &&
        !!await readServiceCredential(storage.secureStorage,service)));
      state.apiServices = state.apiServices.filter((_,i) => configured[i]);
    }
    checkAgentStop(signal);
    if (name === "comfdex_list_capabilities") return listCapabilities(state,client,args);
    if (name === "comfdex_run_local_tool") {
      const request = await localRequest(state,client,args);
      checkAgentStop(signal);
      currentEngine = "local";
      const {id} = await jobs.enqueue({...request,expectedDocumentId:documentId});
      const result = await awaitAgentJob(id,() => jobs.list(),() => jobs.cancel(id),signal);
      return {id,layerId:result.layerId,layerIds:result.layerIds,message:result.message};
    }
    if (name !== "comfdex_run_cloud_image") throw new AppError("AGENT_TOOL","未知工具。");
    const request = cloudRequest(state,args);
    (await apiAdapter(request.serviceId)).validateImage(request);
    checkAgentStop(signal);
    const captured = request.useSelection ? await referenceImages.captureSource(photoshop,sessionId) : undefined;
    let source = captured?.source;
    if (args.autoWrite && !request.useSelection) {
      // Pin the write destination without encoding or uploading an input image.
      const {document,region,mask} = await readInput(photoshop,sessionId,defaultImageInput());
      source = {document,bounds:region,mask};
    }
    if (source && source.document.id !== documentId)
      throw new AppError("PS_DOCUMENT_CHANGED","活动文档已切换，请回到本轮原文档。");
    const images = request.useSelection && captured ? await referenceImages.load([captured.image.name]) : [];
    checkAgentStop(signal);
    currentEngine = "cloud";
    const {id} = cloudJobs.start({...request,images},source ?? null,captured?.image);
    const result = await awaitAgentJob(id,() => cloudJobs.list(),() => cloudJobs.end(id),signal);
    checkAgentStop(signal);
    if (!args.autoWrite) return {id,message:result.message};
    const receipt = await cloudJobs.writeSelection(id,createUuid(),sessionId);
    return {id,layerId:receipt.layerId,documentId:receipt.documentId};
  },
  async web(name,args,signal) {
    const state = await loadState();
    if (state.config.localOnly)
      throw new AppError("LOCAL_ONLY","仅本地模式已开启，联网搜索已禁用。");
    checkAgentStop(signal);
    if (name === "web_search")
      return runWebSearch(String(args.query ?? ""), Number(args.count ?? 6), signal);
    if (name === "web_fetch")
      return runWebFetch(String(args.url ?? ""), Number(args.maxChars ?? 8000), signal);
    throw new AppError("AGENT_TOOL","未知联网工具。");
  },
});
const filename = "comfdex-state-v1.json";
let view: any;
let writeChain = Promise.resolve();
let storageLocked = false;
let diagnosticWrites = Promise.resolve();
let lastUpdate: UpdateRelease | undefined;
let updateRequest: Promise<UpdateRelease> | undefined;
const connectionDiagnostics: Record<string, unknown>[] = [];
function recordConnection(
  operation: string,
  url: string,
  started: number,
  error?: unknown,
): void {
  const appError = error instanceof AppError ? error : undefined;
  const cause = operation.startsWith("api.")
    ? error
    : (appError?.cause ?? error);
  const details =
    cause && typeof cause === "object"
      ? (cause as { name?: unknown; message?: unknown })
      : undefined;
  connectionDiagnostics.push({
    at: new Date().toISOString(),
    version: PLUGIN_VERSION,
    operation,
    url,
    ok: !error,
    elapsedMs: Date.now() - started,
    ...(error
      ? {
          code: appError?.code ?? "HOST_ERROR",
          errorName: String(details?.name ?? "Error").slice(0, 80),
          errorMessage: String(
            details?.message ?? "No diagnostic message",
          ).slice(0, 300),
        }
      : {}),
  });
  if (connectionDiagnostics.length > 8) connectionDiagnostics.shift();
  const text = JSON.stringify(connectionDiagnostics, null, 2);
  diagnosticWrites = diagnosticWrites
    .then(async () => {
      const folder = await storage.localFileSystem.getDataFolder();
      const file = await folder.createFile(
        "comfdex-connection-diagnostic.json",
        { overwrite: true },
      );
      await file.write(text);
    })
    .catch(() => {});
}
const allowed = new Set([
  "hello",
  "ps.inspect",
  "sdppp.inspect",
  "sdppp.call",
  "ps.capture",
  "reference.capture",
  "reference.pick",
  "comfy.image.preview",
  "relight.prepare",
  "relight.fullscreen",
  "glow.prepare",
  "glow.fullscreen",
  "tasks.list",
  "tasks.cancel",
  "tasks.retry",
  "tasks.clear",
  "job.start",
  "job.get",
  "job.retry",
  "job.interrupt",
  "state.load",
  "state.save",
  "state.patch",
  "update.check",
  "update.open",
  "update.install",
  "update.status",
  "comfy.ping",
  "comfy.nodes",
  "comfy.workflows",
  "comfy.workflow.read",
  "comfy.runtime.open",
  "comfy.runtime.call",
  "comfy.runtime.authorize",
  "bridge.ping",
  "comfy.open",
  "api.key.status",
  "api.key.set",
  "api.key.remove",
  "api.models",
  "api.chat",
  "cli.detect",
  "agent.run",
  "agent.rollback",
  "workspace.cache.status",
  "workspace.cache.clear",
  "api.configure",
  "api.import",
  "api.minimax.switch",
  "chat.load",
  "chat.save",
  "chat.capture",
  "chat.importImage",
  "chat.image",
  "skill.pick",
  "workflow.pick",
  "cache.status",
  "cache.choose",
  "cache.reset",
  "cache.clear",
  "cloud.start",
  "cloud.preview",
  "cloud.open",
  "cloud.save",
  "cloud.writeSelection",
  "cloud.restore",
  "cloud.end",
]);
function inspect(): HostInfo {
  const document = photoshop.app.documents.length
    ? photoshop.app.activeDocument
    : null;
  return {
    connected: true,
    version: photoshop.app.version,
    bridgeVersion: 1,
    document: document ? inspectDocument(document, sessionId) : null,
  };
}
async function readState(): Promise<StoredState> {
  const folder = await storage.localFileSystem.getDataFolder();
  const entries = await folder.getEntries();
  const file = entries.find((entry: any) => entry.name === filename);
  if (!file) return defaultState();
  try {
    return restoreState(JSON.parse(await file.read()));
  } catch {
    storageLocked = true;
    throw new AppError(
      "STORAGE_READ",
      "插件配置无法读取。为保护原数据，已停止保存，请保留备份后处理。",
    );
  }
}
function loadState(): Promise<StoredState> {
  return queueStateWrite(readState);
}
async function colorWriteOptions() {
  const { config } = await loadState();
  return {
    naturalColor: config.naturalColor !== false,
    naturalColorSettings: config.naturalColorSettings,
  };
}
function queueStateWrite<T>(operation: () => Promise<T>): Promise<T> {
  const write = writeChain.then(operation);
  writeChain = write.then(
    () => {},
    () => {},
  );
  return write;
}

async function saveState(payload: unknown): Promise<void> {
  if (storageLocked)
    throw new AppError("STORAGE_LOCKED", "配置读取失败，已阻止覆盖原数据。");
  const state = restoreState(payload);
  if (JSON.stringify(state).length > 8 * 1024 * 1024)
    throw new AppError(
      "STORAGE_LIMIT",
      "本地预设已超过首版存储限制，请减少预设数量。",
    );
  for (const preset of state.presets) {
    if (preset.canvasText) {
      const canvas = parseWorkflowJson(preset.canvasText) as any;
      if (!Array.isArray(canvas?.nodes) || !Array.isArray(canvas?.links))
        throw new AppError("WORKFLOW_UI_FORMAT", "SDPPP 预设缺少完整画布。");
    } else parseWorkflow(JSON.stringify(preset.workflow));
  }
  {
    const folder = await storage.localFileSystem.getDataFolder();
    const entries = await folder.getEntries();
    const previous = entries.find((entry: any) => entry.name === filename);
    if (previous) {
      const content = await previous.read();
      let oldState: StoredState;
      try {
        oldState = restoreState(JSON.parse(content));
      } catch {
        storageLocked = true;
        throw new AppError("STORAGE_READ", "已有配置无法读取，已阻止覆盖。");
      }
      const backup = await folder.createFile("comfdex-state-v1.backup.json", {
        overwrite: true,
      });
      await backup.write(content);
      for (const old of oldState.apiServices) {
        if (
          state.apiServices.some(
            (service) =>
              service.id === old.id && service.baseUrl === old.baseUrl,
          )
        )
          continue;
        await removeServiceCredential(storage.secureStorage, old);
      }
    }
    const file = await folder.createFile(filename, { overwrite: true });
    await file.write(JSON.stringify(state));
    for (const request of chatRequests.values()) {
      if (request.cli && !state.config.cliBridge?.enabled) request.abort();
    }
  }
}
function saveApiService(payload: unknown) {
  return queueStateWrite(() =>
    configureApi(payload, {
      load: readState,
      save: saveState,
      secureStorage: storage.secureStorage,
    }),
  );
}
async function apiAdapter(id: string): Promise<ApiDiscoveryAdapter> {
  const state = await loadState();
  if (state.config.localOnly)
    throw new AppError("LOCAL_ONLY", "仅本地模式已开启，云端 API 请求被禁用。");
  const service = state.apiServices.find((item) => item.id === id);
  if (!service) throw new AppError("API_CONFIG", "请先保存 API 服务配置。");
  const key = await readServiceCredential(storage.secureStorage, service);
  if (!key)
    throw new AppError(
      "API_CREDENTIAL",
      `服务「${service.name}」尚未保存有效的 Key。请在设置 → 模型服务中选择这个服务，重新填写并保存。`,
    );
  return new ApiDiscoveryAdapter(
    service,
    key,
    state.apiServices.map((item) => new URL(item.baseUrl).origin),
  );
}
async function chatMessages(messages: any[]) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 40 ||
      messages.some(m => !["user","assistant","system"].includes(m?.role) ||
        typeof m.text !== "string" || (m.images !== undefined &&
          (!Array.isArray(m.images) || m.images.length > 4 || m.role !== "user"))) ||
      messages.reduce((n,m) => n + m.text.length, 0) > 200000)
    throw new AppError("API_MESSAGES","对话格式或大小不正确。");
  return Promise.all(messages.map(async m => ({
    role:m.role, text:m.text,
    ...(m.images && {images:await Promise.all(m.images.map((name:string) => chatCache.image(name)))}),
  })));
}
function tasksActive() {
  return jobs.hasActive() || cloudJobs.hasActive() || cloudSubmissions.size > 0;
}
function taskList() {
  return { local: jobs.list(), cloud: cloudJobs.list() };
}
async function dispatch(op: string, payload: any, progress: (update: ChatProgress) => void, signal?: ChatStopSignal): Promise<unknown> {
  const cli = (op === "api.chat" || op === "agent.run") && payload?.id === "cli";
  if (op === "cli.detect" || cli) {
    const { config } = await loadState();
    const bridge = cliBridge(config);
    if (op === "cli.detect") return bridge.detect(config.cliBridge!, signal);
    if (!isCliEngine(payload.modelId)) throw new AppError("CLI_ENGINE", "请选择本地 CLI。");
  }
  if (agentActive && ["tasks.clear","job.start","job.retry","tasks.retry","cloud.start",
    "cloud.writeSelection","cloud.open","relight.prepare","glow.prepare"].includes(op))
    throw new AppError("TASK_BUSY","请先完成或停止当前 Work 任务。");
  switch (op) {
    case "sdppp.inspect":
      if (platform.inspect) return { suites: [], capabilities: [] };
      return sdppp.inspect();
    case "sdppp.call": {
      if (platform.inspect)
        throw new AppError("SDPPP_PLATFORM", "此工作流的 SDPPP 回调需要 Photoshop 插件版。");
      if (
        ["sendImages", "sendText", "runPhotoshopActionOnLayer"].includes(
          payload?.action,
        ) &&
        !jobs.canWriteSdppp()
      )
        throw new AppError(
          "SDPPP_TASK",
          "只有当前运行的自定义工作流可以修改 Photoshop 文档。",
        );
      return sdppp.call(payload?.action, payload?.params ?? {});
    }
    case "bridge.ping":
      return { ok: true };
    case "hello":
    case "ps.inspect":
      return platform.inspect ? platform.inspect(sessionId) : inspect();
    case "ps.capture": {
      if (cacheChanging)
        throw new AppError(
          "CACHE_BUSY",
          "正在清理或更换缓存，请稍后读取参考图。",
        );
      chatActive++;
      try {
        return await captureInput(
          photoshop,
          sessionId,
          payload?.options,
          new ComfyClient(payload?.url, sessionId),
          imageCache,
          payload?.maskChannel,
        );
      } finally {
        chatActive--;
      }
    }
    case "reference.capture":
    case "reference.pick": {
      if (cacheChanging)
        throw new AppError(
          "CACHE_BUSY",
          "正在清理或更换缓存，请稍后读取参考图。",
        );
      chatActive++;
      try {
        return await (op === "reference.capture"
          ? referenceImages.capture(photoshop, sessionId)
          : referenceImages.pick());
      } finally {
        chatActive--;
      }
    }
    case "comfy.image.preview": {
      const bytes = await new ComfyClient(payload?.url, sessionId).inputImage(
        payload?.name,
      );
      return {
        dataUrl: `data:${imageMime(bytes)};base64,${encodeBase64(bytes)}`,
      };
    }
    case "relight.prepare": {
      if (
        cacheChanging || relightPreparing || glowPreparing || tasksActive()
      )
        throw new AppError("TASK_BUSY", "请先处理当前任务，再开始打光。");
      relightPreparing = true;
      chatActive++;
      try {
        const client = new ComfyClient(payload?.url, sessionId);
        const catalog = await client.getNodes();
        const supports16Bit = Boolean(
          catalog.ComfdexLoadImage16 && catalog.ComfdexSaveImage16,
        );
        const capture = await captureInput(
          photoshop,
          sessionId,
          { kind: "document", range: "document", mask: "none" },
          client,
          imageCache,
          undefined,
          { preserve16Bit: supports16Bit, skipPreview: true },
        );
        const preview = await prepareRelightPreview(
          client,
          capture.image,
          capture.bitDepth,
          catalog,
        );
        return { capture: { ...capture, previewDataUrl: undefined }, preview };
      } finally {
        chatActive--;
        relightPreparing = false;
      }
    }
    case "relight.fullscreen": {
      if (relightModal)
        throw new AppError("TASK_BUSY", "全屏打光预览窗口已打开。");
      if (
        typeof document === "undefined" ||
        typeof (document as any).createElement !== "function" ||
        !document.body
      )
        return { supported: false };
      const uxpDialog: any = document.createElement("dialog");
      if (typeof uxpDialog?.uxpShowModal !== "function")
        return { supported: false };
      uxpDialog.style.cssText =
        "padding:0;margin:0;border:0;width:100%;height:100%;background:#12151b;display:flex;flex-direction:column;overflow:hidden;";
      const modalView: any = document.createElement("webview");
      modalView.style.cssText = "flex:1;width:100%;height:100%;border:0;";
      modalView.setAttribute("src", "plugin:/webview/index.html#relight-fullscreen");
      uxpDialog.appendChild(modalView);
      document.body.appendChild(uxpDialog);
      relightModal = {
        view: modalView,
        dialog: uxpDialog,
        payload,
        latestState: payload?.state,
        action: "back",
      };
      const availW = Number((window as any).screen?.availWidth) || 1440;
      const availH = Number((window as any).screen?.availHeight) || 900;
      const width = Math.max(920, Math.min(1840, Math.round(availW * 0.92)));
      const height = Math.max(620, Math.min(1120, Math.round(availH * 0.9)));
      try {
        await uxpDialog.uxpShowModal({
          title: "Comfdex · 二次打光全屏预览",
          resize: "both",
          size: { width, height },
          minSize: { width: 760, height: 540 },
        });
        return {
          supported: true,
          action: relightModal?.action ?? "back",
          state: relightModal?.latestState ?? payload?.state,
        };
      } finally {
        relightModal = null;
        try {
          uxpDialog.remove();
        } catch {
          /* Ignore detached modal cleanup errors. */
        }
      }
    }
    case "glow.prepare": {
      if (
        cacheChanging || relightPreparing || glowPreparing || tasksActive()
      )
        throw new AppError("TASK_BUSY", "请先处理当前任务，再开始准备影视辉光预览。");
      glowPreparing = true;
      chatActive++;
      try {
        const client = new ComfyClient(payload?.url, sessionId);
        const catalog = await client.getNodes();
        const supports16Bit = Boolean(
          catalog.ComfdexLoadImage16 && catalog.ComfdexSaveImage16,
        );
        const capture =
          payload?.capture?.image
            ? payload.capture
            : await captureInput(
                photoshop,
                sessionId,
                { kind: "document", range: "document", mask: "none" },
                client,
                imageCache,
                undefined,
                { preserve16Bit: supports16Bit, skipPreview: true },
              );
        const preview = await prepareGlowPreview(
          client,
          capture.image,
          capture.bitDepth,
          {
            matteMode: payload?.matteMode,
            analysisMp: payload?.analysisMp,
            maxEdge: payload?.maxEdge,
          },
          catalog,
        );
        return { capture: { ...capture, previewDataUrl: undefined }, preview };
      } finally {
        chatActive--;
        glowPreparing = false;
      }
    }
    case "glow.fullscreen": {
      if (glowModal || relightModal)
        throw new AppError("TASK_BUSY", "全屏预览窗口已打开。");
      if (
        typeof document === "undefined" ||
        typeof (document as any).createElement !== "function" ||
        !document.body
      )
        return { supported: false };
      const uxpDialog: any = document.createElement("dialog");
      if (typeof uxpDialog?.uxpShowModal !== "function")
        return { supported: false };
      uxpDialog.style.cssText =
        "padding:0;margin:0;border:0;width:100%;height:100%;background:#12151b;display:flex;flex-direction:column;overflow:hidden;";
      const modalView: any = document.createElement("webview");
      modalView.style.cssText = "flex:1;width:100%;height:100%;border:0;";
      modalView.setAttribute("src", "plugin:/webview/index.html#glow-fullscreen");
      uxpDialog.appendChild(modalView);
      document.body.appendChild(uxpDialog);
      glowModal = {
        view: modalView,
        dialog: uxpDialog,
        payload,
        latestState: payload?.state,
        latestPreview: payload?.preview,
        action: "back",
      };
      const availW = Number((window as any).screen?.availWidth) || 1440;
      const availH = Number((window as any).screen?.availHeight) || 900;
      const width = Math.max(960, Math.min(1880, Math.round(availW * 0.92)));
      const height = Math.max(640, Math.min(1140, Math.round(availH * 0.9)));
      try {
        await uxpDialog.uxpShowModal({
          title: "Comfdex · 影视辉光全屏预览",
          resize: "both",
          size: { width, height },
          minSize: { width: 820, height: 560 },
        });
        return {
          supported: true,
          action: glowModal?.action ?? "back",
          state: glowModal?.latestState ?? payload?.state,
          preview: glowModal?.latestPreview ?? payload?.preview,
        };
      } finally {
        glowModal = null;
        try {
          uxpDialog.remove();
        } catch {
          /* Ignore detached modal cleanup errors. */
        }
      }
    }
    case "tasks.list":
      return taskList();
    case "tasks.clear":
      jobs.clearFailed();
      cloudJobs.clearFailed();
      return taskList();
    case "job.start":
      if (cacheChanging)
        throw new AppError("CACHE_BUSY", "正在清理或更换缓存，请稍后运行。");
      if (relightPreparing || glowPreparing) throw new AppError("TASK_BUSY", "请等待预览准备完成。");
      currentEngine = "local";
      return jobs.enqueue(payload);
    case "job.get": {
      const local = jobs.get();
      const cloud = cloudJobs.get();
      if (jobs.hasActive() !== cloudJobs.hasActive())
        return jobs.hasActive() ? local : cloud;
      return currentEngine === "cloud" ? cloud ?? local : local ?? cloud;
    }
    case "job.retry":
    case "job.interrupt":
    case "tasks.cancel":
    case "tasks.retry": {
      const id = payload?.id;
      const kind = op.startsWith("tasks.") ? payload?.kind :
        cloudJobs.list().some((task) => task.id === id) ? "cloud" : "local";
      if (kind !== "cloud" && kind !== "local")
        throw new AppError("TASK_INPUT", "任务类型无效。");
      if (op.endsWith(".retry")) {
        if (cacheChanging || relightPreparing || glowPreparing) throw new AppError("TASK_BUSY", "请稍后重试。");
        currentEngine = kind;
        return kind === "cloud" ? cloudJobs.retry(id) : jobs.retry(id);
      }
      return kind === "cloud" ? cloudJobs.end(id) : jobs.cancel(id);
    }
    case "cloud.start": {
      const id = payload?.requestId;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))
        throw new AppError("CLOUD_INPUT", "请求标识无效，请重新提交。");
      const accepted = cloudJobs.accepted(id);
      if (accepted) return accepted;
      if (cloudSubmissions.has(id)) return cloudSubmissions.get(id);
      if (cacheChanging)
        throw new AppError("CACHE_BUSY", "正在清理或更换缓存，请稍后运行。");
      if (relightPreparing || glowPreparing) throw new AppError("TASK_BUSY", "请等待预览准备完成。");
      chatActive++;
      const work = (async () => {
        (await apiAdapter(payload?.serviceId)).validateImage(payload);
        const names = payload?.referenceImages ?? [];
        if (!Array.isArray(names) || names.length > (payload?.useSelection !== false ? 5 : 6))
          throw new AppError("REFERENCE_COUNT", "本次最多使用 6 张输入图片。");
        const captured = payload?.useSelection !== false
          ? await referenceImages.captureSource(photoshop, sessionId)
          : undefined;
        const images = await referenceImages.load([
          ...(captured ? [captured.image.name] : []),
          ...names,
        ]);
        const started = cloudJobs.start({
          requestId: id,
          serviceId: payload.serviceId,
          modelId: payload.modelId,
          prompt: payload.prompt,
          aspectRatio: payload.aspectRatio,
          imageSize: payload.imageSize,
          images,
        }, captured?.source ?? null, captured?.image);
        currentEngine = "cloud";
        return started;
      })();
      cloudSubmissions.set(id, work);
      try {
        return await work;
      } finally {
        cloudSubmissions.delete(id);
        chatActive--;
      }
    }
    case "cloud.preview":
      return cloudJobs.preview(payload?.id);
    case "cloud.restore": {
      if (cacheChanging || cloudJobs.hasActive())
        return null;
      chatActive++;
      try {
        const restored = await cloudJobs.restoreLatest();
        if (restored?.hasImage) currentEngine = "cloud";
        return restored;
      } finally {
        chatActive--;
      }
    }
    case "cloud.open":
      if (cacheChanging || relightPreparing || glowPreparing) throw new AppError("TASK_BUSY", "请稍后打开图片。");
      return cloudJobs.open(payload?.id);
    case "cloud.save":
      if (platform.saveImage) {
        const { bytes, mime } = cloudJobs.image(payload?.id);
        return platform.saveImage(bytes, mime);
      }
      throw new AppError("OPERATION_INVALID", "请在 Photoshop 中打开并保存图片。");
    case "cloud.writeSelection": {
      if (cacheChanging || relightPreparing || glowPreparing)
        throw new AppError(
          "TASK_BUSY",
          "请等待当前任务或缓存操作完成后再回传图片。",
        );
      chatActive++;
      try {
        return await cloudJobs.writeSelection(
          payload?.id,
          payload?.requestId,
          sessionId,
          await colorWriteOptions(),
        );
      } finally {
        chatActive--;
      }
    }
    case "cloud.end":
      return cloudJobs.end(payload?.id);
    case "state.load":
      return loadState();
    case "state.save":
      await queueStateWrite(() => saveState(payload));
      return { saved: true };
    case "state.patch":
      return queueStateWrite(async () => {
        const state = patchState(await readState(), payload);
        await saveState(state);
        return state;
      });
    case "chat.load":
      return chatCache.load();
    case "chat.save":
      return chatCache.save(payload);
    case "chat.capture":
    case "chat.importImage":
      if (cacheChanging)
        throw new AppError(
          "CACHE_BUSY",
          "正在清理或更换缓存，请稍后加入选区。",
        );
      chatActive++;
      try {
        return op === "chat.capture"
          ? await chatCache.capture(photoshop, sessionId)
          : await chatCache.importImage(payload);
      } finally {
        chatActive--;
      }
    case "chat.image":
      return { dataUrl: await chatCache.image(payload?.name) };
    case "skill.pick": {
      const folderMode = payload?.folder === true;
      const selection = folderMode
        ? await storage.localFileSystem.getFolder()
        : await storage.localFileSystem.getFileForOpening({
            types: ["md", "txt", "json", "zip"],
            allowMultiple: true,
          });
      if (!selection) return [];
      const files: any[] = [];
      async function collect(folder: any, depth: number) {
        if (depth > 8)
          throw new AppError("SKILL_DEPTH", "SKILL 文件夹层级过深。");
        for (const entry of await folder.getEntries()) {
          if (entry.isFolder) await collect(entry, depth + 1);
          if (entry.isFile && /^SKILL\.md$/i.test(entry.name)) {
            files.push(entry);
            if (files.length > 100)
              throw new AppError("SKILL_LIMIT", "一次最多导入 100 个 SKILL。");
          }
        }
      }
      if (folderMode) await collect(selection, 0);
      else files.push(...(Array.isArray(selection) ? selection : [selection]));
      if (files.length > 100)
        throw new AppError("SKILL_LIMIT", "一次最多导入 100 个文件。");
      return readSkillFiles(
        await Promise.all(
          files.map(async (file) => ({
            name: file.name,
            size: (await file.getMetadata()).size,
            readText: () => file.read(),
            readBytes: async () =>
              new Uint8Array(
                await file.read({ format: storage.formats.binary }),
              ),
          })),
        ),
      );
    }
    case "workspace.cache.status":
      return {...await imageCache.status(), ...await platform.workspaceArtifacts?.(false)};
    case "cache.status":
      return imageCache.status();
    case "cache.choose":
    case "cache.reset":
      if (
        chatActive ||
        cacheChanging ||
        tasksActive()
      )
        throw new AppError("CACHE_BUSY", "请等当前任务完成后再更换缓存位置。");
      cacheChanging = true;
      try {
        return await chatCache.exclusive(async () => {
          const result = await (op === "cache.choose"
            ? imageCache.choose()
            : imageCache.reset());
          chatCache.invalidate();
          return result;
        });
      } finally {
        cacheChanging = false;
      }
    case "workspace.cache.clear":
    case "cache.clear": {
      if (
        tasksActive() ||
        chatActive ||
        cacheChanging
      )
        throw new AppError(
          "CACHE_BUSY",
          "请先等待当前任务、对话回复或读取选区完成，再清理缓存。",
        );
      cacheChanging = true;
      try {
        let serverRemoved = 0,
          warning = "";
        try {
          serverRemoved = (
            await new ComfyClient(
              (await loadState()).config.comfyUrl,
              sessionId,
            ).clearImageCache()
          ).removed;
        } catch (error) {
          warning = `ComfyUI 缓存清理未完成。${readableError(error)}`;
        }
        if (platform.workspaceArtifacts) await closeSdpppRuntimes();
        const artifacts = platform.workspaceArtifacts;
        const cleared = await chatCache.exclusive(async () => {
          try { return await imageCache.clear(artifacts && (() => artifacts(true))); }
          finally { chatCache.invalidate(); }
        });
        cloudJobs.clearResult();
        return { ...cleared, serverRemoved, warning };
      } finally {
        cacheChanging = false;
      }
    }
    case "workflow.pick": {
      const file = await storage.localFileSystem.getFileForOpening({
        types: ["json"],
        allowMultiple: false,
      });
      if (!file) return null;
      const metadata = await file.getMetadata();
      if (metadata.size > MAX_WORKFLOW_BYTES)
        throw new AppError("WORKFLOW_SIZE", "工作流文件不能超过 2 MB。");
      const text = await file.read();
      parseWorkflowJson(text);
      return { name: file.name, text };
    }
    case "api.configure":
      return saveApiService(payload);
    case "api.import": {
      const file = await storage.localFileSystem.getFileForOpening({
        types: ["json"],
        allowMultiple: false,
      });
      if (!file) return null;
      if ((await file.getMetadata()).size > 1024 * 1024)
        throw new AppError("API_IMPORT", "服务配置文件最多 1 MB。");
      return saveApiService(parseApiServiceImport(await file.read()));
    }
    case "api.minimax.switch":
      return queueStateWrite(async () => {
        if (!["cn", "global"].includes(payload?.region))
          throw new AppError("API_REGION", "请选择 MiniMax 国内站或国际站。");
        const state = await readState();
        const service = state.apiServices.find(
          (item) => item.id === payload?.id,
        );
        if (
          !service ||
          service.protocol !== "openai-compatible" ||
          !miniMaxRegion(service.baseUrl)
        )
          throw new AppError(
            "API_REGION",
            "此操作仅支持已保存的 MiniMax 官方 OpenAI 兼容接口。",
          );
        const updated = { ...service, baseUrl: miniMaxBaseUrl(payload.region) };
        const oldKey = credentialStorageKey(service.id, service.baseUrl);
        const newKey = credentialStorageKey(service.id, updated.baseUrl);
        let secret: any, previousTarget: any;
        try {
          secret = await storage.secureStorage.getItem(oldKey);
        } catch {
          /* No saved credential. */
        }
        if (oldKey !== newKey) {
          try {
            previousTarget = await storage.secureStorage.getItem(newKey);
          } catch {
            /* No credential at the new endpoint. */
          }
        }
        try {
          if (secret !== undefined && oldKey !== newKey)
            await storage.secureStorage.setItem(newKey, secret);
          await saveState({
            ...state,
            apiServices: state.apiServices.map((item) =>
              item.id === service.id ? updated : item,
            ),
          });
        } catch (error) {
          if (oldKey !== newKey) {
            if (secret !== undefined)
              await storage.secureStorage.setItem(oldKey, secret);
            if (previousTarget !== undefined)
              await storage.secureStorage.setItem(newKey, previousTarget);
            else if (secret !== undefined)
              await storage.secureStorage.removeItem(newKey);
          }
          throw error;
        }
        return {
          service: updated,
          hasKey: secret !== undefined || previousTarget !== undefined,
        };
      });
    case "api.key.status": {
      const service = (await loadState()).apiServices.find(
        (item) => item.id === payload?.id,
      );
      if (!service) throw new AppError("API_CONFIG", "请先保存服务配置。");
      return {
        configured: !!(await readServiceCredential(storage.secureStorage, service)),
      };
    }
    case "api.key.set": {
      const service = (await loadState()).apiServices.find(
        (item) => item.id === payload?.id,
      );
      if (!service) throw new AppError("API_CONFIG", "请先保存服务配置。");
      const key = credentialStorageKey(service.id, service.baseUrl);
      if (
        typeof payload?.key !== "string" ||
        !/^[\x21-\x7e]{1,8192}$/.test(payload.key.trim())
      )
        throw new AppError(
          "API_CREDENTIAL",
          "请输入有效 Key，不包含空格或换行。",
        );
      await storage.secureStorage.setItem(key, payload.key.trim());
      if (
        decodeStoredCredential(await storage.secureStorage.getItem(key)) !==
        payload.key.trim()
      )
        throw new AppError(
          "API_CREDENTIAL",
          "Key 保存验证失败，请重载插件后重新保存。",
        );
      return { saved: true };
    }
    case "api.key.remove": {
      const service = (await loadState()).apiServices.find(
        (item) => item.id === payload?.id,
      );
      if (!service) throw new AppError("API_CONFIG", "请先保存服务配置。");
      await removeServiceCredential(storage.secureStorage, service);
      return { removed: true };
    }
    case "agent.rollback":
    case "agent.run": {
      if (agentActive || cacheChanging || relightPreparing || glowPreparing || tasksActive())
        throw new AppError("TASK_BUSY","请等待任务和缓存操作完成后再使用 Work。");
      agentActive = true;
      chatActive++;
      try {
        if (op === "agent.rollback") return await agent.rollback(payload ?? {});
        const state = await loadState();
        const adapter = cli ? cliAdapter(state.config) : await apiAdapter(payload?.id);
        const service = state.apiServices.find(s => s.id === payload.id);
        const vision = service?.models.find(m => m.id === payload.modelId)?.capabilities.includes("vision");
        return await agent.run(adapter,{
          modelId:payload.modelId,thinkingLevel:payload.thinkingLevel,vision:cli || !!vision,
          webEnabled:!state.config.localOnly && payload.webEnabled === true,
          uploadConsent:payload.uploadConsent === true,
          messages:await chatMessages(payload.messages),
        },progress,signal);
      } finally {
        agentActive = false;
        chatActive--;
      }
    }
    case "api.models":
    case "api.chat": {
      if (op === "api.models") {
        const service = (await loadState()).apiServices.find(
          (item) => item.id === payload?.id,
        );
        if (service?.protocol === "grsai")
          return {
            models: await new ApiDiscoveryAdapter(service, "", []).listModels(),
          };
      }
      if (op === "api.chat" && cacheChanging)
        throw new AppError(
          "CACHE_BUSY",
          "正在清理或更换缓存，请稍后发送消息。",
        );
      if (
        op === "api.chat" &&
        (!Array.isArray(payload?.messages) ||
          !payload.messages.length ||
          payload.messages.length > 40)
      )
        throw new AppError("API_MESSAGES", "对话请求需要 1–40 条消息。");
      if (op === "api.chat") chatActive++;
      try {
        const adapter = cli ? cliAdapter((await loadState()).config) : await apiAdapter(payload?.id);
        if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
        if (adapter instanceof CliAdapter) {
          return await adapter.executeChat({
            kind:"chat", modelId:payload.modelId, uploadConsent:payload.uploadConsent === true,
            messages:await chatMessages(payload.messages),
          }, payload.stream ? progress : undefined, signal);
        }
        const started = Date.now();
        try {
          const result =
            op === "api.models"
              ? { models: await adapter.listModels() }
              : await adapter.execute(
                  {
                    kind: "chat",
                    modelId: payload?.modelId,
                    thinkingLevel: payload?.thinkingLevel,
                    messages: await chatMessages(payload.messages),
                    uploadConsent: payload?.uploadConsent === true,
                  },
                  payload?.stream === true ? progress : undefined,
                  signal,
                );
          recordConnection(op, adapter.baseUrl, started);
          return result;
        } catch (error) {
          recordConnection(op, adapter.baseUrl, started, error);
          throw error;
        }
      } finally {
        if (op === "api.chat") chatActive--;
      }
    }
    case "comfy.ping": {
      const url = normalizeComfyUrl(payload?.url);
      const started = Date.now();
      try {
        const result = await new ComfyClient(url, sessionId).health();
        recordConnection("health", url, started);
        return result;
      } catch (error) {
        recordConnection("health", url, started, error);
        throw error;
      }
    }
    case "comfy.nodes": {
      const url = normalizeComfyUrl(payload?.url);
      const started = Date.now();
      try {
        const nodes = await new ComfyClient(url, sessionId).getNodes();
        recordConnection("nodes", url, started);
        return { nodes, nodeCount: Object.keys(nodes).length };
      } catch (error) {
        recordConnection("nodes", url, started, error);
        throw error;
      }
    }
    case "comfy.workflows":
      return new ComfyClient(payload?.url, sessionId).listWorkflows();
    case "comfy.runtime.open":
      if (cacheChanging) throw new AppError("CACHE_BUSY","正在清理工作区。");
      return sdpppRuntimes.open(
        payload?.url,
        payload?.scope === "basic" ? "basic" : "workflow",
        payload?.restart === true,
      );
    case "comfy.runtime.call":
      if (!["hello", "connect", "load", "snapshot", "set", "prepare", "result", "committed", "rejected"].includes(payload?.action))
        throw new AppError("SDPPP_RUNTIME", "无效的 SDPPP 工作流操作。");
      return sdpppRuntimes.call(
        payload.url,
        payload.scope === "basic" ? "basic" : "workflow",
        payload.action,
        payload.data,
        Math.max(1000, Math.min(60000, Number(payload.timeout) || 12000)),
      );
    case "comfy.runtime.authorize": {
      const url = normalizeComfyUrl(payload?.url);
      const started = Date.now();
      try {
        const result = await new ComfyClient(url, sessionId).authorizeRuntime(
          payload?.token,
        );
        recordConnection("runtime.authorize", url, started);
        return result;
      } catch (error) {
        recordConnection("runtime.authorize", url, started, error);
        throw error;
      }
    }
    case "comfy.workflow.read":
      return new ComfyClient(payload?.url, sessionId).readWorkflow(
        payload?.path,
      );
    case "update.check": {
      if (!updateRequest) {
        lastUpdate = undefined;
        updateRequest = loadState()
          .then(({ config }) => checkForUpdate(undefined, undefined, {
            updateSource: config.updateSource,
            updateMirrorUrl: config.updateMirrorUrl,
            desktop: platform.updater?.initiator === "desktop",
          }))
          .then((result) => {
            lastUpdate = result;
            return result;
          })
          .finally(() => {
            updateRequest = undefined;
          });
      }
      return updateRequest;
    }
    case "update.install":
      return autoUpdater.launch(lastUpdate);
    case "update.status":
      return autoUpdater.status();
    case "update.open": {
      const target = payload?.target;
      const isDesktop = platform.updater?.initiator === "desktop";
      const downloadCandidate = isDesktop
        ? (lastUpdate?.bundleDownloadUrl ??
          lastUpdate?.desktopInstallerUrl ??
          lastUpdate?.downloadUrl)
        : (lastUpdate?.downloadUrl ?? lastUpdate?.bundleDownloadUrl);
      const url =
        target === "repository"
          ? repositoryUrl()
          : target === "release"
            ? lastUpdate?.releaseUrl
            : target === "download" && lastUpdate?.updateAvailable
              ? downloadCandidate
              : undefined;
      if (!url)
        throw new AppError(
          "UPDATE_LINK",
          "请先检查更新，再打开可用的发布页或安装包。",
        );
      const error = await shell.openExternal(url);
      if (error)
        throw new AppError(
          "BROWSER_OPEN",
          "无法打开浏览器，请重试或手动访问 GitHub 项目主页。",
        );
      return { opened: true };
    }
    case "comfy.open": {
      const url = normalizeComfyUrl(payload?.url);
      const error = await shell.openExternal(url);
      if (error)
        throw new AppError(
          "BROWSER_OPEN",
          "无法打开浏览器，请手动复制 ComfyUI 地址。",
        );
      return { opened: true };
    }
    default:
      throw new AppError("OPERATION_INVALID", "不支持此操作。");
  }
}
async function onMessage(event: any): Promise<void> {
  const isRelightFullscreen = !!relightModal && event.source === relightModal.view;
  const isGlowFullscreen = !!glowModal && event.source === glowModal.view;
  if (event.source !== view && !isRelightFullscreen && !isGlowFullscreen) return;
  const message = event.data;
  if (
    !message ||
    message.channel !== "comfdex:v1" ||
    typeof message.id !== "string" ||
    !/^cd-[0-9]+-[0-9]+$/.test(message.id)
  )
    return;
  if (isGlowFullscreen) {
    if (
      message.direction !== "request" ||
      !glowFullscreenAllowed.has(message.op)
    )
      return;
    const modal = glowModal;
    const response: Record<string, unknown> = {
      channel: "comfdex:v1",
      direction: "response",
      id: message.id,
      ok: true,
    };
    if (message.op === "glow.fullscreen.init") {
      response.result = modal?.payload ?? null;
    } else if (message.op === "glow.fullscreen.sync") {
      if (modal && message.payload?.state) modal.latestState = message.payload.state;
      if (modal && message.payload?.preview) modal.latestPreview = message.payload.preview;
      response.result = { ok: true };
    } else if (message.op === "glow.prepare") {
      try {
        const result = await dispatch(
          "glow.prepare",
          message.payload,
          () => {},
        );
        if (modal && (result as any)?.preview)
          modal.latestPreview = (result as any).preview;
        response.result = result;
      } catch (failure) {
        response.ok = false;
        response.error = {
          code: failure instanceof AppError ? failure.code : "HOST_ERROR",
          message: readableError(failure),
        };
      }
    } else if (message.op === "glow.fullscreen.finish") {
      if (modal) {
        if (message.payload?.state) modal.latestState = message.payload.state;
        if (message.payload?.preview) modal.latestPreview = message.payload.preview;
        modal.action = message.payload?.action === "apply" ? "apply" : "back";
      }
      response.result = { ok: true };
      try {
        modal?.view?.postMessage(response, "*");
      } catch {
        /* Ignore closing webview errors. */
      }
      try {
        modal?.dialog?.close();
      } catch {
        /* Ignore already-closed dialog errors. */
      }
      return;
    }
    try {
      modal?.view?.postMessage(response, "*");
    } catch {
      /* Ignore closing webview errors. */
    }
    return;
  }
  if (isRelightFullscreen) {
    if (
      message.direction !== "request" ||
      !relightFullscreenAllowed.has(message.op)
    )
      return;
    const modal = relightModal;
    const response: Record<string, unknown> = {
      channel: "comfdex:v1",
      direction: "response",
      id: message.id,
      ok: true,
    };
    if (message.op === "relight.fullscreen.init") {
      response.result = modal?.payload ?? null;
    } else if (message.op === "relight.fullscreen.sync") {
      if (modal && message.payload?.state) modal.latestState = message.payload.state;
      response.result = { ok: true };
    } else if (message.op === "relight.fullscreen.finish") {
      if (modal) {
        if (message.payload?.state) modal.latestState = message.payload.state;
        modal.action = message.payload?.action === "apply" ? "apply" : "back";
      }
      response.result = { ok: true };
      try {
        modal?.view?.postMessage(response, "*");
      } catch {
        /* Ignore closing webview errors. */
      }
      try {
        modal?.dialog?.close();
      } catch {
        /* Ignore already-closed dialog errors. */
      }
      return;
    }
    try {
      modal?.view?.postMessage(response, "*");
    } catch {
      /* Ignore closing webview errors. */
    }
    return;
  }
  const sender = view;
  return handleHostMessage(message, (data) => {
    if (view === sender) sender?.postMessage(data, "*");
  });
}

export async function handleHostMessage(
  message: any,
  send: (data: Record<string, unknown>) => void,
): Promise<void> {
  if (!message || message.channel !== "comfdex:v1" ||
    typeof message.id !== "string" || !/^cd-[0-9]+-[0-9]+$/.test(message.id))
    return;
  if (message.direction === "cancel") {
    chatRequests.get(message.id)?.abort();
    return;
  }
  if (
    message.direction !== "request" ||
    !allowed.has(message.op) ||
    chatRequests.has(message.id)
  )
    return;
  const controller = ["api.chat","agent.run","cli.detect"].includes(message.op)
    ? chatRequestStop(message.op === "cli.detect" || message.payload?.id === "cli") : undefined;
  if (controller) chatRequests.set(message.id, controller);
  const response: Record<string, unknown> = {
    channel: "comfdex:v1",
    direction: "response",
    id: message.id,
  };
  const post = (data: Record<string, unknown>) => {
    try {
      send(data);
    } catch {
      /* A closed panel cannot receive a response. */
    }
  };
  try {
    response.ok = true;
    response.result = await dispatch(
      message.op,
      message.payload,
      (progress) => {
        post({
          channel: "comfdex:v1",
          direction: "progress",
          id: message.id,
          progress,
        });
      },
      controller?.signal,
    );
  } catch (error) {
    response.ok = false;
    response.error = {
      code: error instanceof AppError ? error.code : "HOST_ERROR",
      message: readableError(error),
    };
  } finally {
    chatRequests.delete(message.id);
  }
  post(response);
}
function create(): void {
  if (view) return;
  view = document.getElementById("comfdex-webview");
  window.addEventListener("message", onMessage);
  view.addEventListener("loaderror", () => {
    const error = document.getElementById("host-error");
    if (error) {
      error.style.display = "block";
      error.textContent =
        "Comfdex 界面未加载，请确认 Photoshop 支持 UXP 8+，并重新加载插件。";
    }
  });
  view.setAttribute("src", "plugin:/webview/index.html");
}
entrypoints?.setup({
  panels: {
    "comfdex-panel": {
      create,
      show: create,
      destroy() {
        window.removeEventListener("message", onMessage);
        for (const request of chatRequests.values()) request.abort();
        chatRequests.clear();
        closeSdpppRuntimes();
        if (relightModal) {
          try {
            relightModal.dialog?.close();
          } catch {
            /* Ignore dialog close errors during destroy. */
          }
          relightModal = null;
        }
        if (glowModal) {
          try {
            glowModal.dialog?.close();
          } catch {
            /* Ignore dialog close errors during destroy. */
          }
          glowModal = null;
        }
        view = null;
      },
    },
  },
});

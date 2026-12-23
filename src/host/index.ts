import { withModelReconnect } from "./model-reconnect";
import { taskSnapshots } from "../core/task-snapshots";
import {studioModal} from "./studio-modal";
import {prepareAtmosphere,atmosphereAux} from "./atmosphere-preview";
import { normalizeComfyUrl, defaultState, patchState, restoreState } from "../core/config";
import { isCliEngine, normalizeCliConfig, requireCli, cliServiceEngine, validCliModel } from "../core/cli-config";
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
import { defaultImageInput, encodePng } from "../core/image-input";
import { SdpppPhotoshop } from "./sdppp";
import { SdpppClientRuntimes } from "./sdppp-runtime";
import { BasicJobs } from "./basic-jobs";
import { NativeWindows, uxpNativeWindow } from "./native-window";
import { AgentRunner, checkAgentStop } from "./agent";
import { createNetwork } from "./network";
import { proxyAddress, requireCliProxy } from "../core/network";
import { runWebFetch, runWebSearch, searchForChat } from "./agent-web";
import { uxpAgentAction } from "./uxp-agent";
import {
  awaitAgentJob,
  checkLocalWorkflow,
  cloudRequest,
  glowRequest,
  listCapabilities,
  localRequest,
  readLocalImageBytes,
  runLocalComfy,
} from "./agent-jobs";
import { classifyImageSource } from "./agent-tools";
import { withPhotoshop } from "./photoshop-queue";
import { ImageCache } from "./image-cache";
import { CloudJobs, type CloudStartResult } from "./cloud-jobs";
import { ChatCache } from "./chat-cache";
import { ReferenceImages } from "./reference-images";
import {imagePreviewGraph} from "../core/image-preview";
import {bindCapturedInput} from "../core/workflow-document";
import { decodePng } from "../core/image-result";
import { normalizeRelightRequest, renderRelightLayerPair } from "../core/relight-render";
import { writeResultLayers } from "./write-result";
import { prepareRelightPreviewWithRaw, type RelightRawGeometry } from "./relight-preview";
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
const network = createNetwork(storage, shell, async () => (await loadState()).config.networkProxy);
export const closeNetwork = () => network.close();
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
  () => jobs.sdpppOwner(),
);
const sessionId = createUuid();
let scannedPackages = new Set<string>();
const imageCache = new ImageCache(storage);
const chatCache = new ChatCache(imageCache, storage);
const referenceImages = new ReferenceImages(imageCache, storage);
let chatActive = 0;
let relightPreparing = false;
let relightSession: {
  image: string;
  documentId: number;
  width: number;
  height: number;
  bitDepth?: 8 | 16 | 32;
  raw: RelightRawGeometry;
} | null = null;
let glowPreparing = false;
const modal=studioModal();
function chatRequestStop(cli: boolean, model: boolean) {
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
    cli, model,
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

function cliAdapter(config: AppConfig, id: string) {
  const bridge = cliBridge(config);
  return new CliAdapter(config.cliBridge!, async (request, signal) => {
    const latest = (await loadState()).config;
    requireCli(latest.cliBridge);
    const proxy = requireCliProxy(latest.networkProxy);
    checkAgentStop(signal);
    if (proxy !== config.networkProxy || latest.cliBridge.nativeOnly !== config.cliBridge?.nativeOnly ||
        latest.cliBridge.commands?.[request.engine] !== config.cliBridge?.commands?.[request.engine])
      throw new AppError("CHAT_STOPPED", "CLI 设置已更改。");
    return bridge.run({ ...request, proxy }, signal);
  }, cliServiceEngine(id));
}
let cacheChanging = false;
const jobs = new BasicJobs(photoshop, sessionId, imageCache, colorWriteOptions);
const cloudJobs = new CloudJobs(photoshop, imageCache, apiAdapter, platform.cloudOutput?.(sessionId), 4, network.request);
let currentEngine: "local" | "cloud" = "local";
const cloudSubmissions = new Map<string, Promise<CloudStartResult>>();
let agentActive = false;
let nativeWindowPanel: ((data: Record<string, unknown>) => void) | undefined;
const nativeWindows = new NativeWindows(
  platform.openNativeWindow ?? uxpNativeWindow(storage, shell), photoshop, sessionId, jobs, imageCache,
  colorWriteOptions,
  (session) => nativeWindowPanel?.({ channel: "comfdex:native-window:status", session }),
  () => {
    if (agentActive || cacheChanging) throw new AppError("NATIVE_WINDOW_BUSY", "Photoshop 或缓存正在处理其他操作，请稍后重试。");
  },
);
export const closeNativeWindow = () => nativeWindows.close();
const agent = new AgentRunner({
  runtime: photoshop.external ? "desktop" : "uxp",
  maskBrush: !photoshop.external && typeof photoshop.imaging?.putLayerMask === "function",
  photoshop: (action,args,documentId) => withPhotoshop(photoshop, () =>
    photoshop.external?.agentAction
      ? photoshop.external.agentAction(action,args,documentId)
      : uxpAgentAction(photoshop,action,args,documentId)),
  async comfdex(name,args,signal,documentId) {
    if (name === "comfdex_local_comfy") {
      checkAgentStop(signal);
      return runLocalComfy(args, {
        loadState,
        saveComfyConfig: (patch) =>
          queueStateWrite(async () => {
            const current = await readState();
            await saveState(patchState(current, { config: patch }));
          }),
        createClient: (url) => new ComfyClient(url, sessionId),
        localComfy: platform.cliBridge?.localComfy,
        rememberScanned: (packages) => {
          scannedPackages = new Set(packages.map((pack) => pack.root));
        },
        signal,
      });
    }
    const state = await loadState();
    const client = new ComfyClient(state.config.comfyUrl,sessionId);
    if (name === "comfdex_check_workflow") {
      checkAgentStop(signal);
      return checkLocalWorkflow(state,client,args);
    }
    const runRelight = async (relightArgs: Record<string, unknown>) => {
      checkAgentStop(signal);
      const { lights, options } = normalizeRelightRequest(relightArgs);
      relightPreparing = true;
      try {
        const catalog = await client.getNodes();
        checkAgentStop(signal);
        const supports16Bit = Boolean(
          catalog.ComfdexLoadImage16 && catalog.ComfdexSaveImage16,
        );
        let raw: RelightRawGeometry | undefined;
        let reusedGeometry = false;
        let fresh =
          relightArgs.reuseGeometry === true &&
          relightSession &&
          (documentId === undefined || relightSession.documentId === documentId)
            ? await readInput(
                photoshop,
                sessionId,
                { kind: "document", range: "document", mask: "none" },
                false,
                (relightSession.bitDepth ?? 8) > 8 && supports16Bit,
              )
            : undefined;
        if (fresh) {
          if (documentId !== undefined && fresh.document.id !== documentId)
            throw new AppError("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
          if (
            relightSession &&
            fresh.document.id === relightSession.documentId &&
            fresh.document.width === relightSession.width &&
            fresh.document.height === relightSession.height
          ) {
            raw = relightSession.raw;
            reusedGeometry = true;
          } else {
            fresh = undefined;
          }
        }
        if (!raw) {
          const capture = await captureInput(
            photoshop,
            sessionId,
            { kind: "document", range: "document", mask: "none" },
            client,
            imageCache,
            undefined,
            { preserve16Bit: supports16Bit, skipPreview: true },
          );
          if (documentId !== undefined && capture.document.id !== documentId)
            throw new AppError("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
          checkAgentStop(signal);
          const prepared = await prepareRelightPreviewWithRaw(
            client,
            capture.image,
            capture.bitDepth,
            catalog,
            undefined,
            undefined,
            signal,
          );
          raw = prepared.raw;
          relightSession = {
            image: capture.image,
            documentId: capture.document.id,
            width: capture.document.width,
            height: capture.document.height,
            bitDepth: capture.bitDepth,
            raw,
          };
          fresh = await readInput(
            photoshop,
            sessionId,
            { kind: "document", range: "document", mask: "none" },
            false,
            (capture.bitDepth ?? 8) > 8 && supports16Bit,
          );
          if (
            fresh.document.id !== capture.document.id ||
            fresh.document.width !== capture.document.width ||
            fresh.document.height !== capture.document.height
          )
            throw new AppError("PS_DOCUMENT_CHANGED", "活动文档已切换或尺寸已改变，请回到本轮原文档。");
        }
        checkAgentStop(signal);
        const normalsImg = decodePng(raw.normals);
        const depthImg = decodePng(raw.depth);
        const confidenceImg = raw.confidence ? decodePng(raw.confidence) : undefined;
        const baseImg = {
          width: fresh!.region.width,
          height: fresh!.region.height,
          pixels: fresh!.image,
          ...(fresh!.image16 ? { pixels16: fresh!.image16 } : {}),
        };
        const { shadowLayer, lightLayer } = renderRelightLayerPair(
          baseImg,
          { normals: normalsImg, depth: depthImg, confidence: confidenceImg },
          lights,
          options,
        );
        checkAgentStop(signal);
        const written = await writeResultLayers(
          photoshop,
          sessionId,
          fresh!.document,
          fresh!.region,
          [
            { image: shadowLayer, name: "阴影层（正片叠底）", blendMode: "multiply" },
            { image: lightLayer, name: "灯光层（滤色）", blendMode: "screen" },
          ],
          "Comfdex · 二次打光",
        );
        return {
          layerId: written.groupId ?? written.layerIds[written.layerIds.length - 1],
          layerIds: written.layerIds,
          lightCount: lights.length,
          bitDepth: fresh!.bitDepth ?? 8,
          reusedGeometry,
          message: "已回传图层组「Comfdex · 二次打光」（共 2 层）。",
        };
      } finally {
        relightPreparing = false;
      }
    };
    const runGlow = async (glowArgs: Record<string, unknown>) => {
      checkAgentStop(signal);
      const { request, preset, screenLayer } = await glowRequest(state, client, glowArgs);
      checkAgentStop(signal);
      currentEngine = "local";
      const { id } = jobs.start({ ...request, expectedDocumentId: documentId });
      const result = await awaitAgentJob(id, () => jobs.list(), () => jobs.cancel(id), signal);
      return {
        id,
        layerId: result.layerId,
        layerIds: result.layerIds,
        preset,
        screenLayer,
        message: result.message,
      };
    };
    if (name === "comfdex_run_relight") return runRelight(args);
    if (name === "comfdex_run_glow") return runGlow(args);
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
      if (args.toolId === "relight" || args.toolId === "glow") {
        const parsed =
          typeof args.params === "string"
            ? JSON.parse(args.params)
            : (args.params ?? {});
        const merged: Record<string, unknown> = {
          ...(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}),
          ...(args.profileId ? { profileId: args.profileId } : {}),
        };
        return args.toolId === "relight" ? runRelight(merged) : runGlow(merged);
      }
      const resolveSecondaryImage = async (rawValue: string): Promise<string> => {
        checkAgentStop(signal);
        const source = classifyImageSource(rawValue);
        if (source.kind === "comfy-input") return source.name;
        if (source.kind === "local-path") {
          const { bytes, ext } = await readLocalImageBytes(storage, source.path);
          checkAgentStop(signal);
          return client.uploadImage(bytes, `comfdex-ref-${createUuid()}.${ext}`);
        }
        const capturedRef = await readInput(
          photoshop,
          sessionId,
          source.kind === "ps-layer"
            ? { kind: "layer", range: "layer", mask: "none" }
            : { kind: "document", range: "document", mask: "none" },
          false,
          false,
          source.kind === "ps-layer" ? source.layerId : undefined,
        );
        if (documentId !== undefined && capturedRef.document.id !== documentId)
          throw new AppError("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
        checkAgentStop(signal);
        const png = encodePng(
          capturedRef.image,
          capturedRef.region.width,
          capturedRef.region.height,
          4,
        );
        return client.uploadImage(png, `comfdex-ref-${createUuid()}.png`);
      };
      const request = await localRequest(state,client,args,resolveSecondaryImage);
      checkAgentStop(signal);
      currentEngine = "local";
      const {id} = jobs.start({...request,expectedDocumentId:documentId});
      const result = await awaitAgentJob(id,() => jobs.list(),() => jobs.cancel(id),signal);
      return {id,layerId:result.layerId,layerIds:result.layerIds,message:result.message};
    }
    if (name !== "comfdex_run_cloud_image") throw new AppError("AGENT_TOOL","未知工具。");
    const request = cloudRequest(state,args);
    (await apiAdapter(request.serviceId)).validateImage(request);
    checkAgentStop(signal);
    const refPaths = Array.isArray(args.referenceImagePaths)
      ? (args.referenceImagePaths as string[])
      : [];
    if (refPaths.length + (request.useSelection ? 1 : 0) > 6)
      throw new AppError("REFERENCE_COUNT", "本次最多使用 6 张输入图片。");
    const captured = request.useSelection ? await referenceImages.captureSource(photoshop,sessionId) : undefined;
    let source = captured?.source;
    if (args.autoWrite && !request.useSelection) {
      // Pin the write destination without encoding or uploading an input image.
      const {document,region,mask} = await readInput(photoshop,sessionId,defaultImageInput());
      source = {document,bounds:region,mask};
    }
    if (source && documentId !== undefined && source.document.id !== documentId)
      throw new AppError("PS_DOCUMENT_CHANGED","活动文档已切换，请回到本轮原文档。");
    const images = request.useSelection && captured ? await referenceImages.load([captured.image.name]) : [];
    let totalRefBytes = 0;
    for (const refPath of refPaths) {
      checkAgentStop(signal);
      const { bytes, mime } = await readLocalImageBytes(storage, refPath);
      totalRefBytes += bytes.length;
      if (totalRefBytes > 60 * 1024 * 1024)
        throw new AppError("REFERENCE_SIZE", "本次参考图合计最多 60 MB，请减少图片。");
      images.push(`data:${mime};base64,${encodeBase64(bytes)}`);
    }
    checkAgentStop(signal);
    currentEngine = "cloud";
    const {id} = cloudJobs.start({...request,images},source ?? null,captured?.image);
    const result = await awaitAgentJob(id,() => cloudJobs.list(),() => cloudJobs.end(id),signal);
    checkAgentStop(signal);
    if (!args.autoWrite) return {id,message:result.message};
    const writeOpts =
      args.naturalColor === false
        ? { naturalColor: false }
        : await colorWriteOptions();
    checkAgentStop(signal);
    const receipt = await cloudJobs.writeSelection(id,createUuid(),sessionId,writeOpts,signal);
    return {id,layerId:receipt.layerId,documentId:receipt.documentId};
  },
  async web(name,args,signal) {
    const state = await loadState();
    if (state.config.localOnly)
      throw new AppError("LOCAL_ONLY","请在网络设置中启用联网搜索。");
    checkAgentStop(signal);
    if (name === "web_search")
      return runWebSearch(String(args.query ?? ""), Number(args.count ?? 6), signal, network.request);
    if (name === "web_fetch")
      return runWebFetch(String(args.url ?? ""), Number(args.maxChars ?? 8000), signal, network.request);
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
// Send bounded messages through UXP/IPC instead of one huge base64 string.
// A modal may reread its own frame. Never expose arbitrary cache paths.
const frames = new Map<string,Uint8Array>();
function stageFrame(bytes:Uint8Array){
  const key="frame:"+createUuid();
  while(frames.size>=8)frames.delete(frames.keys().next().value!);
  frames.set(key,bytes);
  setTimeout(()=>frames.delete(key),30*60*1000);
  return key;
}
const allowed = new Set([
  "preview.chunk",
  "preview.release",
  "hello",
  "ps.inspect",
  "sdppp.inspect",
  "sdppp.call",
  "ps.capture",
  "reference.capture",
  "reference.pick",
  "comfy.image.preview",
  "workflow.preview",
  "workflow.capture",
  "studio.fullscreen",
  "atmosphere.prepare",
  "atmosphere.aux",
  "relight.prepare",
  "relight.apply",
  "relight.fullscreen",
  "glow.prepare",
  "glow.fullscreen",
  "tasks.list",
  "tasks.cancel",
  "tasks.detach",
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
  "nativeWindow.open",
  "nativeWindow.status",
  "nativeWindow.syncPs",
  "nativeWindow.focus",
  "nativeWindow.close",
  "comfy.workflows",
  "comfy.workflow.read",
  "comfy.runtime.open",
  "comfy.runtime.call",
  "comfy.runtime.authorize",
  "bridge.ping",
  "comfy.open",
  "comfy.scanLocal",
  "comfy.startLocal",
  "api.key.status",
  "api.key.set",
  "api.key.remove",
  "api.models",
  "api.chat",
  "cli.detect",
  "cli.install",
  "cli.login",
  "network.test",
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
// This optional policy lives only in Comfdex user data, outside distributable code and settings imports.
async function pinnedProxy(entries: any[]) {
  const file = entries.find(entry => entry.name === "comfdex-proxy-lock.json");
  if (!file) return undefined;
  try { return proxyAddress(JSON.parse(await file.read()).proxy); }
  catch { return "invalid"; }
}

function checkPinnedProxy(pinned: string | undefined, candidate: string | undefined) {
  if (pinned && pinned !== candidate)
    throw new AppError("PROXY_LOCKED","本机 Comfdex 已锁定独立代理。");
}

async function readState(): Promise<StoredState> {
  const folder = await storage.localFileSystem.getDataFolder();
  const entries = await folder.getEntries();
  const file = entries.find((entry: any) => entry.name === filename);
  try {
    const state = file ? restoreState(JSON.parse(await file.read())) : defaultState();
    const pinned = await pinnedProxy(entries);
    if (pinned || state.config.networkProxyLocked) {
      state.config.networkProxy = pinned ?? "invalid";
      state.config.networkProxyLocked = true;
      if (state.config.cliBridge) state.config.cliBridge.nativeOnly = true;
    }
    return state;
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
    const pinned = await pinnedProxy(entries);
    checkPinnedProxy(pinned,state.config.networkProxy);
    if (pinned) state.config.networkProxyLocked = true;
    const previous = entries.find((entry: any) => entry.name === filename);
    let previousProxy: string | undefined;
    if (previous) {
      const content = await previous.read();
      let oldState: StoredState;
      try {
        oldState = restoreState(JSON.parse(content));
      } catch {
        storageLocked = true;
        throw new AppError("STORAGE_READ", "已有配置无法读取，已阻止覆盖。");
      }
      if (oldState.config.networkProxyLocked && !pinned)
        throw new AppError("PROXY_LOCKED","请恢复 Comfdex 独立代理配置。");
      previousProxy = pinned ?? oldState.config.networkProxy;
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
    if (previousProxy !== state.config.networkProxy) void network.close();
    for (const request of chatRequests.values()) {
      if ((request.cli && !state.config.cliBridge?.enabled) ||
          (request.model && !request.cli && state.config.localOnly) ||
          ((request.model || request.cli) && previousProxy !== state.config.networkProxy)) request.abort();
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
    throw new AppError("LOCAL_ONLY", "请在网络设置中启用云端 API。");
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
    network.request,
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
const snapshotTasks = taskSnapshots(sessionId);
function taskList() {
  return { local: jobs.list(), cloud: cloudJobs.list() };
}
async function dispatch(op: string, payload: any, progress: (update: ChatProgress) => void, signal?: ChatStopSignal): Promise<unknown> {
  if (op === "nativeWindow.open") {
    const { config } = await loadState();
    const backgrounds = { "ps-blue": "#11141b", codex: "#121214", claude: "#1d1c1a", harness: "#111214" };
    return nativeWindows.open({ ...payload, naturalColor: payload?.naturalColor ?? config.naturalColor !== false },
      config.comfyUrl, { background: backgrounds[config.theme] });
  }
  if (op === "nativeWindow.status") return nativeWindows.status();
  if (op === "nativeWindow.syncPs") return nativeWindows.syncPs();
  if (op === "nativeWindow.focus") return nativeWindows.focus(payload?.theme);
  if (op === "nativeWindow.close") return nativeWindows.close();
  if (op === "network.test") {
    const {config} = await loadState();
    const address = proxyAddress(payload?.proxy);
    if (config.networkProxyLocked) checkPinnedProxy(config.networkProxy,address);
    return network.test(address);
  }
  if (op === "cli.install" || op === "cli.login") {
    if (!isCliEngine(payload?.engine)) throw new AppError("CLI_ENGINE", "请选择本地 CLI。");
    const {config} = await loadState();
    if (!platform.cliBridge?.setup) throw new AppError("CLI_SETUP", "一键安装需要 Windows 版 Comfdex。");
    const proxy = requireCliProxy(config.networkProxy);
    if (op === "cli.login") throw new AppError("PROXY_BROWSER", "独立代理无法控制外部浏览器，已禁止启动登录。请使用已登录的 CLI。");
    return platform.cliBridge.setup(config.cliBridge!, "install",
      payload.engine, proxy, signal);
  }
  const engine = cliServiceEngine(payload?.id);
  const cli = (op === "api.chat" || op === "agent.run" || op === "api.models") && (!!engine || payload?.id === "cli");
  if (op === "cli.detect" || cli) {
    const { config } = await loadState();
    const bridge = cliBridge(config);
    if (op === "cli.detect") {
      const probe = normalizeCliConfig({ ...config.cliBridge, commands: payload?.commands ?? config.cliBridge?.commands });
      requireCli(probe);
      return bridge.detect(probe, signal);
    }
    const proxy = requireCliProxy(config.networkProxy);
    if (op === "api.models") {
      if (!engine || !bridge.models) throw new AppError("CLI_ENGINE","请选择本地 CLI。");
      return {models:await bridge.models(config.cliBridge!, engine, proxy, signal)};
    }
    if (engine && !validCliModel(payload.modelId)) throw new AppError("CLI_MODEL", "请选择 CLI 模型。");
    if (!engine && !isCliEngine(payload.modelId)) throw new AppError("CLI_ENGINE", "请选择本地 CLI。");
  }
  if (agentActive && ["tasks.clear","job.start","job.retry","tasks.retry","cloud.start",
    "cloud.writeSelection","cloud.open","workflow.capture","atmosphere.prepare","workflow.preview","relight.prepare","relight.apply","glow.prepare"].includes(op))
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
    case "preview.release":
      return frames.delete(payload?.key);
    case "preview.chunk": {
      const {key,offset}=payload;
      const bytes=frames.get(key);
      if(!bytes||!Number.isSafeInteger(offset)||offset<0||offset>=bytes.length)
        throw new AppError("FRAME_EXPIRED","预览已过期，请重新生成。");
      const part=bytes.subarray(offset,offset+3*1024*1024);
      const done=offset+part.length===bytes.length;
      if(done&&payload.consume)frames.delete(key);
      return {data:encodeBase64(part),done};
    }
    case "atmosphere.aux":
      return stageFrame(await atmosphereAux(new ComfyClient(payload.url,sessionId),payload.name));
    case "workflow.capture":
    case "atmosphere.prepare": {
      if(cacheChanging||relightPreparing||glowPreparing||tasksActive())throw new AppError("TASK_BUSY","请等待当前任务完成。");
      glowPreparing=true;chatActive++;
      try{
        const client=new ComfyClient(payload.url,sessionId);
        let original!:Uint8Array;
        const capture=await captureInput(photoshop,sessionId,{kind:"document",range:"document",mask:"none"},client,imageCache,undefined,
          {preserve16Bit:payload.preserve16Bit===true,skipPreview:true,onEncoded:b=>original=b});
        const preview=op==="atmosphere.prepare"?await prepareAtmosphere(client,capture,payload.analysisMp):undefined;
        return {capture:{...capture,previewDataUrl:undefined},before:stageFrame(original),...preview};
      }finally{glowPreparing=false;chatActive--;}
    }
    case "workflow.preview": {
      if(cacheChanging||relightPreparing||glowPreparing||tasksActive())throw new AppError("TASK_BUSY","请等待当前任务完成。");
      chatActive++;
      const client=new ComfyClient(payload.url,sessionId);
      let promptId:string|undefined;
      const interrupt=()=>{if(promptId)void client.interrupt(promptId).catch(()=>{});};
      const check=()=>{if(signal?.aborted)throw new AppError("PREVIEW_STOPPED","已取消旧预览。");};
      try{
        const graph=imagePreviewGraph(parseWorkflow(payload.workflowText),payload.input,payload.output,true);
        const bound=bindCapturedInput(graph,payload.input,"image",payload.capture);
        const catalog=await client.getNodes();
        check();
        ({promptId}=await client.submit(bound,catalog));
        if(signal?.aborted)interrupt();
        signal?.addEventListener("abort",interrupt);
        const deadline=Date.now()+300000;
        while(Date.now()<deadline){
          check();
          const asset=(await client.getOutputs(promptId)).find(a=>a.nodeId===payload.output&&a.type==="temp");
          check();
          if(asset){
            const bytes=await client.download(asset);
            check();
            return {src:stageFrame(bytes)};
          }
          await new Promise(resolve=>setTimeout(resolve,180));
        }
        interrupt();
        throw new AppError("PREVIEW_TIMEOUT","预览超时，请检查队列。");
      }finally{signal?.removeEventListener("abort",interrupt);chatActive--;}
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
        let original:Uint8Array|undefined;
        const capture = await captureInput(
          photoshop,sessionId,{kind:"document",range:"document",mask:"none"},client,imageCache,undefined,
          { preserve16Bit:supports16Bit,skipPreview:true,onEncoded:b=>original=b },
        );
        const { preview, raw } = await prepareRelightPreviewWithRaw(
          client,
          capture.image,
          capture.bitDepth,
          catalog,stageFrame,original,
        );
        relightSession = {
          image: capture.image,
          documentId: capture.document.id,
          width: capture.document.width,
          height: capture.document.height,
          bitDepth: capture.bitDepth,
          raw,
        };
        return { capture: { ...capture, previewDataUrl: undefined }, preview };
      } finally {
        chatActive--;
        relightPreparing = false;
      }
    }
    case "relight.apply": {
      if (cacheChanging || relightPreparing || glowPreparing || tasksActive())
        throw new AppError("TASK_BUSY", "请先处理当前任务，再回贴打光图层。");
      if (!relightSession || (payload?.capture?.image && relightSession.image !== payload.capture.image))
        throw new AppError("RELIGHT_PREVIEW", "打光几何缓存已失效，请重新打开打光预览。");
      if (!Array.isArray(payload?.lights))
        throw new AppError("TASK_INPUT", "打光参数不完整。");
      relightPreparing = true;
      chatActive++;
      try {
        const preserve16Bit = (relightSession.bitDepth ?? 8) > 8;
        const fresh = await readInput(
          photoshop,
          sessionId,
          { kind: "document", range: "document", mask: "none" },
          false,
          preserve16Bit,
        );
        if (
          fresh.document.id !== relightSession.documentId ||
          fresh.document.width !== relightSession.width ||
          fresh.document.height !== relightSession.height
        ) {
          throw new AppError(
            "PS_DOCUMENT_CHANGED",
            "原文档已切换、关闭或尺寸已改变，请回到原文档后重新回贴。",
          );
        }
        const normalsImg = decodePng(relightSession.raw.normals);
        const depthImg = decodePng(relightSession.raw.depth);
        const confidenceImg = relightSession.raw.confidence
          ? decodePng(relightSession.raw.confidence)
          : undefined;
        const baseImg = {
          width: fresh.region.width,
          height: fresh.region.height,
          pixels: fresh.image,
          ...(fresh.image16 ? { pixels16: fresh.image16 } : {}),
        };
        const { shadowLayer, lightLayer } = renderRelightLayerPair(
          baseImg,
          {
            normals: normalsImg,
            depth: depthImg,
            confidence: confidenceImg,
          },
          payload.lights,
          {
            ambient: Number(payload.ambient ?? 0.45),
            normalStrength: Number(payload.normalStrength ?? 1.05),
            depthEdge: Number(payload.depthEdge ?? 0.35),
            shadowStrength: Number(payload.shadowStrength ?? 0),
            shadowSoftness: Number(payload.shadowSoftness ?? 0.65),
            eyes: Array.isArray(payload.eyes) ? payload.eyes : [],
            catchlight: payload.catchlight,
          },
        );
        const written = await writeResultLayers(
          photoshop,
          sessionId,
          fresh.document,
          fresh.region,
          [
            {
              image: shadowLayer,
              name: "阴影层（正片叠底）",
              blendMode: "multiply",
            },
            {
              image: lightLayer,
              name: "灯光层（滤色）",
              blendMode: "screen",
            },
          ],
          "Comfdex · 二次打光",
        );
        return {
          id: createUuid(),
          requestId: String(payload.requestId || createUuid()),
          toolId: "relight",
          engine: "local" as const,
          label: "二次打光",
          documentName: fresh.document.name,
          createdAt: Date.now(),
          status: "completed" as const,
          progress: 100,
          message: "已回传图层组「Comfdex · 二次打光」（共 2 层）。",
          layerId: written.groupId ?? written.layerIds[written.layerIds.length - 1],
          layerIds: written.layerIds,
          enqueued: true,
        };
      } finally {
        chatActive--;
        relightPreparing = false;
      }
    }
    case "relight.fullscreen":
    case "glow.fullscreen":
    case "studio.fullscreen":
      return modal.open(op==="studio.fullscreen"?"studio":op==="glow.fullscreen"?"glow":"relight",payload,
        id=>chatRequests.get(id)?.abort());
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
        let original:Uint8Array|undefined;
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
                { preserve16Bit: supports16Bit, skipPreview: true, onEncoded:b=>original=b },
              );
        const preview = await prepareGlowPreview(
          client,
          capture.image,
          capture.bitDepth,
          {
            analysisMp: payload?.analysisMp,
            maxEdge: payload?.maxEdge,
          },
          catalog,
        );
        preview.original=stageFrame(original ?? await client.inputImage(capture.image));
        return { capture: { ...capture, previewDataUrl: undefined }, preview };
      } finally {
        chatActive--;
        glowPreparing = false;
      }
    }
    case "tasks.list":
      return snapshotTasks(taskList(), payload?.revision);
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
    case "tasks.detach":
      if (payload?.kind !== "local") throw new AppError("TASK_INPUT", "仅支持结束本地任务跟踪。");
      return jobs.detach(payload.id);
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
        const { bytes, mime } = await cloudJobs.image(payload?.id);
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
        const original = await readState();
        const state = patchState(original, payload);
        if (original.config.networkProxyLocked) {
          checkPinnedProxy(original.config.networkProxy,state.config.networkProxy);
          state.config.networkProxyLocked = true;
        }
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
        const adapter = cli ? cliAdapter(state.config, payload.id) : await apiAdapter(payload?.id);
        const service = state.apiServices.find(s => s.id === payload.id);
        const vision = service?.models.find(m => m.id === payload.modelId)?.capabilities.includes("vision");
        return await agent.run(adapter,{
          modelId:payload.modelId,thinkingLevel:payload.thinkingLevel,vision:cli ? payload.vision !== false : !!vision,
          autoReconnect: true,
          reconnectMode: cli ? "cli" : "api",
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
        const adapter = cli ? cliAdapter((await loadState()).config, payload.id) : await apiAdapter(payload?.id);
        if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
        const messages = op === "api.chat" ? await chatMessages(payload.messages) : [];
        let sources = "";
        if (op === "api.chat" && payload.webEnabled === true && !(await loadState()).config.localOnly) {
          if (payload.stream) progress({phase:"thinking"});
          sources = await searchForChat(messages, network.request, signal);
          checkAgentStop(signal);
        }
        const withSources = <T extends {text:string}>(result:T) => sources
          ? {...result, text:result.text.slice(0, 20000 - sources.length) + sources} : result;
        if (adapter instanceof CliAdapter) {
          return withSources(await adapter.executeChat({
            kind:"chat", modelId:payload.modelId, thinkingLevel:payload.thinkingLevel, uploadConsent:payload.uploadConsent === true,
            messages,
          }, payload.stream ? progress : undefined, signal));
        }
        const started = Date.now();
        try {
          const chat = (report: typeof progress) => adapter.execute(
            {
              kind: "chat",
              modelId: payload?.modelId,
              thinkingLevel: payload?.thinkingLevel,
              messages,
              uploadConsent: payload?.uploadConsent === true,
            },
            payload?.stream === true ? report : undefined,
            signal,
          );
          const result = op === "api.models"
            ? { models: await adapter.listModels() }
            : payload.autoReconnect === true
              ? await withModelReconnect(chat, progress, signal)
              : await chat(progress);
          recordConnection(op, adapter.baseUrl, started);
          return "text" in result ? withSources(result) : result;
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
    case "comfy.workflows": {
      const client = new ComfyClient(payload?.url, sessionId);
      const files = client.listWorkflows();
      return files;
    }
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
          .then(({ config }) => checkForUpdate(network.request, undefined, {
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
      return autoUpdater.launch(lastUpdate, (await loadState()).config.networkProxy);
    case "update.status":
      return autoUpdater.status();
    case "update.open": {
      if ((await loadState()).config.networkProxy) throw new AppError("PROXY_BROWSER", "独立代理无法控制外部浏览器，请使用内置更新。");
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
    case "comfy.scanLocal":
    case "comfy.startLocal": {
      if (!platform.cliBridge?.localComfy)
        throw new AppError("LOCAL_COMFY", "扫描秋叶整合包需要 Windows 版 Comfdex。");
      const root = typeof payload?.root === "string" ? payload.root : undefined;
      if (op === "comfy.scanLocal") {
        const result = await platform.cliBridge.localComfy("comfyScan", root);
        scannedPackages = new Set(result.packages.map(pack => pack.root));
        return result;
      }
      if (!root || (!scannedPackages.has(root) && (await loadState()).config.comfyPackageRoot !== root))
        throw new AppError("LOCAL_COMFY", "请重新扫描，在列表中选择要启动的整合包。");
      return platform.cliBridge.localComfy("comfyStart", root);
    }
    case "comfy.open": {
      const url = normalizeComfyUrl(payload?.url);
      if ((await loadState()).config.networkProxy && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))
        throw new AppError("PROXY_BROWSER", "独立代理无法控制浏览器，已阻止打开非本机地址。");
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
  if(event.source!==view)return modal.message(event,handleHostMessage);
  const message=event.data;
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
  const isCli = message.op.startsWith("cli.") || message.payload?.id === "cli" || !!cliServiceEngine(message.payload?.id);
  const controller = ["api.chat","agent.run","workflow.preview"].includes(message.op) || isCli
    ? chatRequestStop(isCli, message.op === "api.chat" || message.op === "agent.run") : undefined;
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
    if (message.op.startsWith("nativeWindow.")) nativeWindowPanel = post;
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
        void network.close();
        void shell.close?.();
        closeSdpppRuntimes();
        void closeNativeWindow();
        nativeWindowPanel = undefined;
        modal.close();
        frames.clear();
        view = null;
      },
    },
  },
});

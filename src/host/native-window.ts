import { AppError, readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { decodePng, prepareResult } from "../core/image-result";
import { defaultImageInput } from "../core/image-input";
import { isNativeNodeId, isStudioPath, isWindowSize, nativeWindowOrigin, nativeWindowTheme, NATIVE_WINDOW_CHANNEL } from "../core/native-window-target";
import type { ResultWriteOptions } from "../core/natural-color";
import { analyzeWorkflowInvocation } from "../core/native-invocation";
import { parseWorkflowDocumentForInvocation } from "../core/workflow-document";
import { parseWorkflow, parseWorkflowJson } from "../core/workflows";
import { ComfyClient } from "../services/comfy-client";
import type { ApiWorkflow, NativeWindowCapture, NativeWindowOpenRequest, NativeWindowSession, NativeWindowTheme } from "../types";
import type { BasicJobs } from "./basic-jobs";
import type { ImageCache } from "./image-cache";
import { readInput, uploadCapture } from "./images";
import type { PixelCapture } from "./images";
import { stageClientRuntime } from "./sdppp-runtime";
import { writeResult } from "./write-result";

export interface NativeWindowTransport {
  send(message: object): void | Promise<void>;
  focus(): void | Promise<void>;
  close(): void | Promise<void>;
}
export type OpenNativeWindow = (
  target: { origin: string; title: string; studioPath?: string; windowSize?: NativeWindowOpenRequest["windowSize"]; theme: NativeWindowTheme },
  receive: (message: unknown) => void,
  closed: (error?: string) => void,
) => Promise<NativeWindowTransport>;

interface ActiveWindow {
  request: NativeWindowOpenRequest;
  state: NativeWindowSession;
  transport?: NativeWindowTransport;
  stopped: boolean;
  ready: Promise<void>;
  busy: boolean;
  capture?: { pixels: Pick<PixelCapture, "document" | "region">; asset: NativeWindowCapture };
  inputType?: string;
  apiWorkflow?: ApiWorkflow;
  canvas?: unknown;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Adapt only the window's private copy. A stock frontend cannot deserialize
// missing node classes, so waiting until /prompt would be too late.
async function adaptNativeImageNodes(
  client: ComfyClient, graph?: ApiWorkflow,
  canvas?: { nodes: { type: string; widgets_values?: unknown }[] },
) {
  const nodes = Object.values(graph ?? {});
  const optional = (type: string) => type === "ComfdexLoadImage16" || type === "ComfdexSaveImage16";
  if (!nodes.some((node) => optional(node.class_type)) && !canvas?.nodes.some((node) => optional(node.type))) return;
  const catalog = await client.getNodes();
  const load = !catalog.ComfdexLoadImage16 && !!catalog.LoadImage;
  const save = !catalog.ComfdexSaveImage16 && !!catalog.SaveImage;
  for (const node of nodes) {
    if (load && node.class_type === "ComfdexLoadImage16") {
      node.class_type = "LoadImage";
      node.inputs = { image: node.inputs.image };
    } else if (save && node.class_type === "ComfdexSaveImage16") {
      node.class_type = "SaveImage";
      node.inputs = { images: node.inputs.images, filename_prefix: node.inputs.filename_prefix ?? "Comfdex" };
    }
  }
  for (const node of canvas?.nodes ?? []) {
    if (load && node.type === "ComfdexLoadImage16") node.type = "LoadImage";
    else if (save && node.type === "ComfdexSaveImage16") node.type = "SaveImage";
    else continue;
    if (Array.isArray(node.widgets_values)) node.widgets_values = node.widgets_values.slice(0, 1);
  }
}

export class NativeWindows {
  private active?: ActiveWindow;
  private state: NativeWindowSession = { open: false, state: "closed" };

  constructor(
    private readonly openWindow: OpenNativeWindow,
    private readonly photoshop: any,
    private readonly sessionId: string,
    private readonly jobs: BasicJobs,
    private readonly cache: ImageCache,
    private readonly colorOptions: () => Promise<ResultWriteOptions>,
    private readonly publish: (session: NativeWindowSession) => void,
    private readonly checkAvailable: () => void,
  ) {}

  status(): NativeWindowSession { return { ...this.state }; }

  async open(request: NativeWindowOpenRequest, configuredUrl: string, defaultTheme?: NativeWindowTheme) {
    this.checkAvailable();
    const origin = nativeWindowOrigin(request?.url);
    if (new URL(origin).port !== new URL(nativeWindowOrigin(configuredUrl)).port)
      throw new AppError("NATIVE_WINDOW_ORIGIN", "原生窗口端口必须与当前配置的 ComfyUI 一致。");
    if (typeof request.title !== "string" || !request.title.trim() || request.title.length > 120 ||
        typeof request.workflowText !== "string" || !["canvas", "api"].includes(request.workflowFormat) ||
        (request.studioPath !== undefined && !isStudioPath(request.studioPath)) ||
        (request.windowSize !== undefined && !isWindowSize(request.windowSize)) ||
        [request.entryNode, request.inputNode, request.outputNode].some((id) => id !== undefined && !isNativeNodeId(id)) ||
        (request.inputField !== undefined && !isNativeNodeId(request.inputField)))
      throw new AppError("NATIVE_WINDOW_REQUEST", "原生窗口参数无效。");
    const raw = parseWorkflowJson(request.workflowText) as any;
    if (Array.isArray(raw?.nodes) !== (request.workflowFormat === "canvas"))
      throw new AppError("NATIVE_WINDOW_REQUEST", "工作流与所选格式不一致。");
    // A dedicated same-origin studio can supply its own graph at submit time.
    const standalone = request.studioPath && raw && typeof raw === "object" &&
      !Array.isArray(raw) && !Object.keys(raw).length;
    const document = standalone ? undefined : parseWorkflowDocumentForInvocation(request.workflowText);
    const match = document && analyzeWorkflowInvocation({ rawText: request.workflowText, document });
    const inputNode = request.inputNode ?? match?.invocation.inputNode;
    const theme = nativeWindowTheme(request.theme ?? defaultTheme);
    request = { ...request, inputNode, url: origin, theme,
      inputField: request.inputField ?? match?.psInputNodes.find((node) => node.id === inputNode)?.inputField,
      outputNode: request.outputNode ?? match?.invocation.outputNode,
      entryNode: request.entryNode ?? match?.invocation.entryNode,
      studioPath: request.studioPath ?? match?.invocation.studioPath,
      windowSize: request.windowSize ?? match?.invocation.windowSize,
    };
    const current = this.active;
    if (current && current.request.url === origin && current.request.workflowText === request.workflowText &&
        current.request.studioPath === request.studioPath) {
      await this.focus(theme);
      return this.status();
    }
    const apiWorkflow = request.workflowFormat === "api" ? document?.workflow ?? {} : undefined;
    const canvas = request.workflowFormat === "canvas" ? raw : undefined;
    await adaptNativeImageNodes(new ComfyClient(origin, this.sessionId), apiWorkflow, canvas);
    if (current && current === this.active) await this.close();
    // A second open may have begun while the old transport was closing.
    if (this.active) return this.focus(theme);
    const state: NativeWindowSession = { id: createUuid(), title: request.title, open: true, state: "opening" };
    const active: ActiveWindow = { request, state, stopped: false, busy: false, ready: Promise.resolve(),
      apiWorkflow, canvas,
      inputType: apiWorkflow?.[inputNode ?? ""]?.class_type ??
        (Array.isArray(raw?.nodes) ? raw.nodes.find((node: any) => String(node.id) === inputNode)?.type : undefined),
    };
    this.active = active;
    this.update(active, {});
    active.ready = this.openWindow({ ...request, origin, theme },
      (message) => void this.receive(active, message), (error) => this.closed(active, error))
      .then(async (transport) => {
        if (active.stopped) { await transport.close(); return; }
        active.transport = transport;
        this.update(active, { state: "ready" });
      }).catch((error) => {
        this.closed(active, readableError(error));
        throw error;
      });
    await active.ready;
    if (request.autoCapture === true && !active.stopped) {
      try { await this.syncPs(); }
      catch { /* Keep the window open with the capture error displayed. */ }
    }
    return this.status();
  }

  async focus(theme?: NativeWindowTheme) {
    const active = this.active;
    await active?.ready;
    if (active && !active.stopped) {
      if (theme) {
        active.request.theme = nativeWindowTheme(theme);
        await this.send(active, { type: "theme", theme: active.request.theme });
      }
      await active.transport?.focus();
    }
    return this.status();
  }

  async close() {
    const active = this.active;
    if (active) {
      this.closed(active);
      await active.transport?.close();
    }
    return this.status();
  }

  async syncPs(): Promise<NativeWindowCapture> {
    const active = this.active;
    if (!active) throw new AppError("NATIVE_WINDOW_CLOSED", "请先打开 ComfyUI 原生窗口。");
    await active.ready;
    return this.exclusive(active, () => this.capture(active));
  }

  private closed(active: ActiveWindow, error?: string) {
    if (active !== this.active) return;
    this.update(active, { open: false, state: error ? "error" : "closed", error });
    active.stopped = true;
    this.active = undefined;
  }

  private update(active: ActiveWindow, change: Partial<NativeWindowSession>) {
    if (active !== this.active) return;
    this.state = active.state = { ...active.state, ...change };
    this.publish(this.status());
    void this.send(active, { type: "status", session: this.status() }).catch(() => {});
  }

  private async send(active: ActiveWindow, message: object) {
    if (!active.stopped) await active.transport?.send({ channel: NATIVE_WINDOW_CHANNEL, ...message });
  }

  private async receive(active: ActiveWindow, value: unknown) {
    const message = value as { channel?: string; type?: string; id?: string; payload?: any } | null;
    if (message?.channel !== NATIVE_WINDOW_CHANNEL || this.active !== active) return;
    if (message.type === "window-closed") { this.closed(active); return; }
    if (!isNativeNodeId(message.id)) return;
    try {
      await active.ready;
      if (active.stopped) return;
      const payload = message.payload;
      let result: unknown;
      switch (message.type) {
        case "hello": {
          const { title, workflowFormat, studioPath, entryNode, inputNode, inputField, outputNode, theme, naturalColor } = active.request;
          result = { title, workflowFormat, studioPath, entryNode, inputNode, inputField, outputNode, theme,
            naturalColor: naturalColor !== false, workflow: active.canvas ?? active.apiWorkflow,
            capture: active.capture?.asset, session: active.state };
          break;
        }
        case "captureFromPhotoshop": result = await this.syncPs(); break;
        case "submitWorkflow": result = await this.exclusive(active, () => this.submit(active, payload)); break;
        case "writeBackImage": result = await this.exclusive(active, () => this.writeBack(active, payload)); break;
        case "setStatus":
          if (typeof payload === "string" && !active.busy) this.update(active, { message: payload.slice(0, 200) });
          break;
        case "close":
          await this.send(active, { type: "response", id: message.id, ok: true });
          await this.close();
          return;
        default: return;
      }
      await this.send(active, { type: "response", id: message.id, ok: true, result });
    } catch (error) {
      await this.send(active, { type: "response", id: message.id, ok: false, error: readableError(error) }).catch(() => {});
    }
  }

  private async exclusive<T>(active: ActiveWindow, work: () => Promise<T>) {
    this.checkAvailable();
    if (active.stopped || active.busy)
      throw new AppError("NATIVE_WINDOW_BUSY", "原生窗口正在处理上一个操作，或窗口已关闭。");
    active.busy = true;
    try { return await work(); }
    catch (error) {
      this.update(active, { state: "error", error: readableError(error) });
      throw error;
    } finally { active.busy = false; }
  }

  private async capture(active: ActiveWindow): Promise<NativeWindowCapture> {
    this.update(active, { state: "capturing", message: "正在读取 Photoshop…", error: undefined, progress: undefined });
    const client = new ComfyClient(active.request.url, this.sessionId);
    const catalog = await client.getNodes();
    const canPreserveDepth = !!(catalog.ComfdexLoadImage16 && catalog.ComfdexSaveImage16) &&
      (active.inputType === "ComfdexLoadImage16" || active.inputType === "LoadImage" ||
       active.inputType === "ComfdexSelectionRegion" || !active.request.inputNode);
    const pixels = await readInput(this.photoshop, this.sessionId, defaultImageInput(), false, canPreserveDepth);
    if (active.stopped) throw new AppError("NATIVE_WINDOW_CLOSED", "原生窗口已关闭。");
    const uploaded = await uploadCapture(pixels, client, this.cache);
    const asset = { image: uploaded.image, mask: uploaded.mask, bounds: uploaded.bounds,
      bitDepth: uploaded.bitDepth, inputNode: active.request.inputNode, inputField: active.request.inputField };
    active.capture = { pixels: { document: pixels.document, region: pixels.region }, asset };
    this.update(active, { state: "ready", photoshopConnected: true, lastSync: Date.now(), message: "Photoshop 画面已同步" });
    await this.send(active, { type: "capture", capture: asset });
    return asset;
  }

  private async submit(active: ActiveWindow, payload: any) {
    const text = JSON.stringify(payload?.workflow ?? active.apiWorkflow);
    if (!text) throw new AppError("NATIVE_WINDOW_GRAPH", "请选择要提交的 ComfyUI 工作流。");
    const graph = parseWorkflow(text);
    const detected = analyzeWorkflowInvocation({ rawText: text });
    const desiredOutput = payload?.outputNode ?? active.request.outputNode ?? detected.invocation.outputNode;
    if (desiredOutput !== undefined && (!isNativeNodeId(desiredOutput) || !graph[desiredOutput]))
      throw new AppError("NATIVE_WINDOW_OUTPUT", "找不到所选回贴输出节点，请检查当前画布。");
    let output = desiredOutput as string | undefined;
    if (output && graph[output].class_type === "ComfdexSelectionOutput") {
      let id = "comfdex_native_output";
      while (graph[id]) id += "_";
      graph[id] = { class_type: "PreviewImage", inputs: { images: [output, 0] } };
      output = id;
    }
    const input = active.request.inputNode ?? detected.invocation.inputNode;
    const capture = active.capture;
    // The frontend owns widget values. Only resolve the captured PS transport
    // when the graph still references that image or has a tensor selection input.
    let primary = input && ["LoadImage", "ComfdexLoadImage16"].includes(graph[input]?.class_type) ? input : undefined;
    const canUpgradeInput = primary && capture && graph[primary].inputs.image === capture.asset.image;
    if (capture && input && graph[input]?.class_type === "ComfdexSelectionRegion") {
      let id = "comfdex_native_input";
      while (graph[id]) id += "_";
      graph[id] = { class_type: capture.asset.bitDepth === 16 ? "ComfdexLoadImage16" : "LoadImage", inputs: { image: capture.asset.image } };
      graph[input].inputs.image = [id, 0];
      if (capture.asset.mask) {
        let mask = "comfdex_native_mask";
        while (graph[mask]) mask += "_";
        graph[mask] = { class_type: "LoadImageMask", inputs: { image: capture.asset.mask, channel: "red" } };
        graph[input].inputs.mask = [mask, 0];
      } else graph[input].inputs.mask = [id, 1];
      primary = id;
    }
    for (const node of Object.values(graph)) {
      if (node._meta) delete node._meta.comfdex_source;
      if (node.class_type === "ComfdexLoadImage16") node.inputs.file_path = "";
      if (node.class_type === "ComfdexSaveImage16") node.inputs.direct_output_path = "";
    }
    await adaptNativeImageNodes(new ComfyClient(active.request.url, this.sessionId), graph);
    const target = output ? capture?.pixels ?? await readInput(this.photoshop, this.sessionId, defaultImageInput()) : undefined;
    if (active.stopped) throw new AppError("NATIVE_WINDOW_CLOSED", "原生窗口已关闭。");
    this.update(active, { state: "rendering", progress: 0, error: undefined, message: "正在提交 ComfyUI 工作流…" });
    const job = await this.jobs.enqueueNative({
      requestId: createUuid(), url: active.request.url, workflowText: JSON.stringify(graph),
      path: active.request.title, toolId: "workflow", profileId: "", fullReference: false, values: [],
      workflowPrimaryInputNode: primary, workflowOutputNode: output, losslessWorkflow: true,
      preserve16Bit: !!canUpgradeInput && capture?.asset.bitDepth === 16,
    }, { capture: target && { document: target.document, region: target.region },
      naturalColor: typeof payload?.naturalColor === "boolean" ? payload.naturalColor : active.request.naturalColor !== false });
    this.update(active, { jobId: job.id });
    let previous = "";
    while (true) {
      const current = this.jobs.getById(job.id) ?? job;
      if (JSON.stringify(current) !== previous) {
        previous = JSON.stringify(current);
        this.update(active, { message: current.message, progress: current.progress,
          state: current.status === "writing" ? "writing" : "rendering" });
      }
      if (current.status === "completed") {
        this.update(active, { state: "completed", progress: 100, message: current.message });
        return current;
      }
      if (active.stopped) return current; // The task remains visible in BasicJobs.
      if (["failed", "cancelled", "write-pending"].includes(current.status))
        throw new AppError("NATIVE_WINDOW_JOB", current.message);
      await delay(350);
    }
  }

  private async writeBack(active: ActiveWindow, payload: any) {
    const asset = payload?.asset;
    if (typeof asset?.filename !== "string" || !/\.png$/i.test(asset.filename) ||
        typeof asset.subfolder !== "string" || !["output", "temp"].includes(asset.type))
      throw new AppError("NATIVE_WINDOW_ASSET", "回贴需要 ComfyUI 输出的 PNG 图片。");
    this.update(active, { state: "writing", error: undefined, progress: undefined, message: "正在回贴 Photoshop…" });
    const target = active.capture?.pixels ?? await readInput(this.photoshop, this.sessionId, defaultImageInput());
    const client = new ComfyClient(active.request.url, this.sessionId);
    const { width, height } = target.region;
    const image = decodePng(await client.download({ ...asset, nodeId: "native" }), { width, height });
    if (active.stopped) throw new AppError("NATIVE_WINDOW_CLOSED", "原生窗口已关闭。");
    const layerId = await writeResult(this.photoshop, this.sessionId, target.document, target.region,
      prepareResult(image, target.region, target.region), `Comfdex · ${active.request.title}`, {
        ...await this.colorOptions(),
        naturalColor: typeof payload?.naturalColor === "boolean" ? payload.naturalColor : active.request.naturalColor !== false,
      });
    this.update(active, { state: "completed", progress: 100, message: "已回贴 Photoshop" });
    return { layerId };
  }
}

export function uxpNativeWindow(storage: any, shell: any): OpenNativeWindow {
  return async ({ origin, title, studioPath, windowSize, theme }, receive, closed) => {
    const token = createUuid();
    const plugin = await storage.localFileSystem.getPluginFolder();
    if (!/^[a-z]:\\/i.test(plugin.nativePath)) throw new AppError("NATIVE_WINDOW_PLATFORM", "原生窗口需要 Windows 上的 WebView2。");
    const { directory, messages, executable } = await stageClientRuntime(storage, plugin, token, true);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sequence = 0;
    let writes = Promise.resolve();
    let lastLease = 0;
    const lease = await directory.createFile("lease");
    const close = async () => {
      stopped = true;
      clearTimeout(timer);
      await directory.createFile("stop", { overwrite: true }).then((file: any) => file.write("stop"));
    };
    const renew = async () => {
      if (Date.now() - lastLease < 4000) return;
      lastLease = Date.now();
      await lease.write(String(lastLease));
    };
    const send = (message: object) => {
      const operation = writes.then(async () => {
        if (stopped) return;
        const name = `in-${String(++sequence).padStart(12, "0")}`;
        await (await messages.createFile(`${name}.json`)).write(JSON.stringify(message));
        await (await messages.createFile(`${name}.ready`)).write("ready");
      });
      writes = operation.catch(() => {});
      return operation;
    };
    const status = async () => {
      const file = (await directory.getEntries()).find((entry: any) => entry.name === "status.json");
      if (file) {
        const content = await file.read();
        if (content) return JSON.parse(content);
      }
    };
    const poll = async () => {
      try {
        await renew();
        const files = (await messages.getEntries()).filter((entry: any) => /^out-\d{12}\.json$/.test(entry.name))
          .sort((a: any, b: any) => a.name.localeCompare(b.name));
        for (const file of files) {
          const data = JSON.parse(await file.read());
          await file.delete();
          if (data?.type === "window-closed") { stopped = true; closed(); return; }
          if (!stopped) receive(data);
        }
        const state = await status();
        if (state?.phase === "closed" || state?.phase === "failed") {
          stopped = true;
          closed(state.detail || undefined);
        }
      } catch (error) {
        if (!stopped) { await close().catch(() => {}); closed(readableError(error)); }
      } finally {
        if (!stopped) timer = setTimeout(() => void poll(), 100);
      }
    };
    try {
      await (await directory.createFile("request.json")).write(JSON.stringify({ mode: "window", origin, token,
        title, studioPath, ...windowSize, themeBg: theme.background, dark: theme.dark }));
      await renew();
      const failure = shell.launchJob ? await shell.launchJob(directory, "打开本机 ComfyUI 原生窗口") : await shell.openPath(executable.nativePath, "打开 Comfdex 的本机 ComfyUI 原生窗口。");
      if (failure) throw new AppError("NATIVE_WINDOW_LAUNCH", "无法启动 Comfdex WebView2 原生窗口。");
      const deadline = Date.now() + 35000;
      while (Date.now() < deadline) {
        const state = await status();
        if (state?.phase === "ready") {
          timer = setTimeout(() => void poll(), 100);
          return { send, focus: () => send({ channel: NATIVE_WINDOW_CHANNEL, type: "focus" }), close };
        }
        if (state?.phase === "failed" || state?.phase === "closed") throw new Error(state.detail || "原生窗口已关闭。");
        await renew();
        await delay(125);
      }
      throw new AppError("NATIVE_WINDOW_TIMEOUT", "等待 ComfyUI 原生窗口启动超时。");
    } catch (error) {
      await close().catch(() => {});
      throw error;
    }
  };
}

import { NATIVE_WINDOW_CHANNEL, nativeWindowTheme } from "../core/native-window-target";
import type {
  ApiWorkflow, BasicJob, ComfdexNativeHost, NativeWindowCapture, NativeWindowSession, NativeWindowTheme,
} from "../types";

interface Bridge {
  send(message: unknown): void;
  onMessage(listener: (message: any) => void): void;
}
interface Widget {
  name: string;
  type?: string;
  value: unknown;
  options?: { values?: unknown };
  callback?: (value?: any) => void;
}
interface GraphNode {
  id?: string | number;
  type?: string;
  comfyClass?: string;
  widgets?: Widget[];
  _comfdexGlowEditor?: { open?: () => void };
  comfdexOpenEditor?: () => void;
  setDirtyCanvas?(foreground: boolean, background: boolean): void;
}
interface ComfyApp {
  graph?: {
    getNodeById(id: string | number): GraphNode | undefined;
    _nodes?: GraphNode[];
  };
  canvas?: { centerOnNode?(node: GraphNode): void; selectNode?(node: GraphNode): void; setDirty?(a: boolean, b: boolean): void };
  loadGraphData(workflow: unknown): Promise<void>;
  loadApiJson?(workflow: ApiWorkflow): Promise<void>;
  graphToPrompt(): Promise<{ output: ApiWorkflow; workflow?: unknown }>;
}
interface Init {
  title: string;
  workflowFormat: "canvas" | "api";
  workflow: unknown;
  studioPath?: string;
  entryNode?: string;
  inputNode?: string;
  inputField?: string;
  outputNode?: string;
  theme: NativeWindowTheme;
  naturalColor: boolean;
  capture?: NativeWindowCapture;
  session: NativeWindowSession;
}

declare global {
  interface Window {
    ComfdexHost?: ComfdexNativeHost;
    app?: ComfyApp;
    comfdexNativeBridge?: Bridge;
    chrome?: { webview?: { postMessage(message: unknown): void; addEventListener(name: "message", listener: (event: MessageEvent) => void): void } };
  }
}

function boot(bridge: Bridge, signalReady: () => void) {
  if (window.ComfdexHost) return;
  let serial = 0;
  let config: Init | undefined;
  let app: ComfyApp | undefined;
  let canvasLoaded = false;
  let capture: NativeWindowCapture | undefined;
  let theme = nativeWindowTheme();
  let naturalColor = true;
  let session: NativeWindowSession = { open: true, state: "opening" };
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const themeListeners = new Set<(theme: NativeWindowTheme) => void>();
  const pending = new Map<string, (message: any) => void>();
  const request = <T>(type: string, payload?: unknown, timeout = 120_000) => new Promise<T>((resolve, reject) => {
    const id = `native-${++serial}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Comfdex 宿主响应超时。"));
    }, timeout);
    pending.set(id, (response) => {
      clearTimeout(timer);
      pending.delete(id);
      if (response.ok) resolve(response.result);
      else reject(new Error(response.error || "Comfdex 操作失败。"));
    });
    try { bridge.send({ channel: NATIVE_WINDOW_CHANNEL, type, id, payload }); }
    catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
  });

  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>
    :host{all:initial;color-scheme:dark;--ease:cubic-bezier(0.16,1,0.3,1);--spring:cubic-bezier(0.32,1.32,0.56,1);--bg:#11141b;--fg:#eef2f8;--accent:#629cfa;position:fixed;inset:0;pointer-events:none;z-index:2147483647;color:var(--fg);font:500 12.5px/1.4 'Inter','Segoe UI','Microsoft YaHei UI',system-ui,sans-serif;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box} [hidden]{display:none!important}
    #drag-strip{position:fixed;top:0;left:0;right:148px;height:14px;-webkit-app-region:drag;pointer-events:auto}
    header{position:absolute;top:10px;left:50%;transform:translateX(-50%);max-width:calc(100% - 280px);display:flex;align-items:center;gap:6px;padding:5px 7px;border-radius:14px;border:1px solid color-mix(in srgb,var(--fg) 16%,transparent);border-top-color:color-mix(in srgb,var(--fg) 24%,transparent);background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(16px) saturate(140%);box-shadow:0 12px 32px rgba(0,0,0,.44),0 1px 0 inset rgba(255,255,255,.06);pointer-events:auto;-webkit-app-region:drag;animation:bar-in .32s var(--ease) both;transition:background .25s var(--ease),padding .22s var(--ease),box-shadow .22s var(--ease)}
    header:hover{box-shadow:0 14px 36px rgba(0,0,0,.52),0 1px 0 inset rgba(255,255,255,.09)}
    .brand{display:inline-flex;align-items:center;gap:6px;padding:0 6px 0 4px}
    .brand-dot{width:8px;height:8px;border-radius:3px;background:linear-gradient(135deg,var(--accent),color-mix(in srgb,var(--accent) 55%,#fff));box-shadow:0 0 10px color-mix(in srgb,var(--accent) 55%,transparent)}
    b{max-width:min(18vw,200px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;letter-spacing:-.01em}
    .sep{width:1px;height:16px;background:color-mix(in srgb,var(--fg) 14%,transparent);margin:0 1px;flex:none}
    span,button{white-space:nowrap}
    button{-webkit-app-region:no-drag;display:inline-flex;align-items:center;gap:5px;font:inherit;color:inherit;height:28px;padding:0 9px;border:1px solid color-mix(in srgb,var(--fg) 10%,transparent);border-radius:8px;background:color-mix(in srgb,var(--fg) 7%,transparent);cursor:pointer;transition:background .16s var(--ease),border-color .16s var(--ease),box-shadow .16s var(--ease),transform .16s var(--spring),opacity .16s ease}
    button svg{width:13px;height:13px;flex:none;opacity:.9}
    button:hover:not(:disabled){background:color-mix(in srgb,var(--fg) 15%,transparent);border-color:color-mix(in srgb,var(--fg) 22%,transparent)}
    button:active:not(:disabled){transform:scale(.96);transition-duration:80ms}
    button:disabled{opacity:.42;cursor:default}
    button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
    button[aria-pressed=true]{border-color:color-mix(in srgb,var(--accent) 70%,transparent);background:color-mix(in srgb,var(--accent) 18%,transparent);color:color-mix(in srgb,var(--accent) 45%,var(--fg))}
    #apply{color:#0b1322;background:var(--accent);border-color:color-mix(in srgb,var(--accent) 80%,#fff);font-weight:650;padding:0 12px;box-shadow:0 4px 14px color-mix(in srgb,var(--accent) 32%,transparent)}
    #apply:hover:not(:disabled){filter:brightness(1.07);box-shadow:0 6px 18px color-mix(in srgb,var(--accent) 44%,transparent)}
    #toggle{width:28px;padding:0;justify-content:center}
    #toggle svg{transition:transform .24s var(--ease)}
    header[data-collapsed=true]{padding:4px}
    header[data-collapsed=true] #toggle svg{transform:rotate(180deg)}
    #ps{display:inline-flex;align-items:center;gap:6px;padding:0 8px;height:24px;border-radius:999px;background:color-mix(in srgb,var(--fg) 6%,transparent);font-size:11px;color:color-mix(in srgb,var(--fg) 76%,transparent)}
    #ps:before{content:'';height:6px;width:6px;border-radius:50%;background:#8b98ae;transition:background .2s ease}
    #ps[data-online=true]{color:#a7f3d0;background:rgba(85,220,173,.12)}
    #ps[data-online=true]:before{background:#55dcad;animation:pulse 2.2s infinite}
    #feedback{position:absolute;top:calc(100% + 8px);left:50%;transform:translateX(-50%);min-width:220px;max-width:min(420px,84vw);display:grid;gap:6px;border-radius:11px;padding:8px 12px;border:1px solid color-mix(in srgb,var(--fg) 16%,transparent);background:color-mix(in srgb,var(--bg) 94%,transparent);backdrop-filter:blur(14px);box-shadow:0 10px 26px rgba(0,0,0,.4);overflow-wrap:anywhere;white-space:normal;font-size:12px;animation:fade-drop .2s var(--ease) both}
    .bar-track{position:relative;height:4px;border-radius:999px;background:color-mix(in srgb,var(--fg) 12%,transparent);overflow:hidden}
    .bar-fill{height:100%;width:0%;border-radius:999px;background:var(--accent);position:relative;transition:width .24s var(--ease)}
    .bar-fill::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent);animation:sheen 1.4s linear infinite}
    header[data-collapsed=true] :is(.brand,.sep,#ps,button:not(#toggle),#feedback){display:none}
    #veil{position:absolute;inset:0;display:grid;place-items:center;background:radial-gradient(circle at 50% 42%,color-mix(in srgb,var(--accent) 12%,var(--bg)),var(--bg) 68%);opacity:0;visibility:hidden;transform:scale(.985);transition:opacity .32s var(--ease),transform .32s var(--ease),visibility .32s}
    #veil[data-loading=true]{opacity:.98;visibility:visible;transform:scale(1);pointer-events:auto}
    .veil-card{display:flex;align-items:center;gap:12px;padding:12px 18px;border-radius:14px;border:1px solid color-mix(in srgb,var(--fg) 14%,transparent);background:color-mix(in srgb,var(--bg) 90%,transparent);box-shadow:0 14px 40px rgba(0,0,0,.45)}
    .veil-ring{width:18px;height:18px;border:2px solid color-mix(in srgb,var(--fg) 20%,transparent);border-top-color:var(--accent);border-radius:50%;animation:spin .72s linear infinite}
    #toast{position:absolute;bottom:24px;left:50%;max-width:84vw;display:inline-flex;align-items:center;gap:8px;padding:9px 15px;border-radius:11px;background:color-mix(in srgb,var(--bg) 94%,transparent);backdrop-filter:blur(14px);border:1px solid color-mix(in srgb,var(--fg) 18%,transparent);box-shadow:0 12px 30px rgba(0,0,0,.48);white-space:normal;transform:translate(-50%,10px) scale(.97);opacity:0;transition:opacity .24s var(--ease),transform .24s var(--ease);overflow-wrap:anywhere}
    #toast::before{content:'';width:7px;height:7px;border-radius:50%;background:var(--accent);flex:none}
    #toast[data-tone=success]::before{background:#55dcad}
    #toast[data-tone=error]::before{background:#f0827a}
    #toast[data-visible=true]{opacity:1;transform:translate(-50%,0) scale(1)}
    @keyframes bar-in{from{opacity:0;transform:translate(-50%,-10px) scale(.97)}to{opacity:1;transform:translate(-50%,0) scale(1)}}
    @keyframes fade-drop{from{opacity:0;transform:translate(-50%,-4px)}to{opacity:1;transform:translate(-50%,0)}}
    @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(85,220,173,.6)}70%{box-shadow:0 0 0 6px rgba(85,220,173,0)}100%{box-shadow:0 0 0 6px rgba(85,220,173,0)}}
    @keyframes spin{to{transform:rotate(360deg)}}
    @keyframes sheen{0%{transform:translateX(-100%)}100%{transform:translateX(200%)}}
    @media (max-width:860px){header{max-width:calc(100% - 28px);top:38px;flex-wrap:wrap;justify-content:center} b{max-width:34vw}}
    @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
    </style><div id="drag-strip" aria-hidden="true"></div>
    <div id="veil" data-loading="true" role="status"><div class="veil-card"><span class="veil-ring" aria-hidden="true"></span><span>正在连接 ComfyUI 原生工作台…</span></div></div>
    <header aria-label="Comfdex Studio"><span class="brand"><span class="brand-dot" aria-hidden="true"></span><b id="name">Comfdex Studio</b></span><span id="ps">PS 未同步</span><span class="sep" aria-hidden="true"></span>
    <button id="capture" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/></svg>取 PS 画面</button>
    <button id="locate" type="button" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg><span id="locate-label">定位交互节点</span></button>
    <button id="color" type="button" aria-pressed="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 9 9c0-.8-.6-1.5-1.5-1.5H17a2 2 0 0 1-2-2V6a3 3 0 0 0-3-3Z"/><circle cx="8.5" cy="10.5" r="1"/><circle cx="11.5" cy="7.5" r="1"/><circle cx="7.5" cy="14.5" r="1"/></svg>自然校色</button>
    <button id="apply" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14m-6-6 6 6-6 6"/></svg><span id="apply-label">应用并回贴 PS</span></button>
    <button id="toggle" type="button" aria-expanded="true" aria-label="收起 Comfdex Studio"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg></button>
    <div id="feedback" hidden role="status"><div id="status"></div><div id="progress-track" class="bar-track" hidden><div id="progress-fill" class="bar-fill"></div></div></div></header>
    <div id="toast" role="status" aria-live="polite"></div>`;
  const get = <T extends HTMLElement = HTMLElement>(id: string) => shadow.getElementById(id)! as T;
  const veil = get("veil");
  const title = get("name");
  const ps = get("ps");
  const captureButton = get<HTMLButtonElement>("capture");
  const locate = get<HTMLButtonElement>("locate");
  const locateLabel = get("locate-label");
  const color = get<HTMLButtonElement>("color");
  const apply = get<HTMLButtonElement>("apply");
  const applyLabel = get("apply-label");
  const toggle = get<HTMLButtonElement>("toggle");
  const status = get("status");
  const feedback = get("feedback");
  const progressTrack = get("progress-track");
  const progressFill = get("progress-fill");
  const toast = get("toast");
  const header = shadow.querySelector("header")!;
  (document.body ?? document.documentElement).append(host);

  function paintTheme(value: NativeWindowTheme) {
    theme = nativeWindowTheme(value);
    host.style.colorScheme = theme.dark ? "dark" : "light";
    host.style.setProperty("--bg", theme.background);
    host.style.setProperty("--fg", theme.foreground!);
    host.style.setProperty("--accent", theme.accent!);
    for (const listener of themeListeners) {
      try { listener({ ...theme }); }
      catch (error) { console.error(error); }
    }
  }

  function notify(text: string, tone: "info" | "success" | "error" = "info") {
    clearTimeout(toastTimer);
    toast.textContent = text;
    toast.dataset.tone = tone;
    toast.dataset.visible = "true";
    toastTimer = setTimeout(() => { toast.dataset.visible = "false"; }, 4300);
  }

  function update(next: NativeWindowSession) {
    const finished = next.state !== session.state && ["completed", "error"].includes(next.state);
    session = next;
    ps.dataset.online = String(next.photoshopConnected === true);
    ps.textContent = next.photoshopConnected ? "PS 已连接" : "PS 未连接";
    status.textContent = next.error ?? next.message ?? "";
    feedback.hidden = !status.textContent;
    progressTrack.hidden = next.progress === undefined;
    if (next.progress !== undefined) {
      progressFill.style.width = `${Math.max(4, Math.min(100, Number(next.progress) || 0))}%`;
    }
    const busy = ["opening", "capturing", "rendering", "writing"].includes(next.state);
    captureButton.disabled = busy || !config;
    apply.disabled = busy || !config || (!canvasLoaded && config.workflowFormat === "canvas");
    if (finished && status.textContent) notify(status.textContent, next.state === "error" ? "error" : "success");
  }

  function findNode(id?: string) {
    if (!id) return;
    const direct = app?.graph?.getNodeById(id) ?? (/^\d+$/.test(id) ? app?.graph?.getNodeById(Number(id)) : undefined);
    if (direct) return direct;
    return app?.graph?._nodes?.find((node) => node.type === id || node.comfyClass === id);
  }

  function hasInteractiveEditor(node?: GraphNode) {
    if (!node) return false;
    if (typeof node.comfdexOpenEditor === "function" || typeof node._comfdexGlowEditor?.open === "function") return true;
    return !!node.widgets?.some((widget) =>
      widget.type === "button" && /(?:open|edit|studio|打开|编辑|工作台|大窗)/i.test(widget.name || ""));
  }

  function openNodeEditor(node?: GraphNode) {
    if (!node) return false;
    app?.canvas?.centerOnNode?.(node);
    app?.canvas?.selectNode?.(node);
    if (typeof node.comfdexOpenEditor === "function") { node.comfdexOpenEditor(); return true; }
    if (typeof node._comfdexGlowEditor?.open === "function") { node._comfdexGlowEditor.open(); return true; }
    const trigger = node.widgets?.find((widget) =>
      widget.type === "button" && /(?:open|edit|studio|打开|编辑|工作台|大窗)/i.test(widget.name || ""));
    if (trigger?.callback) { trigger.callback(); return true; }
    return false;
  }

  function applyCapture(next: NativeWindowCapture) {
    capture = next;
    const node = findNode(next.inputNode);
    const widget = node?.widgets?.find(({ name }) => name === (next.inputField ?? "image"));
    if (!widget) return;
    const values = widget.options?.values;
    if (Array.isArray(values) && !values.includes(next.image)) widget.options!.values = [...values, next.image];
    widget.value = next.image;
    const filePath = node?.widgets?.find(({ name }) => name === "file_path");
    if (filePath) filePath.value = "";
    try { widget.callback?.(next.image); }
    finally { node?.setDirtyCanvas?.(true, true); app?.canvas?.setDirty?.(true, true); }
  }

  function bindApiCapture(workflow: ApiWorkflow) {
    const node = capture?.inputNode && workflow[capture.inputNode];
    if (!capture || !node || !(capture.inputField ?? "image") ||
        node.class_type === "ComfdexSelectionRegion") return workflow;
    const field = capture.inputField ?? "image";
    if (!(field in node.inputs) || Array.isArray(node.inputs[field])) return workflow;
    return { ...workflow, [capture.inputNode!]: { ...node, inputs: { ...node.inputs, [field]: capture.image } } };
  }

  const api: ComfdexNativeHost = {
    captureFromPhotoshop: () => request("captureFromPhotoshop"),
    async submitWorkflow(workflow, options) {
      let graph = workflow;
      let canvas: unknown;
      if (!graph && canvasLoaded && app) {
        const prompt = await app.graphToPrompt();
        graph = prompt.output;
        canvas = prompt.workflow;
      } else if (!graph && config?.workflowFormat === "api") {
        graph = bindApiCapture(config.workflow as ApiWorkflow);
      }
      if (!graph) throw new Error("请等待 ComfyUI 画布加载，或提供 API 工作流。");
      return request<BasicJob>("submitWorkflow", { workflow: graph, canvas,
        outputNode: options?.outputNode ?? config?.outputNode, naturalColor: options?.naturalColor ?? naturalColor }, 46 * 60_000);
    },
    writeBackImage: (asset, options) => request("writeBackImage", { asset, naturalColor: options?.naturalColor ?? naturalColor }),
    getTheme: () => ({ ...theme }),
    onThemeChange(listener) { themeListeners.add(listener); return () => { themeListeners.delete(listener); }; },
    setStatus(message) { void request("setStatus", message).catch(() => {}); },
    close: () => request("close", undefined, 5000),
  };
  Object.defineProperty(window, "ComfdexHost", { value: Object.freeze(api) });
  bridge.onMessage((data) => {
    if (data?.channel !== NATIVE_WINDOW_CHANNEL) return;
    if (data.type === "response") pending.get(data.id)?.(data);
    if (data.type === "status") update(data.session);
    if (data.type === "theme") paintTheme(data.theme);
    if (data.type === "capture") {
      try { applyCapture(data.capture); }
      catch (error) { notify(error instanceof Error ? error.message : String(error)); }
      window.dispatchEvent(new CustomEvent("comfdex:ps-capture", { detail: data.capture }));
    }
  });
  signalReady();

  const showError = (error: unknown) => notify(error instanceof Error ? error.message : String(error), "error");
  captureButton.onclick = () => { void api.captureFromPhotoshop().catch(showError); };
  locate.onclick = () => {
    openNodeEditor(findNode(config?.entryNode));
  };
  color.onclick = () => { naturalColor = !naturalColor; color.setAttribute("aria-pressed", String(naturalColor)); };
  apply.onclick = () => { void api.submitWorkflow().catch(showError); };
  toggle.onclick = () => {
    const collapsed = header.dataset.collapsed !== "true";
    header.dataset.collapsed = String(collapsed);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.setAttribute("aria-label", `${collapsed ? "展开" : "收起"} Comfdex Studio`);
  };

  async function loadEditor() {
    if (!config || config.studioPath) return;
    // Use the existing ComfyUI app singleton on both classic and Vue frontends.
    // Keeping this import dynamic lets dedicated studio pages run independently.
    let moduleApp: ComfyApp | undefined;
    const script = "/scripts/app.js";
    void import(script).then((module) => { moduleApp = module.app; }).catch(() => {});
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      app = window.app ?? moduleApp;
      if (app?.graph && app.canvas) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!app?.graph) {
      if (config.workflowFormat === "canvas") throw new Error("ComfyUI 画布未就绪。");
      return;
    }
    if (config.workflowFormat === "canvas") {
      await app.loadGraphData(config.workflow);
      canvasLoaded = true;
    } else if (app.loadApiJson) {
      await app.loadApiJson(config.workflow as ApiWorkflow);
      canvasLoaded = true;
    }
    const entry = findNode(config.entryNode);
    locate.hidden = !entry;
    if (entry) {
      locateLabel.textContent = hasInteractiveEditor(entry) ? "打开交互界面" : "定位交互节点";
      app.canvas?.centerOnNode?.(entry);
      app.canvas?.selectNode?.(entry);
    }
    if (capture) applyCapture(capture);
  }

  update(session);
  void request<Init>("hello", undefined, 35_000).then(async (init) => {
    config = init;
    // Standalone canvas editors submit their own API graph, including strokes.
    // A generic canvas submit cannot read that private state.
    if (init.studioPath && init.workflowFormat === "canvas") {
      apply.hidden = true;
    }
    title.textContent = init.title;
    title.title = init.title;
    naturalColor = init.naturalColor;
    color.setAttribute("aria-pressed", String(naturalColor));
    if (!init.outputNode) applyLabel.textContent = "运行工作流";
    paintTheme(init.theme);
    const initialCapture = !capture && init.capture;
    capture ??= init.capture;
    update(init.session);
    window.dispatchEvent(new Event("comfdex:host-ready"));
    if (init.studioPath && initialCapture)
      window.dispatchEvent(new CustomEvent("comfdex:ps-capture", { detail: initialCapture }));
    await loadEditor();
  }).catch(showError).finally(() => {
    veil.dataset.loading = "false";
    update(session);
  });
}

if (window === window.top) {
  const webview = window.chrome?.webview;
  if (window.comfdexNativeBridge) boot(window.comfdexNativeBridge, () => {});
  else if (webview) boot({ send: (message) => webview.postMessage(message),
    onMessage: (listener) => webview.addEventListener("message", (event) => listener(event.data)) },
  () => webview.postMessage("comfdex-runtime-ready"));
}

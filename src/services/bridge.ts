import type {
  ExportedImage,
  GeneratedAsset,
  HostInfo,
  ImageInputRef,
  NativeWindowCapture,
  NativeWindowOpenRequest,
  NativeWindowSession,
  NativeWindowStatusEvent,
  NativeWindowTheme,
  PhotoshopBridge,
  StoredState,
} from "../types";
import { AppError } from "../core/errors";
import { defaultState, patchState, restoreState } from "../core/config";
import type { StatePatch } from "../core/config";
import type { ChatProgress } from "../core/prompt-chat";
declare global {
  interface Window {
    uxpHost?: { postMessage(message: unknown): void };
    comfdexDesktop?: true;
    comfdexDesktopWindow?: {
      setFullscreen(enabled:boolean):Promise<void>;
      alwaysOnTop(enabled?: boolean): Promise<boolean>;
      syncTitleBar?(palette: {
        color: string;
        symbolColor: string;
        background: string;
      }): Promise<boolean>;
    };
  }
}
export type HostOperation =
  | "hello"
  | "state.load"
  | "state.save"
  | "state.patch"
  | "update.check"
  | "update.open"
  | "update.install"
  | "update.status"
  | "comfy.ping"
  | "comfy.nodes"
  | "nativeWindow.open"
  | "nativeWindow.status"
  | "nativeWindow.syncPs"
  | "nativeWindow.focus"
  | "nativeWindow.close"
  | "comfy.workflows"
  | "comfy.workflow.read"
  | "comfy.runtime.open"
  | "comfy.runtime.call"
  | "comfy.runtime.authorize"
  | "bridge.ping"
  | "comfy.open"
  | "comfy.scanLocal"
  | "comfy.startLocal"
  | "ps.inspect"
  | "sdppp.inspect"
  | "sdppp.call"
  | "ps.capture"
  | "reference.capture"
  | "reference.pick"
  | "comfy.image.preview"
  | "workflow.preview"
  | "workflow.capture"
  | "atmosphere.prepare"
  | "atmosphere.aux"
  | "studio.fullscreen"
  | "studio.fullscreen.init"
  | "studio.fullscreen.sync"
  | "studio.fullscreen.finish"
  | "preview.chunk"
  | "preview.release"
  | "relight.prepare"
  | "relight.apply"
  | "relight.fullscreen"
  | "relight.fullscreen.init"
  | "relight.fullscreen.sync"
  | "relight.fullscreen.finish"
  | "glow.prepare"
  | "glow.fullscreen"
  | "glow.fullscreen.init"
  | "glow.fullscreen.sync"
  | "glow.fullscreen.finish"
  | "tasks.list"
  | "tasks.cancel"
  | "tasks.detach"
  | "tasks.retry"
  | "tasks.clear"
  | "job.start"
  | "job.get"
  | "job.retry"
  | "job.interrupt"
  | "api.key.status"
  | "api.key.set"
  | "api.key.remove"
  | "api.models"
  | "api.chat"
  | "cli.detect"
  | "cli.install"
  | "cli.login"
  | "network.test"
  | "agent.run"
  | "agent.rollback"
  | "workspace.cache.status"
  | "workspace.cache.clear"
  | "api.configure"
  | "api.import"
  | "api.minimax.switch"
  | "chat.load"
  | "chat.save"
  | "chat.capture"
  | "chat.importImage"
  | "chat.image"
  | "skill.pick"
  | "workflow.pick"
  | "cache.status"
  | "cache.choose"
  | "cache.reset"
  | "cache.clear"
  | "cloud.start"
  | "cloud.preview"
  | "cloud.open"
  | "cloud.save"
  | "cloud.writeSelection"
  | "cloud.restore"
  | "cloud.end";
const channel = "comfdex:v1";
let counter = 0;
const pending = new Map<
  string,
  {
    resolve: (value: any) => void;
    reject: (error: Error) => void;
    dispose: () => void;
    onProgress?: (progress: ChatProgress) => void;
  }
>();
window.addEventListener("message", (event) => {
  if (window.comfdexDesktop && event.source) return;
  const data = event.data;
  if (
    !data ||
    data.channel !== channel ||
    !["response", "progress"].includes(data.direction) ||
    typeof data.id !== "string"
  )
    return;
  const call = pending.get(data.id);
  if (!call) return;
  if (data.direction === "progress") {
    const progress = data.progress;
    if (progress?.phase === "reconnect" && Number.isInteger(progress.attempt) &&
        progress.attempt >= 1 && progress.attempt <= 5 && progress.max === 5)
      call.onProgress?.({phase:"reconnect", attempt:progress.attempt, max:5});
    else if (progress?.phase === "thinking")
      call.onProgress?.({ phase: "thinking" });
    else if (
      progress?.phase === "answer" &&
      typeof progress.delta === "string" &&
      progress.delta.length <= 20000
    )
      call.onProgress?.({ phase: "answer", delta: progress.delta });
    else if (isPhotoshopHost() && progress?.phase === "baseline") {
      const b = progress.baseline;
      if (Number.isSafeInteger(b?.documentId) && b.documentId > 0 &&
          typeof b.documentName === "string" && b.documentName.trim() && b.documentName.length <= 1024 &&
          typeof b.snapshotName === "string" && b.snapshotName.trim() && b.snapshotName.length <= 255 &&
          Number.isSafeInteger(b.createdAt) && b.createdAt >= 0) {
        const {documentId, documentName, snapshotName, createdAt} = b;
        call.onProgress?.({phase:"baseline", baseline:{documentId, documentName, snapshotName, createdAt}});
      }
    } else if (isPhotoshopHost() && progress?.phase === "tool") {
      const {name, label, status, summary} = progress;
      if (typeof name === "string" && typeof label === "string" &&
          ["running","done","error"].includes(status) &&
          (summary === undefined || typeof summary === "string"))
        call.onProgress?.({phase:"tool", name, label, status, summary});
    }
    return;
  }
  call.dispose();
  if (data.ok) call.resolve(data.result);
  else
    call.reject(
      new AppError(
        typeof data.error?.code === "string" ? data.error.code : "HOST_ERROR",
        typeof data.error?.message === "string"
          ? data.error.message
          : "宿主操作未完成。",
      ),
    );
});
export function isPhotoshopHost(): boolean {
  return !!window.uxpHost;
}
export async function requestHost<T>(
  op: HostOperation,
  payload?: unknown,
  timeoutMs = ["job.start", "nativeWindow.open", "nativeWindow.syncPs"].includes(op) ? 120000 : 5000,
  onProgress?: (progress: ChatProgress) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
  if (!window.uxpHost)
    throw new AppError(
      "PREVIEW_ONLY",
      "当前是浏览器界面预览；连接检测和 Photoshop 操作需在插件中使用。",
    );
  const id = `cd-${Date.now()}-${++counter}`;
  return new Promise((resolve, reject) => {
    const dispose = () => {
      clearTimeout(timer);
      pending.delete(id);
      signal?.removeEventListener("abort", stop);
    };
    const cancelHost = () => {
      if (!["api.chat", "api.models", "agent.run", "cli.install", "cli.detect", "workflow.preview"].includes(op)) return;
      try {
        window.uxpHost?.postMessage({ channel, direction: "cancel", id });
      } catch {
        /* The panel can still end its wait if the bridge closes. */
      }
    };
    const stop = () => {
      dispose();
      cancelHost();
      reject(new AppError("CHAT_STOPPED", "已停止回复。"));
    };
    const expire = () => {
      dispose();
      cancelHost();
      reject(
        new AppError(
          "HOST_TIMEOUT",
          op === "api.chat" || op === "agent.run"
            ? "Photoshop 消息桥没有返回本次对话的结果，请重载 Comfdex 后重试。"
            : "Photoshop 消息桥未响应，请重载 Comfdex 插件；这不是 ComfyUI 服务超时。",
          true,
        ),
      );
    };
    let timer = setTimeout(expire, timeoutMs);
    pending.set(id, { resolve, reject, dispose, onProgress(event) {
      if (event.phase === "reconnect" && (op === "api.chat" || op === "agent.run")) {
        clearTimeout(timer);
        timer = setTimeout(expire, timeoutMs);
      }
      onProgress?.(event);
    } });
    signal?.addEventListener("abort", stop, { once: true });
    try {
      window.uxpHost!.postMessage({
        channel,
        direction: "request",
        id,
        op,
        payload,
      });
    } catch {
      dispose();
      reject(
        new AppError(
          "HOST_BRIDGE",
          "无法发送到 Photoshop，请重新加载插件。",
          true,
        ),
      );
    }
  });
}
export const nativeWindow = {
  open: (request: NativeWindowOpenRequest) => requestHost<NativeWindowSession>("nativeWindow.open", request),
  status: () => requestHost<NativeWindowSession>("nativeWindow.status"),
  syncPs: () => requestHost<NativeWindowCapture>("nativeWindow.syncPs"),
  focus: (theme?: NativeWindowTheme) => requestHost<NativeWindowSession>("nativeWindow.focus", { theme }),
  close: () => requestHost<NativeWindowSession>("nativeWindow.close"),
  onStatus(listener: (session: NativeWindowSession) => void) {
    const receive = (event: MessageEvent<NativeWindowStatusEvent>) => {
      if (window.comfdexDesktop && event.source) return;
      if (event.data?.channel === "comfdex:native-window:status" && event.data.session)
        listener(event.data.session);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  },
};

export const stateStore = {
  async load(): Promise<StoredState> {
    if (isPhotoshopHost()) return restoreState(await requestHost("state.load"));
    try {
      const text = localStorage.getItem("comfdex.preview.v1");
      return text ? restoreState(JSON.parse(text)) : defaultState();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("STORAGE_READ", "预览配置读取失败，原数据未覆盖。");
    }
  },
  async patch(change: StatePatch): Promise<StoredState> {
    if (isPhotoshopHost()) return requestHost("state.patch", change, 20000);
    const state = patchState(await this.load(), change);
    try {
      localStorage.setItem("comfdex.preview.v1", JSON.stringify(state));
    } catch {
      throw new AppError("STORAGE_WRITE", "本地保存失败，请检查存储空间。");
    }
    return state;
  },
};
export class HostPhotoshopBridge implements PhotoshopBridge {
  async inspect(): Promise<HostInfo> {
    return requestHost("ps.inspect");
  }
  async getSource(_input: ImageInputRef): Promise<ExportedImage> {
    throw new AppError("PS_IO_PENDING", "Photoshop 像素导出待接入。");
  }
  async addAsNewLayer(
    _asset: GeneratedAsset,
    _destination: { mode: "new-layer" | "new-document" },
  ): Promise<void> {
    throw new AppError("PS_IO_PENDING", "Photoshop 图层回写待接入。");
  }
  async createDocument(_asset: GeneratedAsset): Promise<void> {
    throw new AppError("PS_IO_PENDING", "Photoshop 新文档输出待接入。");
  }
}
export async function testComfyConnection(url: string) {
  await requestHost("bridge.ping", undefined, 1200);
  return requestHost<{ ok: true }>("comfy.ping", { url }, 10000);
}
export async function loadComfyNodes(url: string) {
  return requestHost<{
    nodeCount: number;
    nodes: import("../types").NodeCatalog;
  }>("comfy.nodes", { url }, 5000);
}
export function loadServerWorkflows(url: string) {
  return requestHost<import("../types").ServerWorkflow[]>(
    "comfy.workflows",
    { url },
    5000,
  );
}
export function readServerWorkflow(url: string, path: string) {
  return requestHost<string>("comfy.workflow.read", { url, path }, 5000);
}

import type {
  ExportedImage,
  GeneratedAsset,
  HostInfo,
  ImageInputRef,
  PhotoshopBridge,
  StoredState,
} from "../types";
import { AppError } from "../core/errors";
import { defaultState, restoreState } from "../core/config";
declare global {
  interface Window {
    uxpHost?: { postMessage(message: unknown): void };
  }
}
export type HostOperation =
  | "hello"
  | "state.load"
  | "state.save"
  | "update.check"
  | "update.open"
  | "update.install"
  | "update.status"
  | "comfy.ping"
  | "comfy.nodes"
  | "comfy.workflows"
  | "comfy.workflow.read"
  | "comfy.runtime.authorize"
  | "bridge.ping"
  | "comfy.open"
  | "ps.inspect"
  | "sdppp.inspect"
  | "sdppp.call"
  | "ps.capture"
  | "reference.capture"
  | "reference.pick"
  | "comfy.image.preview"
  | "job.start"
  | "job.get"
  | "job.retry"
  | "job.interrupt"
  | "api.key.status"
  | "api.key.set"
  | "api.key.remove"
  | "api.models"
  | "api.chat"
  | "api.configure"
  | "api.import"
  | "api.minimax.switch"
  | "chat.load"
  | "chat.save"
  | "chat.capture"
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
    timer: ReturnType<typeof setTimeout>;
  }
>();
window.addEventListener("message", (event) => {
  const data = event.data;
  if (
    !data ||
    data.channel !== channel ||
    data.direction !== "response" ||
    typeof data.id !== "string"
  )
    return;
  const call = pending.get(data.id);
  if (!call) return;
  clearTimeout(call.timer);
  pending.delete(data.id);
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
  timeoutMs = 5000,
): Promise<T> {
  if (!window.uxpHost)
    throw new AppError(
      "PREVIEW_ONLY",
      "当前是浏览器界面预览；连接检测和 Photoshop 操作需在插件中使用。",
    );
  const id = `cd-${Date.now()}-${++counter}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(
        new AppError(
          "HOST_TIMEOUT",
          "Photoshop 消息桥未响应，请重载 Comfdex 插件；这不是 ComfyUI 服务超时。",
          true,
        ),
      );
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      window.uxpHost!.postMessage({
        channel,
        direction: "request",
        id,
        op,
        payload,
      });
    } catch {
      clearTimeout(timer);
      pending.delete(id);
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
  async save(state: StoredState): Promise<void> {
    if (isPhotoshopHost()) {
      await requestHost("state.save", state);
      return;
    }
    try {
      localStorage.setItem("comfdex.preview.v1", JSON.stringify(state));
    } catch {
      throw new AppError("STORAGE_WRITE", "本地保存失败，请检查存储空间。");
    }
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

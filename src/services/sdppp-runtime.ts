import { SDPPP_RUNTIME_CHANNEL } from "../core/sdppp-runtime";
import type { SdpppScope } from "../core/sdppp-runtime";
import { normalizeComfyUrl } from "../core/config";
import { createUuid } from "../core/id";
import { isPhotoshopHost, requestHost } from "./bridge";
import { readableError } from "../core/errors";
import type { BasicJob, CapturedInput } from "../types";

class SdpppRuntime {
  readonly frame = document.createElement("iframe");
  private token = createUuid();
  private useClient = false;
  revision = 0;
  generation = 0;
  pendingRequest = "";
  // Uploaded names are unique; retain geometry when the visible panel unmounts.
  readonly captures = new Map<string, CapturedInput>();
  private pending = new Map<
    string,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private errors = new Set<(message: string) => void>();
  constructor(readonly url: string, readonly scope: SdpppScope) {
    this.frame.className = "sdppp-runtime-frame";
    this.frame.title = "ComfyUI 工作流运行环境";
    this.frame.tabIndex = -1;
    this.frame.setAttribute("aria-hidden", "true");
    this.frame.setAttribute("inert", "");
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (
        this.useClient &&
        !event.source &&
        data?.channel === "comfdex:sdppp:host" &&
        data.url === normalizeComfyUrl(url) &&
        data.scope === scope &&
        typeof data.message === "string"
      ) {
        this.errors.forEach((listener) => listener(data.message));
        return;
      }
      if (
        event.origin !== url ||
        event.source !== this.frame.contentWindow ||
        data?.channel !== SDPPP_RUNTIME_CHANNEL ||
        data.token !== this.token
      )
        return;
      if (data.errorNotice) {
        this.errors.forEach((listener) => listener(String(data.errorNotice)));
        return;
      }
      if (
        data.nativeRequest &&
        ["sdppp.inspect", "sdppp.call"].includes(data.op)
      ) {
        void requestHost(data.op, data.payload, 60000)
          .then((result) => this.replyNative(data.id, { ok: true, result }))
          .catch((error) =>
            this.replyNative(data.id, {
              ok: false,
              error: readableError(error),
            }),
          );
        return;
      }
      const operation = this.pending.get(data.id);
      if (!operation) return;
      clearTimeout(operation.timer);
      this.pending.delete(data.id);
      if (data.ok) {
        if (typeof data.result?.revision === "number")
          this.revision = data.result.revision;
        operation.resolve(data.result);
      } else operation.reject(new Error(data.error));
    });
  }
  private replyNative(id: string, result: object) {
    this.frame.contentWindow?.postMessage(
      {
        channel: SDPPP_RUNTIME_CHANNEL,
        token: this.token,
        id,
        nativeResult: true,
        ...result,
      },
      this.url,
    );
  }
  onError(listener: (message: string) => void) {
    this.errors.add(listener);
    return () => {
      this.errors.delete(listener);
    };
  }
  async reload(restart = false) {
    for (const operation of this.pending.values()) {
      clearTimeout(operation.timer);
      operation.reject(new Error("正在重新加载工作流兼容环境。"));
    }
    this.pending.clear();
    // The previous document may still answer while iframe navigation starts.
    // Give each load its own identity so an old hello cannot release a new load.
    this.token = createUuid();
    this.generation++;
    const token = this.token;
    if (isPhotoshopHost()) {
      const useClient = await requestHost<boolean>(
        "comfy.runtime.open",
        { url: this.url, scope: this.scope, restart },
        45000,
      );
      if (token !== this.token) throw new Error("工作流环境已重新加载。");
      this.useClient = useClient;
      if (useClient) return;
      const result = await requestHost<{ authorized: boolean }>(
        "comfy.runtime.authorize",
        { url: this.url, token },
        15000,
      );
      if (!result.authorized)
        throw new Error("工作流环境授权失败，请重新连接 ComfyUI。");
    }
    if (token !== this.token) throw new Error("工作流环境已重新加载。");
    if (!this.frame.isConnected) document.body.append(this.frame);
    this.frame.src = `${this.url}/?comfdex_sdppp=${token}&comfdex_reload=${createUuid()}`;
  }
  call(action: string, payload: unknown = {}, timeout = 60000): Promise<any> {
    if (this.useClient) {
      return requestHost<any>(
        "comfy.runtime.call",
        { url: this.url, scope: this.scope, action, data: payload, timeout },
        timeout + 3000,
      ).then((result) => {
        if (typeof result?.revision === "number") this.revision = result.revision;
        return result;
      });
    }
    return new Promise((resolve, reject) => {
      const id = createUuid();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error("工作流桥接超时，请确认 ComfyUI 已安装 Comfdex 兼容扩展。"),
        );
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.frame.contentWindow?.postMessage(
        {
          channel: SDPPP_RUNTIME_CHANNEL,
          token: this.token,
          id,
          action,
          payload,
        },
        this.url,
      );
    });
  }
}

const runtimes = new Map<string, SdpppRuntime>();
const jobs = new Map<
  string,
  { runtime: SdpppRuntime; revision: number; generation: number; settled?: Promise<unknown>; output: boolean }
>();
export function getSdpppRuntime(serverUrl: string, scope: SdpppScope) {
  const endpoint = new URL(normalizeComfyUrl(serverUrl));
  endpoint.hostname = "127.0.0.1";
  const url = endpoint.origin;
  const key = `${url}/${scope}`;
  let runtime = runtimes.get(key);
  if (!runtime) {
    runtime = new SdpppRuntime(url, scope);
    runtimes.set(key, runtime);
  }
  return runtime;
}
export function trackSdpppJob(runtime: SdpppRuntime, id: string) {
  if (!jobs.has(id))
    jobs.set(id, {
      runtime,
      revision: runtime.revision,
      generation: runtime.generation,
      output: false,
    });
  runtime.pendingRequest = "";
}
export async function updateSdpppJob(job: BasicJob) {
  for (const runtime of runtimes.values()) {
    if (job.requestId && runtime.pendingRequest === job.requestId)
      trackSdpppJob(runtime, job.id);
  }
  const tracked = jobs.get(job.id);
  if (!tracked) return;
  try {
    if (
      !tracked.settled &&
      (job.enqueued || job.accepted ||
        ["completed", "failed", "cancelled"].includes(job.status))
    ) {
      // The editor can serialize its next graph once the host owns this snapshot.
      tracked.settled = tracked.runtime.call(
        job.enqueued || job.accepted || job.status === "completed" ? "committed" : "rejected",
        { promptId: job.promptId ?? job.id },
      );
    }
    await tracked.settled;
    if (job.status === "completed" && job.workflowOutputs && !tracked.output) {
      tracked.output = true;
      if (tracked.runtime.generation === tracked.generation && tracked.runtime.revision === tracked.revision)
        await tracked.runtime.call("result", { outputs: job.workflowOutputs });
    }
    if (["completed", "failed", "cancelled"].includes(job.status))
      jobs.delete(job.id);
  } catch {
    /* The completed task remains available even if its form was reloaded. */
  }
}

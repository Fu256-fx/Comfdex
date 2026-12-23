import { AppError, readableError } from "../core/errors";
import { normalizeComfyUrl } from "../core/config";
import { MAX_WORKFLOW_BYTES, parseWorkflow, validateWorkflow } from "../core/workflows";
import { strToU8 } from "fflate";
import type {
  ApiWorkflow,
  GeneratedAsset,
  NodeCatalog,
  TaskEvent,
  ServerWorkflow,
} from "../types";
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type SocketFactory = (url: string) => WebSocket;
const MIB = 1024 * 1024;
const INPUT_IMAGE_LIMIT_MIB = 100;
const OUTPUT_IMAGE_LIMIT_MIB = 512;
const OUTPUT_DOWNLOAD_TIMEOUT_MS = 60_000;

export class ComfyClient {
  readonly baseUrl: string;
  private owned = new Set<string>();
  constructor(
    url: string,
    readonly clientId: string,
    private fetcher: FetchLike = (url, init) => fetch(url, init),
    private socketFactory: SocketFactory = (url) => new WebSocket(url),
  ) {
    this.baseUrl = normalizeComfyUrl(url);
  }
  private async request(
    path: string,
    init: RequestInit = {},
    binary: false | "input" | "output" = false,
    timeoutMs = 12000,
    maxJsonBytes?: number,
  ): Promise<any> {
    const controller =
      typeof AbortController === "undefined"
        ? undefined
        : new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = async () => {
        const response = await this.fetcher(`${this.baseUrl}${path}`, {
          ...init,
          signal: controller?.signal,
          redirect: "error",
        });
        if (!response.ok) {
          const error = new AppError(
            "COMFY_HTTP",
            response.status === 405
              ? `ComfyUI 接口不接受此请求（HTTP 405，${init.method ?? "GET"} ${path.split("?")[0]}）。`
              : `ComfyUI 请求失败（HTTP ${response.status}），请检查服务和工作流。`,
            true,
          );
          error.cause = { status: response.status };
          throw error;
        }
        if (binary) {
          const output = binary === "output";
          const limitMiB = output
            ? OUTPUT_IMAGE_LIMIT_MIB
            : INPUT_IMAGE_LIMIT_MIB;
          const checkSize = (size: number) => {
            if (size > limitMiB * MIB) {
              controller?.abort();
              throw new AppError(
                "OUTPUT_SIZE",
                `${output ? "ComfyUI 成图" : "参考图"}超过 ${limitMiB} MiB 下载上限。`,
              );
            }
          };
          checkSize(Number(response.headers?.get("content-length")));
          const bytes = new Uint8Array(await response.arrayBuffer());
          checkSize(bytes.byteLength);
          return bytes;
        }
        if (maxJsonBytes && Number(response.headers?.get("content-length")) > maxJsonBytes) {
          controller?.abort();
          throw new AppError("COMFY_RESPONSE_SIZE", "模块或工作流超过 2 MiB。");
        }
        const text = await response.text();
        if (maxJsonBytes && (text.length > maxJsonBytes || strToU8(text).length > maxJsonBytes))
          throw new AppError("COMFY_RESPONSE_SIZE", "模块或工作流超过 2 MiB。");
        if (text.length > 32 * 1024 * 1024)
          throw new AppError("COMFY_RESPONSE_SIZE", "服务响应超过首版限制。");
        try {
          return JSON.parse(text);
        } catch {
          throw new AppError(
            "COMFY_RESPONSE",
            "服务未返回有效 JSON，请检查地址与接口权限。",
          );
        }
      };
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new AppError(
              "COMFY_TIMEOUT",
              "ComfyUI 服务响应超时，请确认地址和服务状态。",
              true,
            ),
          );
          controller?.abort();
        }, timeoutMs);
      });
      return await Promise.race([operation(), timeout]);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : "";
      // UXP uses its own error class, so do not depend on instanceof Error.
      const permissionDenied =
        /permission denied.*manifest entry not found/i.test(message);
      const failure = new AppError(
        permissionDenied ? "COMFY_PERMISSION" : "COMFY_NETWORK",
        permissionDenied
          ? "Comfdex 的本机连接授权未生效，请反馈此错误及插件版本以便修复。"
          : "Photoshop 的本机网络请求失败，请查看连接诊断；服务可能仍在运行。",
        !permissionDenied,
      );
      failure.cause = error;
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }
  async health(): Promise<{ ok: true }> {
    await this.deviceMemory();
    return { ok: true };
  }
  async deviceMemory() {
    let stats;
    try {
      stats = await this.request("/system_stats", {}, false, 4000);
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        !["COMFY_TIMEOUT", "COMFY_NETWORK"].includes(error.code)
      )
        throw error;
      stats = await this.request("/system_stats", {}, false, 4000);
    }
    if (
      !stats ||
      typeof stats !== "object" ||
      !stats.system ||
      !Array.isArray(stats.devices)
    )
      throw new AppError(
        "COMFY_RESPONSE",
        "该地址未返回预期的 ComfyUI 服务信息。",
      );
    const mib = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.round(value / MIB) : null;
    return stats.devices.slice(0, 8).map((d: any) => ({
      type: String(d?.type || "unknown").slice(0, 30),
      totalMiB: mib(d?.vram_total), freeMiB: mib(d?.vram_free),
    }));
  }
  async clearImageCache(): Promise<{ removed: number }> {
    return this.request("/comfdex/cache/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clear-comfdex-images" }),
    });
  }
  async getGlowNode(
    nodeId: string,
    maxEdge = 2560,
  ): Promise<{ cache_key: string; meta: Record<string, unknown> }> {
    const safeEdge = Math.max(256, Math.min(3072, Math.round(maxEdge)));
    return this.request(
      `/comfdex/glow/node/${encodeURIComponent(nodeId)}?max_edge=${safeEdge}`,
      {},
      false,
      12_000,
    );
  }
  async getGlowPass(
    cacheKey: string,
    passName: "rgb" | "depth" | "normal" | "matte",
    maxEdge = 2560,
  ): Promise<Uint8Array> {
    const safeEdge = Math.max(256, Math.min(3072, Math.round(maxEdge)));
    return this.request(
      `/comfdex/glow/passes/${encodeURIComponent(cacheKey)}/${passName}?max_edge=${safeEdge}`,
      {},
      "input",
      30_000,
    );
  }
  async authorizeRuntime(token: string): Promise<{ authorized: boolean }> {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(token))
      throw new AppError("RUNTIME_TOKEN", "工作流环境标识无效，请重新读取。");
    try {
      return await this.request("/comfdex/runtime/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
    } catch (error) {
      const status =
        error instanceof AppError && error.code === "COMFY_HTTP"
          ? (error.cause as { status?: number } | undefined)?.status
          : undefined;
      if (status === 404 || status === 405)
        throw new AppError(
          "RUNTIME_EXTENSION",
          `SDPPP 环境授权失败（HTTP ${status}，POST /comfdex/runtime/authorize）。请在当前连接的 ComfyUI 中安装或更新 comfdex_workflows 扩展，重启 ComfyUI 后重新读取工作流。`,
        );
      throw error;
    }
  }
  async listWorkflows(): Promise<ServerWorkflow[]> {
    const files = await this.request(
      "/userdata?dir=workflows&recurse=true&full_info=true",
      {},
      false,
      4000,
    );
    if (!Array.isArray(files))
      throw new AppError(
        "WORKFLOW_LIST",
        "服务未返回工作流目录，请检查 ComfyUI 用户目录。",
      );
    return files
      .filter((file) => safeWorkflowPath(file?.path))
      .map((file) => ({
        path: file.path,
        size: Number(file.size) || 0,
        modified: Number(file.modified) || 0,
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }
  async readWorkflow(path: string): Promise<string> {
    if (!safeWorkflowPath(path))
      throw new AppError("WORKFLOW_PATH", "请选择已保存目录中的 JSON 工作流。");
    const data = await this.request(
      `/userdata/${encodeURIComponent(`workflows/${path}`)}`,
      {},
      false,
      4000,
      MAX_WORKFLOW_BYTES,
    );
    return JSON.stringify(data);
  }
  async getNodes(): Promise<NodeCatalog> {
    const nodes = await this.request("/object_info", {}, false, 4000);
    if (
      !nodes ||
      typeof nodes !== "object" ||
      Array.isArray(nodes) ||
      Object.keys(nodes).length === 0
    )
      throw new AppError(
        "COMFY_CAPABILITIES",
        "未获取到可用节点列表；请检查 ComfyUI 接口权限。",
      );
    return nodes;
  }
  async ping(): Promise<{ ok: true; nodes: NodeCatalog; nodeCount: number }> {
    await this.health();
    const nodes = await this.getNodes();
    return { ok: true, nodes, nodeCount: Object.keys(nodes).length };
  }
  async uploadImage(bytes: Uint8Array, filename: string): Promise<string> {
    const ext = /^[a-zA-Z0-9_-]{1,100}\.(png|jpe?g|webp)$/i.exec(filename)?.[1]?.toLowerCase();
    if (!ext)
      throw new AppError("FILENAME", "上传图片需要安全的 PNG/JPG/WebP 文件名。");
    const mime =
      ext === "webp" ? "image/webp" : ext === "png" ? "image/png" : "image/jpeg";
    const boundary = `comfdex-${this.clientId.replace(/[^a-zA-Z0-9]/g, "").slice(-32)}-${Date.now()}`;
    const ascii = (text: string) =>
      Uint8Array.from(text, (character) => character.charCodeAt(0));
    const header = ascii(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
    );
    const footer = ascii(
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\nfalse\r\n--${boundary}--\r\n`,
    );
    const body = new Uint8Array(header.length + bytes.length + footer.length);
    body.set(header);
    body.set(bytes, header.length);
    body.set(footer, header.length + bytes.length);
    const data = await this.request("/upload/image", {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    if (
      typeof data?.name !== "string" ||
      !safePath(data.name, false) ||
      (data.subfolder && !safePath(data.subfolder, true))
    )
      throw new AppError("UPLOAD_RESPONSE", "上传接口没有返回有效的图片名称。");
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
  }
  async submit(
    workflow: ApiWorkflow,
    catalog: NodeCatalog,
    requestedId?: string,
    workflowCanvas?: unknown,
  ): Promise<{ promptId: string }> {
    const parsed = parseWorkflow(JSON.stringify(workflow));
    const validation = validateWorkflow(parsed, catalog);
    if (!validation.valid)
      throw new AppError("WORKFLOW_INVALID", validation.errors[0]);
    if (requestedId) {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          requestedId,
        )
      )
        throw new AppError("PROMPT_ID", "任务标识格式不正确。");
      this.owned.add(requestedId);
    }
    const data = await this.request("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: parsed,
        client_id: this.clientId,
        ...(workflowCanvas
          ? { extra_data: { extra_pnginfo: { workflow: workflowCanvas } } }
          : {}),
        ...(requestedId ? { prompt_id: requestedId } : {}),
      }),
    });
    if (
      typeof data?.prompt_id !== "string" ||
      !data.prompt_id ||
      (data.node_errors && Object.keys(data.node_errors).length)
    )
      throw new AppError(
        "PROMPT_RESPONSE",
        "工作流未被完整接受，请在 ComfyUI 中检查输入和节点依赖。",
      );
    this.owned.add(data.prompt_id);
    return { promptId: data.prompt_id };
  }
  subscribe(
    promptId: string,
    onEvent: (event: TaskEvent) => void,
    onDisconnect?: () => void,
  ): () => void {
    this.assertOwned(promptId);
    const url = new URL(this.baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = this.socketFactory(
      `${url.origin}/ws?clientId=${encodeURIComponent(this.clientId)}`,
    );
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      try {
        const value = JSON.parse(event.data);
        if (
          value?.data?.prompt_id !== promptId ||
          ![
            "execution_start",
            "executing",
            "progress",
            "execution_cached",
            "execution_success",
            "execution_error",
            "execution_interrupted",
            "comfdex_progress",
          ].includes(value.type)
        )
          return;
        onEvent({
          type: value.type,
          promptId,
          node: value.data.node,
          value: value.data.value,
          max: value.data.max,
          nodes: value.data.nodes,
          fraction: value.data.fraction,
          phase: value.data.phase,
        });
      } catch {
        /* Binary previews and malformed messages cannot change task state. */
      }
    };
    socket.onclose = () => onDisconnect?.();
    socket.onerror = () => {
      /* onclose signals the caller to poll history. */
    };
    return () => {
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
    };
  }
  async getWorkflowResult(
    promptId: string,
  ): Promise<Record<string, any> | undefined> {
    this.assertOwned(promptId);
    const history = await this.request(
      `/history/${encodeURIComponent(promptId)}`,
    );
    const record = history?.[promptId];
    if (!record) return;
    if (record.status?.status_str === "error") {
      const messages = Array.isArray(record.status.messages)
        ? record.status.messages
        : [];
      if (messages.some((entry: unknown) => Array.isArray(entry) && entry[0] === "execution_interrupted"))
        throw new AppError("COMFY_EXECUTION", "任务已在 ComfyUI 中被打断，未回写结果。");
      const failure = [...messages]
        .reverse()
        .find(
          (entry) => Array.isArray(entry) && entry[0] === "execution_error",
        )?.[1];
      const detail =
        typeof failure?.exception_message === "string"
          ? readableError({ message: failure.exception_message })
          : "请检查工作流、模型和服务日志。";
      throw new AppError(
        "COMFY_EXECUTION",
        `ComfyUI 执行失败：${detail}`,
        true,
      );
    }
    if (
      record.status?.completed !== true ||
      record.status?.status_str !== "success"
    )
      return;
    return record.outputs ?? {};
  }
  async getOutputs(promptId: string): Promise<GeneratedAsset[]> {
    const outputs = await this.getWorkflowResult(promptId);
    if (!outputs) return [];
    const assets: GeneratedAsset[] = [];
    for (const [nodeId, output] of Object.entries(outputs)) {
      for (const item of (output as { images?: unknown[] }).images ?? []) {
        const asset = item as Partial<GeneratedAsset>;
        if (
          typeof asset.filename === "string" &&
          /\.(png|webp|jpe?g)$/i.test(asset.filename) &&
          safePath(asset.filename, false) &&
          typeof asset.subfolder === "string" &&
          safePath(asset.subfolder, true) &&
          (asset.type === "output" || asset.type === "temp")
        )
          assets.push({
            filename: asset.filename,
            subfolder: asset.subfolder,
            type: asset.type,
            nodeId,
          });
      }
    }
    if (!assets.length)
      throw new AppError("OUTPUT_EMPTY", "任务已完成，但没有可用的图片输出。");
    return assets;
  }
  async interrupt(promptId: string): Promise<{ cancelled: boolean; state?: string }> {
    this.assertOwned(promptId);
    let result;
    try {
      result = await this.request(
        `/api/jobs/${encodeURIComponent(promptId)}/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        error.code !== "COMFY_HTTP" ||
        ![404, 405].includes((error.cause as { status?: number })?.status ?? 0)
      )
        throw error;
      result = await this.request(
        `/comfdex/jobs/${encodeURIComponent(promptId)}/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_id: this.clientId }),
        },
      );
    }
    if (typeof result?.cancelled !== "boolean")
      throw new AppError("TASK_INTERRUPT", "后端未确认打断，请重试。");
    return result;
  }
  async inputImage(name: string): Promise<Uint8Array> {
    if (!safePath(name, false))
      throw new AppError("ASSET_INVALID", "参考图片路径不合法。");
    const parts = name.split("/");
    const filename = parts.pop()!;
    return this.request(
      `/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(parts.join("/"))}&type=input`,
      {},
      "input",
    );
  }
  async download(asset: GeneratedAsset): Promise<Uint8Array> {
    if (
      !safePath(asset.filename, false) ||
      !safePath(asset.subfolder, true) ||
      !["output", "temp"].includes(asset.type)
    )
      throw new AppError("ASSET_INVALID", "输出图片路径不合法。");
    const query = `filename=${encodeURIComponent(asset.filename)}&subfolder=${encodeURIComponent(asset.subfolder)}&type=${asset.type}`;
    return this.request(
      `/view?${query}`,
      {},
      "output",
      OUTPUT_DOWNLOAD_TIMEOUT_MS,
    );
  }
  private assertOwned(id: string): void {
    if (!this.owned.has(id))
      throw new AppError("TASK_OWNERSHIP", "只能读取本客户端提交的任务。");
  }
}
function safePath(value: string, folder: boolean): boolean {
  return (
    (folder || value.length > 0) &&
    !value.includes("\\") &&
    !value.startsWith("/") &&
    !value.includes(":") &&
    !/[\x00-\x1f]/.test(value) &&
    !value.split("/").some((p) => p === ".." || p === ".") &&
    (folder || !value.includes("/"))
  );
}
function safeWorkflowPath(value: unknown): value is string {
  if (typeof value !== "string" || !/\.json$/i.test(value)) return false;
  try {
    // The userdata endpoint also decodes percent escapes after route decoding.
    return safePath(value, true) && safePath(decodeURIComponent(value), true);
  } catch {
    return false;
  }
}

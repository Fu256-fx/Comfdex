import { AppError } from "../core/errors";
import { DEFAULT_CHAT_THINKING_LEVEL, isChatThinkingLevel } from "../core/prompt-chat";
import type { ChatProgress, ChatStopSignal, ChatThinkingLevel } from "../core/prompt-chat";
import { grsModels } from "./grsai";
import type { GrsTask } from "./grsai";
import { miniMaxAuthHint } from "./minimax";
import { generateCompatibleImage, validateImageRequest } from "./image-api";
import type { ImageGenerationRequest } from "./image-api";
import { imageServiceError } from "./image-errors";
import { readChatStream } from "./chat-stream";
import { chatThinkingOptions } from "./chat-thinking";
import { DEEPSEEK_BASE_URL, LEGACY_DEEPSEEK_BASE_URL } from "./deepseek";
export type ApiCapability = "chat" | "vision" | "image-generate" | "image-edit";
export type ApiProtocol = "openai-compatible" | "google-genai" | "grsai";
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}
export interface ToolMessage {
  role: "system" | "user" | "assistant" | "tool";
  text: string;
  images?: string[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}
export interface ToolStep {
  messages: ToolMessage[];
  modelId: string;
  tools: ToolDefinition[];
  uploadConsent: boolean;
  thinkingLevel?: ChatThinkingLevel;
}

function emptyReply(data: any) {
  const choice = data?.choices?.[0];
  const candidate = data?.candidates?.[0];
  const finish = choice?.finish_reason ?? candidate?.finishReason;
  if (!data?.promptFeedback?.blockReason && !choice?.message?.refusal &&
      (!finish || String(finish).toLowerCase() === "stop") &&
      (Array.isArray(data?.choices) || Array.isArray(data?.candidates)))
    return new AppError("API_NO_RESPONSE", "模型未返回内容。", true);
  return new AppError("API_CHAT_RESPONSE", "模型未返回可用的回复。");
}

// Keep provider-specific thought signatures within one adapter session only.
type Replay = { parts?: unknown[]; reasoning?: string };
function toolBody(step: ToolStep, google: boolean, replay: WeakMap<ToolCall[], Replay>) {
  const messages: any[] = [];
  const system: string[] = [];
  let previews: string[] = [];
  let responses: unknown[] = [];
  const inline = (url: string) => ({
    inlineData: { mimeType: "image/png", data: url.split(",")[1] },
  });
  const vision = (url: string) => ({ type: "image_url", image_url: { url, detail: "high" } });
  for (const [i, m] of step.messages.entries()) {
    const original = m.toolCalls && replay.get(m.toolCalls);
    if (m.role === "tool") {
      if (google) {
        responses.push({ functionResponse: {
          name: m.name, response: { result: m.text },
          ...(!m.toolCallId?.startsWith("generated-") && { id: m.toolCallId }),
        } });
      } else {
        messages.push({ role: "tool", tool_call_id: m.toolCallId, content: m.text });
      }
      previews.push(...(m.images ?? []));
      // Parallel calls must all have responses before a follow-up user image.
      if (step.messages[i + 1]?.role !== "tool") {
        if (google) messages.push({role: "user", parts: [...responses, ...previews.map(inline)]});
        else if (previews.length) messages.push({role: "user", content: previews.map(vision)});
        responses = [];
        previews = [];
      }
    } else if (google) {
      if (m.role === "system") system.push(m.text);
      else messages.push({
        role: m.role === "assistant" ? "model" : "user",
        parts: original?.parts ?? [
          ...(m.text ? [{ text: m.text }] : []),
          ...(m.images ?? []).map(inline),
          ...(m.toolCalls ?? []).map(c => ({functionCall: {
            name: c.name, args: c.arguments, ...(!c.id.startsWith("generated-") && {id: c.id}),
          }})),
        ],
      });
    } else {
      messages.push({
        role: m.role,
        content: m.images?.length ? [{type: "text", text: m.text}, ...m.images.map(vision)] : m.text || null,
        ...(original?.reasoning && { reasoning_content: original.reasoning }),
        ...(m.toolCalls?.length && { tool_calls: m.toolCalls.map(c => ({
          type: "function", id: c.id, function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        })) }),
      });
    }
  }
  return google ? {
    contents: messages,
    ...(system.length && { systemInstruction: {parts: [{text: system.join("\n")}]}}),
    ...(step.tools.length && { tools: [{ functionDeclarations: step.tools }] }),
  } : {
    model: step.modelId, messages,
    ...(step.tools.length && { tools: step.tools.map(fn => ({type: "function", function: fn})) }),
  };
}
export interface ApiModel {
  agyLevels?: import("../core/agy").AgyLevel[];
  id: string;
  label: string;
  capabilities: ApiCapability[];
}
export interface ApiService {
  id: string;
  name: string;
  baseUrl: string;
  protocol: ApiProtocol;
  models: ApiModel[];
  preferredModelId?: string;
}
export type UnifiedApiRequest =
  | {
      kind: "chat";
      modelId: string;
      thinkingLevel?: ChatThinkingLevel;
      messages: Array<{
        role: "system" | "user" | "assistant";
        text: string;
        images?: string[];
      }>;
      images?: Uint8Array[];
      uploadConsent: boolean;
    }
  | {
      kind: "image-generate" | "image-edit";
      modelId: string;
      prompt: string;
      images?: Uint8Array[];
      uploadConsent: boolean;
    };
export type UnifiedApiResult =
  | { kind: "text"; text: string; usage?: { input: number; output: number } }
  | { kind: "image"; assets: Array<{ bytes: Uint8Array; mime: string }> };
export interface UnifiedApiAdapter {
  listModels(): Promise<ApiModel[]>;
  execute(
    request: UnifiedApiRequest,
    onProgress?: (progress: ChatProgress) => void,
    signal?: ChatStopSignal,
  ): Promise<UnifiedApiResult>;
}
export function normalizeApiUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AppError("API_URL", "请输入完整的 HTTPS API Base URL。");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /%2f|%5c|\\/i.test(url.pathname)
  )
    throw new AppError(
      "API_URL",
      "API 地址必须使用 HTTPS，不包含 Key、密码、查询或片段。",
    );
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
function serviceBaseUrl(service: ApiService): string {
  const baseUrl = normalizeApiUrl(service.baseUrl);
  return service.protocol === "openai-compatible" &&
    baseUrl === LEGACY_DEEPSEEK_BASE_URL
    ? DEEPSEEK_BASE_URL
    : baseUrl;
}
export function validateApiService(value: unknown): ApiService {
  const service = value as ApiService;
  if (
    !service ||
    !/^[a-zA-Z0-9-]{1,80}$/.test(service.id) ||
    typeof service.name !== "string" ||
    !service.name.trim() ||
    !["openai-compatible", "google-genai", "grsai"].includes(
      service.protocol,
    ) ||
    !Array.isArray(service.models) ||
    service.models.length > 500
  )
    throw new AppError(
      "API_CONFIG",
      "服务配置不完整，请检查名称、协议和模型列表。",
    );
  const models = service.models.map((model) => {
    if (
      !model ||
      typeof model.id !== "string" ||
      !model.id.trim() ||
      model.id.length > 200 ||
      typeof model.label !== "string" ||
      !Array.isArray(model.capabilities) ||
      model.capabilities.some(
        (c) => !["chat", "vision", "image-generate", "image-edit"].includes(c),
      )
    )
      throw new AppError("API_MODEL", "模型配置不合法，请核对模型 ID 和能力。");
    return {
      id: model.id.trim(),
      label: model.label.trim() || model.id.trim(),
      capabilities: [...new Set(model.capabilities)],
    };
  });
  return {
    id: service.id,
    name: service.name.trim().slice(0, 80),
    baseUrl: serviceBaseUrl(service),
    protocol: service.protocol,
    models,
    ...(typeof service.preferredModelId === "string" &&
    models.some((model) => model.id === service.preferredModelId)
      ? { preferredModelId: service.preferredModelId }
      : {}),
  };
}
export function credentialStorageKey(id: string, baseUrl: string): string {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id))
    throw new AppError("API_ID", "服务 ID 不合法。");
  return `comfdex.api.v1.${id}.${encodeURIComponent(normalizeApiUrl(baseUrl))}`;
}
export class ApiCenter {
  constructor(private services: ApiService[]) {}
  modelsFor(
    capability: ApiCapability,
  ): Array<{ service: ApiService; model: ApiModel }> {
    return this.services.flatMap((service) =>
      [...service.models]
        .sort(
          (a, b) =>
            Number(b.id === service.preferredModelId) -
            Number(a.id === service.preferredModelId),
        )
        .filter((model) => model.capabilities.includes(capability))
        .map((model) => ({ service, model })),
    );
  }
}
// Requests are pinned to the saved service and never follow credential-bearing redirects.
export class ApiDiscoveryAdapter implements UnifiedApiAdapter {
  get baseUrl(): string {
    return serviceBaseUrl(this.service);
  }
  constructor(
    private service: ApiService,
    private key: string,
    private allowedOrigins: string[],
    private fetcher: typeof fetch = (url, init) => fetch(url, init),
  ) {}
  private async request(
    path: string,
    init: Omit<RequestInit, "headers"> & {
      headers?: Record<string, string>;
    } = {},
    timeoutMs = 12000,
    maxResponseChars = 2 * 1024 * 1024,
    onProgress?: (progress: ChatProgress) => void,
    signal?: ChatStopSignal,
  ): Promise<any> {
    if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
    const service = validateApiService(this.service);
    if (!this.allowedOrigins.includes(new URL(service.baseUrl).origin))
      throw new AppError(
        "API_PERMISSION",
        "此服务地址尚未授权，请先保存服务配置。",
      );
    if (!this.key.trim() || /[\r\n]/.test(this.key))
      throw new AppError(
        "API_CREDENTIAL",
        "请先在本机安全存储中保存有效的 Key。",
      );
    const controller =
      typeof AbortController === "undefined"
        ? undefined
        : new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    const inference = path === "/chat/completions" || /:(streamGenerateContent|generateContent)(\?|$)/.test(path);
    let reportedThinking = false;
    let resetIdle: (() => void) | undefined;
    let stop: (() => void) | undefined;
    try {
      const operation = async () => {
        const headers: Record<string, string> =
          service.protocol === "google-genai"
            ? { "x-goog-api-key": this.key }
            : { Authorization: `Bearer ${this.key}` };
        const response = await this.fetcher(`${service.baseUrl}${path}`, {
          ...init,
          headers: { ...headers, ...init.headers },
          signal: controller?.signal,
          redirect: "error",
        });
        if (
          onProgress &&
          response.ok &&
          response.headers
            .get("content-type")
            ?.toLowerCase()
            .includes("text/event-stream")
        ) {
          const streamedText = await readChatStream(
            response,
            service.protocol === "google-genai",
            (progress) => {
              if (ended) return;
              resetIdle?.();
              if (progress.phase === "thinking") {
                if (reportedThinking) return;
                reportedThinking = true;
              }
              onProgress(progress);
            },
            maxResponseChars,
            controller?.signal ?? signal,
          );
          return { streamedText };
        }
        const body = await response.text();
        if (body.length > maxResponseChars)
          throw new AppError(
            "API_RESPONSE_SIZE",
            "API 响应超过大小限制，已停止处理。",
          );
        let providerEvidence: unknown;
        try {
          providerEvidence = JSON.parse(body);
        } catch {
          /* HTTP errors may be plain text. */
        }
        if (!response.ok && ![401, 403].includes(response.status)) {
          const classified = imageServiceError(
            providerEvidence ?? body,
            response.status,
          );
          if (inference && classified?.code === "API_TIMEOUT")
            throw new AppError(
              "API_PROVIDER_TIMEOUT",
              "模型服务或网关超时。",
              true,
            );
          if (classified) throw classified;
          if (inference && [502, 503, 520, 521, 522, 523].includes(response.status))
            throw new AppError("API_GATEWAY", `网关暂时不可用（HTTP ${response.status}）。`, true);
        }
        if (!response.ok)
          throw new AppError(
            "API_HTTP",
            response.status === 401 || response.status === 403
              ? `${response.status === 401 ? "服务拒绝了鉴权" : "服务拒绝了访问"}（HTTP ${response.status}）。${miniMaxAuthHint(service.baseUrl) || "请核对服务地址、Key 和权限。"}`
              : `API 请求失败（HTTP ${response.status}）。请核对服务地址、模型及服务接口支持情况。`,
          );
        if (inference && !body.trim()) throw new AppError("API_NO_RESPONSE", "模型服务未返回数据。", true);
        let data;
        try {
          data = JSON.parse(body);
        } catch {
          throw new AppError(
            "API_RESPONSE",
            "服务未返回有效 JSON，请核对 API Base URL。",
          );
        }
        if (
          (data?.error &&
            !(
              service.protocol === "grsai" &&
              ["failed", "violation"].includes(data.status)
            )) ||
          data?.base_resp?.status_code
        )
          throw (
            imageServiceError(data) ??
            new AppError(
              "API_PROVIDER",
              [1004, 2049].includes(Number(data?.base_resp?.status_code))
                ? `服务拒绝了鉴权（错误码 ${Number(data.base_resp.status_code)}）。${miniMaxAuthHint(service.baseUrl) || "请核对服务地址、Key 和权限。"}`
                : "服务返回执行错误，请核对模型权限、额度和请求支持情况。",
            )
          );
        return data;
      };
      const timeout = new Promise<never>((_, reject) => {
        const expire = (message: string) => {
          ended = true;
          reject(new AppError("API_TIMEOUT", message, true));
          controller?.abort();
        };
        timer = setTimeout(() => {
          expire(
            onProgress
              ? "等待模型首段响应超过 180 秒，请检查服务状态后重试。"
              : "API 响应超时，请稍后重试。",
          );
        }, timeoutMs);
        if (onProgress) {
          resetIdle = () => {
            clearTimeout(timer);
            timer = setTimeout(
              () => expire("模型连续 90 秒没有继续响应，本次回复已结束。"),
              90000,
            );
          };
          deadline = setTimeout(
            () => expire("模型回复超过 10 分钟，本次请求已结束。"),
            600000,
          );
        }
      });
      const stopped =
        signal &&
        new Promise<never>((_, reject) => {
          stop = () => {
            ended = true;
            reject(new AppError("CHAT_STOPPED", "已停止回复。"));
            controller?.abort();
          };
          signal.addEventListener("abort", stop, { once: true });
        });
      return await Promise.race(
        stopped ? [operation(), timeout, stopped] : [operation(), timeout],
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : "";
      if (/permission denied.*manifest entry not found/i.test(message))
        throw new AppError(
          "API_PERMISSION",
          "插件网络权限尚未生效，请重载 Comfdex 后重新读取。",
        );
      throw new AppError(
        "API_NETWORK",
        "API 连接失败，请检查地址和网络。",
        true,
      );
    } finally {
      if (stop) signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      clearTimeout(deadline);
    }
  }
  async listModels(): Promise<ApiModel[]> {
    if (this.service.protocol === "grsai")
      return grsModels.map((model) => ({
        ...model,
        capabilities: [...model.capabilities],
      }));
    const data = await this.request("/models");
    const list = Array.isArray(data)
      ? data
      : this.service.protocol === "google-genai"
        ? data?.models
        : (data?.data?.models ?? data?.data ?? data?.models);
    if (!Array.isArray(list))
      throw new AppError(
        "API_MODELS",
        "服务未返回预期的模型列表，请手动填写模型 ID。",
      );
    const models: ApiModel[] = list.slice(0, 500).flatMap((item: any) => {
      const id =
        typeof item === "string"
          ? item
          : this.service.protocol === "google-genai"
            ? item?.name?.replace(/^models\//, "")
            : item?.id;
      return typeof id === "string" && id.trim() && id.length <= 200
        ? [
            {
              id: id.trim(),
              label:
                typeof item?.displayName === "string"
                  ? item.displayName
                  : typeof item?.display_name === "string"
                    ? item.display_name
                    : id,
              capabilities: [],
            },
          ]
        : [];
    });
    return models.filter(
      (model, index) =>
        models.findIndex((item) => item.id === model.id) === index,
    );
  }
  validateImage(request: ImageGenerationRequest) {
    validateImageRequest(validateApiService(this.service), request);
  }
  async startImage(request: ImageGenerationRequest): Promise<GrsTask> {
    const service = validateApiService(this.service);
    validateImageRequest(service, request);
    if (service.protocol !== "grsai")
      return generateCompatibleImage(
        service,
        request,
        (path, body, multipart) =>
          this.request(
            path,
            {
              method: "POST",
              headers: {
                "Content-Type": multipart?.contentType ?? "application/json",
              },
              body: multipart ? multipart.bytes : JSON.stringify(body),
            },
            180000,
            140 * 1024 * 1024,
          ),
      );
    const gpt = request.modelId.startsWith("gpt-image-");
    return this.request(
      "/api/generate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: request.modelId,
          prompt: request.prompt,
          images: request.images ?? [],
          replyType: "async",
          ...(request.aspectRatio !== "auto"
            ? { aspectRatio: request.aspectRatio }
            : {}),
          ...(gpt
            ? {
                aspectRatio: request.aspectRatio,
                quality: /^gpt-image-2\.6-(sunburst|flare)$/.test(
                  request.modelId,
                )
                  ? "medium"
                  : "auto",
                outputFormat: /^gpt-image-2\.6-(sunburst|flare)$/.test(
                  request.modelId,
                )
                  ? "gif"
                  : "png",
              }
            : request.imageSize !== "auto"
              ? { imageSize: request.imageSize }
              : {}),
        }),
      },
      45000,
    );
  }
  async imageStatus(id: string): Promise<GrsTask> {
    if (this.service.protocol !== "grsai" || !/^[a-zA-Z0-9_-]{1,200}$/.test(id))
      throw new AppError("API_IMAGE_TASK", "云端任务标识无效。");
    return this.request(`/api/result?id=${encodeURIComponent(id)}`);
  }
  private replay = new WeakMap<ToolCall[], Replay>();
  async executeToolStep(step: ToolStep, signal?: ChatStopSignal): Promise<{text: string; toolCalls: ToolCall[]}> {
    const service = validateApiService(this.service);
    const model = service.models.find(m => m.id === step.modelId && m.capabilities.includes("chat"));
    if (!model || service.protocol === "grsai")
      throw new AppError("API_MODEL", "请使用支持工具调用的对话模型。");
    const level = step.thinkingLevel ?? DEFAULT_CHAT_THINKING_LEVEL;
    if (!isChatThinkingLevel(level)) throw new AppError("API_THINKING", "思考强度无效。");
    if (!Array.isArray(step.messages) || step.messages.length > 260 ||
        !step.messages.some(m => m.role === "user") ||
        step.messages.some(m => !["system","user","assistant","tool"].includes(m.role) ||
          typeof m.text !== "string" || m.text.length > (m.role === "tool" ? 160000 : m.role === "system" ? 110000 : 20000) ||
          (!m.text.trim() && !m.toolCalls?.length) ||
          (m.images && (!Array.isArray(m.images) || m.images.length > 4 || !["user","tool"].includes(m.role)))))
      throw new AppError("API_MESSAGES", "工具对话格式或长度不正确。");
    const images = step.messages.flatMap(m => m.images ?? []);
    if (images.length && (!model.capabilities.includes("vision") || !step.uploadConsent ||
        images.length > 16 || images.some(url => typeof url !== "string" || url.length > 25 * 1024 * 1024 ||
        !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url))))
      throw new AppError("API_VISION", "请检查看图能力、附图数量或图片授权。");
    const google = service.protocol === "google-genai";
    const path = google
      ? `/models/${encodeURIComponent(step.modelId.replace(/^models\//, ""))}:generateContent`
      : "/chat/completions";
    const thinking = chatThinkingOptions(service, step.modelId, level);
    const prepared = thinking.guidance && step.thinkingLevel !== undefined
      ? {...step,messages:[{role:"system" as const,text:thinking.guidance},...step.messages]} : step;
    const data = await this.request(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...toolBody(prepared, google, this.replay), ...thinking.parameters }),
    }, 180000, undefined, undefined, signal);
    const message = data?.choices?.[0]?.message;
    const parts = google ? data?.candidates?.[0]?.content?.parts : message?.content;
    const text = typeof parts === "string" ? parts : Array.isArray(parts) ?
      parts.filter(p => !p.thought && typeof p.text === "string").map(p => p.text).join("") : "";
    const raw = google ? (parts ?? []).filter((p: any) => p.functionCall) : message?.tool_calls ?? [];
    if (Array.isArray(raw) && !raw.length && !text.trim()) throw emptyReply(data);
    const invalid = () => new AppError("API_CHAT_RESPONSE", "模型返回的文本或工具调用格式不正确。");
    if (!Array.isArray(raw) || raw.length > 32 || text.length > 20000)
      throw invalid();
    const ids = new Set<string>();
    const toolCalls = raw.map((entry, i): ToolCall => {
      const fn = google ? entry?.functionCall : entry?.function;
      const id = google ? fn?.id ?? `generated-${step.messages.length}-${i}` : entry?.id;
      let args = google ? fn?.args ?? {} : fn?.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { throw invalid(); }
      }
      if (!args || typeof args !== "object" || Array.isArray(args) || typeof id !== "string" ||
          !id || ids.has(id) || typeof fn?.name !== "string" || !/^[\w-]{1,100}$/.test(fn.name))
        throw invalid();
      ids.add(id);
      return {id, name: fn.name, arguments: args};
    });
    if (toolCalls.length) this.replay.set(toolCalls, google ? {parts} : {reasoning: message.reasoning_content});
    return {text, toolCalls};
  }

  async execute(
    request: UnifiedApiRequest,
    onProgress?: (progress: ChatProgress) => void,
    signal?: ChatStopSignal,
  ): Promise<UnifiedApiResult> {
    if (request.kind !== "chat")
      throw new AppError(
        "API_EXECUTION_PENDING",
        "统一 API 图像执行尚未接入，本次没有发出请求。",
      );
    const service = validateApiService(this.service);
    if (
      !service.models.some(
        (model) =>
          model.id === request.modelId && model.capabilities.includes("chat"),
      )
    )
      throw new AppError("API_MODEL", "请先保存模型，并将模型能力设为 LLM。");
    if (request.images?.length)
      throw new AppError(
        "API_VISION_PENDING",
        "当前提示词入口仅支持文本，请先移除图片。",
      );
    const model = service.models.find((item) => item.id === request.modelId)!;
    if (
      !Array.isArray(request.messages) ||
      !request.messages.length ||
      request.messages.length > 40 ||
      request.messages.some(
        (message) =>
          !message ||
          !["system", "user", "assistant"].includes(message.role) ||
          typeof message.text !== "string" ||
          !message.text.trim() ||
          message.text.length > (message.role === "system" ? 110000 : 20000) ||
          (message.images !== undefined &&
            (!Array.isArray(message.images) ||
              message.images.length > 4 ||
              message.role !== "user" ||
              message.images.some(
                (image) =>
                  typeof image !== "string" ||
                  image.length > 25 * 1024 * 1024 ||
                  !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image),
              ))),
      ) ||
      request.messages.reduce(
        (total, message) => total + message.text.length,
        0,
      ) > 200000 ||
      !request.messages.some((message) => message.role === "user")
    )
      throw new AppError(
        "API_MESSAGES",
        "请输入有效文本，每条最多 20,000 字，对话与 SKILL 总计最多 200,000 字。",
      );
    const imageCount = request.messages.reduce(
      (n, m) => n + (m.images?.length ?? 0),
      0,
    );
    if (imageCount > 12)
      throw new AppError(
        "API_IMAGES",
        "本轮上下文最多包含 12 张附图，请新建对话。",
      );
    if (
      imageCount &&
      (!model.capabilities.includes("vision") || !request.uploadConsent)
    )
      throw new AppError(
        "API_VISION",
        "请选用已标记“看图”能力的 LLM，并通过发送按钮提交附图。",
      );
    let path = "/chat/completions";
    const thinkingLevel = request.thinkingLevel ?? DEFAULT_CHAT_THINKING_LEVEL;
    if (!isChatThinkingLevel(thinkingLevel))
      throw new AppError("API_THINKING", "请选择有效的思考强度。");
    const thinking = chatThinkingOptions(
      service,
      request.modelId,
      thinkingLevel,
    );
    let messages = request.messages;
    if (request.thinkingLevel !== undefined && thinking.guidance) {
      const systemIndex = messages.findIndex(
        (message) => message.role === "system",
      );
      if (systemIndex < 0 && messages.length < 40) {
        messages = [{ role: "system", text: thinking.guidance }, ...messages];
      } else {
        const index =
          systemIndex >= 0
            ? systemIndex
            : messages.findIndex((message) => message.role === "user");
        messages = messages.map((message, i) =>
          i === index
            ? { ...message, text: message.text + "\n\n" + thinking.guidance }
            : message,
        );
      }
    }
    let body: unknown = {
      model: request.modelId,
      messages: messages.map((message) => ({
        role: message.role,
        content: message.images?.length
          ? [
              { type: "text", text: message.text },
              ...message.images.map((url) => ({
                type: "image_url",
                image_url: { url, detail: "high" },
              })),
            ]
          : message.text,
      })),
      stream: Boolean(onProgress),
      ...thinking.parameters,
    };
    if (service.protocol === "google-genai") {
      path = `/models/${encodeURIComponent(request.modelId.replace(/^models\//, ""))}:${onProgress ? "streamGenerateContent?alt=sse" : "generateContent"}`;
      const system = messages
        .filter((message) => message.role === "system")
        .map((message) => message.text)
        .join("\n");
      body = {
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: messages
          .filter((message) => message.role !== "system")
          .map((message) => ({
            role: message.role === "assistant" ? "model" : "user",
            parts: [
              { text: message.text },
              ...(message.images ?? []).map((url) => ({
                inlineData: {
                  mimeType: "image/png",
                  data: url.slice("data:image/png;base64,".length),
                },
              })),
            ],
          })),
        ...thinking.parameters,
      };
    }
    const data = await this.request(
      path,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(onProgress ? { Accept: "text/event-stream" } : {}),
        },
        body: JSON.stringify(body),
      },
      onProgress || thinking.parameters || request.thinkingLevel !== undefined
        ? 180000
        : 90000,
      undefined,
      onProgress,
      signal,
    );
    const content = data?.choices?.[0]?.message?.content;
    const text =
      typeof data?.streamedText === "string"
        ? data.streamedText
        : service.protocol === "google-genai"
          ? data?.candidates?.[0]?.content?.parts
              ?.filter(
                (part: any) => !part.thought && typeof part.text === "string",
              )
              .map((part: any) => part.text)
              .join("")
          : typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .filter((part: any) => typeof part?.text === "string")
                  .map((part: any) => part.text)
                  .join("")
              : undefined;
    if (typeof text !== "string" || !text.trim()) throw emptyReply(data);
    if (text.length > 20000)
      throw new AppError(
        "API_CHAT_SIZE",
        "模型输出超过 20,000 字，请缩短要求后重试。",
      );
    return { kind: "text", text };
  }
}

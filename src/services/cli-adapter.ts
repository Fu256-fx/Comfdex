import type { CliBridgeConfig } from "../types";
import type { ChatProgress, ChatStopSignal } from "../core/prompt-chat";
import { isCliEngine, requireCli } from "../core/cli-config";
import { AppError } from "../core/errors";
import type { CliBridge } from "../host/platform";
import type { ToolCall, ToolMessage, ToolStep, UnifiedApiRequest } from "./api-center";

type ChatRequest = Extract<UnifiedApiRequest, { kind: "chat" }>;
type ToolResponse = { text: string; toolCalls: ToolCall[] };
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

export function parseCliToolResponse(raw: string, step = 1): ToolResponse {
  const text = raw.trim();
  const fallback = { text, toolCalls: [] };
  const body = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? text;
  try {
    const data: unknown = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
    if (!object(data) || !Array.isArray(data.toolCalls) ||
        (data.text !== undefined && typeof data.text !== "string")) return fallback;
    const toolCalls: ToolCall[] = [];
    for (const call of data.toolCalls) {
      if (!object(call) || typeof call.name !== "string" || !/^[a-z][a-z0-9_]*$/.test(call.name)
          || !object(call.arguments)) return fallback;
      toolCalls.push({ id: "cli-" + step + "-" + toolCalls.length, name: call.name, arguments: call.arguments });
    }
    return { text: String(data.text ?? "").trim(), toolCalls };
  } catch {
    return fallback;
  }
}

function schema(field: Record<string, unknown>): string {
  if (Array.isArray(field.enum)) return field.enum.join("|");
  if (object(field.items)) return "[" + schema(field.items) + "]";
  if (!object(field.properties)) return String(field.type ?? "object");
  const required = Array.isArray(field.required) ? field.required : [];
  return "{" + Object.entries(field.properties).map(([key, spec]) =>
    key + (required.includes(key) ? ":" : "?:") + (object(spec) ? schema(spec) : "any")
  ).join(",") + "}";
}

export class CliAdapter {
  private step = 0;
  constructor(private config: CliBridgeConfig, private run: CliBridge["run"]) {}

  private async invoke(input: Pick<ToolStep, "modelId" | "messages" | "uploadConsent">,
                       instruction: string, signal?: ChatStopSignal) {
    requireCli(this.config);
    if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
    if (!isCliEngine(input.modelId)) throw new AppError("CLI_ENGINE", "请选择本地 CLI。");
    const images: string[] = [];
    const latest = [...input.messages].reverse().find(m =>
      m.role === "tool" && m.name === "ps_capture_preview" && m.images?.length);
    const history = input.messages.map((m: ToolMessage) => {
      const { images: attached, ...message } = m;
      if (!attached?.length || (m.role !== "user" && m !== latest)) return message;
      if (!input.uploadConsent) throw new AppError("CLI_IMAGE", "请确认发送附图。");
      return { ...message, images: attached.map(url => images.push(url)) };
    });
    const prompt = "对话记录（附图按序编号）\n" + JSON.stringify(history) + "\n" + instruction;
    const text = (await this.run({config:this.config, engine:input.modelId, prompt, images}, signal)).trim();
    if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
    if (!text) throw new AppError("CLI_EMPTY", "CLI 未返回内容。");
    return text;
  }

  async executeChat(request: ChatRequest, onProgress?: (event: ChatProgress) => void, signal?: ChatStopSignal) {
    onProgress?.({phase:"thinking"});
    const text = await this.invoke(request, "请直接回复最后一条用户消息。", signal);
    onProgress?.({phase:"answer", delta:text});
    return { kind:"text" as const, text };
  }

  async executeToolStep(step: ToolStep, signal?: ChatStopSignal): Promise<ToolResponse> {
    if (!step.tools.length) {
      const text = await this.invoke(step, "请直接用中文简短总结，不调用工具。", signal);
      return {text, toolCalls:[]};
    }
    const tools = step.tools.map(t => t.name + schema(t.parameters) + " " + t.description).join("\n");
    const instruction = "可用工具（? 表示可选）\n" + tools +
      '\n由 Comfdex 执行工具。只返回一个 JSON 对象，如 {"text":"查看文档","toolCalls":[{"name":"ps_document","arguments":{"action":"listDocuments"}}]}。完成时将答复写入 text，toolCalls 设为 []。';
    return parseCliToolResponse(await this.invoke(step, instruction, signal), ++this.step);
  }
}

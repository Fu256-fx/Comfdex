import type { CliBridgeConfig, CliEngineId } from "../types";
import type { ChatProgress, ChatStopSignal } from "../core/prompt-chat";
import { isCliEngine, requireCli, validCliModel, cliDefault } from "../core/cli-config";
import { AppError } from "../core/errors";
import type { CliWork } from "../core/cli-config";
import type { CliBridge } from "../host/platform";
import type { ToolMessage, ToolStep, UnifiedApiRequest } from "./api-center";

type ChatRequest = Extract<UnifiedApiRequest, { kind: "chat" }>;
export class CliAdapter {
  constructor(private config: CliBridgeConfig, private run: CliBridge["run"], private engine?: CliEngineId) {}

  private async invoke(input: Pick<ToolStep, "modelId" | "messages" | "uploadConsent" | "thinkingLevel">,
                       instruction: string, signal?: ChatStopSignal, work?: CliWork) {
    requireCli(this.config);
    if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
    const engine = this.engine ?? input.modelId;
    if (!isCliEngine(engine)) throw new AppError("CLI_ENGINE", "请选择本地 CLI。");
    const model = this.engine ? input.modelId : cliDefault(this.config,engine);
    if (this.engine && !validCliModel(model)) throw new AppError("CLI_MODEL", "请选择 CLI 模型。");
    const level = input.thinkingLevel;
    const effort = level === "off" ? "default" : level ?? this.config.effort;
    const config = {...this.config, engine, model, effort};
    const images: string[] = [];
    const history = input.messages.map((m: ToolMessage) => {
      const { images: attached, toolCallId: _tid, ...rest } = m;
      const compact: Record<string, unknown> = { ...rest };
      if (compact.text === "" && (compact.toolCalls || m.role === "tool")) delete compact.text;
      if (!attached?.length || m.role !== "user") return compact;
      if (!input.uploadConsent) throw new AppError("CLI_IMAGE", "请确认发送附图。");
      return { ...compact, images: attached.map(url => images.push(url)) };
    });
    const prompt = (level === "off" ? "请直接回答，尽量减少内部分析。\n" : "") + "对话记录（附图按序编号）\n" + JSON.stringify(history) + "\n" + instruction;
    const text = (await this.run({config, engine, prompt, images, ...(work && {work})}, signal)).trim();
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

  // One invocation per user turn. Only requests from the registered MCP
  // transport can cause edits. Treat even JSON-looking stdout as ordinary text.
  async executeWork(step:ToolStep,call:CliWork["call"],signal?:ChatStopSignal) {
    return this.invoke(step,
      "请通过 comfdex MCP 工具完成用户最后一条任务。仅使用本轮提供的工具，不调用终端、浏览器或其他服务。无法连接工具时明确说明，不要模拟工具调用。用中文直接回复用户。",
      signal,{tools:step.tools,call});
  }
}

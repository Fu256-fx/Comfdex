import type { ChatThinkingLevel } from "../core/prompt-chat";
import type { ApiService } from "./api-center";
import { isDeepSeekEndpoint } from "./deepseek";

const guidance: Record<ChatThinkingLevel, string> = {
  off: "本次直接给出可用的答案，尽量减少内部分析。",
  low: "本次做简短的必要检查，优先给出可直接使用的答案。",
  medium: "本次适度分析，检查关键条件后给出答案。",
  high: "本次认真检查约束、上下文和参考素材，确认答案完整且一致后再回复。",
  xhigh: "本次充分分析并逐项核对约束、上下文和参考素材，复核答案后再回复。",
};

type ThinkingOptions = {
  parameters?: Record<string, unknown>;
  guidance?: string;
  approximate?: true;
};

export function chatThinkingOptions(
  service: ApiService,
  modelId: string,
  level: ChatThinkingLevel,
): ThinkingOptions {
  const model = modelId.toLowerCase().replace(/^models\//, "");
  const host = new URL(service.baseUrl).hostname;
  if (service.protocol === "openai-compatible") {
    if (
      ["token-plan.maas.qianwenaiapi.com", "maas.qianwenaiapi.com"].includes(
        host,
      ) &&
      /^qwen4(?:\.0)?-max(?:-preview)?$/.test(model)
    )
      return {
        parameters:
          level === "off"
            ? { enable_thinking: false }
            : { reasoning_effort: level },
      };
    if (
      isDeepSeekEndpoint(service.baseUrl) &&
      /^(deepseek-v4-pro|deepseek-flash)$/.test(model)
    )
      return {
        parameters: {
          reasoning_effort:
            level === "off" ? "none" : level === "xhigh" ? "max" : level,
        },
      };
    if (
      host === "api.openai.com" &&
      /^gpt-5\.(2|4)(-\d{4}-\d{2}-\d{2})?$/.test(model)
    )
      return {
        parameters: { reasoning_effort: level === "off" ? "none" : level },
      };
  }
  if (
    service.protocol === "google-genai" &&
    host === "generativelanguage.googleapis.com"
  ) {
    if (
      /^gemini-3(?:-pro-preview|-flash-preview|\.1-pro-preview|\.1-flash-lite)$/.test(
        model,
      )
    ) {
      const thinkingLevel =
        level === "off"
          ? model.includes("flash")
            ? "MINIMAL"
            : "LOW"
          : level === "low"
            ? "LOW"
            : "HIGH";
      return {
        parameters: { generationConfig: { thinkingConfig: { thinkingLevel } } },
        ...(level === "off" || level === "xhigh"
          ? { guidance: guidance[level], approximate: true }
          : {}),
      };
    }
    if (/^gemini-2\.5-(pro|flash|flash-lite)$/.test(model)) {
      const pro = model === "gemini-2.5-pro";
      const thinkingBudget =
        level === "off"
          ? pro
            ? 128
            : 0
          : level === "low"
            ? 512
            : level === "high"
              ? 8192
              : pro
                ? 32768
                : 24576;
      return {
        parameters: {
          generationConfig: { thinkingConfig: { thinkingBudget } },
        },
        ...(pro && level === "off"
          ? { guidance: guidance[level], approximate: true }
          : {}),
      };
    }
  }
  return { guidance: guidance[level] };
}

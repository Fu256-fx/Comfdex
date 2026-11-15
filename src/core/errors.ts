export class AppError extends Error {
  cause?: unknown;
  constructor(
    public code: string,
    message: string,
    public retryable = false,
  ) {
    super(message);
    this.name = "AppError";
  }
}
export function readableError(error: unknown): string {
  if (error instanceof AppError) return error.message;
  const details =
    error && typeof error === "object"
      ? (error as { name?: unknown; message?: unknown })
      : undefined;
  if (details?.name === "AbortError")
    return "请求已停止或超时，请检查服务地址后重试。";
  const message = typeof error === "string" ? error : details?.message;
  if (typeof message === "string" && message.trim())
    return message
      .trim()
      .slice(0, 300)
      .replace(/\bBearer\s+\S+/gi, "Bearer [已隐藏]")
      .replace(/\bsk-[a-zA-Z0-9_-]+/g, "[Key 已隐藏]");
  return "操作未完成，请检查连接或重新尝试。";
}

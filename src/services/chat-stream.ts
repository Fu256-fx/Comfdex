import { DecodeUTF8 } from "fflate";
import { AppError } from "../core/errors";
import type { ChatProgress, ChatStopSignal } from "../core/prompt-chat";
import { imageServiceError } from "./image-errors";

export async function readChatStream(
  response: Response,
  google: boolean,
  onProgress: (progress: ChatProgress) => void,
  maxChars: number,
  signal?: ChatStopSignal,
): Promise<string> {
  let buffer = "";
  let data: string[] = [];
  let text = "";
  let received = 0;
  let frames = 0;
  let done = false;
  let thinking = false;
  let jsonBody: string | undefined;

  function event(final: boolean) {
    const payload = data.join("\n");
    if (!payload.trim()) {
      data = [];
      return;
    }
    if (payload.trim() === "[DONE]") {
      data = [];
      done = true;
      return;
    }
    let value;
    try {
      value = JSON.parse(payload);
    } catch {
      if (!final) return;
      throw new AppError("API_CHAT_STREAM", "模型返回的流式数据格式有误。");
    }
    data = [];
    frames++;
    if (value?.error || value?.base_resp?.status_code)
      throw (
        imageServiceError(value) ??
        new AppError("API_PROVIDER", "模型服务在回复途中返回了错误。")
      );

    const choice = value?.choices?.[0];
    const candidate = value?.candidates?.[0];
    if (value?.promptFeedback?.blockReason || choice?.message?.refusal || choice?.delta?.refusal ||
        choice?.finish_reason === "content_filter" ||
        ["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "RECITATION"].includes(candidate?.finishReason))
      throw new AppError("API_CHAT_RESPONSE", "模型拒绝了本次请求。");
    const parts = Array.isArray(candidate?.content?.parts)
      ? candidate.content.parts
      : [];
    const delta = choice?.delta ?? choice?.message;
    const content = google
      ? parts.filter((part: any) => !part?.thought)
      : delta?.content;
    const answer =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((part: any) => typeof part?.text === "string")
              .map((part: any) => part.text)
              .join("")
          : "";
    if (answer) {
      if (text.length + answer.length > 20000)
        throw new AppError(
          "API_CHAT_SIZE",
          "模型输出超过 20,000 字，请缩短要求后重试。",
        );
      text += answer;
      onProgress({ phase: "answer", delta: answer });
    } else if (
      delta?.reasoning_content ||
      delta?.reasoning ||
      parts.some((part: any) => part?.thought && part.text)
    ) {
      thinking = true;
      onProgress({ phase: "thinking" });
    }
    done = Boolean(
      google
        ? candidate?.finishReason
        : choice?.finish_reason || (choice?.message && answer),
    );
  }

  function feed(chunk: string, final = false) {
    received += chunk.length;
    if (received > maxChars)
      throw new AppError(
        "API_RESPONSE_SIZE",
        "API 响应超过大小限制，已停止处理。",
      );
    const input = buffer + chunk;
    if (
      jsonBody !== undefined ||
      (!frames && !data.length && input.trimStart().startsWith("{"))
    ) {
      jsonBody = (jsonBody ?? buffer) + chunk;
      buffer = "";
      if (final) {
        data.push(jsonBody);
        event(true);
      }
      return;
    }
    const lines = input.split(/\r\n|\n|\r(?!$)/);
    buffer = lines.pop() ?? "";
    if (final) lines.push(buffer.replace(/\r$/, ""), "");
    for (const line of lines) {
      if (done) break;
      if (!line) event(true);
      else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
        // Some compatible endpoints delimit complete JSON chunks with a single line break.
        event(false);
      }
    }
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.body?.getReader?.();
  } catch {
    /* Older host runtimes may only expose a buffered body. */
  }
  if (!reader) {
    feed(await response.text(), true);
  } else {
    const readerRef = reader;
    const decoder = new DecodeUTF8((chunk) => feed(chunk));
    const stopReading = () => {
      try {
        void Promise.resolve(readerRef.cancel()).catch(() => {});
      } catch {
        /* The reader may already be closed. */
      }
    };
    let exhausted = false;
    signal?.addEventListener("abort", stopReading, { once: true });
    try {
      while (!done && !signal?.aborted) {
        const part = await reader.read();
        if (part.done) {
          exhausted = true;
          decoder.push(new Uint8Array(), true);
          feed("", true);
          break;
        }
        const value: unknown = part.value;
        if (typeof value === "string") feed(value);
        else if (ArrayBuffer.isView(value))
          decoder.push(
            new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
          );
        else if (value instanceof ArrayBuffer)
          decoder.push(new Uint8Array(value));
      }
    } finally {
      signal?.removeEventListener("abort", stopReading);
      if (!exhausted) stopReading();
      reader.releaseLock?.();
    }
    if (!received && !signal?.aborted) {
      // Reuse the response when the host only exposes the data through text().
      const buffered = await response.text().catch(() => "");
      if (buffered) feed(buffered, true);
    }
  }
  if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
  if (!text.trim())
    throw new AppError(
      "API_CHAT_EMPTY_STREAM",
      !received
        ? "服务结束了连接，插件没有收到流式数据。"
        : thinking
          ? "服务在推理后结束了连接，未返回可显示的正文。"
          : "服务结束了流式回复，未返回可识别的正文。",
      true,
    );
  if (!done)
    throw new AppError("API_CHAT_STREAM", "模型服务提前结束了流式回复。", true);
  return text;
}

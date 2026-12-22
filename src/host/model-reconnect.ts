import { AppError } from "../core/errors";
import type { ChatProgress, ChatStopSignal } from "../core/prompt-chat";

const defaultDelays = [1000, 2000, 4000, 8000, 16000];
const cliDelays = [1500, 3000];
const transientApi = new Set([
  "API_NETWORK", "API_TIMEOUT", "API_PROVIDER_TIMEOUT", "API_GATEWAY",
  "API_NO_RESPONSE", "API_CHAT_EMPTY_STREAM",
]);
// Only transient CLI errors may retry; proxy errors always fail immediately.
const transientCli = new Set([
  "CLI_EMPTY", "CLI_TIMEOUT",
]);

function check(signal?: ChatStopSignal) {
  if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
}

function wait(ms: number, signal?: ChatStopSignal) {
  check(signal);
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      if (signal?.aborted) reject(new AppError("CHAT_STOPPED", "已停止回复。"));
      else resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

// Only repeat the current inference. A tool action or a streamed answer must never be replayed.
export async function withModelReconnect<T>(
  request: (report: (event: ChatProgress) => void) => Promise<T>,
  progress: (event: ChatProgress) => void,
  signal?: ChatStopSignal,
  options?: { mode?: "api" | "cli"; delays?: number[] },
) {
  const mode = options?.mode ?? "api";
  const retryable = mode === "cli" ? transientCli : transientApi;
  const delays = options?.delays ?? (mode === "cli" ? cliDelays : defaultDelays);
  let answered = false;
  for (let attempt = 0; ; attempt++) {
    check(signal);
    try {
      return await request(event => {
        if (event.phase === "answer" && event.delta) answered = true;
        progress(event);
      });
    } catch (error) {
      check(signal);
      if (answered || !(error instanceof AppError) || !retryable.has(error.code)) throw error;
      if (attempt === delays.length)
        throw new AppError(error.code, `重连 ${delays.length} 次仍未收到回复。` + error.message);
      progress({ phase: "reconnect", attempt: attempt + 1, max: delays.length });
      await wait(delays[attempt], signal);
    }
  }
}

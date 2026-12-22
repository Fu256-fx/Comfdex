import { AppError } from "./errors";

export const PROXY_NO_BYPASS = "localhost,127.0.0.1,::1";

// An absent setting is the legacy mode. A present but unusable setting must
// survive restoration as blocked so corruption cannot silently enable direct access.
export function proxyAddress(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  const parts = /^(?:http:\/\/)?(localhost|[a-z0-9.-]+):([0-9]{1,5})\/?$/i.exec(raw);
  if (parts && Number(parts[2]) >= 1 && Number(parts[2]) <= 65535) {
    try {
      const url = new URL("http://" + parts[1] + ":" + parts[2]);
      if (url.hostname === parts[1].toLowerCase())
        return "http://" + url.hostname + ":" + Number(parts[2]);
    } catch { /* Invalid hostname */ }
  }
  throw new AppError("PROXY_INVALID", "请输入 HTTP 代理地址和端口，例如 127.0.0.1:7890。");
}

export function restoreProxy(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  try { return proxyAddress(value); } catch { return "invalid"; }
}

/** Validate a configured proxy before running a CLI; allows absent proxy, blocks damaged config. */
export function requireValidProxy(proxy?: string): string | undefined {
  if (proxy === undefined || proxy === "") return undefined;
  return proxyAddress(proxy);
}

export function requireCliProxy(proxy?: string): string {
  if (!proxy) throw new AppError("PROXY_REQUIRED", "请先在网络设置中启用独立代理。");
  return proxyAddress(proxy);
}

/** Build child-process proxy env vars without affecting OS or Photoshop network settings. */
export function cliProxyEnv(
  base: Record<string, string | undefined>,
  proxy?: string,
  profile?: {engine: string; dir: string},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, PYTHONUTF8: "1" };
  const address = requireValidProxy(proxy);
  if (!address) return env;
  const managed = new Set(["http_proxy", "https_proxy", "all_proxy", "grpc_proxy_exp", "grpc_proxy", "no_proxy", "no_grpc_proxy", "node_use_env_proxy"]);
  for (const key of Object.keys(env)) {
    if (managed.has(key.toLowerCase()) ||
        /^(?:OPENAI_(?:BASE_URL|API_BASE)|CODEX_(?:HOME|API_BASE_URL|PROXY.*)|ANTHROPIC_(?:BASE_URL|GATEWAY_URL)|CLAUDE_CONFIG_DIR|CLAUDE_CODE_(?:USE_.*|.*BASE_URL|.*PROXY.*)|AGY_LLM_GATEWAY_.*|ANTIGRAVITY_(?:GEMINI_DIR|APP_DATA_DIR|CONFIG_REL_DIR|OPEN_URL)|GOOGLE_GEMINI_BASE_URL|GEMINI_API_BASE_URL|NODE_OPTIONS)$/i.test(key)) delete env[key];
  }
  if (profile?.engine === "agy") {
    env.USERPROFILE = env.HOME = profile.dir;
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
    env.AGY_CLI_NONINTERACTIVE_HEADLESS = "1";
    env.ANTIGRAVITY_REMOTE_OOB_AUTH = "1";
  }
  if (profile?.engine === "claude") env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.HTTP_PROXY = address;
  env.HTTPS_PROXY = address;
  env.ALL_PROXY = address;
  env.GRPC_PROXY_EXP = address;
  env.GRPC_PROXY = address;
  env.NODE_USE_ENV_PROXY = "1";
  env.NO_GRPC_PROXY = env.NO_PROXY = PROXY_NO_BYPASS;
  return env;
}

import { agyBase, agyModels, agyTier } from "./agy";
import type { CliBridgeConfig, CliEngineId, CliEffort } from "../types";
import { AppError } from "./errors";
import { decodeBase64 } from "./base64";

export const CLI_ENGINES = ["codex", "agy", "claude"] as const;
export const CLI_LABELS = { codex: "Codex", agy: "AGY", claude: "Claude" };
export const CLI_EFFORTS: Record<CliEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高",
};
export const CLI_TIMEOUT = 600000;
// ComfyUI can legitimately poll for 45 minutes. Leave time for taking the
// snapshot and writing layers, then let the CLI finish before the 1h UI limit.
export const CLI_WORK_TIMEOUT = 55 * 60 * 1000;
const MCP_TOOL_TIMEOUT_SECONDS = 50 * 60;
// Windows PowerShell 5 otherwise decodes redirected stdin using the OEM code page.
export const CLI_POWERSHELL = `
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = $utf8
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$program = $args[0]
$params = $args[1..($args.Length - 1)]
& $program @params
if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }
`;
export type CliDetection = { engine: CliEngineId; path: string }[];
export interface CliWork {
  tools: import("../services/api-center").ToolDefinition[];
  call: (call:import("../services/api-center").ToolCall) => Promise<{text:string;images?:string[];isError:boolean}>;
}
export interface CliRequest {
  work?: CliWork;
  config: CliBridgeConfig;
  engine: CliEngineId;
  prompt: string;
  images: string[];
  proxy?: string;
}

export function isCliEngine(value: unknown): value is CliEngineId {
  return CLI_ENGINES.some(id => id === value);
}

export const cliServiceId = (engine: CliEngineId) => "cli:" + engine;
export function cliServiceEngine(id: unknown) {
  if (typeof id !== "string" || !id.startsWith("cli:")) return;
  const engine = id.slice(4);
  return isCliEngine(engine) ? engine : undefined;
}

export function validCliModel(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.:/@+-]{0,199}$/.test(id);
}

export function cliDefault(config: CliBridgeConfig, engine: CliEngineId) {
  return (config.engine === engine ? config.model : config.preferredModels?.[engine]) || "";
}

export function switchCli(config: CliBridgeConfig, engine: CliEngineId): CliBridgeConfig {
  const preferredModels = {...config.preferredModels, [config.engine]:config.model || ""};
  return {...config, engine, preferredModels, model:preferredModels[engine] || ""};
}

const trimmed = (value: unknown) => typeof value === "string" ? value.trim() : "";
const cleanPath = (value: unknown) => trimmed(value).replace(/^"(.+)"$/, "$1");
export function normalizeCliConfig(value?: Partial<CliBridgeConfig> | null): CliBridgeConfig {
  const commands: CliBridgeConfig["commands"] = {};
  for (const id of CLI_ENGINES) {
    const path = cleanPath(value?.commands?.[id]);
    if (path) commands[id] = path;
  }
  const preferredModels: CliBridgeConfig["preferredModels"] = {};
  const savedModels: CliBridgeConfig["savedModels"] = {};
  for (const id of CLI_ENGINES) {
    const selected = value?.preferredModels?.[id];
    if (validCliModel(selected)) preferredModels[id] = id === "agy" ? agyBase(selected) : selected;
    const list = value?.savedModels?.[id];
    if (Array.isArray(list) && list.length) {
      const models = new Map<string, import("../services/api-center").ApiModel>();
      for (const item of list.slice(0, 500)) {
        if (!validCliModel(item?.id)) continue;
        models.set(item.id, {
          ...(id === "agy" && Array.isArray(item.agyLevels) && {agyLevels:item.agyLevels}),
          id:item.id, label:trimmed(item.label).slice(0,160) || item.id,
          capabilities:Array.isArray(item.capabilities) && item.capabilities.includes("vision") ? ["chat","vision"] : ["chat"],
        });
      }
      if (models.size) savedModels[id] = id === "agy" ? agyModels([...models.values()]) : [...models.values()];
    }
  }
  const current = trimmed(value?.model);
  const oldAgy = value?.engine === "agy" ? current : value?.preferredModels?.agy;
  if (validCliModel(oldAgy) && agyTier(oldAgy) && !savedModels.agy?.some(m => m.id === agyBase(oldAgy) && m.agyLevels?.length))
    savedModels.agy = agyModels([...(savedModels.agy ?? []),{id:oldAgy,label:oldAgy,capabilities:["chat","vision"]}]);
  const effort = value?.effort;
  return {
    enabled: value?.enabled === true,
    engine: isCliEngine(value?.engine) ? value.engine : "codex",
    effort: typeof effort === "string" && Object.prototype.hasOwnProperty.call(CLI_EFFORTS, effort)
      ? effort : "default",
    model: value?.engine === "agy" ? agyBase(current) : current,
    workingDirectory: cleanPath(value?.workingDirectory),
    commands,
    ...(Object.keys(preferredModels).length && {preferredModels}),
    ...(Object.keys(savedModels).length && {savedModels}),
  };
}

export function validateCliConfig(config: CliBridgeConfig) {
  if (config.model && !validCliModel(config.model))
    throw new AppError("CLI_MODEL", "请检查模型名。");
  for (const path of Object.values(config.commands ?? {})) {
    if (path && (!/^[a-z]:[\\/].+\.(exe|cmd|bat|ps1)$/i.test(path) || /["%\x00-\x1f]/.test(path)))
      throw new AppError("CLI_PATH", "请填写 CLI 文件的完整路径。");
  }
  if (config.workingDirectory && (!/^[a-z]:[\\/]/i.test(config.workingDirectory) || /["\x00-\x1f]/.test(config.workingDirectory)))
    throw new AppError("CLI_PATH", "请填写工作目录的完整路径。");
}

export function requireCli(config?: CliBridgeConfig): asserts config is CliBridgeConfig {
  if (config?.enabled !== true) throw new AppError("CLI_DISABLED", "本地 CLI 已关闭。");
  validateCliConfig(config);
}

// Chat denies MCP tools; AGY Work sends images over ACP and denies local file reads.
export const agySettings = (work:boolean) => JSON.stringify({
  toolPermission:"request-review",
  permissions:{
    deny:["command(*)","write_file(*)","read_url(*)","execute_url(*)","download_url(*)",
      ...(work ? ["read_file(*)"] : ["mcp(*)"])],
  },
});
export const AGY_SETTINGS = agySettings(false);
export function buildCliArgs(engine: CliEngineId, config: CliBridgeConfig, images: string[] = [], outputFile?: string, policyFile = "comfdex-settings.json") {
  validateCliConfig(config);
  const codex = engine === "codex";
  const args = codex
    ? ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral",
       "--ignore-user-config", "-c", "web_search=disabled", "-c", "mcp_servers={}",
       "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
       "--disable", "shell_tool", "--disable", "unified_exec"]
    : engine === "agy"
      ? ["--print=", "--input-format", "stream-json", "--output-format", "stream-json",
         "--disable-slash-commands", "--mode", "plan", "--sandbox", "--settings", policyFile]
      : ["-p", "--output-format", "text", "--strict-mcp-config", "--setting-sources=",
         "--disable-slash-commands", "--no-session-persistence", "--permission-mode", "dontAsk",
         images.length ? "--tools=Read" : "--tools="];
  if (config.model) args.push(codex ? "-m" : "--model", config.model);
  // AGY's tiered models encode effort directly in the model ID.
  if (config.effort && config.effort !== "default" &&
      !(engine === "agy" && (agyTier(config.model || "") || /^gemini-pro-orchestrator(?:-|$)/.test(config.model || "")))) {
    if (codex) args.push("-c", "model_reasoning_effort=" + config.effort);
    else args.push("--effort", config.effort);
  }
  if (codex) {
    for (const image of images) args.push("-i", image);
    if (outputFile) args.push("-o", outputFile);
    args.push("-");
  }
  return args;
}

export function cliInvocation(request: CliRequest, paths: string[], output: string) {
  const { engine, config, prompt } = request;
  requireCli(config);
  if (request.work && engine === "agy") {
    return {args:["acp","--sandbox","--disable-telemetry","--include-default-customizations=false"],prompt};
  }
  const policy = output.replace(/[^\\/]*$/, "comfdex-settings.json");
  const attached = paths.length && engine !== "codex"
    ? prompt + "\n请按顺序读取附图：\n" + paths.map(file => engine === "agy" ? "@" + file.replace(/\\/g,"/") : file).join("\n")
    : prompt;
  const args = buildCliArgs(engine, config, paths, output, policy);
  if (request.work) {
    const folder = output.replace(/[^\\/]*$/, "").replace(/\\/g,"/");
    if (!folder || /['"%\r\n]/.test(folder)) throw new AppError("CLI_PATH","临时目录路径不支持启动 MCP。");
    if (engine === "codex") {
      const at = args.indexOf("mcp_servers={}");
      if (at < 0) throw new AppError("CLI_MCP","无法配置 Codex 工具。");
      args[at] = "mcp_servers={comfdex={command='" + folder + "ComfdexCliBridge.exe',args=['--mcp'],required=true,default_tools_approval_mode='approve',tool_timeout_sec=" + MCP_TOOL_TIMEOUT_SECONDS + "}}";
    } else {
      args.push("--mcp-config",folder+"mcp.json","--allowedTools","mcp__comfdex");
    }
  }
  return {
    args,
    prompt: engine === "agy" ? JSON.stringify({event:"user",message:{role:"user",content:attached}}) + "\n" : attached,
  };
}

// Only the terminal result is a final answer. Intermediate steps may include
// tool arguments, reasoning and earlier drafts that should never enter chat.
export function cliAnswer(engine: CliEngineId, text: string) {
  if (engine !== "agy") return text.trim();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trimStart().startsWith("{")) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.event !== "result") continue;
    if (event.result?.status !== "SUCCESS")
      throw new AppError("CLI_EXIT","AGY 请求失败，请检查所选模型、登录状态和代理。");
    if (typeof event.result.response === "string" && event.result.response.trim()) return event.result.response.trim();
    throw new AppError("CLI_EMPTY","AGY 未返回正文。");
  }
  throw new AppError("CLI_PROTOCOL","未收到 AGY 的最终响应，请确认 CLI 版本支持 stream-json。");
}

export function cliPng(url: string) {
  const prefix = "data:image/png;base64,";
  if (!url.startsWith(prefix)) throw new AppError("CLI_IMAGE", "附图需为 PNG。");
  return decodeBase64(url.slice(prefix.length), 24 * 1024 * 1024);
}

import type { CliBridgeConfig, CliEngineId, CliEffort } from "../types";
import { AppError } from "./errors";
import { decodeBase64 } from "./base64";

export const CLI_ENGINES = ["codex", "agy", "claude"] as const;
export const CLI_LABELS = { codex: "Codex", agy: "AGY", claude: "Claude" };
export const CLI_EFFORTS: Record<CliEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高",
};
export const CLI_TIMEOUT = 600000;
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
export interface CliRequest {
  config: CliBridgeConfig;
  engine: CliEngineId;
  prompt: string;
  images: string[];
}

export function isCliEngine(value: unknown): value is CliEngineId {
  return CLI_ENGINES.some(id => id === value);
}

const trimmed = (value: unknown) => typeof value === "string" ? value.trim() : "";
const cleanPath = (value: unknown) => trimmed(value).replace(/^"(.+)"$/, "$1");
export function normalizeCliConfig(value?: Partial<CliBridgeConfig> | null): CliBridgeConfig {
  const commands: CliBridgeConfig["commands"] = {};
  for (const id of CLI_ENGINES) {
    const path = cleanPath(value?.commands?.[id]);
    if (path) commands[id] = path;
  }
  const effort = value?.effort;
  return {
    enabled: value?.enabled === true,
    engine: isCliEngine(value?.engine) ? value.engine : "codex",
    effort: typeof effort === "string" && Object.prototype.hasOwnProperty.call(CLI_EFFORTS, effort)
      ? effort : "default",
    model: trimmed(value?.model),
    workingDirectory: cleanPath(value?.workingDirectory),
    commands,
  };
}

export function validateCliConfig(config: CliBridgeConfig) {
  if (config.model && !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/@+-]{0,199}$/.test(config.model))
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

export function buildCliArgs(engine: CliEngineId, config: CliBridgeConfig, images: string[] = [], outputFile?: string) {
  validateCliConfig(config);
  const codex = engine === "codex";
  const args = codex
    ? ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral"]
    : ["-p", "--output-format", "text"];
  if (engine === "agy") args.push("--disable-slash-commands");
  if (config.model) args.push(codex ? "-m" : "--model", config.model);
  if (config.effort && config.effort !== "default") {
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
  return {
    args: buildCliArgs(engine, config, paths, output),
    prompt: engine !== "codex" && paths.length
      ? prompt + "\n请按顺序读取附图：\n" + paths.join("\n") : prompt,
  };
}

export function cliPng(url: string) {
  const prefix = "data:image/png;base64,";
  if (!url.startsWith(prefix)) throw new AppError("CLI_IMAGE", "附图需为 PNG。");
  return decodeBase64(url.slice(prefix.length), 24 * 1024 * 1024);
}

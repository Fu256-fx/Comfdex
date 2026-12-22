import { restoreProxy, proxyAddress } from "./network";
import { AppError } from "./errors";
import { normalizeCliConfig } from "./cli-config";
import { normalizeMirrorUrl } from "./updates";
import type { AppConfig, StoredState, ThemeId } from "../types";
import { validateApiService } from "../services/api-center";
import { parseWorkflowJson } from "./workflows";
import {
  BASIC_TOOL_ICON,
  BASIC_TOOL_NOTE_LIMIT,
  BASIC_TOOL_TITLE_LIMIT,
  basicToolIcons,
  validateBasicToolSource,
} from "./basic-tools";
import { defaultGrsService, grsGptModels } from "../services/grsai";
import { defaultDeepSeekService } from "../services/deepseek";
import { restorePromptSkills } from "./prompt-chat";
import {
  DEFAULT_NATURAL_COLOR_SETTINGS,
  normalizeNaturalColorSettings,
} from "./natural-color";

const DEFAULT_COMPLETION_SOUND_VOLUME = 100;

export function normalizeCompletionSoundVolume(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value)))
    : DEFAULT_COMPLETION_SOUND_VOLUME;
}

export const DEFAULT_CONFIG: AppConfig = {
  cliBridge: normalizeCliConfig(),
  updateSource: "auto",
  schemaVersion: 1,
  comfyUrl: "http://localhost:8188",
  localOnly: true,
  theme: "ps-blue",
  grsDefaultAdded: true,
  grsImageCatalogVersion: 1,
  repairGrid: true,
  completionSound: true,
  completionSoundVolume: DEFAULT_COMPLETION_SOUND_VOLUME,
  naturalColor: true,
  naturalColorSettings: { ...DEFAULT_NATURAL_COLOR_SETTINGS },
};
export const defaultState = (): StoredState => ({
  schemaVersion: 1,
  config: {
    ...DEFAULT_CONFIG,
    cliBridge: normalizeCliConfig(),
    naturalColorSettings: { ...DEFAULT_NATURAL_COLOR_SETTINGS },
  },
  presets: [],
  favorites: [],
  promptSkills: [],
  apiServices: [defaultDeepSeekService(), defaultGrsService()],
  basicWorkflows: {},
  basicTools: [],
});

export type StatePatch = Partial<
  Omit<StoredState, "schemaVersion" | "config">
> & {
  config?: Partial<AppConfig>;
};
export type StateUpdate =
  | StatePatch
  | ((state: StoredState) => StatePatch | undefined);

export function patchState(
  state: StoredState,
  change: StatePatch,
): StoredState {
  if (!change || typeof change !== "object" || Array.isArray(change))
    throw new AppError("STORAGE_WRITE", "配置更新格式不正确。");
  if (change.config && "networkProxy" in change.config && change.config.networkProxy !== "")
    proxyAddress(change.config.networkProxy);
  if (change.config?.updateMirrorUrl !== undefined)
    normalizeMirrorUrl(change.config.updateMirrorUrl);
  return restoreState({
    schemaVersion: state.schemaVersion,
    config: { ...state.config, ...change.config },
    presets: change.presets ?? state.presets,
    favorites: change.favorites ?? state.favorites,
    promptSkills: change.promptSkills ?? state.promptSkills,
    apiServices: change.apiServices ?? state.apiServices,
    basicWorkflows: change.basicWorkflows ?? state.basicWorkflows,
    basicTools: change.basicTools ?? state.basicTools,
  });
}
// Native Photoshop can reject numeric loopback permissions while localhost
// works. Validate first, then use the same canonical host for HTTP and WS.
export function normalizeComfyUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AppError(
      "URL_INVALID",
      "请输入完整的 ComfyUI 地址，例如 http://localhost:8188。",
    );
  }
  if (
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/"].includes(url.pathname)
  ) {
    throw new AppError(
      "URL_INVALID",
      "地址只包含协议、主机和端口，请移除路径、密码及查询参数。",
    );
  }
  if (
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !/^\d+$/.test(url.port) || Number(url.port) < 1024 || Number(url.port) > 65535
  ) {
    throw new AppError(
      "URL_PERMISSION",
      "仅支持本机 localhost 或 127.0.0.1，端口范围为 1024 至 65535。",
    );
  }
  return `http://localhost:${url.port}`;
}
export function restoreState(value: unknown): StoredState {
  if (!value || typeof value !== "object") return defaultState();
  const data = value as Partial<StoredState>;
  if (data.schemaVersion !== 1)
    throw new AppError(
      "STORAGE_VERSION",
      "配置来自其他版本；为保护原数据，已停止读取，请保留备份后升级。",
    );
  const state = defaultState();
  if (data.config) {
    let updateMirrorUrl = "";
    try {
      updateMirrorUrl = normalizeMirrorUrl(data.config.updateMirrorUrl);
    } catch { /* Ignore a damaged mirror URL without locking unrelated settings. */ }
    state.config = {
      ...DEFAULT_CONFIG,
      updateSource: data.config.updateSource === "mirror" || data.config.updateSource === "github"
        ? data.config.updateSource : "auto",
      ...(updateMirrorUrl ? { updateMirrorUrl } : {}),
      comfyUrl: normalizeComfyUrl(data.config.comfyUrl),
      ...(typeof data.config.comfyPackageRoot === "string" && data.config.comfyPackageRoot
        ? { comfyPackageRoot: data.config.comfyPackageRoot } : {}),
      localOnly: data.config.localOnly !== false,
      networkProxy: restoreProxy(data.config.networkProxy),
      ...(data.config.networkProxyLocked === true && {networkProxyLocked:true}),
      cliBridge: normalizeCliConfig(data.config.cliBridge),
      grsDefaultAdded: true,
      grsImageCatalogVersion: 1,
      repairGrid: true,
      completionSound: data.config.completionSound !== false,
      completionSoundVolume: normalizeCompletionSoundVolume(
        data.config.completionSoundVolume,
      ),
      naturalColor: data.config.naturalColor !== false,
      naturalColorSettings: normalizeNaturalColorSettings(
        data.config.naturalColorSettings,
      ),
      ...(typeof data.config.cloudModelKey === "string" &&
      data.config.cloudModelKey.length <= 400
        ? { cloudModelKey: data.config.cloudModelKey }
        : {}),
      theme: ["codex", "claude", "harness", "ps-blue"].includes(
        data.config.theme,
      )
        ? (data.config.theme as ThemeId)
        : "ps-blue",
    };
  }
  if (Array.isArray(data.presets))
    state.presets = data.presets
      .filter(
        (p) =>
          p?.schemaVersion === 1 &&
          typeof p.id === "string" &&
          typeof p.name === "string" &&
          p.workflow &&
          Array.isArray(p.bindings) &&
          Array.isArray(p.outputs),
      )
      .slice(0, 100);
  if (Array.isArray(data.favorites))
    state.favorites = data.favorites
      .filter(
        (p) =>
          typeof p?.id === "string" &&
          typeof p.name === "string" &&
          typeof p.text === "string",
      )
      .slice(0, 100);
  if (Array.isArray(data.apiServices))
    state.apiServices = data.apiServices.slice(0, 31).map(validateApiService);
  state.promptSkills = restorePromptSkills(data.promptSkills);
  if (
    data.config?.grsDefaultAdded !== true &&
    !state.apiServices.some((service) => service.protocol === "grsai")
  )
    state.apiServices.push(defaultGrsService());
  if (data.config?.grsImageCatalogVersion !== 1) {
    state.apiServices = state.apiServices.map((service) =>
      service.protocol !== "grsai"
        ? service
        : {
            ...service,
            models: [
              ...service.models.map((model) =>
                grsGptModels.some((entry) => entry.id === model.id)
                  ? {
                      ...model,
                      capabilities: [
                        ...new Set([
                          ...model.capabilities,
                          "image-generate" as const,
                        ]),
                      ],
                    }
                  : model,
              ),
              ...grsGptModels
                .filter(
                  (entry) =>
                    !service.models.some((model) => model.id === entry.id),
                )
                .slice(0, Math.max(0, 500 - service.models.length))
                .map((model) => ({
                  ...model,
                  capabilities: [...model.capabilities],
                })),
            ],
          },
    );
  }
  for (const [id, binding] of Object.entries(data.basicWorkflows ?? {})) {
    if (
      !["cutout", "outpaint", "remove", "upscale", "image-edit", "relight", "glow", "outfit"].includes(id) ||
      typeof binding?.name !== "string" ||
      typeof binding.text !== "string"
    )
      continue;
    parseWorkflowJson(binding.text);
    state.basicWorkflows[id] = {
      name: binding.name.slice(0, 200),
      text: binding.text,
    };
  }
  const toolIds = new Set<string>();
  for (const item of data.basicTools ?? []) {
    if (
      !item || typeof item.id !== "string" ||
      !/^custom-[0-9a-f-]{36}$/.test(item.id) || toolIds.has(item.id) ||
      typeof item.name !== "string" || !item.name.trim() ||
      typeof item.source?.name !== "string" || !item.source.name.trim() ||
      typeof item.source.text !== "string"
    ) throw new AppError("STORAGE_BASIC_TOOL", "自定义功能配置格式不正确。");
    validateBasicToolSource(item.source);
    toolIds.add(item.id);
    state.basicTools.push({
      id: item.id,
      name: item.name.trim().slice(0, BASIC_TOOL_TITLE_LIMIT),
      note: typeof item.note === "string" ? item.note.trim().slice(0, BASIC_TOOL_NOTE_LIMIT) : "",
      icon: Object.prototype.hasOwnProperty.call(basicToolIcons, item.icon) ? item.icon : BASIC_TOOL_ICON,
      source: { name: item.source.name.slice(0, 200), text: item.source.text },
    });
  }
  return state;
}

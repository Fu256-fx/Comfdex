import React, { useEffect, useRef, useState } from "react";
import type { CliBridgeConfig, CliEffort, CliEngineId, ConnectionStatus, StoredState } from "../types";
import {
  CLI_ENGINES, CLI_LABELS, CLI_EFFORTS, normalizeCliConfig, validateCliConfig,
  type CliDetection,
} from "../core/cli-config";
import type { StateUpdate } from "../core/config";
import type { ApiModel, ApiService } from "../services/api-center";
import { isPhotoshopHost, requestHost, type HostOperation } from "../services/bridge";
import { miniMaxRegion } from "../services/minimax";
import {
  defaultDeepSeekService,
  isDeepSeekEndpoint,
} from "../services/deepseek";
import { defaultGrsService } from "../services/grsai";
import { parseApiServiceImport } from "../core/api-import";
import {
  modelPurpose,
  newApiService,
  prepareApiProfile,
  selectedModel,
} from "../core/api-profile";
import type { ModelPurpose } from "../core/api-profile";
import {
  normalizeComfyUrl,
  normalizeCompletionSoundVolume,
} from "../core/config";
import { readableError } from "../core/errors";
import { CHAT_REQUEST_TIMEOUT_MS } from "../core/prompt-chat";
import { cleanupSummary, confirmCleanup, type WorkspaceStatus, type CacheReceipt } from "./workspace-cache";
import { Field } from "./fields";
import { Icon } from "./icons";
import { PanelDialog } from "./panel-dialog";
import { playCompletionSound } from "./completion-sound";
import { NaturalColorPreferences } from "./natural-color-preferences";
import { UpdateSettings } from "./update-settings";

export type ServiceMutation = (
  op: "api.configure" | "api.import",
  payload: unknown,
  timeout: number,
) => Promise<{
  state: StoredState;
  service: ApiService;
  hasKey: boolean;
} | null>;

type SettingsProps = {
  state: StoredState;
  save: (change: StateUpdate) => Promise<void>;
  editService: ServiceMutation;
  connection: ConnectionStatus;
  message: string;
  connect: (url: string) => Promise<void>;
  cancelCheck: () => void;
  close: () => void;
  serviceId?: string;
  initialTab?: SettingsTab;
};
export type SettingsTab = "services" | "cli" | "comfy" | "preferences" | "updates";
type Tab = SettingsTab;
const tabs: { id: Tab; label: string }[] = [
  { id: "services", label: "模型服务" },
  { id: "cli", label: "本地 CLI" },
  { id: "comfy", label: "ComfyUI" },
  { id: "preferences", label: "偏好" },
  { id: "updates", label: "更新" },
];

export function ConnectionSettings(props: SettingsProps) {
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "services");
  const [tabDir, setTabDir] = useState<"right" | "left">("right");
  function selectTab(next: Tab) {
    if (next === tab) return;
    const prevIdx = tabs.findIndex((item) => item.id === tab);
    const nextIdx = tabs.findIndex((item) => item.id === next);
    setTabDir(nextIdx >= prevIdx ? "right" : "left");
    setTab(next);
  }
  const activeTabIndex = Math.max(
    0,
    tabs.findIndex((item) => item.id === tab),
  );
  return (
    <PanelDialog
      className="connection-settings"
      title="连接与设置"
      titleId="settings-title"
      closeLabel="关闭设置"
      onDismiss={props.close}
    >
      <div
        className="connection-tabs"
        role="tablist"
        aria-label="设置分类"
        style={{ "--tab-index": activeTabIndex } as React.CSSProperties}
      >
        <span className="tab-slider" aria-hidden="true" />
        {tabs.map((item, index) => (
          <button
            key={item.id}
            id={`settings-${item.id}-tab`}
            role="tab"
            aria-selected={tab === item.id}
            aria-controls={`settings-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => selectTab(item.id)}
            onKeyDown={(event) => {
              const next =
                event.key === "ArrowRight"
                  ? (index + 1) % tabs.length
                  : event.key === "ArrowLeft"
                    ? (index + tabs.length - 1) % tabs.length
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? tabs.length - 1
                        : -1;
              if (next >= 0) {
                event.preventDefault();
                selectTab(tabs[next].id);
                document
                  .getElementById(`settings-${tabs[next].id}-tab`)
                  ?.focus();
              }
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="connection-content">
        <section
          id="settings-services"
          role="tabpanel"
          aria-labelledby="settings-services-tab"
          hidden={tab !== "services"}
          className={tab === "services" ? `settings-enter-${tabDir}` : undefined}
        >
          <ServiceSettings
            state={props.state}
            save={props.save}
            editService={props.editService}
            serviceId={props.serviceId}
          />
        </section>
        <section
          id="settings-cli"
          role="tabpanel"
          aria-labelledby="settings-cli-tab"
          hidden={tab !== "cli"}
          className={tab === "cli" ? `settings-enter-${tabDir}` : undefined}
        >
          <CliSettings state={props.state} save={props.save} />
        </section>
        <section
          id="settings-comfy"
          role="tabpanel"
          aria-labelledby="settings-comfy-tab"
          hidden={tab !== "comfy"}
          className={tab === "comfy" ? `settings-enter-${tabDir}` : undefined}
        >
          <ComfySettings {...props} />
        </section>
        <section
          id="settings-preferences"
          role="tabpanel"
          aria-labelledby="settings-preferences-tab"
          hidden={tab !== "preferences"}
          className={
            tab === "preferences" ? `settings-enter-${tabDir}` : undefined
          }
        >
          <Preferences
            state={props.state}
            save={props.save}
            active={tab === "preferences"}
          />
        </section>
        <section
          id="settings-updates"
          role="tabpanel"
          aria-labelledby="settings-updates-tab"
          hidden={tab !== "updates"}
          className={tab === "updates" ? `settings-enter-${tabDir}` : undefined}
        >
          <UpdateSettings active={tab === "updates"} config={props.state.config} save={props.save} />
        </section>
      </div>
    </PanelDialog>
  );
}

function CliSettings({state, save}: Pick<SettingsProps, "state" | "save">) {
  const saved = normalizeCliConfig(state.config.cliBridge);
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{text:string; error?:boolean}>();
  const [results, setResults] = useState<CliDetection>();
  function edit(change: Partial<CliBridgeConfig>) {
    setDraft(previous => ({...previous, ...change}));
    setFeedback(undefined);
    if (change.commands) setResults(undefined);
  }
  async function apply(action: "save" | "detect" | Partial<CliBridgeConfig>) {
    setBusy(true);
    setFeedback(undefined);
    try {
      if (typeof action === "object") {
        await save({config:{cliBridge:{...saved, ...action}}});
        edit(action);
        setResults(undefined);
        return;
      }
      const config = normalizeCliConfig(draft);
      validateCliConfig(config);
      await save({config:{cliBridge:config}});
      setDraft(config);
      if (action === "detect") {
        setResults(await requestHost<CliDetection>("cli.detect" as HostOperation, undefined, 30000));
      } else setFeedback({text:"设置已保存。"});
    } catch (error) {
      setFeedback({text:readableError(error), error:true});
    } finally {
      setBusy(false);
    }
  }
  return <div className="settings-pane">
    <div className="settings-form-scroll">
      <fieldset className="cli-settings" disabled={busy}>
        <label className="checkbox-row">
          <input type="checkbox" checked={saved.enabled}
            onChange={event => void apply({enabled:event.target.checked})} />
          启用本地 CLI（Codex / AGY / Claude）
        </label>
        <div className="cli-options">
          <Field label="默认 CLI">
            <select value={draft.engine} onChange={event => edit({engine:event.target.value as CliEngineId})}>
              {CLI_ENGINES.map(id => <option key={id} value={id}>{CLI_LABELS[id]}</option>)}
            </select>
          </Field>
          <Field label="思考强度">
            <select value={draft.effort} onChange={event => edit({effort:event.target.value as CliEffort})}>
              {Object.entries(CLI_EFFORTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </Field>
        </div>
        <Field label="模型名">
          <input value={draft.model} placeholder="留空使用 CLI 默认模型"
            onChange={event => edit({model:event.target.value})} />
        </Field>
        <details className="settings-advanced">
          <summary>高级路径</summary>
          {CLI_ENGINES.map(id => <Field key={id} label={CLI_LABELS[id] + " 路径"}>
            <input value={draft.commands?.[id] ?? ""} placeholder="留空从 PATH 查找"
              onChange={event => edit({commands:{...draft.commands, [id]:event.target.value}})} />
          </Field>)}
          <Field label="工作目录">
            <input value={draft.workingDirectory} placeholder="留空使用临时目录"
              onChange={event => edit({workingDirectory:event.target.value})} />
          </Field>
        </details>
        {results && <div className="cli-results" role="status">
          {results.map(({engine,path}) => <div key={engine}>
            <strong>{CLI_LABELS[engine]}</strong><span>{path || "未找到"}</span>
          </div>)}
        </div>}
      </fieldset>
    </div>
    <footer className="settings-actions">
      {feedback && <p className={`settings-feedback ${feedback.error ? "error" : ""}`}
        role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
      <div>
        <button className="secondary-button" disabled={busy || !saved.enabled || !isPhotoshopHost()}
          title={saved.enabled ? "保存并检测 CLI" : "请先启用本地 CLI"}
          onClick={() => void apply("detect")}>检测本机 CLI</button>
        <button className="primary-button" disabled={busy} onClick={() => void apply("save")}>保存设置</button>
      </div>
    </footer>
  </div>;
}

function ServiceSettings({
  state,
  save,
  editService,
  serviceId,
}: Pick<SettingsProps, "state" | "save" | "editService" | "serviceId">) {
  const [draft, setDraft] = useState<ApiService>(
    () =>
      state.apiServices.find((service) => service.id === serviceId) ??
      state.apiServices.find((service) =>
        service.models.some((model) => model.capabilities.includes("chat")),
      ) ??
      state.apiServices[0] ??
      newApiService(),
  );
  const [key, setKey] = useState("");
  const [credential, setCredential] = useState<{
    id: string;
    baseUrl: string;
    hasKey: boolean;
  }>();
  const [modelId, setModelId] = useState(() => selectedModel(draft)?.id ?? "");
  const [purpose, setPurpose] = useState<ModelPurpose>(() =>
    modelPurpose(selectedModel(draft), draft),
  );
  const [vision, setVision] = useState(
    () => selectedModel(draft)?.capabilities.includes("vision") ?? false,
  );
  const [busy, setBusy] = useState<"save" | "models" | "test" | "delete" | "">(
    "",
  );
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [catalog, setCatalog] = useState<ApiModel[]>([]);
  const [showModels, setShowModels] = useState(false);
  const [query, setQuery] = useState("");
  const [checkedModels, setCheckedModels] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const saved = state.apiServices.find((service) => service.id === draft.id);
  const latest = useRef(state);
  latest.current = state;
  const addressInput = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const modelInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const native = isPhotoshopHost();
  const region = miniMaxRegion(draft.baseUrl);
  const sameEndpoint = (address: string) =>
    address === draft.baseUrl ||
    (saved?.protocol === "openai-compatible" &&
      draft.protocol === "openai-compatible" &&
      ((!!miniMaxRegion(address) && !!region) ||
        (isDeepSeekEndpoint(address) && isDeepSeekEndpoint(draft.baseUrl))));
  const sameCredential =
    credential?.id === draft.id &&
    credential.hasKey &&
    sameEndpoint(credential.baseUrl);
  const provider =
    draft.protocol === "openai-compatible" && isDeepSeekEndpoint(draft.baseUrl)
      ? "deepseek"
      : draft.protocol === "grsai"
        ? "grsai"
        : "custom";
  useEffect(() => {
    let alive = true;
    if (!saved || !native) {
      setCredential(undefined);
      return;
    }
    setCredential(undefined);
    void requestHost<{ configured: boolean }>("api.key.status", {
      id: saved.id,
    })
      .then((result) => {
        if (alive)
          setCredential({
            id: saved.id,
            baseUrl: saved.baseUrl,
            hasKey: result.configured,
          });
      })
      .catch(() => {
        if (alive) setCredential(undefined);
      });
    return () => {
      alive = false;
    };
  }, [saved?.id, saved?.baseUrl, native]);

  function choose(service: ApiService) {
    const copy = {
      ...service,
      models: service.models.map((model) => ({
        ...model,
        capabilities: [...model.capabilities],
      })),
    };
    setDraft(copy);
    setModelId(selectedModel(copy)?.id ?? "");
    setPurpose(modelPurpose(selectedModel(copy), copy));
    setVision(selectedModel(copy)?.capabilities.includes("vision") ?? false);
    setKey("");
    setFeedback(undefined);
    setCatalog([]);
    setQuery("");
    setCheckedModels([]);
    setShowModels(false);
    setConfirmDelete(false);
  }
  function edit(change: Partial<ApiService>) {
    setDraft((previous) => ({ ...previous, ...change }));
    setFeedback(undefined);
    if (change.baseUrl !== undefined || change.protocol !== undefined) {
      setCatalog([]);
      setCheckedModels([]);
      setShowModels(false);
    }
  }
  function pick(model: ApiModel) {
    setModelId(model.id);
    const existing = draft.models.find((item) => item.id === model.id);
    const known = existing ?? model;
    if (known.capabilities.length) {
      setPurpose(modelPurpose(known, draft));
      setVision(known.capabilities.includes("vision"));
    }
    setShowModels(false);
    setFeedback(undefined);
    modelInput.current?.focus();
  }
  function preset(value: string) {
    if (value === "custom") {
      choose(newApiService());
      return;
    }
    if (!["deepseek", "grsai"].includes(value)) return;
    const template =
      value === "deepseek" ? defaultDeepSeekService() : defaultGrsService();
    const existing =
      latest.current.apiServices.find(
        (service) => service.id === template.id,
      ) ??
      latest.current.apiServices.find(
        (service) =>
          service.protocol === template.protocol &&
          service.baseUrl === template.baseUrl,
      );
    choose(existing ?? template);
  }
  async function importService() {
    if (!native) {
      importInput.current?.click();
      return;
    }
    await action("save", async () => {
      const result = await editService("api.import", undefined, 300000);
      if (!result) return;
      latest.current = result.state;
      choose(result.service);
      setCredential({
        id: result.service.id,
        baseUrl: result.service.baseUrl,
        hasKey: result.hasKey,
      });
      setFeedback({
        text: `已导入 ${result.service.name}，包含 ${result.service.models.length} 个模型。`,
      });
    });
  }
  async function prepare(enableCloud: boolean, requireKey: boolean) {
    if (!draft.baseUrl.trim()) {
      addressInput.current?.focus();
      throw new Error("请填写 API 地址。");
    }
    let availableKey = sameCredential;
    if (
      native &&
      saved &&
      !key.trim() &&
      (!credential ||
        credential.id !== saved.id ||
        credential.baseUrl !== saved.baseUrl)
    ) {
      const status = await requestHost<{ configured: boolean }>(
        "api.key.status",
        { id: saved.id },
      );
      availableKey = status.configured && sameEndpoint(saved.baseUrl);
      setCredential({
        id: saved.id,
        baseUrl: saved.baseUrl,
        hasKey: status.configured,
      });
    }
    if (native && requireKey && !key.trim() && !availableKey) {
      keyInput.current?.focus();
      throw new Error("请填写 API Key；已保存且地址一致时可以留空沿用。");
    }
    const service = prepareApiProfile(draft, modelId, purpose, vision);
    if (!native) {
      await save((latest) => ({
        apiServices: [
          ...latest.apiServices.filter(
            (item) => item.id !== service.id,
          ),
          service,
        ],
      }));
      setDraft(service);
      return service;
    }
    const result = await editService(
      "api.configure",
      { service, ...(key.trim() ? { key: key.trim() } : {}), enableCloud },
      20000,
    );
    if (!result) throw new Error("服务配置未保存。");
    latest.current = result.state;
    setDraft(result.service);
    setCredential({
      id: result.service.id,
      baseUrl: result.service.baseUrl,
      hasKey: result.hasKey,
    });
    setKey("");
    return result.service;
  }
  async function action(kind: typeof busy, fn: () => Promise<void>) {
    if (busy) return;
    setBusy(kind);
    setFeedback(undefined);
    try {
      await fn();
    } catch (error) {
      setFeedback({ text: readableError(error), error: true });
    } finally {
      setBusy("");
    }
  }
  async function fetchModels() {
    await action("models", async () => {
      const service = await prepare(true, draft.protocol !== "grsai");
      const result = await requestHost<{ models: ApiModel[] }>(
        "api.models",
        { id: service.id },
        20000,
      );
      setCatalog(result.models);
      setCheckedModels([]);
      setShowModels(true);
      setQuery("");
      if (!modelId.trim() && result.models[0]) pick(result.models[0]);
      // Keep the inline list open after selecting an initial candidate.
      setShowModels(true);
      setFeedback({
        text: result.models.length
          ? `找到 ${result.models.length} 个模型，可勾选后批量添加或删除。`
          : "目录为空，可以直接输入服务商提供的模型 ID。",
      });
    });
  }
  async function manageModels(remove: boolean) {
    await action("save", async () => {
      const candidates = [...draft.models, ...catalog];
      const models = draft.models.filter(
        (model) => !remove || !checkedModels.includes(model.id),
      );
      if (!remove)
        for (const id of checkedModels) {
          if (models.some((model) => model.id === id)) continue;
          const found = candidates.find((model) => model.id === id);
          if (found)
            models.push({
              ...found,
              capabilities: found.capabilities.length
                ? [...found.capabilities]
                : purpose === "chat" && vision
                  ? ["chat", "vision"]
                  : [purpose],
            });
        }
      const preferred =
        models.find((model) => model.id === modelId) ?? models[0];
      const next = {
        ...draft,
        name: draft.name.trim() || "自定义服务",
        models,
        preferredModelId: preferred?.id,
      };
      if (native) {
        const result = await editService(
          "api.configure",
          { service: next, ...(key.trim() ? { key: key.trim() } : {}) },
          20000,
        );
        if (!result) throw new Error("服务配置未保存。");
        latest.current = result.state;
        setDraft(result.service);
        setKey("");
        setCredential({
          id: result.service.id,
          baseUrl: result.service.baseUrl,
          hasKey: result.hasKey,
        });
      } else {
        await save((latest) => ({
          apiServices: [
            ...latest.apiServices.filter(
              (service) => service.id !== next.id,
            ),
            next,
          ],
        }));
        setDraft(next);
      }
      if (remove)
        setCatalog((previous) =>
          previous.filter((model) => !checkedModels.includes(model.id)),
        );
      setModelId(preferred?.id ?? "");
      if (preferred) {
        setPurpose(modelPurpose(preferred, next));
        setVision(preferred.capabilities.includes("vision"));
      }
      setCheckedModels([]);
      setFeedback({ text: remove ? "已删除所选模型。" : "已添加所选模型。" });
    });
  }
  async function testConnection() {
    if (!modelId.trim()) {
      modelInput.current?.focus();
      setFeedback({ text: "请选一个模型，或直接输入模型 ID。", error: true });
      return;
    }
    await action("test", async () => {
      const service = await prepare(true, true);
      if (purpose !== "chat") {
        setFeedback({
          text: "连接已保存并启用",
        });
        return;
      }
      const result = await requestHost<{ text: string }>(
        "api.chat",
        {
          id: service.id,
          modelId: modelId.trim(),
          messages: [{ role: "user", text: "请只回复 OK。" }],
          stream: true,
        },
        CHAT_REQUEST_TIMEOUT_MS,
      );
      setFeedback({
        text: `连接成功 · ${modelId.trim()} · ${result.text.trim().slice(0, 100)}`,
      });
    });
  }
  const options = [
    ...new Map(
      [...draft.models, ...catalog].map((model) => [model.id, model]),
    ).values(),
  ].filter((model) =>
    `${model.label} ${model.id}`.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <div className="settings-pane service-settings">
      <div className="settings-form-scroll">
        <div className="service-switch-row">
          <select
            aria-label="服务"
            value={saved ? draft.id : "new"}
            disabled={!!busy}
            onChange={(event) =>
              choose(
                state.apiServices.find(
                  (service) => service.id === event.target.value,
                ) ?? newApiService(),
              )
            }
          >
            {!state.apiServices.length && <option value="new">新建服务</option>}
            {state.apiServices.map((service) => (
              <option key={service.id} value={service.id}>
                {service.name}
              </option>
            ))}
            {state.apiServices.length > 0 && (
              <option value="new">＋ 新建服务</option>
            )}
          </select>
          <button
            className="icon-button"
            aria-label="新增服务"
            title="新增服务"
            disabled={!!busy}
            onClick={() => choose(newApiService())}
          >
            <Icon name="plus" size={18} />
          </button>
          <button
            className="icon-button"
            aria-label="导入服务"
            title="导入包含 LLM 与图像模型的服务 JSON"
            disabled={!!busy}
            onClick={() => void importService()}
          >
            <Icon name="upload" size={17} />
          </button>
        </div>
        <div className="settings-two-columns">
          <Field label="服务商">
            <select
              aria-label="服务商"
              value={provider}
              disabled={!!busy}
              onChange={(event) => preset(event.target.value)}
            >
              <option value="custom">自定义服务商</option>
              <option value="deepseek">DeepSeek API</option>
              <option value="grsai">GRS 云端图像</option>
            </select>
          </Field>
          <Field label="服务名称">
            <input
              aria-label="服务名称"
              value={draft.name}
              maxLength={80}
              disabled={!!busy}
              placeholder="例如：我的模型"
              onChange={(event) => edit({ name: event.target.value })}
            />
          </Field>
        </div>
        <Field label="API 地址">
          <input
            ref={addressInput}
            aria-label="API 地址"
            type="url"
            value={draft.baseUrl}
            disabled={!!busy}
            placeholder="https://api.example.com/v1"
            onChange={(event) => edit({ baseUrl: event.target.value })}
          />
        </Field>
        <Field label="API Key">
          <input
            ref={keyInput}
            aria-label="API Key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={key}
            disabled={!native || !!busy}
            placeholder={
              sameCredential ? "已保存 · 留空沿用" : "输入 API Key"
            }
            onChange={(event) => {
              setKey(event.target.value);
              setFeedback(undefined);
            }}
          />
        </Field>
        <div className="settings-model-label">
          <label htmlFor="settings-model-input">模型</label>
          <button
            className="text-button"
            disabled={!native || !!busy}
            onClick={() => void fetchModels()}
          >
            <Icon name="refresh" size={13} spin={busy === "models"} />
            {busy === "models" ? "获取中…" : "获取模型"}
          </button>
        </div>
        <div className="settings-model-input">
          <input
            id="settings-model-input"
            ref={modelInput}
            aria-label="模型 ID"
            role="combobox"
            aria-expanded={showModels}
            aria-controls="settings-model-options"
            aria-autocomplete="list"
            value={modelId}
            disabled={!!busy}
            maxLength={200}
            placeholder="选择模型，或直接输入模型 ID"
            onChange={(event) => {
              setModelId(event.target.value);
              const model = draft.models.find(
                (item) => item.id === event.target.value,
              );
              if (model) {
                setPurpose(modelPurpose(model, draft));
                setVision(model.capabilities.includes("vision"));
              }
              setFeedback(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setShowModels(false);
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setShowModels(true);
                document
                  .getElementById("settings-model-options")
                  ?.querySelector<HTMLButtonElement>("button")
                  ?.focus();
              }
            }}
          />
          <button
            className="icon-button"
            aria-label="展开模型列表"
            aria-expanded={showModels}
            disabled={!!busy}
            onClick={() => setShowModels(!showModels)}
          >
            <Icon name="chevron" size={15} />
          </button>
        </div>
        {showModels && (
          <div className="settings-model-options">
            <input
              aria-label="搜索模型"
              placeholder="搜索模型…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="model-batch-actions">
              <span>已选 {checkedModels.length}</span>
              <button
                className="text-button"
                disabled={!!busy || !options.length}
                onClick={() =>
                  setCheckedModels(
                    options.every((model) => checkedModels.includes(model.id))
                      ? checkedModels.filter(
                          (id) => !options.some((model) => model.id === id),
                        )
                      : [
                          ...new Set([
                            ...checkedModels,
                            ...options.map((model) => model.id),
                          ]),
                        ],
                  )
                }
              >
                全选当前列表
              </button>
              <button
                className="text-button"
                disabled={!!busy || !checkedModels.length}
                onClick={() => void manageModels(false)}
              >
                添加所选
              </button>
              <button
                className="text-button danger-text"
                disabled={
                  !!busy ||
                  !checkedModels.some((id) =>
                    draft.models.some((model) => model.id === id),
                  )
                }
                onClick={() => void manageModels(true)}
              >
                删除所选
              </button>
            </div>
            <div
              id="settings-model-options"
              role="listbox"
              aria-multiselectable="true"
              aria-label="可选模型"
            >
              {options.map((model) => (
                <div
                  role="option"
                  aria-label={model.id}
                  aria-selected={checkedModels.includes(model.id)}
                  key={model.id}
                  className="model-catalog-row"
                  onClick={() => pick(model)}
                >
                  <input
                    type="checkbox"
                    aria-label={`勾选模型 ${model.id}`}
                    checked={checkedModels.includes(model.id)}
                    disabled={!!busy}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) =>
                      setCheckedModels((previous) =>
                        event.target.checked
                          ? [...previous, model.id]
                          : previous.filter((id) => id !== model.id),
                      )
                    }
                  />
                  <button className="model-catalog-pick" disabled={!!busy}>
                    <span>{model.id}</span>
                    {draft.models.some((item) => item.id === model.id) && (
                      <span className="model-added">已添加</span>
                    )}
                  </button>
                </div>
              ))}
              {!options.length && (
                <p>暂无匹配模型。可以获取目录，也可以直接输入。</p>
              )}
            </div>
          </div>
        )}
        <div className="settings-model-purpose">
          <label>
            模型类型
            <select
              aria-label="模型用途"
              value={purpose}
              disabled={!!busy}
              onChange={(event) =>
                setPurpose(event.target.value as ModelPurpose)
              }
            >
              <option value="chat">对话 / 提示词</option>
              <option value="image-generate">生图</option>
              <option value="image-edit">图像编辑</option>
            </select>
          </label>
          {purpose === "chat" && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label="模型支持看图"
                checked={vision}
                disabled={!!busy}
                onChange={(event) => setVision(event.target.checked)}
              />
              支持看图
            </label>
          )}
        </div>
        {!!draft.models.length && (
          <div className="settings-model-summary">
            <span>当前服务已接入</span>
            <button
              className="text-button"
              disabled={!!busy}
              onClick={() => {
                const model = draft.models.find((model) =>
                  model.capabilities.includes("chat"),
                );
                if (model) pick(model);
                else {
                  setPurpose("chat");
                  setModelId("");
                }
              }}
            >
              LLM{" "}
              {
                draft.models.filter((model) =>
                  model.capabilities.includes("chat"),
                ).length
              }
            </button>
            <button
              className="text-button"
              disabled={!!busy}
              onClick={() => {
                const model = draft.models.find((model) =>
                  model.capabilities.includes("image-generate"),
                );
                if (model) pick(model);
                else {
                  setPurpose("image-generate");
                  setModelId("");
                }
              }}
            >
              图像{" "}
              {
                draft.models.filter((model) =>
                  model.capabilities.includes("image-generate"),
                ).length
              }
            </button>
          </div>
        )}
        <details className="settings-advanced">
          <summary>高级设置</summary>
          <Field label="协议">
            <select
              aria-label="协议"
              value={draft.protocol}
              disabled={!!busy}
              onChange={(event) =>
                edit({ protocol: event.target.value as ApiService["protocol"] })
              }
            >
              <option value="openai-compatible">OpenAI 兼容</option>
              <option value="google-genai">Google 原生</option>
              <option value="grsai">GRS 云端图像</option>
            </select>
          </Field>
          {!!draft.models.length && (
            <div className="settings-saved-models">
              <p>已保存模型 · {draft.models.length}</p>
              {draft.models.map((model) => (
                <div key={model.id}>
                  <button
                    className="text-button"
                    onClick={() => pick(model)}
                    disabled={!!busy}
                  >
                    {model.id}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`删除模型 ${model.id}`}
                    disabled={!!busy}
                    onClick={() => {
                      edit({
                        models: draft.models.filter(
                          (item) => item.id !== model.id,
                        ),
                      });
                      if (model.id === modelId) setModelId("");
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {saved &&
            (confirmDelete ? (
              <div className="settings-delete-confirm">
                <span>删除这个服务和已保存 Key？</span>
                <button
                  className="text-button danger-text"
                  disabled={!!busy}
                  onClick={() =>
                    void action("delete", async () => {
                      await save((latest) => ({
                        apiServices: latest.apiServices.filter(
                          (service) => service.id !== saved.id,
                        ),
                      }));
                      choose(newApiService());
                    })
                  }
                >
                  确认删除
                </button>
                <button
                  className="text-button"
                  onClick={() => setConfirmDelete(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                className="text-button danger-text"
                disabled={!!busy}
                onClick={() => setConfirmDelete(true)}
              >
                <Icon name="trash" size={13} />
                删除服务
              </button>
            ))}
        </details>
      </div>
      <footer className="settings-actions">
        {feedback && (
          <p
            className={`settings-feedback ${feedback.error ? "error" : ""}`}
            role={feedback.error ? "alert" : "status"}
          >
            {feedback.text}
          </p>
        )}
        <div>
          <button
            className="secondary-button"
            disabled={!!busy}
            onClick={() =>
              void action("save", async () => {
                await prepare(false, false);
                setFeedback({ text: "配置已保存到本机。" });
              })
            }
          >
            {busy === "save" ? "保存中…" : "保存"}
          </button>
          <button
            className="primary-button"
            disabled={!!busy || !native}
            onClick={() => void testConnection()}
          >
            <Icon
              name={busy === "test" ? "refresh" : "check"}
              size={15}
              spin={busy === "test"}
            />
            {busy === "test"
              ? "测试中…"
              : purpose === "chat"
                ? "保存并测试"
                : "保存并启用"}
          </button>
        </div>
        {!native && (
          <p className="settings-caption">仅在 Photoshop 内保存 Key 与测试</p>
        )}
      </footer>
      <input
        ref={importInput}
        hidden
        type="file"
        accept=".json"
        aria-label="导入服务 JSON"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file)
            void action("save", async () => {
              const parsed = parseApiServiceImport(await file.text());
              if (parsed.key)
                throw new Error("含 Key 的配置请在 Photoshop 插件中导入。");
              await save((latest) => ({
                apiServices: [
                  ...latest.apiServices.filter(
                    (service) => service.id !== parsed.service.id,
                  ),
                  parsed.service,
                ],
              }));
              choose(parsed.service);
              setFeedback({ text: `已导入 ${parsed.service.name}。` });
            });
        }}
      />
    </div>
  );
}

function ComfySettings({
  state,
  connection,
  message,
  connect,
  cancelCheck,
}: SettingsProps) {
  const [url, setUrl] = useState(state.config.comfyUrl);
  const [error, setError] = useState("");
  const labels: Record<ConnectionStatus, string> = {
    disconnected: "未连接",
    connecting: "连接中",
    ready: "已连接",
    busy: "服务繁忙",
    error: "连接失败",
  };
  return (
    <div className="settings-pane">
      <div className="settings-form-scroll">
        <div className="settings-card-heading">
          <h3>本机 ComfyUI</h3>
          <span className={`connection-chip ${connection}`}>
            <span className="status-dot" />
            {labels[connection]}
          </span>
        </div>
        <Field label="服务地址">
          <input
            aria-label="服务地址"
            value={url}
            type="url"
            onChange={(event) => {
              setUrl(event.target.value);
              setError("");
              cancelCheck();
            }}
          />
        </Field>
        <div className="settings-port-buttons">
          {[8188, 8189].map((port) => (
            <button
              key={port}
              aria-label={`使用 ${port} 端口`}
              onClick={() => {
                setUrl(`http://localhost:${port}`);
                cancelCheck();
              }}
            >
              {port}
            </button>
          ))}
        </div>
        {error && (
          <p className="settings-feedback error" role="alert">
            {error}
          </p>
        )}
        {message && (
          <p
            className={`settings-feedback ${connection === "error" ? "error" : ""}`}
            role="status"
          >
            {message}
          </p>
        )}
      </div>
      <footer className="settings-actions">
        <button
          className="primary-button"
          disabled={!url.trim() || !isPhotoshopHost()}
          onClick={() => {
            if (connection === "connecting") {
              cancelCheck();
              return;
            }
            try {
              const value = normalizeComfyUrl(url);
              setUrl(value);
              setError("");
              void connect(value);
            } catch (error) {
              setError(readableError(error));
            }
          }}
        >
          <Icon name="refresh" size={15} spin={connection === "connecting"} />
          {connection === "connecting" ? "停止检测" : "连接 ComfyUI"}
        </button>
        {!isPhotoshopHost() && (
          <p className="settings-caption">需在 Photoshop 插件中检测</p>
        )}
      </footer>
    </div>
  );
}

function Preferences({
  state,
  save,
  active,
}: Pick<SettingsProps, "state" | "save"> & { active: boolean }) {
  const [info, setInfo] = useState<WorkspaceStatus>();
  const desktopCache = !!window.comfdexDesktop;
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [soundVolumeDraft, setSoundVolumeDraft] = useState<number>();
  const soundVolumeInput = useRef<HTMLInputElement>(null);
  const soundVolumeWrite = useRef(0);
  const soundVolume =
    soundVolumeDraft ??
    normalizeCompletionSoundVolume(state.config.completionSoundVolume);
  useEffect(() => {
    const slider = soundVolumeInput.current;
    if (!slider) return;
    // The native change event commits the slider once per drag.
    const commitVolume = async () => {
      const value = slider.valueAsNumber;
      const write = ++soundVolumeWrite.current;
      setFeedback(undefined);
      try {
        await save((latest) =>
          latest.config.completionSoundVolume === value
            ? undefined
            : { config: { completionSoundVolume: value } },
        );
      } catch (error) {
        if (write === soundVolumeWrite.current)
          setFeedback({ text: readableError(error), error: true });
      } finally {
        if (write === soundVolumeWrite.current)
          setSoundVolumeDraft((draft) => (draft === value ? undefined : draft));
      }
    };
    slider.addEventListener("change", commitVolume);
    return () => slider.removeEventListener("change", commitVolume);
  }, [save]);
  useEffect(() => {
    if (active && isPhotoshopHost())
      void requestHost<WorkspaceStatus>(desktopCache ? "workspace.cache.status" : "cache.status",undefined,30000)
        .then(setInfo)
        .catch((error) =>
          setFeedback({ text: readableError(error), error: true }),
        );
  }, [active]);
  async function cacheAction(
    op: "cache.clear" | "cache.choose" | "cache.reset",
  ) {
    if (desktopCache && op === "cache.clear" && !confirmCleanup()) return;
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await requestHost<CacheReceipt>(
        desktopCache && op === "cache.clear" ? "workspace.cache.clear" : op,
        undefined, op === "cache.choose" ? 300000 : 120000);
      setInfo(result);
      window.dispatchEvent(new Event("comfdex-cache-changed"));
      if (desktopCache && op !== "cache.clear")
        setInfo(await requestHost<WorkspaceStatus>("workspace.cache.status",undefined,30000));
      setFeedback({
        text:
          op === "cache.clear"
            ? desktopCache ? cleanupSummary(result) : `图片与对话缓存已清理。${result.warning ?? ""}`
            : "缓存位置已更新。",
      });
    } catch (error) {
      setFeedback({ text: readableError(error), error: true });
    } finally {
      setBusy(false);
    }
  }
  async function config(change: Partial<StoredState["config"]>) {
    setBusy(true);
    setFeedback(undefined);
    try {
      await save({ config: change });
      setFeedback({ text: "偏好已保存。" });
    } catch (error) {
      setFeedback({ text: readableError(error), error: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="settings-pane">
      <div className="settings-form-scroll">
        <NaturalColorPreferences
          config={state.config}
          busy={busy}
          save={config}
        />
        <div className="settings-preference-card">
          <div className="settings-card-heading">
            <div>
              <h3>{desktopCache ? "脚本与工作区缓存" : "图片与对话缓存"}</h3>
              <p>
                {info
                  ? `${info.count} 张图片 · ${((info.bytes + (info.artifactBytes ?? 0)) / 1024 / 1024).toFixed(1)} MB`
                  : "保存在本机"}
              </p>
            </div>
            <button
              className="secondary-button"
              disabled={busy || !isPhotoshopHost()}
              onClick={() => void cacheAction("cache.clear")}
            >
              <Icon name="trash" size={14} />
              {desktopCache ? "清理脚本与缓存" : "清理缓存"}
            </button>
          </div>
          {desktopCache && info && <p className="settings-caption">
            脚本文件 {info.scripts ?? 0} · Agent 预览 {info.agent ?? 0} · 运行文件 {info.runtime ?? 0}
          </p>}
          <p className="settings-caption">清理图片、对话与草稿，保留密钥、设置、预设和 SKILL</p>
          <details className="settings-cache-location">
            <summary>缓存位置</summary>
            <p className="settings-cache-path" title={info?.path}>
              {info?.path ?? "在 Photoshop 中选择缓存位置"}
            </p>
            <div>
              <button
                className="text-button"
                disabled={busy || !isPhotoshopHost()}
                onClick={() => void cacheAction("cache.choose")}
              >
                更换位置
              </button>
              <button
                className="text-button"
                disabled={busy || !isPhotoshopHost()}
                onClick={() => void cacheAction("cache.reset")}
              >
                恢复默认
              </button>
            </div>
          </details>
        </div>
        <div className="settings-preference-card">
          <div className="settings-sound-heading">
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label="完成提示音"
                checked={state.config.completionSound !== false}
                disabled={busy}
                onChange={(event) =>
                  void config({ completionSound: event.target.checked })
                }
              />
              完成提示音
            </label>
            <button
              className="text-button"
              onClick={() =>
                void playCompletionSound(soundVolume).catch((error) =>
                  setFeedback({ text: readableError(error), error: true }),
                )
              }
            >
              试听
            </button>
          </div>
          <Field label="音量">
            <div className="settings-range">
              <input
                ref={soundVolumeInput}
                aria-label="完成提示音音量"
                aria-valuetext={`${soundVolume}%`}
                type="range"
                min="0"
                max="100"
                step="1"
                value={soundVolume}
                disabled={busy}
                onChange={(event) =>
                  setSoundVolumeDraft(event.currentTarget.valueAsNumber)
                }
              />
              <span className="settings-range-value">{soundVolume}%</span>
            </div>
          </Field>
        </div>
        <details className="settings-advanced">
          <summary>隐私与离线</summary>
          <label className="checkbox-row">
            <input
              type="checkbox"
              aria-label="暂停云端请求"
              checked={state.config.localOnly}
              disabled={busy}
              onChange={(event) =>
                void config({ localOnly: event.target.checked })
              }
            />
            暂停云端请求
          </label>
          <p className="settings-caption">暂停云端 API 和联网搜索，仍可使用本地 CLI。</p>
        </details>
        {feedback && (
          <p
            className={`settings-feedback ${feedback.error ? "error" : ""}`}
            role={feedback.error ? "alert" : "status"}
          >
            {feedback.text}
          </p>
        )}
      </div>
    </div>
  );
}

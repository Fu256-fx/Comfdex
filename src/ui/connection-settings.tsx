import { agyBase, agyChoice } from "../core/agy";
import React, { useEffect, useRef, useState } from "react";
import { packageStatus } from "../core/local-comfy";
import type { LocalComfyPackage } from "../types";
import type { CliBridgeConfig, CliEngineId, ConnectionStatus, StoredState } from "../types";
import {
  CLI_ENGINES, CLI_LABELS, normalizeCliConfig, validateCliConfig, switchCli, cliServiceEngine, cliServiceId,
  type CliDetection,
} from "../core/cli-config";
import { useCliCatalog, cliModels } from "./cli-models";
import { proxyAddress } from "../core/network";
import type { StateUpdate } from "../core/config";
import type { ApiModel, ApiService } from "../services/api-center";
import { isPhotoshopHost, requestHost } from "../services/bridge";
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
import { cleanupSummary, cleanupWarning, type WorkspaceStatus, type CacheReceipt } from "./workspace-cache";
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
  localBusy: boolean;
  localPackages: LocalComfyPackage[];
  localComfy: (mode: "quick" | "scan" | "select", root?: string) => Promise<void>;
  close: () => void;
  serviceId?: string;
  initialTab?: SettingsTab;
};
export type SettingsTab = "services" | "cli" | "network" | "comfy" | "preferences" | "updates";
type Tab = SettingsTab;
const tabs: { id: Tab; label: string }[] = [
  { id: "services", label: "模型服务" },
  { id: "cli", label: "本地 CLI" },
  { id: "network", label: "网络" },
  { id: "comfy", label: "ComfyUI" },
  { id: "preferences", label: "偏好" },
  { id: "updates", label: "更新" },
];

export function ConnectionSettings(props: SettingsProps) {
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "services");
  const [cliSelection,setCliSelection] = useState<{engine:CliEngineId}>();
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
            openCli={engine => { setCliSelection({engine}); selectTab("cli"); }}
          />
        </section>
        <section
          id="settings-cli"
          role="tabpanel"
          aria-labelledby="settings-cli-tab"
          hidden={tab !== "cli"}
          className={tab === "cli" ? `settings-enter-${tabDir}` : undefined}
        >
          <CliSettings active={tab === "cli"} selection={cliSelection} state={props.state} save={props.save} onOpenNetwork={() => selectTab("network")} />
        </section>
        <section
          id="settings-network"
          role="tabpanel"
          aria-labelledby="settings-network-tab"
          hidden={tab !== "network"}
          className={tab === "network" ? `settings-enter-${tabDir}` : undefined}
        >
          <NetworkSettings state={props.state} save={props.save} onOpenCli={() => selectTab("cli")} />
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

function NetworkSettings({ state, save, onOpenCli }: Pick<SettingsProps, "state" | "save"> & { onOpenCli: () => void }) {
  const active = state.config.networkProxy;
  const locked = state.config.networkProxyLocked === true;
  const [custom, setCustom] = useState(!!active);
  const [value, setValue] = useState(active === "invalid" ? "" : active ?? "127.0.0.1:7890");
  const [busy, setBusy] = useState("");
  const [result, setResult] = useState<{ text: string; error?: boolean }>();
  function edit(next: string) {
    setValue(next);
    setResult(undefined);
  }
  async function apply(action: "cloud" | "test" | "save") {
    setBusy(action);
    setResult(undefined);
    try {
      if (action === "cloud") {
        await save({ config: { localOnly: !state.config.localOnly } });
        return;
      }
      const address = custom ? proxyAddress(value) : "";
      if (action === "test") {
        await requestHost("network.test", { proxy: address }, 35000);
        setResult({ text: address === active ? "代理连接成功" : "连接成功，保存后生效" });
        return;
      }
      await save({ config: { networkProxy: address } });
      if (address) setValue(address);
      setResult({ text: address ? "已启用独立代理" : "已恢复默认网络" });
    } catch (error) {
      setResult({ text: readableError(error), error: true });
    } finally { setBusy(""); }
  }
  const changed = custom ? value.trim() !== active : !!active;
  return <div className="settings-pane">
    <div className="settings-form-scroll">
      <div className="settings-preference-card">
        <label className="checkbox-row">
          <input type="checkbox" checked={!state.config.localOnly}
            disabled={!!busy} onChange={() => void apply("cloud")} />
          允许云端 API 和联网搜索
        </label>
        <button type="button" className="cli-network-link" onClick={onOpenCli}>
          <span>本地 CLI</span>
          <strong>{state.config.cliBridge?.enabled ? !active || active === "invalid" ? "等待代理" : CLI_LABELS[state.config.cliBridge.engine] : "已关闭"}</strong>
          <Icon name="arrow" size={13}/>
        </button>
      </div>
      <div className="settings-preference-card">
        <div className="network-heading">
          <strong>Comfdex 网络</strong>
          <span className="network-current">{active === "invalid" ? "代理地址无效" : active || "当前使用默认网络"}</span>
        </div>
        {locked ? <p className="settings-caption">已锁定独立代理 · 断开时停止联网</p> : <>
        <div className="cli-choices network-choices" role="group" aria-label="网络方式">
          {[false, true].map(enabled => (
            <button key={String(enabled)} disabled={!!busy} aria-pressed={enabled === custom}
              onClick={() => { setCustom(enabled); setResult(undefined); }}>
              {enabled ? "独立代理" : "默认网络"}
            </button>
          ))}
        </div>
        {custom ? <>
          <Field label="HTTP 或混合代理">
            <input aria-label="代理地址" spellCheck={false} disabled={!!busy} value={value}
              placeholder="127.0.0.1:7890" onChange={event => edit(event.target.value)} />
          </Field>
          <div className="network-presets">
            <span>本机端口</span>
            {[7890,7897,10809].map(port => <button key={port} className="secondary-button"
              disabled={!!busy} onClick={() => edit("127.0.0.1:" + port)}>{port}</button>)}
          </div>
          <p className="settings-caption">代理探测失败立即停止 CLI，不自动重试。本机 ComfyUI 保持直连。</p>
        </> : <p className="settings-caption">{active ? "关闭后 CLI 停用，其他服务恢复默认网络。" : "CLI 需要独立代理。"}</p>}
        </>}
      </div>
    </div>
    {(custom || active || result) && <footer className="settings-actions">
      {result && <p className={"settings-feedback" + (result.error ? " error" : "")} role={result.error ? "alert" : "status"}>{result.text}</p>}
      <div>
        {custom && <button className="secondary-button" disabled={!!busy || !isPhotoshopHost() || !value.trim()}
          onClick={() => void apply("test")}>{busy === "test" ? "测试中…" : "测试代理"}</button>}
        {!locked && (custom || active) && <button className="primary-button" disabled={!!busy || !changed || (custom && !value.trim())}
          onClick={() => void apply("save")}>{custom ? "保存代理" : "关闭代理并恢复默认"}</button>}
      </div>
    </footer>}
  </div>;
}

function ModelPicker({
  prefix, saved, catalog, modelId, modelInput, busy, canFetch, fetchLabel,
  showModels, setShowModels, query, setQuery, checkedModels, setCheckedModels,
  fetchModels, manageModels, pick, onInput,
}: {
  prefix:string; saved:ApiModel[]; catalog:ApiModel[]; modelId:string;
  modelInput:React.RefObject<HTMLInputElement>; busy:string; canFetch:boolean; fetchLabel:string;
  showModels:boolean; setShowModels:(show:boolean)=>void; query:string; setQuery:(query:string)=>void;
  checkedModels:string[]; setCheckedModels:React.Dispatch<React.SetStateAction<string[]>>;
  fetchModels:()=>void; manageModels:(remove:boolean)=>void; pick:(model:ApiModel)=>void; onInput:(id:string)=>void;
}) {
  const options = [
    ...new Map(
      [...saved, ...catalog].map((model) => [model.id, model]),
    ).values(),
  ].filter((model) =>
    `${model.label} ${model.id}`.toLowerCase().includes(query.toLowerCase()),
  );
  return <>
        <div className="settings-model-label">
          <label htmlFor={prefix + "-model-input"}>模型</label>
          <button
            className="text-button"
            disabled={!canFetch || !!busy}
            onClick={() => void fetchModels()}
          >
            <Icon name="refresh" size={13} spin={busy === "models"} />
            {busy === "models" ? "获取中…" : fetchLabel}
          </button>
        </div>
        <div className="settings-model-input">
          <input
            id={prefix + "-model-input"}
            ref={modelInput}
            aria-label="模型 ID"
            role="combobox"
            aria-expanded={showModels}
            aria-controls={prefix + "-model-options"}
            aria-autocomplete="list"
            value={modelId}
            disabled={!!busy}
            maxLength={200}
            placeholder="选择模型，或直接输入模型 ID"
            onChange={event => onInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setShowModels(false);
              }
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setShowModels(true);
                document
                  .getElementById(prefix + "-model-options")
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
                    saved.some((model) => model.id === id),
                  )
                }
                onClick={() => void manageModels(true)}
              >
                删除所选
              </button>
            </div>
            <div
              id={prefix + "-model-options"}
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
                    <span>{model.label !== model.id ? model.label + " · " : ""}{model.id}</span>
                    {saved.some((item) => item.id === model.id) && (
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
  </>;
}

function CliSettings({state, save, onOpenNetwork, active, selection}: Pick<SettingsProps, "state" | "save"> & {
  onOpenNetwork: () => void; active:boolean; selection?:{engine:CliEngineId};
}) {
  const saved = normalizeCliConfig(state.config.cliBridge);
  const [draft,setDraft] = useState(saved);
  const [busy,setBusy] = useState("");
  const [feedback,setFeedback] = useState<{text:string; error?:boolean}>();
  const [results,setResults] = useState<CliDetection>();
  const installAbort = useRef<AbortController>();
  useEffect(() => () => installAbort.current?.abort(), []);
  const proxy = state.config.networkProxy;
  const proxyDamaged = !proxy || proxy === "invalid";
  const enabledHost = isPhotoshopHost();
  const engine = draft.engine;
  const name = CLI_LABELS[engine];
  const {models:catalog,loading,error,refresh} = useCliCatalog(state.config,active,engine);
  const modelInput = useRef<HTMLInputElement>(null);
  const [showModels,setShowModels] = useState(false);
  const [query,setQuery] = useState("");
  const [checkedModels,setCheckedModels] = useState<string[]>([]);
  const added = (draft.savedModels?.[engine] ?? []).map(m =>
    engine === "agy" ? catalog.find(c=>c.id===m.id) ?? m : m);
  const current = cliModels(draft,engine,catalog);
  const selectedId = draft.model || current[0]?.id || "";
  const pathChanged = (draft.commands?.[engine] || "").trim() !== (saved.commands?.[engine] || "");
  function selectEngine(id:CliEngineId) {
    setDraft(old => switchCli(old,id));
    setQuery("");
    setCheckedModels([]);
    setShowModels(false);
    setFeedback(undefined);
  }
  useEffect(() => { if (selection) selectEngine(selection.engine); },[selection]);
  function manageModels(remove:boolean) {
    const models = remove ? added.filter(m=>!checkedModels.includes(m.id)) :
      [...added,...catalog.filter(m=>checkedModels.includes(m.id) && !added.some(old=>old.id === m.id))];
    const model = models.find(m => m.id === draft.model)?.id ?? models[0]?.id ?? "";
    edit({savedModels:{...draft.savedModels,[engine]:models},model});
    setCheckedModels([]);
  }
  const found = results?.find(item => item.engine === engine);
  const path = found?.path ?? draft.commands?.[engine] ?? "";
  const configured = !!path || (!error && !!catalog.length && !pathChanged);
  const managed = path.toLowerCase().replace(/\//g, "\\").endsWith("\\comfdex\\cli\\" + engine + (engine === "codex" ? "\\bin" : "") + "\\" + engine + ".exe");
  function edit(change:Partial<CliBridgeConfig>) {
    setDraft(old => ({...old,...change}));
    setFeedback(undefined);
    if (change.commands) setResults(undefined);
  }
  async function apply(action:"save"|"install"|"detect"|"toggle"|"test") {
    setBusy(action);
    setFeedback(undefined);
    try {
      if (action === "toggle") {
        await save({config:{cliBridge:{...saved,enabled:!saved.enabled}}});
        edit({enabled:!saved.enabled});
        return;
      }
      let config = normalizeCliConfig(draft);
      validateCliConfig(config);
      if (action === "detect") {
        setResults(await requestHost<CliDetection>("cli.detect", { commands: config.commands }, 30000));
        return;
      }
      if (action === "install") {
        const controller = typeof AbortController === "undefined" ? undefined : new AbortController();
        installAbort.current = controller;
        try {
          const installed = await requestHost<{path:string}>("cli.install",{engine},620000,undefined,controller?.signal);
          config = {...config,enabled:true,commands:{...config.commands,[engine]:installed.path}};
          validateCliConfig(config);
        } finally {
          if (installAbort.current === controller) installAbort.current = undefined;
        }
      }
      let testId = selectedId;
      if (engine === "agy" && selectedId && (action === "save" || action === "test")) {
        const id = agyBase(selectedId);
        const choice = catalog.find(m=>m.id===id) ?? config.savedModels?.agy?.find(m=>m.id===id);
        if (choice) {
          // Persist the available variants, including the default when no subset was picked.
          const savedRows = added.length ? [...added.filter(m=>m.id!==id),choice] : catalog.length ? catalog : [choice];
          config = {...config,model:id, savedModels:{...config.savedModels,agy:savedRows}};
          testId = agyChoice(choice).id;
        }
      }
      await save({config:{cliBridge:config}});
      setDraft(config);
      if (action === "test") {
        const reply = await requestHost<{text:string}>("api.chat", {
          id:cliServiceId(engine), modelId:testId, messages:[{role:"user", text:"请只回复 OK。"}], stream:true,
        }, CHAT_REQUEST_TIMEOUT_MS);
        setFeedback({text:"连接成功 · " + selectedId + " · " + reply.text.trim().slice(0,60)});
      } else if (action === "install") {
        setResults(undefined);
        setFeedback({text:name + " 已安装并设为默认。请使用已登录的本机账号。"});
      } else setFeedback({text:"CLI 设置已保存"});
    } catch(error) {
      setFeedback(action === "install" && error && typeof error === "object" && (error as {code?:string}).code === "CHAT_STOPPED"
        ? {text:"已取消安装。"}
        : {text:readableError(error),error:true});
    }
    finally {setBusy("");}
  }
  return <div className="settings-pane">
    <div className="settings-form-scroll">
      <fieldset className="cli-settings" disabled={!!busy}>
        <div className="network-heading">
          <strong>默认 CLI</strong>
          <label className="checkbox-row"><input type="checkbox" checked={saved.enabled}
            onChange={() => void apply("toggle")}/>启用本地 CLI</label>
        </div>
        <div className="cli-choices" role="group" aria-label="默认 CLI">
          {CLI_ENGINES.map(id => <button key={id} aria-pressed={engine===id}
            onClick={() => selectEngine(id)}>
            {engine===id && <Icon name="check" size={13}/>}
            <strong>{CLI_LABELS[id]}</strong>
            <span>{{codex:"OpenAI",agy:"Google",claude:"Anthropic"}[id]}</span>
          </button>)}
        </div>
        <div className="settings-preference-card cli-wizard">
          <div className="network-heading">
            <strong>{name}</strong>
            <span className="network-current" role="status">
              {found ? (path ? "已找到" : "未找到") : path ? "已配置路径" : configured ? "已找到" : "自动查找"}
            </span>
          </div>
          {path && <p className="settings-caption cli-path">{path}</p>}
          <div className="update-actions">
            <button className="secondary-button" disabled={!saved.enabled || !enabledHost}
              title={saved.enabled ? "查找本机安装路径" : "先启用本地 CLI"}
              onClick={() => void apply("detect")}>{busy === "detect" ? "查找中…" : "检测本机"}</button>
            {(!configured || managed) && <button className={managed ? "secondary-button" : "primary-button"} disabled={!enabledHost || proxyDamaged}
              onClick={() => void apply("install")}>
              {busy === "install" ? "安装中…" : managed ? "重新安装" : "安装并启用"}
            </button>}
          </div>
          <p className="settings-caption">请用本人账号在官方客户端登录。独立代理无法接管浏览器。</p>
          <p className="settings-caption">{engine === "agy" ? "Work 通过 AGY ACP 调用本轮 MCP 工具。" :
            engine === "codex" ? "Work 通过 Codex exec 调用本轮 MCP 工具。" :
            "Work 使用原版 Claude Code 和本轮 MCP 工具。对外提供服务需遵守 Anthropic 商业条款。"}</p>
          {busy === "install" && <progress aria-label="正在下载安装"/>}
          {!saved.enabled && !busy && <p className="settings-caption">启用后可检测已有安装。</p>}
        </div>
        <button className="cli-network-link" type="button" onClick={onOpenNetwork}>
          <Icon name="globe" size={15}/><span>网络</span>
          <strong>{proxyDamaged ? "设置独立代理" : proxy}</strong>
          <Icon name="arrow" size={13}/>
        </button>
        {saved.enabled && !proxyDamaged && <div className="cli-catalog">
          {engine === "agy" && <p className="settings-caption">这里只选模型。思考强度在 AI Agent 输入框下方调节。</p>}
          <ModelPicker prefix="cli" saved={added} catalog={catalog} modelId={draft.model || ""}
            modelInput={modelInput} busy={busy || (loading ? "models" : "")}
            canFetch={enabledHost && !pathChanged} fetchLabel="获取模型"
            {...{showModels,setShowModels,query,setQuery,checkedModels,setCheckedModels,manageModels}}
            fetchModels={() => {setQuery(""); setShowModels(true); refresh();}}
            onInput={model => edit({model})}
            pick={item => {edit({model:item.id});setShowModels(false);}} />
          {pathChanged ? <p className="settings-caption">保存路径后刷新模型</p>
            : error ? <p className="settings-feedback error">{error}</p>
            : !loading && catalog.length > 0 && <p className="settings-caption">
              {added.length ? "已选 " + added.length + " 个模型" : "已获取 " + catalog.length + " 个模型"}
              {!draft.model && selectedId && " · 默认 " + selectedId}
            </p>}
        </div>}
        <details className="settings-advanced">
          <summary>路径与工作目录</summary>
          <Field label={name + " 路径"}>
            <input value={draft.commands?.[engine] ?? ""} placeholder="留空自动查找"
              onChange={event => edit({commands:{...draft.commands,[engine]:event.target.value}})}/>
          </Field>
          {configured && !managed && <button className="text-button"
            disabled={!enabledHost || proxyDamaged} onClick={() => void apply("install")}>
            改用 Comfdex 安装的 {name}
          </button>}
          <Field label="Chat 工作目录">
            <input value={draft.workingDirectory} placeholder="留空使用临时目录"
              onChange={event => edit({workingDirectory:event.target.value})}/>
          </Field>
        </details>
      </fieldset>
    </div>
    <footer className="settings-actions">
      {feedback && <p className={"settings-feedback"+(feedback.error?" error":"")} role={feedback.error?"alert":"status"}>{feedback.text}</p>}
      <div>
        {busy === "install" ? (
          <button className="secondary-button" onClick={() => installAbort.current?.abort()}>取消安装</button>
        ) : (
          <>
            <button className={saved.enabled && !proxyDamaged ? "secondary-button" : "primary-button"}
              disabled={!!busy || JSON.stringify(saved) === JSON.stringify(normalizeCliConfig(draft))}
              onClick={() => void apply("save")}>{engine === saved.engine ? "保存设置" : "设为默认并保存"}</button>
            {saved.enabled && !proxyDamaged && <button className="primary-button"
              disabled={!!busy || !selectedId || !!loading || !enabledHost || pathChanged}
              onClick={() => void apply("test")}>{busy === "test" ? "测试中…" : "保存并测试"}</button>}
          </>
        )}
      </div>
    </footer>
  </div>;
}

function ServiceSettings({
  state,
  save,
  editService,
  serviceId, openCli,
}: Pick<SettingsProps, "state" | "save" | "editService" | "serviceId"> & {openCli: (engine:CliEngineId) => void}) {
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
      throw new Error("请输入 API Key。");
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
          ? `找到 ${result.models.length} 个模型`
          : "目录为空，请输入模型 ID。",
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
  return (
    <div className="settings-pane service-settings">
      <div className="settings-form-scroll">
        <div className="service-switch-row">
          <select
            aria-label="服务"
            value={saved ? draft.id : "new"}
            disabled={!!busy}
            onChange={event => {
              const engine = cliServiceEngine(event.target.value);
              if (engine) openCli(engine);
              else choose(state.apiServices.find(service => service.id === event.target.value) ?? newApiService());
            }}
          >
            {!state.apiServices.length && <option value="new">新建服务</option>}
            {state.apiServices.map((service) => (
              <option key={service.id} value={service.id}>
                {service.name}
              </option>
            ))}
            <optgroup label="本地 CLI">
              {CLI_ENGINES.map(id => <option key={id} value={cliServiceId(id)}>{CLI_LABELS[id]}</option>)}
            </optgroup>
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
        <ModelPicker prefix="settings" saved={draft.models} catalog={catalog} modelId={modelId}
          modelInput={modelInput} busy={busy} canFetch={native}
          fetchLabel={state.config.localOnly ? "启用并获取模型" : "获取模型"}
          {...{showModels,setShowModels,query,setQuery,checkedModels,setCheckedModels,fetchModels,manageModels,pick}}
          onInput={value => {
            setModelId(value);
            const model = draft.models.find(item => item.id === value);
            if (model) {
              setPurpose(modelPurpose(model,draft));
              setVision(model.capabilities.includes("vision"));
            }
            setFeedback(undefined);
          }}/>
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
                setFeedback({ text: "已保存" });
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
                ? state.config.localOnly ? "保存、启用并测试" : "保存并测试"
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
  localBusy,
  localPackages,
  localComfy,
}: SettingsProps) {
  const [url, setUrl] = useState(state.config.comfyUrl);
  const [path, setPath] = useState("");
  useEffect(() => setUrl(state.config.comfyUrl), [state.config.comfyUrl]);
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
            {localBusy ? "连接中" : labels[connection]}
          </span>
        </div>
        {isPhotoshopHost() && (
          <div className="aki-packages">
            {state.config.comfyPackageRoot && (
              <p className="aki-default">{state.config.comfyPackageRoot} · {state.config.comfyUrl.split(":").pop()}</p>
            )}
            <div className="aki-actions">
              <button type="button" className="primary-button"
                disabled={connection === "connecting"}
                onClick={() => { setError(""); if (localBusy) cancelCheck(); else void localComfy("quick"); }}>
                <Icon name="refresh" size={14} spin={localBusy} />
                {localBusy ? "停止等待" : connection === "ready" && state.config.comfyPackageRoot ? "重新连接秋叶" : "启动并连接秋叶"}
              </button>
              <button type="button" className="secondary-button"
                disabled={localBusy || connection === "connecting"}
                onClick={() => { setError(""); void localComfy("scan", path.trim()); }}>
                扫描本机
              </button>
            </div>
            {localPackages.map(pack => (
              <button key={pack.root} className="aki-package" type="button"
                disabled={localBusy || connection === "connecting" || pack.status === "occupied"}
                onClick={() => { setError(""); void localComfy("select", pack.root); }}>
                <span>
                  <strong>{pack.root.split(/[\\/]/).pop()} · {pack.port}</strong>
                  <small>{pack.root}</small>
                  <small>{pack.root === state.config.comfyPackageRoot && "默认 · "}{packageStatus[pack.status]}</small>
                </span>
                <b>{pack.status === "offline" ? "启动并连接" : pack.status === "occupied" ? "不可用" : "连接"}</b>
              </button>
            ))}
            <details>
              <summary>没找到整合包？指定目录</summary>
              <input value={path} onChange={event => setPath(event.target.value)}
                aria-label="整合包根目录" placeholder="填入含 .launcher 和 python 的文件夹路径" />
              <p className="settings-caption">填写后点击「扫描本机」。</p>
            </details>
          </div>
        )}
        <details className="comfy-options" open={!isPhotoshopHost() || undefined}>
          <summary>手动连接</summary>
          <Field label="服务地址">
            <input
              disabled={localBusy}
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
                disabled={localBusy}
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
          <button
            className="secondary-button"
            disabled={localBusy || !url.trim() || !isPhotoshopHost()}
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
        </details>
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
  const [confirmClear,setConfirmClear] = useState(false);
  useEffect(() => { if (!active) setConfirmClear(false); },[active]);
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
    setConfirmClear(false);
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
              onClick={() => setConfirmClear(true)}
            >
              <Icon name="trash" size={14} />
              {desktopCache ? "清理脚本与缓存" : "清理缓存"}
            </button>
          </div>
          {confirmClear && <section className="inline-confirm" aria-label="确认清理">
            <p role="alert">{desktopCache ? cleanupWarning : "将删除图片缓存、全部对话和草稿。此操作无法撤销。"}</p>
            <div className="button-row">
              <button className="secondary-button" onClick={() => setConfirmClear(false)}>取消</button>
              <button className="secondary-button danger-text" disabled={busy}
                onClick={() => void cacheAction("cache.clear")}>确认清理</button>
            </div>
          </section>}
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

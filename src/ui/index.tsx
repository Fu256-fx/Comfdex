import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { sections, tools, resolveToolWorkflow } from "./catalog";
import { quickPackage } from "../core/local-comfy";
import { PromptPanel } from "./prompt-panel";
import { ConnectionSettings } from "./connection-settings";
import type { ServiceMutation, SettingsTab } from "./connection-settings";
import { CloudPanel } from "./cloud-panel";
import { BasicToolDetail } from "./basic-tool";
import { BasicToolActions, BasicToolEditor, DeleteBasicToolDialog } from "./basic-tool-editor";
import { RelightFullscreenApp } from "./relight-studio";
import { GlowFullscreenApp } from "./glow-studio";
import { NaturalColorControl } from "./natural-color-control";
import { createUuid } from "../core/id";
import { PLUGIN_VERSION } from "../core/updates";
import { Field } from "./fields";
import { StudioFullscreenApp, WorkflowPreview } from "./workflow-preview";
import { WorkflowControls } from "./workflow-controls";
import { SdpppPanel } from "./sdppp-panel";
import { InvocationModeBar, NativeWindowCard } from "./native-invocation-bar";
import { isSdpppCanvas } from "../core/sdppp-runtime";
import {
  analyzeWorkflowInvocation,
  readPreferredInvocationMode,
  workflowModeKey,
  writePreferredInvocationMode,
} from "../core/native-invocation";
import { updateSdpppJob } from "../services/sdppp-runtime";
import { BrandMark, Icon } from "./icons";
import type { Tool } from "./catalog";
import type {
  ApiWorkflow,
  CanvasWorkflowDocument,
  ConnectionStatus,
  HostInfo,
  InvocationMode,
  LocalComfyPackage,
  NativeWindowSession,
  NodeCatalog,
  SectionId,
  StoredState,
  ThemeId,
  WorkflowBinding,
  WorkflowPreset,
  WorkflowDescriptor,
  ServerWorkflow,
  BasicJob,
  TaskList,
  CloudJob,
  BasicWorkflowSource,
  CustomBasicTool,
} from "../types";
import { defaultState, normalizeComfyUrl } from "../core/config";
import type { StateUpdate } from "../core/config";
import { AppError, readableError } from "../core/errors";
import {
  inferBindings,
  applyBindings,
  MAX_WORKFLOW_BYTES,
  parseWorkflow,
  parseWorkflowJson,
  validateWorkflow,
} from "../core/workflows";
import {
  parseWorkflowDocument,
  parseWorkflowDocumentForInvocation,
  bindCapturedInput,
  updateWorkflowInput,
  readWorkflowDescriptor,
  selectWorkflowProfile,
} from "../core/workflow-document";
import {
  isPhotoshopHost,
  nativeWindow,
  requestHost,
  stateStore,
  testComfyConnection,
  loadComfyNodes,
  loadServerWorkflows,
  readServerWorkflow,
} from "../services/bridge";
import "./style.css";
import "./themes.css";
import "./prompt-chat.css";
import "./connection-settings.css";
import "./cloud-panel.css";
import { ThemeSwitcher } from "./themes";
import { inTaskQueue, TaskProgress } from "./task-progress";
import { taskPollDelay, type TaskSnapshot } from "../core/task-snapshots";
import { armCompletionSound, playCompletionSound } from "./completion-sound";
const statusLabels: Record<ConnectionStatus, string> = {
  disconnected: "未连接",
  connecting: "连接中",
  ready: "连接成功",
  busy: "服务繁忙",
  error: "连接失败",
};
function App() {
  const [section, setSection] = useState<SectionId>("basic");
  const [tool, setTool] = useState<Tool | null>(null);
  const [toolEditor, setToolEditor] = useState(false);
  const [toolToDelete, setToolToDelete] = useState<Pick<CustomBasicTool, "id" | "name">>();
  const [navMotion, setNavMotion] = useState<
    "right" | "left" | "detail" | "back"
  >("right");
  const [state, setState] = useState<StoredState>(defaultState);
  const customTool = state.basicTools.find((item) => item.id === tool?.id);
  const [loaded, setLoaded] = useState(false);
  const [colorSaving, setColorSaving] = useState(false);
  const colorWriteActive = useRef(false);
  const [storageError, setStorageError] = useState("");
  const [host, setHost] = useState<HostInfo | null>(null);
  const [tasks, setTasks] = useState<TaskList>({ local: [], cloud: [] });
  // Keep full results for cloud previews, SDPPP and completion notifications.
  const hasTasks = tasks.local.some(inTaskQueue) || tasks.cloud.some(inTaskQueue);
  const [selectedCloud, setSelectedCloud] = useState("");
  const [writingCloud, setWritingCloud] = useState<string[]>([]);
  const taskRevision = useRef(0);
  const knownTasks = useRef<string>();
  const pollDelay = taskPollDelay(tasks);
  const job = tasks.local.find((item) =>
    !["completed", "cancelled", "failed", "write-pending"].includes(item.status)
  ) ?? tasks.local[tasks.local.length - 1] ?? null;
  function setJob(next: BasicJob) {
    taskRevision.current++;
    knownTasks.current = undefined;
    setTasks((previous) => {
      const key = next.engine ?? "local";
      const items = previous[key];
      return {
        ...previous,
        [key]: items.some((item) => item.id === next.id)
          ? items.map((item) => item.id === next.id ? next : item)
          : [...items, next],
      };
    });
  }
  async function refreshTasks() {
    const revision = ++taskRevision.current;
    try {
      const result = await requestHost<TaskSnapshot | null>("tasks.list", { revision: knownTasks.current });
      if (revision === taskRevision.current) {
        setJobError("");
        if (result && "unchanged" in result) return;
        knownTasks.current = result?.revision;
        setTasks({
          local: Array.isArray(result?.local) ? result.local : [],
          cloud: Array.isArray(result?.cloud) ? result.cloud : [],
        });
      }
    } catch (error) {
      if (revision === taskRevision.current) setJobError(readableError(error));
    }
  }
  async function writeCloud(cloud: CloudJob) {
    setWritingCloud((ids) => [...ids, cloud.id]);
    try {
      // Keep the same token across tabs, the drawer and bridge timeouts.
      const receipt = await requestHost<import("../host/write-cloud-selection").CloudWriteReceipt>(
        "cloud.writeSelection", { id: cloud.id, requestId: "return-" + cloud.id }, 120000,
      );
      await refreshTasks();
      return receipt;
    } finally {
      setWritingCloud((ids) => ids.filter((id) => id !== cloud.id));
    }
  }
  const [jobError, setJobError] = useState("");
  const seenJobs = useRef(new Set<string>());
  useEffect(() => {
    document.addEventListener("pointerdown", armCompletionSound);
    document.addEventListener("keydown", armCompletionSound);
    return () => {
      document.removeEventListener("pointerdown", armCompletionSound);
      document.removeEventListener("keydown", armCompletionSound);
    };
  }, []);
  useEffect(() => {
    for (const item of tasks.local) void updateSdpppJob(item);
    const active = new Set<string>();
    for (const item of [...tasks.local, ...tasks.cloud]) {
      if (!["completed", "failed", "cancelled"].includes(item.status))
        active.add(item.id);
      if (item.status === "completed" && seenJobs.current.has(item.id) && state.config.completionSound !== false)
        void playCompletionSound(state.config.completionSoundVolume).catch(() =>
          setNotice("结果已完成。音效未能播放，可在设置中点击试听。"),
        );
    }
    seenJobs.current = active;
  }, [tasks, state.config.completionSound, state.config.completionSoundVolume]);
  useEffect(() => {
    if (!isPhotoshopHost()) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refreshTasks();
      if (alive) timer = setTimeout(poll, pollDelay);
    }
    void poll();
    return () => {
      alive = false;
      taskRevision.current++;
      clearTimeout(timer);
    };
  }, [pollDelay]);
  const [connection, setConnection] =
    useState<ConnectionStatus>("disconnected");
  const [connectionMessage, setConnectionMessage] = useState("");
  const [localPackages, setLocalPackages] = useState<LocalComfyPackage[]>([]);
  const [localBusy, setLocalBusy] = useState(false);
  const localAttempt = useRef(0);
  const [catalog, setCatalog] = useState<NodeCatalog>();
  const [serverWorkflows, setServerWorkflows] = useState<ServerWorkflow[]>([]);
  const [nativeSession, setNativeSession] = useState<NativeWindowSession>({
    open: false,
    state: "closed",
  });
  const [workflowScanBusy, setWorkflowScanBusy] = useState(false);
  const [workflowScanError, setWorkflowScanError] = useState("");
  const [workflowSourceUrl, setWorkflowSourceUrl] = useState("");
  const workflowScan = useRef(0);
  const [settings, setSettings] = useState(false);
  const [settingsServiceId, setSettingsServiceId] = useState<string>();
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("services");
  function showSettings(serviceId?: string, tab: SettingsTab = "services") {
    setSettingsServiceId(serviceId);
    setSettingsTab(tab);
    setSettings(true);
  }
  const [notice, setNotice] = useState("");
  const [visited, setVisited] = useState<SectionId[]>(["basic"]);
  const scroll = useRef<HTMLElement>(null);
  const scrollPositions = useRef(new Map<string, number>());
  const focusAfterNavigation = useRef<string>();
  const [workflowPrompt, setWorkflowPrompt] = useState("");
  const [cloudPrompt, setCloudPrompt] = useState("");
  const [theme, setTheme] = useState<ThemeId>("ps-blue");
  const requestedTheme = useRef<ThemeId>("ps-blue");
  const stateWrites = useRef(Promise.resolve());
  const logoClicks = useRef({ count: 0, time: 0 });
  const savedState = useRef<StoredState>(state);
  const connectAttempt = useRef(0);
  async function refreshWorkflows(url: string) {
    const scan = ++workflowScan.current;
    const connectionId = connectAttempt.current;
    setWorkflowScanBusy(true);
    setWorkflowScanError("");
    try {
      const files = await loadServerWorkflows(url);
      if (
        scan !== workflowScan.current ||
        connectionId !== connectAttempt.current
      )
        return;
      setServerWorkflows(files);
      setWorkflowSourceUrl(url);
    } catch (error) {
      if (
        scan === workflowScan.current &&
        connectionId === connectAttempt.current
      )
        setWorkflowScanError(readableError(error));
    } finally {
      if (scan === workflowScan.current) setWorkflowScanBusy(false);
    }
  }
  useEffect(() => {
    if (connection !== "ready" || !workflowSourceUrl) return;
    const timer = setInterval(
      () => void refreshWorkflows(workflowSourceUrl),
      15000,
    );
    return () => clearInterval(timer);
  }, [connection, workflowSourceUrl]);
  useEffect(() => {
    let alive = true;
    stateStore
      .load()
      .then((value) => {
        if (alive) {
          savedState.current = value;
          requestedTheme.current = value.config.theme;
          setTheme(value.config.theme);
          setState(value);
          setLoaded(true);
        }
      })
      .catch((error) => {
        if (alive) {
          setStorageError(readableError(error));
          setLoaded(true);
        }
      });
    if (isPhotoshopHost()) {
      requestHost<HostInfo>("hello")
        .then((value) => {
          if (alive) setHost(value);
        })
        .catch((error) => {
          if (alive) setNotice(readableError(error));
        });
      nativeWindow
        .status()
        .then((session) => {
          if (alive && session) setNativeSession(session);
        })
        .catch(() => {});
    }
    const offNative = nativeWindow.onStatus((session) => {
      if (alive) setNativeSession(session);
    });
    return () => {
      alive = false;
      offNative();
    };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5500);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    logoClicks.current = { count: 0, time: 0 };
  }, [theme]);
  function acceptState(next: StoredState) {
    savedState.current = next;
    setState(next);
  }
  function queueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const write = stateWrites.current.then(operation);
    stateWrites.current = write.then(
      () => {},
      () => {},
    );
    return write;
  }
  async function save(change: StateUpdate) {
    if (storageError)
      throw new AppError(
        "STORAGE_LOCKED",
        "原配置读取失败，已阻止覆盖，请先处理配置。",
      );
    if (!loaded)
      throw new AppError("STORAGE_LOADING", "配置仍在加载，请稍候。");
    await queueWrite(async () => {
      const patch =
        typeof change === "function" ? change(savedState.current) : change;
      if (patch) acceptState(await stateStore.patch(patch));
    });
  }
  async function saveBasicTool(item: CustomBasicTool) {
    await save((latest) => ({
      basicTools: latest.basicTools.some((entry) => entry.id === item.id)
        ? latest.basicTools.map((entry) => entry.id === item.id ? item : entry)
        : [...latest.basicTools, item],
    }));
    setToolEditor(false);
  }
  const editService: ServiceMutation = (op, payload, timeout) =>
    queueWrite(async () => {
      const result = await requestHost<Awaited<ReturnType<ServiceMutation>>>(
        op,
        payload,
        timeout,
      );
      if (result) acceptState(result.state);
      return result;
    });
  function switchTheme(next: ThemeId) {
    requestedTheme.current = next;
    setTheme(next);
    void save((latest) =>
      latest.config.theme === requestedTheme.current
        ? undefined
        : { config: { theme: requestedTheme.current } },
    ).catch((error) => setNotice(`主题已切换；${readableError(error)}`));
  }
  function touchLogo() {
    if (theme !== "claude") return;
    const now = Date.now();
    const count =
      now - logoClicks.current.time < 1100 ? logoClicks.current.count + 1 : 1;
    logoClicks.current = { count, time: now };
    if (count === 3) {
      logoClicks.current.count = 0;
      setNotice("You are absolutely right!");
    }
  }
  function navigate(next: SectionId, nextTool: Tool | null = null) {
    if (next === section && nextTool === tool) return;
    if (!tool && scroll.current)
      scrollPositions.current.set(section, scroll.current.scrollTop);
    if (next === "basic" && section === "basic") {
      setNavMotion(nextTool ? "detail" : "back");
      focusAfterNavigation.current = nextTool
        ? ".back-button"
        : `[data-tool-id="${tool?.id}"]`;
    } else {
      const prevIdx = sections.findIndex((s) => s.id === section);
      const nextIdx = sections.findIndex((s) => s.id === next);
      setNavMotion(nextIdx >= prevIdx ? "right" : "left");
    }
    setVisited((previous) =>
      previous.includes(next) ? previous : [...previous, next],
    );
    setSection(next);
    setTool(nextTool);
    setToolEditor(false);
  }
  useLayoutEffect(() => {
    const container = scroll.current;
    if (!container) return;
    container.scrollTop = tool
      ? 0
      : (scrollPositions.current.get(section) ?? 0);
    const focusTarget = focusAfterNavigation.current;
    focusAfterNavigation.current = undefined;
    if (focusTarget)
      container
        .querySelector<HTMLElement>(focusTarget)
        ?.focus({ preventScroll: true });
  }, [section, tool]);
  function stopConnectionCheck() {
    localAttempt.current++;
    setLocalBusy(false);
    connectAttempt.current++;
    workflowScan.current++;
    setWorkflowScanBusy(false);
    setServerWorkflows([]);
    setWorkflowSourceUrl("");
    setWorkflowScanError("");
    setConnection("disconnected");
    setConnectionMessage("");
    setCatalog(undefined);
  }
  async function localComfy(mode: "quick" | "scan" | "select", root?: string) {
    if (localBusy || connection === "connecting") return;
    const attempt = ++localAttempt.current;
    const current = () => attempt === localAttempt.current;
    const saved = state.config.comfyPackageRoot;
    setLocalBusy(true);
    setConnectionMessage(mode === "select" ? "正在检查整合包…" : "正在扫描本机秋叶整合包…");
    try {
      const target = mode === "quick" ? saved : mode === "select" ? root : undefined;
      let item: LocalComfyPackage | undefined;
      if (!target) {
        const { packages } = await requestHost<{packages: LocalComfyPackage[]}>(
          "comfy.scanLocal", { root: root || saved }, 30000,
        );
        if (!current()) return;
        setLocalPackages(packages);
        if (mode === "quick") item = quickPackage(packages);
        if (!item) {
          setConnectionMessage(packages.length
            ? "选择一个整合包，连接成功后将记住目录。"
            : "未找到整合包。可填写整合包根目录再扫描，或手动连接。");
          return;
        }
      }
      if (target) {
        setConnectionMessage("正在检查并启动秋叶…");
        const { packages } = await requestHost<{packages: LocalComfyPackage[]}>(
          "comfy.startLocal", { root: target }, 30000,
        );
        if (!current()) return;
        item = packages[0];
        setLocalPackages(list => [...packages, ...list.filter(p => p.root !== target)]);
      }
      if (!item) throw new Error("请重新扫描整合包。");
      const { port, root: packageRoot } = item;
      const url = normalizeComfyUrl(`http://localhost:${port}`);
      if (item.status === "starting") {
        const deadline = Date.now() + 180000;
        setConnectionMessage(`秋叶正在启动 · 等待端口 ${port}，可关闭设置继续等待。`);
        while (current()) {
          await new Promise(resolve => setTimeout(resolve, 1500));
          if (!current()) return;
          try {
            await testComfyConnection(url);
            break;
          } catch {
            if (Date.now() >= deadline)
              throw new Error(`端口 ${port} 等待超时，请检查秋叶启动日志或稍后重新扫描。`);
          }
        }
      }
      if (!current()) return;
      await connect(url, packageRoot);
    } catch (error) {
      if (!current()) return;
      const message = readableError(error);
      setConnectionMessage(message);
      setNotice(message);
    } finally {
      if (current()) setLocalBusy(false);
    }
  }
  async function connect(value: string, packageRoot?: string) {
    localAttempt.current++;
    setLocalBusy(false);
    const attempt = ++connectAttempt.current;
    setConnection("connecting");
    setConnectionMessage("正在检查本机连接…");
    setCatalog(undefined);
    workflowScan.current++;
    setServerWorkflows([]);
    setWorkflowSourceUrl("");
    setWorkflowScanError("");
    try {
      const url = normalizeComfyUrl(value);
      await testComfyConnection(url);
      if (attempt !== connectAttempt.current) return;
      setConnection("ready");
      setWorkflowSourceUrl(url);
      void refreshWorkflows(url);
      setConnectionMessage("已连接，读取节点中…");
      void save((latest) =>
        attempt === connectAttempt.current && (latest.config.comfyUrl !== url ||
          (packageRoot && latest.config.comfyPackageRoot !== packageRoot))
          ? { config: { comfyUrl: url, comfyPackageRoot: packageRoot ?? "" } }
          : undefined,
      ).catch((error) => {
        if (attempt === connectAttempt.current)
          setNotice(`服务已连接，但地址未保存：${readableError(error)}`);
      });
      setLocalPackages([]);
      void loadComfyNodes(url)
        .then((result) => {
          if (attempt !== connectAttempt.current) return;
          setCatalog(result.nodes);
          setConnectionMessage(`已连接 · 已读取 ${result.nodeCount} 种节点`);
        })
        .catch((error) => {
          if (attempt === connectAttempt.current)
            setConnectionMessage(
              `服务已响应，但节点列表未就绪：${readableError(error)}`,
            );
        });
    } catch (error) {
      if (attempt === connectAttempt.current) {
        setConnection("error");
        setConnectionMessage(readableError(error));
      }
    }
  }
  async function openComfy() {
    try {
      await requestHost("comfy.open", { url: state.config.comfyUrl });
    } catch (error) {
      setNotice(readableError(error));
    }
  }
  const returnOptions = (
    <NaturalColorControl
      enabled={state.config.naturalColor !== false}
      busy={
        !loaded || colorSaving || !!storageError || job?.status === "writing" || !!writingCloud.length
      }
      onChange={(enabled) => {
        if (colorWriteActive.current) return;
        colorWriteActive.current = true;
        setColorSaving(true);
        void save({ config: { naturalColor: enabled } })
          .catch((error) =>
            setNotice(`自然校色设置未保存。${readableError(error)}`),
          )
          .finally(() => {
            colorWriteActive.current = false;
            setColorSaving(false);
          });
      }}
    />
  );
  function renderWorkflowPanel(active: boolean, boundWorkflow?: BasicWorkflowSource) {
    return <WorkflowPanel
      active={active}
      boundWorkflow={boundWorkflow}
      onJob={setJob}
      prompt={workflowPrompt}
      setPrompt={setWorkflowPrompt}
      presets={state.presets}
      catalog={catalog}
      theme={theme}
      naturalColor={state.config.naturalColor !== false}
      nativeSession={nativeSession}
      onNativeSession={setNativeSession}
      host={host}
      serverWorkflows={serverWorkflows}
      serverUrl={workflowSourceUrl}
      scanBusy={workflowScanBusy}
      scanError={workflowScanError}
      refreshWorkflows={() => refreshWorkflows(workflowSourceUrl || state.config.comfyUrl)}
      onSave={(preset) => save((latest) => ({
        presets: [preset, ...latest.presets.filter((p) => p.id !== preset.id)].slice(0, 100),
      }))}
      onDelete={(id) => save((latest) => ({
        presets: latest.presets.filter((p) => p.id !== id),
      }))}
      openComfy={openComfy}
      notify={setNotice}
    />;
  }
  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <button
            className="brand-logo-button"
            type="button"
            aria-label="Comfdex 标志"
            onClick={touchLogo}
          >
            <BrandMark />
          </button>
          <div className="brand-name">
            Comfdex<span className="version">{PLUGIN_VERSION}</span>
          </div>
        </div>
        <div className="header-actions">
          <button
            className={`connection-chip ${connection}`}
            onClick={() => showSettings(undefined, "comfy")}
            title={localBusy ? connectionMessage : "打开 ComfyUI 连接设置"}
          >
            <span className="status-dot" />
            {localBusy ? "连接中" : statusLabels[connection]}
          </button>
          <ThemeSwitcher
            selected={theme}
            onSelect={switchTheme}
            disabled={!loaded}
          />
          <button
            className="icon-button settings-trigger"
            aria-label="设置"
            onClick={() => showSettings()}
          >
            <Icon name="settings" size={18} />
          </button>
        </div>
      </header>
      <nav className="primary-nav" aria-label="一级板块">
        <div
          className="tabs"
          role="tablist"
          style={
            {
              "--tab-index": Math.max(
                0,
                sections.findIndex((s) => s.id === section),
              ),
            } as React.CSSProperties
          }
        >
          <span className="tab-slider" aria-hidden="true" />
          {sections.map((s, index) => (
            <button
              key={s.id}
              role="tab"
              id={`tab-${s.id}`}
              aria-selected={section === s.id}
              aria-controls="section-panel"
              tabIndex={section === s.id ? 0 : -1}
              className={`nav-tab ${section === s.id ? "active" : ""}`}
              onClick={() => navigate(s.id)}
              onKeyDown={(event) => {
                if (
                  ["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)
                ) {
                  event.preventDefault();
                  const target =
                    event.key === "Home"
                      ? sections[0]
                      : event.key === "End"
                        ? sections[sections.length - 1]
                        : sections[
                            (index +
                              (event.key === "ArrowRight" ? 1 : -1) +
                              sections.length) %
                              sections.length
                          ];
                  navigate(target.id);
                  document.getElementById(`tab-${target.id}`)?.focus();
                }
              }}
            >
              <Icon name={s.icon} size={16} />
              <span>{s.label}</span>
            </button>
          ))}
        </div>
      </nav>
      {!isPhotoshopHost() && (
        <div className="preview-notice">
          预览模式
          <span className="preview-detail">未连接 Photoshop</span>
        </div>
      )}
      {storageError && (
        <div className="error-banner" role="alert">
          {storageError}
        </div>
      )}
      <main
        ref={scroll}
        id="section-panel"
        role="tabpanel"
        aria-labelledby={`tab-${section}`}
        className={`main-scroll ${section === "prompt" ? "prompt-main" : ""}`}
      >
        {sections
          .filter((item) => visited.includes(item.id))
          .map((current) => (
            <div
              key={
                current.id === "basic" ? (tool?.id ?? current.id) : current.id
              }
              hidden={current.id !== section}
              className={`page-content ${current.id === "prompt" ? "prompt-page" : ""} ${current.id === section ? `page-enter page-enter-${navMotion}` : ""}`}
            >
              {current.id === "basic" && customTool ? (
                <>
                  <button className="back-button" onClick={() => navigate("basic")}>
                    <Icon name="back" size={16} />返回基础编辑
                  </button>
                  <div className="detail-heading">
                    <div className="tool-icon large"><Icon name={customTool.icon} size={22} /></div>
                    <h1>{customTool.name}</h1>
                  </div>
                  {customTool.note && <p className="detail-description">{customTool.note}</p>}
                  <div className="bound-workflow-readout">
                    <Icon name="folder" size={16} />
                    <span>{customTool.source.name.replace(/\.json$/i, "")}</span>
                    <button className="text-button" aria-expanded={toolEditor}
                      onClick={() => setToolEditor((open) => !open)}>编辑功能</button>
                    <button className="text-button remove-basic-tool"
                      onClick={() => setToolToDelete(customTool)}>
                      <Icon name="trash" size={14} />删除功能
                    </button>
                  </div>
                  {toolEditor && <BasicToolEditor
                    tool={customTool}
                    serverUrl={workflowSourceUrl}
                    serverWorkflows={serverWorkflows}
                    onSave={saveBasicTool}
                    onCancel={() => setToolEditor(false)}
                  />}
                  {returnOptions}
                  {renderWorkflowPanel(section === "basic", customTool.source)}
                </>
              ) : current.id === "basic" && tool ? (
                <BasicToolDetail
                  binding={state.basicWorkflows[tool.id]}
                  onBind={async (binding) => {
                    await save((latest) => {
                      const basicWorkflows = { ...latest.basicWorkflows };
                      if (binding) basicWorkflows[tool.id] = binding;
                      else delete basicWorkflows[tool.id];
                      return { basicWorkflows };
                    });
                  }}
                  refreshWorkflows={() => refreshWorkflows(workflowSourceUrl)}
                  job={job}
                  repairGrid={state.config.repairGrid !== false}
                  returnOptions={returnOptions}
                  theme={theme}
                  naturalColor={state.config.naturalColor !== false}
                  nativeSession={nativeSession}
                  onNativeSession={setNativeSession}
                  notify={setNotice}
                  onJob={setJob}
                  tool={tool}
                  catalog={catalog}
                  serverUrl={workflowSourceUrl}
                  serverWorkflows={serverWorkflows}
                  onBack={() => navigate(section)}
                  host={host}
                  inspect={async () => {
                    try {
                      setHost(await requestHost("ps.inspect"));
                    } catch (error) {
                      setNotice(readableError(error));
                    }
                  }}
                />
              ) : (
                <>
                  <div className="section-heading">
                    <h1>{current.label}</h1>
                    {current.id === "basic" && (
                      <div className="basic-actions">
                        <button className="secondary-button add-basic-tool" aria-expanded={toolEditor}
                          disabled={!loaded || !!storageError} onClick={() => setToolEditor((open) => !open)}>
                          <Icon name="plus" size={14} />添加功能
                        </button>
                        <button className="secondary-button open-comfy" onClick={openComfy}>
                          打开 ComfyUI
                          <Icon name="arrow" size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                  {current.id === "basic" && (
                    <>
                      {returnOptions}
                      {toolEditor && <BasicToolEditor
                        serverUrl={workflowSourceUrl}
                        serverWorkflows={serverWorkflows}
                        onSave={saveBasicTool}
                        onCancel={() => setToolEditor(false)}
                      />}
                      <ul className="tool-grid">
                        {[
                          ...tools.filter((item) => item.section === current.id),
                          ...state.basicTools.map((item): Tool => ({
                            id: item.id, section: "basic", name: item.name,
                            note: item.note, description: item.note, icon: item.icon,
                          })),
                        ]
                          .map((item, index) => {
                            const custom = item.id.startsWith("custom-");
                            const matched =
                              custom ||
                              !!state.basicWorkflows[item.id] ||
                              !!resolveToolWorkflow(item, serverWorkflows);
                            return (
                              <li
                                key={item.id}
                                style={{ "--tool-index": index } as React.CSSProperties}
                              >
                                <button
                                  className="tool-card"
                                  data-tool-id={item.id}
                                  onClick={() => navigate(current.id, item)}
                                >
                                  <span className="tool-icon">
                                    <Icon name={item.icon} size={20} />
                                  </span>
                                  <span className="tool-card-copy">
                                    <strong>{item.name}</strong>
                                    <span>{item.note}</span>
                                  </span>
                                  <span className={`pending-badge ${matched ? "is-matched" : ""}`}>
                                    {matched && <Icon name="check" size={12} />}
                                    {matched ? "已匹配" : "待匹配"}
                                  </span>
                                  {custom ? <span className="tool-card-tail" aria-hidden="true" /> : <Icon name="next" size={14} />}
                                </button>
                                {custom && (
                                  <BasicToolActions
                                    name={item.name}
                                    onEdit={() => {
                                      navigate(current.id, item);
                                      setToolEditor(true);
                                    }}
                                    onDelete={() => setToolToDelete(item)}
                                  />
                                )}
                              </li>
                            );
                          })}
                      </ul>
                      {state.presets.length > 0 && (
                        <div className="saved-strip">
                          <Icon name="folder" size={17} />
                          <span>
                            已保存 {state.presets.length} 个工作流预设
                          </span>
                          <button
                            className="text-button"
                            onClick={() => navigate("workflow")}
                          >
                            查看
                            <Icon name="arrow" size={13} />
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  {current.id === "prompt" && (
                    <PromptPanel
                      active={section === "prompt"}
                      state={state}
                      saveSkills={async (promptSkills) => {
                        await save((latest) => ({
                          promptSkills: promptSkills(latest.promptSkills),
                        }));
                      }}
                      openSettings={(tab) => showSettings(undefined, tab)}
                      onSend={(target, text) => {
                        target === "workflow"
                          ? setWorkflowPrompt(text)
                          : setCloudPrompt(text);
                        navigate(target);
                      }}
                      notify={setNotice}
                    />
                  )}
                  {current.id === "cloud" && (
                    <>
                      {returnOptions}
                      <CloudPanel
                        active={section === "cloud"}
                        jobs={tasks.cloud}
                        selectedId={selectedCloud}
                        selectJob={setSelectedCloud}
                        writing={writingCloud}
                        writeCloud={writeCloud}
                        onJob={setJob}
                        openSettings={showSettings}
                        state={state}
                        saveSelection={(cloudModelKey) =>
                          save({ config: { cloudModelKey } })
                        }
                        prompt={cloudPrompt}
                        setPrompt={setCloudPrompt}
                      />
                    </>
                  )}
                  {current.id === "workflow" && (
                    <>
                      {returnOptions}
                      {renderWorkflowPanel(section === "workflow")}
                    </>
                  )}
                </>
              )}
            </div>
          ))}
      </main>
      {notice && (
        <div className="toast" role="status">
          <Icon name="info" size={17} />
          <span>{notice}</span>
          <button
            className="icon-button"
            aria-label="关闭提示"
            onClick={() => setNotice("")}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      <footer className={hasTasks ? "app-footer has-task" : "app-footer"}>
        <TaskProgress
          tasks={tasks}
          error={jobError}
          notify={setNotice}
          refresh={refreshTasks}
          writing={writingCloud}
          writeCloud={writeCloud}
          viewCloud={(id) => {
            setSelectedCloud(id);
            navigate("cloud");
          }}
        />
        <span className="comfdex-signature">Crafted by Wenzi.</span>
      </footer>
      {toolToDelete && (
        <DeleteBasicToolDialog
          name={toolToDelete.name}
          onCancel={() => setToolToDelete(undefined)}
          onConfirm={async () => {
            await save((latest) => ({
              basicTools: latest.basicTools.filter((item) => item.id !== toolToDelete.id),
            }));
            setToolToDelete(undefined);
            if (tool?.id === toolToDelete.id) navigate("basic");
            requestAnimationFrame(() => scroll.current
              ?.querySelector<HTMLButtonElement>(".add-basic-tool")?.focus({ preventScroll: true }));
          }}
        />
      )}
      {settings && (
        <ConnectionSettings
          initialTab={settingsTab}
          serviceId={settingsServiceId}
          state={state}
          save={save}
          editService={editService}
          connection={connection}
          message={connectionMessage}
          connect={connect}
          cancelCheck={stopConnectionCheck}
          localComfy={localComfy}
          localBusy={localBusy}
          localPackages={localPackages}
          close={() => setSettings(false)}
        />
      )}
    </div>
  );
}
function WorkflowPanel({
  active,
  boundWorkflow,
  onJob,
  prompt,
  setPrompt,
  presets,
  catalog,
  theme,
  naturalColor,
  nativeSession,
  onNativeSession,
  host,
  serverWorkflows,
  serverUrl,
  scanBusy,
  scanError,
  refreshWorkflows,
  onSave,
  onDelete,
  openComfy,
  notify,
}: {
  active: boolean;
  boundWorkflow?: BasicWorkflowSource;
  onJob: (job: BasicJob) => void;
  prompt: string;
  setPrompt: (value: string) => void;
  presets: WorkflowPreset[];
  catalog?: NodeCatalog;
  theme: ThemeId;
  naturalColor: boolean;
  nativeSession: NativeWindowSession;
  onNativeSession: (session: NativeWindowSession) => void;
  host?: HostInfo | null;
  serverWorkflows: ServerWorkflow[];
  serverUrl: string;
  scanBusy: boolean;
  scanError: string;
  refreshWorkflows: () => Promise<void>;
  onSave: (preset: WorkflowPreset) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  openComfy: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [workflow, setWorkflow] = useState<ApiWorkflow>();
  const [canvasFallback, setCanvasFallback] = useState<CanvasWorkflowDocument>();
  const [rawText, setRawText] = useState("");
  const [rawFormat, setRawFormat] = useState<"canvas" | "api">("api");
  const [preferredMode, setPreferredMode] = useState<InvocationMode | undefined>();
  const [sdpppCanvas, setSdpppCanvas] = useState<string>();
  const [bindings, setBindings] = useState<WorkflowBinding[]>([]);
  const [name, setName] = useState("");
  const [presetId, setPresetId] = useState("");
  const [importError, setImportError] = useState("");
  const [saving, setSaving] = useState(false);
  const [promptTarget, setPromptTarget] = useState("");
  const [descriptor, setDescriptor] = useState<WorkflowDescriptor>({});
  const [profileId, setProfileId] = useState("");
  const [workflowVersion, setWorkflowVersion] = useState(0);
  const [openingPath, setOpeningPath] = useState("");
  const [starting, setStarting] = useState(false);
  const [usePsInput, setUsePsInput] = useState(true);
  const [inputNode, setInputNode] = useState("");
  const [outputNode, setOutputNode] = useState("");
  const [fullReference, setFullReference] = useState(false);
  const photoshopSelection = descriptor.photoshopSelection;
  const captureAtRun = !!photoshopSelection || usePsInput;
  const startToken = useRef("");
  const startActive = useRef(false);
  const workflowLoad = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const profile =
    descriptor.profiles?.find((item) => item.id === profileId) ??
    descriptor.profiles?.[0];
  const activeWorkflow = useMemo(
    () => (workflow ? selectWorkflowProfile(workflow, profile) : undefined),
    [workflow, profile],
  );
  const invocationMatch = useMemo(() => {
    if (!rawText) return undefined;
    try {
      const doc = workflow
        ? { workflow, descriptor }
        : canvasFallback;
      return analyzeWorkflowInvocation({
        rawText,
        document: doc,
        catalog,
        preferredMode,
      });
    } catch {
      return undefined;
    }
  }, [rawText, workflow, descriptor, canvasFallback, catalog, preferredMode]);
  const activeMode: InvocationMode = invocationMatch?.mode ?? (sdpppCanvas ? "sdppp" : "nodes");
  const modeKey = rawText ? workflowModeKey(name || "workflow", rawText) : "";
  const imageNodes = Object.entries(activeWorkflow ?? {}).filter(
    ([, node]) =>
      node.class_type === "LoadImage" ||
      node.class_type === "ComfdexLoadImage16",
  );
  const outputNodes = Object.entries(activeWorkflow ?? {}).filter(
    ([, node]) =>
      node.class_type === "SaveImage" ||
      node.class_type === "ComfdexSaveImage16",
  );
  const selectedInput =
    photoshopSelection?.inputNode ??
    (imageNodes.some(([id]) => id === inputNode)
      ? inputNode
      : (imageNodes.find(([id]) => id === invocationMatch?.invocation.inputNode)?.[0] ??
        imageNodes[0]?.[0] ??
        ""));
  const selectedOutput =
    photoshopSelection?.outputNode ??
    (outputNodes.some(([id]) => id === outputNode)
      ? outputNode
      : (outputNodes.find(([id]) => id === invocationMatch?.invocation.outputNode)?.[0] ??
        outputNodes[0]?.[0] ??
        ""));
  const declared =
    descriptor.declaration === "comfdex" ||
    !!descriptor.controls?.length ||
    !!profile;
  const validation = useMemo(
    () =>
      activeWorkflow
        ? validateWorkflow(activeWorkflow, catalog, {
            deferredImageNodes: new Set([
              ...(captureAtRun && selectedInput ? [selectedInput] : []),
              ...bindings
                .filter((binding) => binding.source === "photoshop-layer")
                .map((binding) => binding.nodeId),
            ]),
          })
        : null,
    [activeWorkflow, catalog, captureAtRun, selectedInput, bindings],
  );
  const extraControls = bindings
    .filter(
      (binding) =>
        !declared &&
        !binding.hidden &&
        activeWorkflow?.[binding.nodeId] &&
        !descriptor.controls?.some(
          (control) =>
            control.nodeId === binding.nodeId &&
            control.field === binding.field,
        ) &&
        ["string", "number", "boolean"].includes(
          typeof activeWorkflow[binding.nodeId].inputs[binding.field],
        ),
    )
    .map((binding) => ({
      nodeId: binding.nodeId,
      field: binding.field,
      label: binding.label,
    }));
  const promptTargets = activeWorkflow
    ? Object.entries(activeWorkflow).flatMap(([nodeId, node]) =>
        Object.entries(node.inputs)
          .filter(
            ([field, value]) =>
              (["text", "prompt"].includes(field) ||
                (field === "value" &&
                  /编辑要求/.test(node._meta?.title ?? ""))) &&
              typeof value === "string",
          )
          .map(([field]) => ({
            key: `${nodeId}:${field}`,
            nodeId,
            field,
            label: `${nodeId} · ${node.class_type} / ${field}`,
          })),
      )
    : [];
  useEffect(() => {
    workflowLoad.current++;
    setOpeningPath("");
  }, [serverUrl]);
  function openDocument(text: string, title: string) {
    const parsedJson = parseWorkflowJson(text) as Record<string, unknown>;
    const format: "canvas" | "api" = Array.isArray(parsedJson?.nodes) ? "canvas" : "api";
    const storedMode = readPreferredInvocationMode(workflowModeKey(title, text));
    setRawText(text);
    setRawFormat(format);
    setPreferredMode(storedMode);
    if (isSdpppCanvas(parsedJson)) {
      setSdpppCanvas(text);
      setWorkflow(undefined);
      setCanvasFallback(undefined);
      setDescriptor({ sdppp: true });
      setName(title);
      setPresetId("");
      setWorkflowVersion((version) => version + 1);
      setImportError("");
      return;
    }
    setSdpppCanvas(undefined);
    const document = parseWorkflowDocumentForInvocation(text, catalog);
    if ("parseFallbackReason" in document) {
      setCanvasFallback(document);
      setWorkflow(undefined);
      setDescriptor(document.descriptor);
      setProfileId("");
      setBindings([]);
      setName(title);
      setPresetId("");
      setPromptTarget("");
      setWorkflowVersion((version) => version + 1);
      setImportError("");
      return;
    }
    setCanvasFallback(undefined);
    selectWorkflowProfile(document.workflow, document.descriptor.profiles?.[0]);
    setWorkflowVersion((version) => version + 1);
    setWorkflow(document.workflow);
    setDescriptor(document.descriptor);
    setProfileId(document.descriptor.profiles?.[0]?.id ?? "");
    const declaredFields = new Set(
      document.descriptor.controls?.map(
        (control) => `${control.nodeId}:${control.field}`,
      ),
    );
    const hasDeclarations =
      document.descriptor.declaration === "comfdex" ||
      !!document.descriptor.controls?.length ||
      !!document.descriptor.profiles?.length;
    setBindings(
      inferBindings(document.workflow).filter(
        (binding) =>
          !hasDeclarations ||
          declaredFields.has(`${binding.nodeId}:${binding.field}`),
      ),
    );
    setName(title);
    setPresetId("");
    setPromptTarget("");
    setImportError("");
  }
  useEffect(() => {
    if (!boundWorkflow) return;
    try {
      openDocument(boundWorkflow.text, boundWorkflow.name.replace(/\.json$/i, ""));
    } catch (error) {
      setWorkflow(undefined);
      setCanvasFallback(undefined);
      setRawText("");
      setSdpppCanvas(undefined);
      setImportError(readableError(error));
    }
  }, [boundWorkflow?.text, boundWorkflow?.name, catalog]);
  function changeControl(
    nodeId: string,
    field: string,
    value: string | number | boolean,
  ) {
    setWorkflow((previous) =>
      previous?.[nodeId]
        ? updateWorkflowInput(previous, nodeId, field, value)
        : previous,
    );
    setBindings((previous) =>
      previous.map((binding) =>
        binding.nodeId === nodeId && binding.field === field
          ? { ...binding, value }
          : binding,
      ),
    );
  }
  function updateBinding(index: number, update: Partial<WorkflowBinding>) {
    const binding = bindings[index];
    if (
      update.value !== undefined &&
      workflow?.[binding.nodeId] &&
      binding.field in workflow[binding.nodeId].inputs
    ) {
      changeControl(binding.nodeId, binding.field, update.value);
    }
    setBindings((previous) =>
      previous.map((item, i) => (i === index ? { ...item, ...update } : item)),
    );
  }
  return (
    <>
      {!boundWorkflow && <div className="workflow-actions">
        <button
          className="primary-button"
          onClick={() => fileInput.current?.click()}
        >
          <Icon name="upload" size={17} />
          导入工作流
        </button>
        <button className="secondary-button" onClick={openComfy}>
          打开 ComfyUI
          <Icon name="arrow" size={14} />
        </button>
        <input
          ref={fileInput}
          className="file-input"
          type="file"
          accept=".json,application/json"
          aria-label="导入 ComfyUI 工作流或 API JSON"
          onChange={async (event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            try {
              if (file.size > MAX_WORKFLOW_BYTES)
                throw new AppError(
                  "WORKFLOW_SIZE",
                  "工作流文件不能超过 2 MB。",
                );
              workflowLoad.current++;
              setOpeningPath("");
              openDocument(
                await file.text(),
                file.name.replace(/\.json$/i, ""),
              );
            } catch (error) {
              setImportError(readableError(error));
            }
          }}
        />
      </div>}
      {!boundWorkflow && !sdpppCanvas && !workflow && !canvasFallback && (
        <p className="field-note">导入画布或 API JSON（≤ 2 MB），选择直接运行或先看效果。</p>
      )}
      {boundWorkflow && !serverUrl && !importError && (
        <p className="field-note">连接 ComfyUI 后可读取参数并运行工作流。</p>
      )}
      {importError && (
        <div className="error-banner inline" role="alert">
          {importError}
        </div>
      )}
      {!boundWorkflow && <div className="form-panel server-workflows">
        <div className="panel-heading">
          <h2>
            服务器工作流 <span className="count">{serverWorkflows.length}</span>
          </h2>
          <button
            className="text-button"
            disabled={!serverUrl || scanBusy}
            onClick={() => void refreshWorkflows()}
          >
            <Icon name="refresh" size={14} spin={scanBusy} />
            {scanBusy ? "读取中…" : "刷新列表"}
          </button>
        </div>
        {scanError && (
          <p className="validation-message error" role="status">
            {scanError}
          </p>
        )}
        {!serverWorkflows.length && (
          <p className="small-muted">
            {serverUrl
              ? "已保存目录中暂无 JSON 工作流。"
              : "连接 ComfyUI 后自动读取已保存目录。"}
          </p>
        )}
        <div className="server-workflow-list">
          {serverWorkflows.map((file) => (
            <button
              className="server-workflow-item"
              key={file.path}
              disabled={!catalog || !!openingPath}
              onClick={async () => {
                const attempt = ++workflowLoad.current;
                setOpeningPath(file.path);
                try {
                  const text = await readServerWorkflow(serverUrl, file.path);
                  if (attempt === workflowLoad.current)
                    openDocument(text, file.path.replace(/\.json$/i, ""));
                } catch (error) {
                  if (attempt === workflowLoad.current)
                    setImportError(readableError(error));
                } finally {
                  if (attempt === workflowLoad.current) setOpeningPath("");
                }
              }}
            >
              <Icon name="folder" size={17} />
              <span>{file.path.replace(/\.json$/i, "")}</span>
              {openingPath === file.path ? (
                <small>读取中…</small>
              ) : (
                <Icon name="arrow" size={13} />
              )}
            </button>
          ))}
        </div>
      </div>}
      {!boundWorkflow && prompt.trim() && (
        <div className="form-panel">
          <div className="panel-heading">
            <h2>提示词草稿</h2>
            <span className="soft-badge">来自提示词生成器</span>
          </div>
          <Field label="工作流提示词">
            <textarea
              aria-label="工作流提示词"
              rows={4}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </Field>
          <Field label="提示词写入位置">
            <select
              aria-label="提示词写入位置"
              value={
                promptTargets.some((target) => target.key === promptTarget)
                  ? promptTarget
                  : ""
              }
              disabled={!promptTargets.length}
              onChange={(event) => setPromptTarget(event.target.value)}
            >
              <option value="">
                {promptTargets.length
                  ? "选择要写入的参数"
                  : "请先导入或选择含提示词输入的工作流"}
              </option>
              {promptTargets.map((target) => (
                <option key={target.key} value={target.key}>
                  {target.label}
                </option>
              ))}
            </select>
          </Field>
          <button
            className="secondary-button full"
            disabled={
              !prompt.trim() ||
              !promptTargets.some((target) => target.key === promptTarget)
            }
            onClick={() => {
              const target = promptTargets.find(
                (item) => item.key === promptTarget,
              );
              if (!workflow || !target) return;
              const updated = parseWorkflow(JSON.stringify(workflow));
              updated[target.nodeId].inputs[target.field] = prompt;
              setWorkflow(updated);
              setBindings((previous) =>
                previous.map((binding) =>
                  binding.nodeId === target.nodeId &&
                  binding.field === target.field
                    ? { ...binding, value: prompt }
                    : binding,
                ),
              );
              notify("已填入所选参数");
            }}
          >
            应用到选中参数
          </button>
        </div>
      )}
      {invocationMatch && rawText && (
        <InvocationModeBar
          match={invocationMatch}
          activeMode={activeMode}
          onSelectMode={(next) => {
            setPreferredMode(next);
            if (modeKey) writePreferredInvocationMode(modeKey, next);
          }}
          onResetAuto={() => {
            setPreferredMode(undefined);
            if (modeKey) writePreferredInvocationMode(modeKey, undefined);
          }}
        />
      )}
      {activeMode === "sdppp" && (sdpppCanvas || (rawFormat === "canvas" && rawText)) && serverUrl && (
        <div key={`${workflowVersion}:sdppp`} className="invocation-stage">
          <SdpppPanel
            key={`${serverUrl}:${workflowVersion}`}
            visible={active}
            text={sdpppCanvas ?? rawText}
            serverUrl={serverUrl}
            scope={boundWorkflow ? "basic" : "workflow"}
            name={name}
            presetId={presetId}
            host={host}
            onJob={onJob}
            onSave={boundWorkflow ? undefined : onSave}
            notify={notify}
          />
        </div>
      )}
      {activeMode === "native-window" && rawText && (
        <div key={`${workflowVersion}:native`} className="invocation-stage">
          <NativeWindowCard
            title={name || "ComfyUI 工作流"}
            rawText={rawText}
            workflowFormat={rawFormat}
            serverUrl={serverUrl}
            theme={theme}
            naturalColor={naturalColor}
            match={invocationMatch}
            session={nativeSession}
            onSession={onNativeSession}
            notify={notify}
          />
        </div>
      )}
      {workflow && invocationMatch?.preview && (
        <button type="button" className="text-button" onClick={async()=>{
          const snippet = JSON.stringify({extra:{comfdex:{preview:true}}},null,2);
          try {
            await navigator.clipboard.writeText(snippet);
            notify("已复制大图接入配置");
          } catch {
            const area=window.document.createElement("textarea");
            area.value=snippet;
            window.document.body.appendChild(area);
            try {area.select(); if (!window.document.execCommand("copy")) throw Error();
              notify("已复制大图接入配置");
            } catch { notify("请手动复制 "+snippet); }
            finally {area.remove();}
          }
        }}>复制大图接入配置</button>
      )}
      {activeMode === "studio" && workflow && invocationMatch?.preview && (
        <div key={`${workflowVersion}:studio`} className="invocation-stage">
          <div className="form-panel">
            <WorkflowPreview
              key={`${serverUrl}:${workflowVersion}:${invocationMatch.preview.module}`}
              module={invocationMatch.preview.module}
              previewSpec={invocationMatch.preview}
              workflow={{ workflow, descriptor }}
              serverUrl={serverUrl}
              disabled={starting || saving}
              busy={false}
              onJob={onJob}
              catalog={catalog}
            />
          </div>
        </div>
      )}
      {activeMode === "nodes" && workflow && validation && (
        <div key={`${workflowVersion}:nodes`} className="invocation-stage">
          {(profile || descriptor.controls?.length || extraControls.length) && (
            <WorkflowControls
              workflow={workflow}
              descriptor={{
                ...descriptor,
                controls: [...(descriptor.controls ?? []), ...extraControls],
              }}
              catalog={catalog}
              profileId={profileId}
              onProfileChange={(id) => {
                setProfileId(id);
                setPromptTarget("");
              }}
              onChange={changeControl}
              serverUrl={serverUrl}
              host={host}
              sourceKey={String(workflowVersion)}
              onCaptured={(control, input) => {
                changeControl(control.nodeId, control.field, input.image);
                setWorkflow((previous) =>
                  previous
                    ? bindCapturedInput(
                        previous,
                        control.nodeId,
                        control.field,
                        input,
                      )
                    : previous,
                );
              }}
            />
          )}
          <div className="form-panel custom-run-panel">
            <div className="panel-heading">
              <h2>运行与回传</h2>
              <span className="soft-badge">原位新图层</span>
            </div>
            {!photoshopSelection && !!imageNodes.length && (
              <>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    aria-label="运行时读取 PS 当前选区"
                    checked={usePsInput}
                    onChange={(event) => setUsePsInput(event.target.checked)}
                  />
                  运行时读取 PS 当前选区
                </label>
                {usePsInput && (
                  <Field label="PS 主图入口">
                    <select
                      aria-label="PS 主图入口"
                      value={selectedInput}
                      onChange={(event) => setInputNode(event.target.value)}
                    >
                      {imageNodes.map(([id, node]) => (
                        <option key={id} value={id}>
                          {id} ·{" "}
                          {node._meta?.title?.replace(/^#/, "") || "输入图片"}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
                {usePsInput && (
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      aria-label="自定义编辑全图参考"
                      checked={fullReference}
                      onChange={(event) =>
                        setFullReference(event.target.checked)
                      }
                    />
                    全图参考
                  </label>
                )}
              </>
            )}
            {!photoshopSelection && <Field label="回传输出">
              <select
                aria-label="自定义编辑回传输出"
                value={selectedOutput}
                onChange={(event) => setOutputNode(event.target.value)}
              >
                {!outputNodes.length && (
                  <option value="">工作流需要 SaveImage 图片输出</option>
                )}
                {outputNodes.map(([id, node]) => (
                  <option key={id} value={id}>
                    {id} · {node._meta?.title || "SaveImage"}
                  </option>
                ))}
              </select>
            </Field>}
            {photoshopSelection && (
              <p className="field-note">
                {photoshopSelection.outputRange === "document"
                  ? "框选要精修的脸部，整图降噪后原位回写新图层"
                  : "框选含白边区域，原位回写新图层"}
              </p>
            )}
            <button
              className="primary-button full"
              disabled={
                starting ||
                !isPhotoshopHost() ||
                !serverUrl ||
                !catalog ||
                !validation.valid ||
                !selectedOutput
              }
              onClick={async () => {
                if (startActive.current || !activeWorkflow || !selectedOutput)
                  return;
                startActive.current = true;
                setStarting(true);
                setImportError("");
                try {
                  const currentBindings = bindings.filter(
                    (binding) =>
                      activeWorkflow[binding.nodeId] &&
                      !profile?.selectors.some(
                        (selector) =>
                          selector.nodeId === binding.nodeId &&
                          selector.field === binding.field,
                      ),
                  );
                  const psBindings = currentBindings.filter(
                    (binding) => binding.source === "photoshop-layer",
                  );
                  if (
                    psBindings.some(
                      (binding) =>
                        !["LoadImage", "ComfdexLoadImage16"].includes(
                          activeWorkflow[binding.nodeId].class_type,
                        ) || binding.field !== "image",
                    )
                  )
                    throw new AppError(
                      "TASK_IMAGE",
                      "PS 图片来源只能绑定到 LoadImage 的 image 字段。",
                    );
                  const graph = applyBindings(
                    activeWorkflow,
                    currentBindings.map((binding) => ({
                      ...binding,
                      source: "parameter",
                    })),
                  );
                  const declaredOutputs = descriptor.outputs?.filter((spec) =>
                    Boolean(graph[spec.nodeId]),
                  );
                  startToken.current ||= createUuid();
                  onJob(
                    await requestHost<BasicJob>("job.start", {
                      requestId: startToken.current,
                      toolId: "workflow",
                      url: serverUrl,
                      path: name,
                      workflowText: JSON.stringify(graph),
                      profileId: "",
                      values: [],
                      fullReference:
                        !!photoshopSelection || (usePsInput && imageNodes.length > 0 && fullReference),
                      workflowSelectionRequired: !!photoshopSelection,
                      workflowOutputRange: photoshopSelection?.outputRange,
                      workflowInputNodes: [
                        ...new Set([
                          ...(captureAtRun && selectedInput
                            ? [selectedInput]
                            : []),
                          ...psBindings.map((binding) => binding.nodeId),
                        ]),
                      ],
                      workflowOutputNode: selectedOutput,
                      ...(declaredOutputs?.length
                        ? { workflowOutputLayers: declaredOutputs }
                        : {}),
                      ...(descriptor.outputGroup !== undefined
                        ? { workflowOutputGroup: descriptor.outputGroup }
                        : {}),
                    }),
                  );
                  startToken.current = "";
                } catch (error) {
                  if (!(error instanceof AppError && ["HOST_TIMEOUT", "HOST_BRIDGE"].includes(error.code)))
                    startToken.current = "";
                  setImportError(readableError(error));
                } finally {
                  startActive.current = false;
                  setStarting(false);
                }
              }}
            >
              <Icon name="spark" size={17} />
              {starting ? "正在启动…" : "运行自定义编辑"}
            </button>
          </div>
          {declared && !!validation.errors.length && (
            <div className="error-banner inline" role="alert">
              {validation.errors.join("；")}
            </div>
          )}
          <div className="form-panel">
            <div className="panel-heading">
              <h2>{boundWorkflow ? "工作流检查" : declared ? "保存常用设置（可选）" : "工作流预设"}</h2>
              <span
                className={`soft-badge ${validation.valid ? "" : "warning"}`}
              >
                {catalog
                  ? validation.valid
                    ? declared
                      ? "可直接运行"
                      : "依赖检查通过"
                    : "请补齐输入或依赖"
                  : "已检查结构"}
              </span>
            </div>
            {!boundWorkflow && <Field label="预设名称">
              <input
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>}
            {descriptor.sdppp && !profile && (
              <p className="field-note">
                SDPPP 声明已识别，参数按原工作流导入。
              </p>
            )}
            {!declared && (
              <div className="workflow-summary">
                <span>
                  <strong>{Object.keys(activeWorkflow!).length}</strong>{" "}
                  个当前分支节点
                </span>
                <span>
                  <strong>{bindings.length}</strong> 个绑定
                </span>
                <span>
                  <strong>{validation.outputs.length}</strong> 个已识别输出
                </span>
              </div>
            )}
            {!declared &&
              validation.errors.map((message, i) => (
                <p className="validation-message error" key={`e${i}`}>
                  {message}
                </p>
              ))}
            {validation.warnings.map((message, i) => (
              <p className="validation-message" key={`w${i}`}>
                {message}
              </p>
            ))}
          </div>
          {!declared && (
            <details className="binding-panel" open>
              <summary>
                <span>参数绑定</span>
                <span className="small-muted">自动识别后可手动调整</span>
              </summary>
              <div className="binding-content">
                {bindings.length === 0 && (
                  <p className="small-muted">
                    未自动识别到常用参数，可手动添加。
                  </p>
                )}
                {bindings.map((binding, index) =>
                  !activeWorkflow?.[binding.nodeId] ? null : (
                    <div className="binding-row" key={index}>
                      <div className="binding-topline">
                        <span className="binding-number">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <input
                          aria-label={`参数 ${index + 1} 标签`}
                          value={binding.label}
                          onChange={(e) =>
                            updateBinding(index, { label: e.target.value })
                          }
                        />
                        <button
                          className="icon-button"
                          aria-label={`删除绑定 ${index + 1}`}
                          onClick={() =>
                            setBindings((b) => b.filter((_, i) => i !== index))
                          }
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </div>
                      <div className="two-fields">
                        <Field label="节点 ID">
                          <select
                            value={binding.nodeId}
                            onChange={(e) => {
                              const nodeId = e.target.value;
                              const field =
                                Object.keys(workflow[nodeId].inputs)[0] ?? "";
                              updateBinding(index, {
                                nodeId,
                                field,
                                key: `${nodeId}:${field}`,
                                value: undefined,
                              });
                            }}
                          >
                            {Object.entries(workflow).map(([id, node]) => (
                              <option key={id} value={id}>
                                {id} · {node.class_type}
                              </option>
                            ))}
                          </select>
                        </Field>
                        <Field label="输入字段">
                          <select
                            value={binding.field}
                            onChange={(e) =>
                              updateBinding(index, {
                                field: e.target.value,
                                key: `${binding.nodeId}:${e.target.value}`,
                                value: undefined,
                              })
                            }
                          >
                            {Object.keys(
                              workflow[binding.nodeId]?.inputs ?? {},
                            ).map((field) => (
                              <option key={field}>{field}</option>
                            ))}
                          </select>
                        </Field>
                      </div>
                      <div className="two-fields">
                        <Field label="类型">
                          <select
                            value={binding.type}
                            onChange={(e) =>
                              updateBinding(index, {
                                type: e.target.value as WorkflowBinding["type"],
                                value: undefined,
                              })
                            }
                          >
                            <option value="text">文本</option>
                            <option value="integer">整数</option>
                            <option value="number">数值</option>
                            <option value="image">图片</option>
                            <option value="boolean">布尔值</option>
                          </select>
                        </Field>
                        <Field label="输入来源">
                          <select
                            value={binding.source ?? "parameter"}
                            onChange={(e) =>
                              updateBinding(index, {
                                source: e.target
                                  .value as WorkflowBinding["source"],
                              })
                            }
                          >
                            <option value="parameter">面板参数</option>
                            <option value="file">工作流原有输入</option>
                            <option value="photoshop-layer">PS 当前选区</option>
                          </select>
                        </Field>
                      </div>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={!!binding.hidden}
                          onChange={(e) =>
                            updateBinding(index, { hidden: e.target.checked })
                          }
                        />
                        在运行表单隐藏此参数
                      </label>
                    </div>
                  ),
                )}
                <button
                  className="secondary-button full"
                  onClick={() => {
                    const nodeId = Object.keys(workflow)[0],
                      field = Object.keys(workflow[nodeId].inputs)[0] ?? "";
                    setBindings((previous) => [
                      ...previous,
                      {
                        key: `${nodeId}:${field}`,
                        nodeId,
                        field,
                        label: "自定义参数",
                        type: "text",
                        source: "parameter",
                        hidden: false,
                      },
                    ]);
                  }}
                >
                  <Icon name="plus" size={15} />
                  添加绑定
                </button>
              </div>
            </details>
          )}
          {!boundWorkflow && <button
            className="primary-button full"
            disabled={!name.trim() || saving}
            onClick={async () => {
              setSaving(true);
              try {
                const identities = bindings.map(
                  (b) => `${b.nodeId}:${b.field}`,
                );
                if (
                  new Set(identities).size !== identities.length ||
                  bindings.some(
                    (b) =>
                      !workflow[b.nodeId] ||
                      !(b.field in workflow[b.nodeId].inputs) ||
                      !b.label.trim(),
                  )
                )
                  throw new AppError(
                    "BINDING_INVALID",
                    "请检查重复绑定、标签或不存在的输入字段。",
                  );
                const preset: WorkflowPreset = {
                  schemaVersion: 1,
                  id: presetId || crypto.randomUUID(),
                  name: name.trim(),
                  workflow,
                  bindings,
                  outputs: validation.outputs,
                  createdAt: new Date().toISOString(),
                  descriptor,
                  profileId: profile?.id,
                };
                await onSave(preset);
                setPresetId(preset.id);
                notify("预设已保存");
              } catch (error) {
                notify(readableError(error));
              } finally {
                setSaving(false);
              }
            }}
          >
            <Icon name="check" size={16} />
            {saving ? "保存中…" : "保存本地预设"}
          </button>}
        </div>
      )}
      {!boundWorkflow && <>
      <div className="section-toolbar saved-heading">
        <span className="micro-label">
          我的预设{" "}
          <span className="count">
            {String(presets.length).padStart(2, "0")}
          </span>
        </span>
      </div>
      {presets.length === 0 ? (
        <p className="small-muted">尚无预设。保存后会显示在这里。</p>
      ) : (
        <div className="preset-list">
          {presets.map((preset) => (
            <div className="preset-card" key={preset.id}>
              <button
                className="preset-main"
                onClick={() => {
                  try {
                    if (preset.canvasText) {
                      openDocument(preset.canvasText, preset.name);
                      setPresetId(preset.id);
                      return;
                    }
                    setSdpppCanvas(undefined);
                    setCanvasFallback(undefined);
                    const serialized = JSON.stringify(preset.workflow);
                    setRawText(serialized);
                    setRawFormat("api");
                    setPreferredMode(
                      readPreferredInvocationMode(workflowModeKey(preset.name, serialized)),
                    );
                    const parsed = parseWorkflow(serialized);
                    const restoredDescriptor = readWorkflowDescriptor(
                      {
                        schemaVersion: 1,
                        declaration: preset.descriptor?.declaration,
                        preview:preset.descriptor?.preview,
                        profiles: preset.descriptor?.profiles,
                        controls: preset.descriptor?.controls,
                        photoshopSelection: preset.descriptor?.photoshopSelection,
                      },
                      parsed,
                      preset.descriptor?.sdppp === true,
                    );
                    selectWorkflowProfile(
                      parsed,
                      restoredDescriptor.profiles?.find(
                        (item) => item.id === preset.profileId,
                      ) ?? restoredDescriptor.profiles?.[0],
                    );
                    setWorkflow(parsed);
                    setWorkflowVersion((version) => version + 1);
                    setDescriptor(restoredDescriptor);
                    setProfileId(preset.profileId ?? "");
                    setPromptTarget("");
                    setBindings(preset.bindings.map((b) => ({ ...b })));
                    setName(preset.name);
                    setPresetId(preset.id);
                    setImportError("");
                  } catch (error) {
                    setImportError(readableError(error));
                  }
                }}
              >
                <Icon name="folder" size={20} />
                <span>
                  <strong>{preset.name}</strong>
                  <small>
                    {preset.canvasText
                      ? "SDPPP 声明工作流"
                      : `${Object.keys(preset.workflow).length} 节点`}{" "}
                    · 点击编辑与运行
                  </small>
                </span>
                <Icon name="arrow" size={14} />
              </button>
              <button
                className="icon-button"
                aria-label={`删除预设 ${preset.name}`}
                onClick={async () => {
                  try {
                    await onDelete(preset.id);
                  } catch (error) {
                    notify(readableError(error));
                  }
                }}
              >
                <Icon name="trash" size={15} />
              </button>
            </div>
          ))}
        </div>
      )}
      </>}
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  window.location.hash === "#studio-fullscreen" ? (
    <StudioFullscreenApp />
  ) : window.location.hash === "#relight-fullscreen" ? (
    <RelightFullscreenApp />
  ) : window.location.hash === "#glow-fullscreen" ? (
    <GlowFullscreenApp />
  ) : (
    <App />
  ),
);

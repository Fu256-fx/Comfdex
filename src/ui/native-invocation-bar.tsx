import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { readableError } from "../core/errors";
import { isPhotoshopHost, nativeWindow } from "../services/bridge";
import type {
  InvocationMode,
  NativeWindowSession,
  NativeWindowTheme,
  ThemeId,
  WorkflowMatchResult,
} from "../types";
import { Icon } from "./icons";
import "./native-invocation.css";

const MODE_META: Record<
  InvocationMode,
  { label: string; icon: string; tip: string }
> = {
  nodes: {
    label: "直接运行",
    icon: "nodes",
    tip: "在面板内直接调整节点参数并运行回贴",
  },
  studio: {
    label: "预览调整",
    icon: "studio",
    tip: "先比较原图与效果，再确认回贴",
  },
  "native-window": {
    label: "节点画布",
    icon: "window",
    tip: "打开完整 ComfyUI，编辑节点、连线和自定义控件",
  },
  sdppp: {
    label: "SDPPP",
    icon: "workflow",
    tip: "通过 SDPPP 兼容环境读取并驱动工作流",
  },
};

export function nativeThemeForId(theme: ThemeId): NativeWindowTheme {
  switch (theme) {
    case "codex":
      return { background: "#121214", foreground: "#f3f4f6", accent: "#34d399", dark: true };
    case "claude":
      return { background: "#1d1c1a", foreground: "#f0eee8", accent: "#d97757", dark: true };
    case "harness":
      return { background: "#111214", foreground: "#f1f3f6", accent: "#60a5fa", dark: true };
    default:
      return { background: "#11141b", foreground: "#eef2f8", accent: "#79a7ff", dark: true };
  }
}

export function InvocationModeBar({
  match,
  activeMode,
  onSelectMode,
  onResetAuto,
}: {
  match: WorkflowMatchResult;
  activeMode: InvocationMode;
  onSelectMode: (mode: InvocationMode) => void;
  onResetAuto?: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const available = match.availableModes.length ? match.availableModes : [activeMode];
  const localEditor = !!match.invocation.studioPath;
  const advanced = !localEditor && available.includes("nodes") && available.includes("studio")
    && available.includes("native-window") && activeMode !== "native-window";
  const modes = advanced ? available.filter(mode => mode !== "native-window") : available;
  const activeIndex = Math.max(0, modes.indexOf(activeMode));
  const pillClass = [
    "invocation-match-pill",
    match.preferredMode
      ? "is-locked"
      : match.confidence === "heuristic"
        ? "is-heuristic"
        : "",
  ]
    .filter(Boolean)
    .join(" ");

  const hasDetails =
    match.psInputNodes.length > 0 ||
    match.psOutputNodes.length > 0 ||
    match.interactiveNodes.length > 0 ||
    !!match.invocation.studioPath;

  const describe = (mode: InvocationMode) => mode === "native-window" && localEditor
    ? { label: "实时预览", icon: "studio", tip: "打开工作流自带的编辑器，边调边看，确认后再回贴" }
    : MODE_META[mode];

  return (
    <section className="invocation-bar" aria-label="工作流运行方式">
      <div className="invocation-bar-head">
        <span className={pillClass} title={match.reason}>
          <Icon
            name={
              match.preferredMode
                ? "check"
                : match.mode === "native-window"
                  ? "window"
                  : match.mode === "studio"
                    ? "studio"
                    : "spark"
            }
            size={13}
          />
          <span>{describe(activeMode).tip}</span>
        </span>
        {match.preferredMode && onResetAuto && (
          <button
            type="button"
            className="invocation-reset-btn"
            onClick={onResetAuto}
          >
            恢复自动
          </button>
        )}
      </div>

      {modes.length > 1 && (
        <div
          className="mode-segmented"
          role="tablist"
          aria-label="选择运行方式"
          style={
            {
              "--seg-count": modes.length,
              "--seg-index": activeIndex,
            } as CSSProperties
          }
        >
          <span className="mode-segmented-thumb" aria-hidden="true" />
          {modes.map((mode, idx) => {
            const meta = describe(mode);
            const label = meta.label;
            const selected = mode === activeMode;
            return (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                title={meta.tip}
                className={`mode-segmented-btn ${selected ? "is-active" : ""}`}
                onClick={() => onSelectMode(mode)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                  event.preventDefault();
                  const next =
                    modes[(idx + (event.key === "ArrowRight" ? 1 : -1) + modes.length) % modes.length];
                  onSelectMode(next);
                  const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                  tabs?.[modes.indexOf(next)]?.focus();
                }}
              >
                <Icon name={meta.icon} size={13} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}

      {advanced && (
        <button type="button" className="invocation-meta-toggle"
          title={MODE_META["native-window"].tip} onClick={() => onSelectMode("native-window")}>
          <span>高级 · 编辑节点画布</span><Icon name="window" size={13} />
        </button>
      )}
      {hasDetails && (
        <div>
          <button
            type="button"
            className="invocation-meta-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <span>
              工作流详情 ·{" "}
              {match.psInputNodes.length ? `${match.psInputNodes.length} 个输入` : "无图输入"}
              {" · "}
              {match.psOutputNodes.length ? `${match.psOutputNodes.length} 个输出` : "无图输出"}
              {match.interactiveNodes.length
                ? ` · ${match.interactiveNodes.length} 个交互节点`
                : ""}
            </span>
            <Icon name="chevron" size={14} className="chevron" />
          </button>
          <div className="invocation-accordion" data-open={detailsOpen ? "true" : "false"}>
            <div className="invocation-accordion-inner">
              <div className="invocation-chips">
                {match.psInputNodes.slice(0, 3).map((node, i) => (
                  <span
                    key={`in-${node.id}`}
                    className="invocation-chip"
                    style={{ "--chip-i": i } as CSSProperties}
                  >
                    输入 <strong>#{node.id} {node.type}</strong>
                  </span>
                ))}
                {match.psOutputNodes.slice(0, 3).map((node, i) => (
                  <span
                    key={`out-${node.id}`}
                    className="invocation-chip"
                    style={{ "--chip-i": i + 2 } as CSSProperties}
                  >
                    输出 <strong>#{node.id} {node.type}</strong>
                  </span>
                ))}
                {match.interactiveNodes.slice(0, 3).map((node, i) => (
                  <span
                    key={`act-${node.id}`}
                    className="invocation-chip is-interactive"
                    style={{ "--chip-i": i + 4 } as CSSProperties}
                  >
                    <Icon name="spark" size={11} />
                    <strong>{node.type}</strong>
                  </span>
                ))}
                {match.invocation.studioPath && (
                  <span
                    className="invocation-chip is-interactive"
                    style={{ "--chip-i": 6 } as CSSProperties}
                  >
                    页面 <strong>{match.invocation.studioPath}</strong>
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export function NativeWindowCard({
  title,
  rawText,
  workflowFormat,
  serverUrl,
  theme,
  naturalColor,
  match,
  studioPathOverride,
  session,
  onSession,
  notify,
}: {
  title: string;
  rawText: string;
  workflowFormat: "canvas" | "api";
  serverUrl: string;
  theme: ThemeId;
  naturalColor: boolean;
  match?: WorkflowMatchResult;
  studioPathOverride?: string;
  session: NativeWindowSession;
  onSession: (next: NativeWindowSession) => void;
  notify?: (message: string) => void;
}) {
  const [autoCapture, setAutoCapture] = useState(true);
  const dedicated = !!(studioPathOverride ?? match?.invocation.studioPath);
  const editorTitle = dedicated ? "实时预览" : "ComfyUI 节点画布";
  const [pendingAction, setPendingAction] = useState<"" | "open" | "sync" | "focus" | "close">("");
  const [error, setError] = useState("");
  const busyRef = useRef(false);

  const isLive = session.open && session.state !== "closed" && (!session.title || session.title === title);
  const isBusy =
    !!pendingAction ||
    ["opening", "capturing", "rendering", "writing"].includes(session.state);

  useEffect(() => {
    setError("");
  }, [rawText, title]);

  async function runAction(
    kind: "open" | "sync" | "focus" | "close",
    work: () => Promise<void>,
  ) {
    if (busyRef.current) return;
    busyRef.current = true;
    setPendingAction(kind);
    setError("");
    try {
      await work();
    } catch (failure) {
      const msg = readableError(failure);
      setError(msg);
      notify?.(msg);
    } finally {
      busyRef.current = false;
      setPendingAction("");
    }
  }

  const stateLabel: Record<NativeWindowSession["state"], string> = {
    closed: "待启动",
    opening: "正在拉起大窗…",
    ready: "已打开",
    capturing: "正在同步 PS 画面…",
    rendering: "正在执行 ComfyUI…",
    writing: "正在回贴 Photoshop…",
    completed: "已回贴 Photoshop",
    error: "连接异常",
  };

  return (
    <section
      className={`native-window-card ${isLive ? "is-live" : ""} ${isBusy ? "is-busy" : ""}`}
      aria-label={editorTitle}
    >
      <div className="native-window-head">
        <div className="native-window-title-group">
          <span className="native-window-icon">
            <Icon name="window" size={18} />
          </span>
          <div className="native-window-copy">
            <h3>{title || editorTitle}</h3>
            <p>
              {isLive
                ? session.message || "窗口已就绪。"
                : dedicated ? "在独立窗口查看原图与调整效果，满意后从编辑器提交。"
                : "在完整的 ComfyUI 画布中调整连线和自定义节点。"}
            </p>
          </div>
        </div>
        {isLive && (
          <span className="native-live-badge">
            <span className="native-live-dot" aria-hidden="true" />
            {stateLabel[session.state]}
          </span>
        )}
      </div>

      {match?.parseFallbackReason && !isLive && (
        <p className="native-fallback-note">
          当前工作流包含自定义控件，请在独立窗口操作。
        </p>
      )}

      {isLive && session.progress !== undefined && (
        <div className="native-progress-track" role="progressbar" aria-valuenow={Math.round(session.progress)} aria-valuemin={0} aria-valuemax={100}>
          <div
            className="native-progress-fill"
            style={{ width: `${Math.max(4, Math.min(100, session.progress))}%` }}
          />
        </div>
      )}

      {!isLive && (
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={autoCapture}
            disabled={isBusy || !isPhotoshopHost()}
            onChange={(event) => setAutoCapture(event.target.checked)}
          />
          打开时读取 PS 选区或整图
        </label>
      )}

      {error && (
        <div className="error-banner inline" role="alert">
          {error}
        </div>
      )}

      {!isLive ? (
        <button
          type="button"
          className="primary-button full native-launch-cta"
          disabled={isBusy || !serverUrl || !isPhotoshopHost()}
          onClick={() =>
            void runAction("open", async () => {
              const next = await nativeWindow.open({
                url: serverUrl,
                title: title || "Comfdex 原生大窗",
                workflowText: rawText,
                workflowFormat,
                studioPath: studioPathOverride ?? match?.invocation.studioPath,
                entryNode: match?.invocation.entryNode,
                inputNode: match?.invocation.inputNode,
                inputField: match?.psInputNodes.find((node) => node.id === match.invocation.inputNode)?.inputField,
                outputNode: match?.invocation.outputNode,
                windowSize: match?.invocation.windowSize,
                theme: nativeThemeForId(theme),
                naturalColor,
                autoCapture,
              });
              onSession(next);
            })
          }
        >
          <Icon name="window" size={16} spin={pendingAction === "open"} />
          {pendingAction === "open"
            ? "正在打开…"
            : !serverUrl
              ? "连接 ComfyUI 后可用"
              : dedicated ? "打开实时预览" : "打开节点画布"}
        </button>
      ) : (
        <div className="native-window-actions">
          <button
            type="button"
            className="primary-button"
            disabled={pendingAction === "focus" || pendingAction === "close"}
            onClick={() =>
              void runAction("focus", async () => {
                onSession(await nativeWindow.focus(nativeThemeForId(theme)));
              })
            }
          >
            <Icon name="window" size={14} />
            切回前台
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={isBusy}
            onClick={() =>
              void runAction("sync", async () => {
                await nativeWindow.syncPs();
                notify?.("已将当前 Photoshop 画面同步到原生大窗");
              })
            }
          >
            <Icon name="refresh" size={14} spin={pendingAction === "sync" || session.state === "capturing"} />
            同步 PS 画面
          </button>
          <button
            type="button"
            className="secondary-button"
            disabled={pendingAction === "close"}
            onClick={() =>
              void runAction("close", async () => {
                onSession(await nativeWindow.close());
              })
            }
          >
            <Icon name="close" size={14} />
            关闭大窗
          </button>
        </div>
      )}
    </section>
  );
}

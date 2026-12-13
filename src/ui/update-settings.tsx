import React, { useEffect, useRef, useState } from "react";
import {
  hasAutoUpdatePackage,
  hasDefaultMirror,
  normalizeMirrorUrl,
  PLUGIN_VERSION,
  UPDATE_REPOSITORY,
} from "../core/updates";
import type { UpdateRelease } from "../core/updates";
import { readableError } from "../core/errors";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import { Icon } from "./icons";
import type { AutoUpdateStatus } from "../host/auto-update";
import type { AppConfig } from "../types";
import type { StateUpdate } from "../core/config";

export function UpdateSettings({
  active = true,
  config,
  save,
}: {
  active?: boolean;
  config: AppConfig;
  save: (patch: StateUpdate) => Promise<void>;
}) {
  const source = config.updateSource ?? "auto";
  const [mirror, setMirror] = useState(config.updateMirrorUrl ?? "");
  const pendingSave = useRef<Promise<void>>(Promise.resolve());
  const [release, setRelease] = useState<UpdateRelease>();
  const [checking, setChecking] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [autoStatus, setAutoStatus] = useState<AutoUpdateStatus | null>(null);
  const [launching, setLaunching] = useState(false);
  const [pollId, setPollId] = useState(0);
  const inFlight = useRef(false);
  const native = isPhotoshopHost();
  const desktop = window.comfdexDesktop === true;
  const canInstall = hasAutoUpdatePackage(release, desktop);
  function persist(patch: Partial<AppConfig>) {
    setRelease(undefined);
    setError("");
    pendingSave.current = save({ config: patch });
    void pendingSave.current.catch((error) => setError(readableError(error)));
  }
  function saveMirror() {
    try {
      const url = normalizeMirrorUrl(mirror);
      setMirror(url);
      if (url !== (config.updateMirrorUrl ?? ""))
        persist({ updateMirrorUrl: url });
    } catch (error) {
      setError(readableError(error));
    }
  }
  const updating =
    launching ||
    !!(
      autoStatus &&
      !["completed", "cancelled", "failed"].includes(autoStatus.phase)
    );

  useEffect(() => {
    if (!native || !active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const status = await requestHost<AutoUpdateStatus | null>(
          "update.status",
        );
        if (cancelled) return;
        setAutoStatus(status);
        if (
          !status ||
          ["completed", "cancelled", "failed"].includes(status.phase)
        )
          return;
      } catch {
        /* A brief status-file write race is retried. */
      }
      if (!cancelled) timer = setTimeout(() => void poll(), 1000);
    }
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [active, native, pollId]);

  async function install() {
    if (launching || updating) return;
    setLaunching(true);
    setError("");
    try {
      setAutoStatus(
        await requestHost<AutoUpdateStatus>("update.install", undefined, 90000),
      );
      setPollId((value) => value + 1);
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setLaunching(false);
    }
  }

  async function check() {
    if (inFlight.current) return;
    inFlight.current = true;
    setChecking(true);
    setError("");
    setRelease(undefined);
    try {
      await pendingSave.current;
      if (source !== "github") normalizeMirrorUrl(mirror);
      setRelease(
        await requestHost<UpdateRelease>("update.check", undefined, 22000),
      );
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setChecking(false);
      inFlight.current = false;
    }
  }
  async function open(target: "repository" | "release" | "download") {
    setOpening(true);
    setError("");
    try {
      await requestHost("update.open", { target });
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setOpening(false);
    }
  }
  return (
    <div className="settings-pane">
      <div className="settings-form-scroll">
        <div
          className="settings-preference-card update-card"
          aria-busy={checking}
        >
          <div className="settings-card-heading">
            <h3>Comfdex 更新</h3>
            <span className="update-version">v{PLUGIN_VERSION}</span>
          </div>
          <label className="field">
            <span className="field-label">更新线路</span>
            <select
              value={source}
              disabled={checking || updating}
              onChange={(event) =>
                persist({
                  updateSource: event.target.value as AppConfig["updateSource"],
                })
              }
            >
              <option value="auto">自动优选</option>
              <option value="mirror">国内镜像</option>
              <option value="github">GitHub 官方</option>
            </select>
          </label>
          {source !== "github" && (
            <>
              <label className="field">
                <span className="field-label">自定义镜像地址（可选）</span>
                <input
                  type="url"
                  placeholder="https://mirror.example.com/comfdex"
                  disabled={checking || updating}
                  value={mirror}
                  onChange={(event) => {
                    setMirror(event.target.value);
                    setError("");
                    setRelease(undefined);
                  }}
                  onBlur={saveMirror}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                  }}
                />
              </label>
              <p className="settings-caption">
                {mirror
                  ? "当前优先使用自定义镜像；镜像访问或校验失败时自动切换至 GitHub 官方。"
                  : hasDefaultMirror
                    ? "已内置国内多节点加速（自动逐节点切换，失败自动回退 GitHub 官方）；也可填写自定义镜像覆盖。"
                    : "未配置镜像，当前使用 GitHub 官方。"}
              </p>
            </>
          )}
          <p className="settings-caption">
            安装前校验 SHA256。仅保留最近 1 个旧版本和每个备份目录中最新的 1
            份备份，供回退使用。
          </p>
          {(checking || release) && (
            <p className="update-status" role="status" aria-live="polite">
              {checking
                ? "正在检查更新…"
                : release!.updateAvailable
                  ? `发现新版本 ${release!.latestVersion}`
                  : "当前已是最新版本"}
            </p>
          )}
          {error && (
            <p className="settings-feedback error" role="alert">
              {error}
            </p>
          )}
          <div className="update-actions">
            <button
              className="primary-button"
              disabled={!native || checking || opening || updating}
              onClick={() => void check()}
            >
              <Icon name="refresh" size={14} spin={checking} />
              {checking ? "检查中…" : "检查更新"}
            </button>
            {canInstall && (
              <button
                className="secondary-button"
                disabled={opening || checking || updating}
                onClick={() => void install()}
              >
                <Icon name="refresh" size={14} spin={launching || updating} />
                {launching
                  ? "正在启动…"
                  : updating
                    ? "更新进行中…"
                    : "自动更新"}
              </button>
            )}
          </div>
          {autoStatus && (
            <div
              className={`update-auto-status ${autoStatus.phase === "failed" ? "error" : ""}`}
              role="status"
              aria-live="polite"
            >
              <p>{autoStatus.message}</p>
              {autoStatus.phase === "downloading" && (
                <progress
                  aria-label="更新下载进度"
                  value={autoStatus.percent ?? 0}
                  max={100}
                />
              )}
            </div>
          )}
          {release && (
            <>
              {release.publishedAt && (
                <p className="settings-caption">
                  发布于 {new Date(release.publishedAt).toLocaleDateString()}
                </p>
              )}
              <p className="settings-caption">
                版本信息来自
                {release.source === "mirror" ? "国内镜像" : " GitHub 官方"}
              </p>
              {release.updateAvailable && release.bundleDownloadUrl && (
                <p className="settings-caption">
                  自动更新将使用同一联合包同时更新本机已安装的 Photoshop
                  插件与桌面版，并保留现有配置、凭据与快捷方式。
                </p>
              )}
              {release.updateAvailable && !canInstall && (
                <p className="settings-caption">
                  {desktop
                    ? "该版本尚未附带联合更新包，请到发布页查看。"
                    : "该版本尚未附带插件安装包，请到发布页查看。"}
                </p>
              )}
              {release.notes && (
                <div className="update-notes">
                  <h4>更新说明</h4>
                  <pre>{release.notes}</pre>
                </div>
              )}
              <button
                className="text-button"
                disabled={opening || checking}
                onClick={() => void open("release")}
              >
                查看发布页 <Icon name="arrow" size={12} />
              </button>
            </>
          )}
          {!native && (
            <p className="settings-caption">需在 Photoshop 插件中检查更新</p>
          )}
        </div>
        <div className="update-repo-bar">
          <span>{UPDATE_REPOSITORY}</span>
          <button
            className="text-button"
            disabled={!native || opening || checking}
            onClick={() => void open("repository")}
          >
            项目主页 <Icon name="arrow" size={12} />
          </button>
        </div>
      </div>
    </div>
  );
}

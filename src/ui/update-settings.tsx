import React, { useEffect, useRef, useState } from "react";
import { PLUGIN_VERSION, UPDATE_REPOSITORY } from "../core/updates";
import type { UpdateRelease } from "../core/updates";
import { readableError } from "../core/errors";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import { Icon } from "./icons";
import type { AutoUpdateStatus } from "../host/auto-update";

export function UpdateSettings({ active = true }: { active?: boolean }) {
  const [release, setRelease] = useState<UpdateRelease>();
  const [checking, setChecking] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [autoStatus, setAutoStatus] = useState<AutoUpdateStatus | null>(null);
  const [launching, setLaunching] = useState(false);
  const [pollId, setPollId] = useState(0);
  const inFlight = useRef(false);
  const native = isPhotoshopHost();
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
      setRelease(
        await requestHost<UpdateRelease>("update.check", undefined, 15000),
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
            <div>
              <h3>Comfdex 插件更新</h3>
              <p>从 GitHub 获取正式发布的版本。</p>
            </div>
            <span className="update-version">v{PLUGIN_VERSION}</span>
          </div>
          <dl className="update-versions">
            <div>
              <dt>当前版本</dt>
              <dd>{PLUGIN_VERSION}</dd>
            </div>
            {release && (
              <div>
                <dt>最新版本</dt>
                <dd>{release.latestVersion}</dd>
              </div>
            )}
          </dl>
          <p className="update-status" role="status" aria-live="polite">
            {checking
              ? "正在检查更新…"
              : release
                ? release.updateAvailable
                  ? `发现新版本 ${release.latestVersion}`
                  : "当前已是最新版本"
                : "点击检查，查看是否有可用更新。"}
          </p>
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
              <Icon name="refresh" size={14} />
              {checking ? "检查中…" : "检查更新"}
            </button>
            {release?.updateAvailable && release.downloadUrl && (
              <button
                className="secondary-button"
                disabled={opening || checking || updating}
                onClick={() => void install()}
              >
                <Icon name="refresh" size={14} />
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
              <p className="settings-caption">
                检查时间：{new Date(release.checkedAt).toLocaleString()}
              </p>
              {release.publishedAt && (
                <p className="settings-caption">
                  发布时间：{new Date(release.publishedAt).toLocaleDateString()}
                </p>
              )}
              {release.updateAvailable && !release.downloadUrl && (
                <p className="settings-caption">
                  该版本尚未附带插件安装包，请到发布页查看。
                </p>
              )}
              <div className="update-notes">
                <h4>更新说明</h4>
                <pre>{release.notes || "此版本未填写更新说明。"}</pre>
              </div>
              <button
                className="text-button"
                disabled={opening || checking}
                onClick={() => void open("release")}
              >
                查看完整发布页 <Icon name="arrow" size={12} />
              </button>
            </>
          )}
          {!native && (
            <p className="settings-caption">请在 Photoshop 插件中检查更新。</p>
          )}
        </div>
        <div className="settings-preference-card">
          <div className="settings-card-heading">
            <div>
              <h3>自动更新</h3>
            </div>
          </div>
          <ol className="update-install-steps">
            <li>发现新版后点击「自动更新」，允许启动 Comfdex 更新程序。</li>
            <li>
              更新程序自动下载并校验。请保存工作并退出
              Photoshop，随后自动备份旧版、安装新版。
            </li>
            <li>更新完成后，在更新窗口点击「打开 Photoshop」即可继续使用。</li>
          </ol>
          <p className="settings-caption">
            自动安装目前支持 Windows。更新程序不会强制关闭
            Photoshop；安装目录需要管理员权限时，会提示授权。配置与 Key
            保存在独立数据目录。
          </p>
        </div>
        <p className="settings-caption">
          更新来源：{UPDATE_REPOSITORY} · 仅在点击检查时连接 GitHub。
        </p>
        <button
          className="text-button"
          disabled={!native || opening || checking}
          onClick={() => void open("repository")}
        >
          项目主页 <Icon name="arrow" size={12} />
        </button>
      </div>
    </div>
  );
}

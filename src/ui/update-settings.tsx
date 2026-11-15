import React, { useRef, useState } from "react";
import { PLUGIN_VERSION, UPDATE_REPOSITORY } from "../core/updates";
import type { UpdateRelease } from "../core/updates";
import { readableError } from "../core/errors";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import { Icon } from "./icons";

export function UpdateSettings() {
  const [release, setRelease] = useState<UpdateRelease>();
  const [checking, setChecking] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const native = isPhotoshopHost();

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
              disabled={!native || checking || opening}
              onClick={() => void check()}
            >
              <Icon name="refresh" size={14} />
              {checking ? "检查中…" : "检查更新"}
            </button>
            {release?.updateAvailable && release.downloadUrl && (
              <button
                className="secondary-button"
                disabled={opening || checking}
                onClick={() => void open("download")}
              >
                <Icon name="arrow" size={14} />
                下载新版
              </button>
            )}
          </div>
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
              <h3>如何安装更新</h3>
            </div>
          </div>
          <ol className="update-install-steps">
            <li>下载新版安装包，保存工作并退出 Photoshop。</li>
            <li>
              解压后，用新版 Comfdex 文件夹替换原插件目录。通过 UXP Developer
              Tool 加载的用户，先卸载旧副本，再加载新版 manifest.json。
            </li>
            <li>重新启动 Photoshop，确认插件显示新版版本号。</li>
          </ol>
          <p className="settings-caption">
            下载后需手动安装。插件配置与 Key
            保存在独立的本机数据目录，替换插件文件时请保留该数据目录。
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

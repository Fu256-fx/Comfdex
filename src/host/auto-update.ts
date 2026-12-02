import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import { hasAutoUpdatePackage, stableVersion } from "../core/updates";
import type { UpdateRelease } from "../core/updates";
import type { UpdaterPlatform } from "./platform";

export interface AutoUpdateStatus {
  phase:
    | "starting"
    | "downloading"
    | "verifying"
    | "waiting"
    | "installing"
    | "completed"
    | "cancelled"
    | "failed";
  message: string;
  version: string;
  percent?: number;
}

export class AutoUpdater {
  private launching = false;
  constructor(
    private storage: any,
    private shell: any,
    private updaterPlatform?: UpdaterPlatform,
  ) {}

  private async stagingRoot(): Promise<any> {
    if (this.updaterPlatform?.getStagingFolder)
      return this.updaterPlatform.getStagingFolder();
    return this.storage.localFileSystem.getDataFolder();
  }

  async status(): Promise<AutoUpdateStatus | null> {
    const data = await this.stagingRoot();
    const active = (await data.getEntries()).find(
      (entry: any) => entry.name === "comfdex-update-active.json",
    );
    if (!active) return null;
    const ref = JSON.parse(await active.read());
    if (!/^comfdex-update-[a-zA-Z0-9-]{1,80}$/.test(ref.folder)) return null;
    const folder = (await data.getEntries()).find(
      (entry: any) => entry.name === ref.folder && entry.isFolder,
    );
    if (!folder) return null;
    const file = (await folder.getEntries()).find(
      (entry: any) => entry.name === "status.json",
    );
    if (!file) return null;
    const status = JSON.parse(await file.read());
    if (
      ![
        "starting",
        "downloading",
        "verifying",
        "waiting",
        "installing",
        "completed",
        "cancelled",
        "failed",
      ].includes(status.phase) ||
      typeof status.message !== "string"
    )
      return null;
    return {
      phase: status.phase,
      message: status.message.slice(0, 500),
      version: stableVersion(status.version),
      ...(Number.isFinite(status.percent)
        ? { percent: Math.max(0, Math.min(100, status.percent)) }
        : {}),
    };
  }

  async launch(release: UpdateRelease | undefined): Promise<AutoUpdateStatus> {
    const isDesktop = this.updaterPlatform?.initiator === "desktop";
    if (!hasAutoUpdatePackage(release, isDesktop))
      throw new AppError(
        "UPDATE_NOT_READY",
        isDesktop
          ? "请先检查更新，并确认新版附有联合更新包。"
          : "请先检查更新，并确认新版附有插件安装包。",
      );
    if (this.launching)
      throw new AppError("UPDATE_BUSY", "正在启动自动更新，请稍候。");
    this.launching = true;
    let statusFile: any;
    const nextVersion = stableVersion(release!.latestVersion);
    try {
      const existing = await this.status();
      if (
        existing &&
        !["completed", "cancelled", "failed"].includes(existing.phase)
      )
        return existing;

      let requestPayload: Record<string, unknown>;
      let executableBytes: Uint8Array | ArrayBuffer;
      let configText: string;
      let launchExecutable: (exePath: string, reason: string) => Promise<string>;
      let launchReason: string;

      if (isDesktop && this.updaterPlatform) {
        const desktopTarget = this.updaterPlatform.desktopTarget;
        if (typeof desktopTarget !== "string" || !/^[a-zA-Z]:\\/.test(desktopTarget))
          throw new AppError(
            "UPDATE_PLATFORM",
            "自动更新仅支持已打包的 Windows 桌面版。",
          );
        const helper = await this.updaterPlatform.readHelper();
        executableBytes = helper.executable;
        configText = helper.config;
        requestPayload = {
          protocol: 2,
          initiator: "desktop",
          desktopTarget,
          ...(this.updaterPlatform.desktopUserDataDir
            ? { desktopUserDataDir: this.updaterPlatform.desktopUserDataDir }
            : {}),
          version: nextVersion,
          preferBundle: true,
        };
        launchExecutable = (exePath, reason) =>
          this.updaterPlatform!.launch(exePath, reason);
        launchReason =
          "启动 Comfdex 联合更新程序，自动下载并校验新版；保存工作并退出正在运行的 Comfdex 桌面版和 Photoshop 后自动备份及同时更新，不会强制关闭文档。";
      } else {
        const plugin = await this.storage.localFileSystem.getPluginFolder();
        const target = plugin.nativePath;
        if (typeof target !== "string" || !/^[a-zA-Z]:\\/.test(target))
          throw new AppError(
            "UPDATE_PLATFORM",
            "自动安装目前支持 Windows 版 Photoshop。",
          );
        const helper = await plugin.getEntry("updater/ComfdexUpdater.exe");
        const helperConfig = await plugin.getEntry(
          "updater/ComfdexUpdater.exe.config",
        );
        executableBytes = await helper.read({
          format: this.storage.formats.binary,
        });
        configText = await helperConfig.read();
        requestPayload = {
          protocol: 2,
          initiator: "plugin",
          target,
          pluginTarget: target,
          version: nextVersion,
          preferBundle: Boolean(release!.bundleDownloadUrl),
        };
        launchExecutable = (exePath, reason) =>
          this.shell.openPath(exePath, reason);
        launchReason =
          "启动 Comfdex 更新程序，自动下载并校验新版；保存工作并退出 Photoshop（及运行中的桌面版）后自动备份及安装，不会强制关闭文档。";
      }

      const data = await this.stagingRoot();
      const folder = await data.createFolder(`comfdex-update-${createUuid()}`);
      const executable = await folder.createFile("ComfdexUpdater.exe", {
        overwrite: true,
      });
      await executable.write(executableBytes, {
        format: this.storage.formats.binary,
      });
      const configFile = await folder.createFile("ComfdexUpdater.exe.config", {
        overwrite: true,
      });
      await configFile.write(configText);
      const request = await folder.createFile("request.json", {
        overwrite: true,
      });
      await request.write(JSON.stringify(requestPayload));
      const initial: AutoUpdateStatus = {
        phase: "starting",
        version: nextVersion,
        message: "正在启动更新程序…",
      };
      statusFile = await folder.createFile("status.json", { overwrite: true });
      await statusFile.write(JSON.stringify(initial));
      const active = await data.createFile("comfdex-update-active.json", {
        overwrite: true,
      });
      await active.write(JSON.stringify({ folder: folder.name }));
      const error = await launchExecutable(executable.nativePath, launchReason);
      if (error)
        throw new AppError(
          "UPDATE_LAUNCH",
          "更新程序未能启动，或启动授权被取消。可点击自动更新重试。",
        );
      return initial;
    } catch (error) {
      if (statusFile)
        await statusFile
          .write(
            JSON.stringify({
              phase: "failed",
              version: nextVersion,
              message: "更新程序未启动，请重试。",
            }),
          )
          .catch(() => {});
      if (error instanceof AppError) throw error;
      throw new AppError(
        "UPDATE_LAUNCH",
        "无法准备自动更新程序，请重新加载应用后重试。",
      );
    } finally {
      this.launching = false;
    }
  }
}

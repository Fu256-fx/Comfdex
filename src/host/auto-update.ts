import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import { stableVersion } from "../core/updates";
import type { UpdateRelease } from "../core/updates";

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
  ) {}

  async status(): Promise<AutoUpdateStatus | null> {
    const data = await this.storage.localFileSystem.getDataFolder();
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
    if (!release?.updateAvailable || !release.downloadUrl)
      throw new AppError(
        "UPDATE_NOT_READY",
        "请先检查更新，并确认新版附有插件安装包。",
      );
    if (this.launching)
      throw new AppError("UPDATE_BUSY", "正在启动自动更新，请稍候。");
    this.launching = true;
    let statusFile: any;
    try {
      const existing = await this.status();
      if (
        existing &&
        !["completed", "cancelled", "failed"].includes(existing.phase)
      )
        return existing;
      const plugin = await this.storage.localFileSystem.getPluginFolder();
      const target = plugin.nativePath;
      if (typeof target !== "string" || !/^[a-zA-Z]:\\/.test(target))
        throw new AppError(
          "UPDATE_PLATFORM",
          "自动安装目前支持 Windows 版 Photoshop。",
        );
      const helper = await plugin.getEntry("updater/ComfdexUpdater.exe");
      const data = await this.storage.localFileSystem.getDataFolder();
      const folder = await data.createFolder(`comfdex-update-${createUuid()}`);
      const executable = await folder.createFile("ComfdexUpdater.exe", {
        overwrite: true,
      });
      await executable.write(
        await helper.read({ format: this.storage.formats.binary }),
        { format: this.storage.formats.binary },
      );
      const request = await folder.createFile("request.json", {
        overwrite: true,
      });
      const helperConfig = await plugin.getEntry(
        "updater/ComfdexUpdater.exe.config",
      );
      const configFile = await folder.createFile("ComfdexUpdater.exe.config", {
        overwrite: true,
      });
      await configFile.write(await helperConfig.read());
      await request.write(
        JSON.stringify({
          protocol: 1,
          target,
          version: stableVersion(release.latestVersion),
        }),
      );
      const initial: AutoUpdateStatus = {
        phase: "starting",
        version: release.latestVersion,
        message: "正在启动更新程序…",
      };
      statusFile = await folder.createFile("status.json", { overwrite: true });
      await statusFile.write(JSON.stringify(initial));
      const active = await data.createFile("comfdex-update-active.json", {
        overwrite: true,
      });
      await active.write(JSON.stringify({ folder: folder.name }));
      const error = await this.shell.openPath(
        executable.nativePath,
        "启动 Comfdex 更新程序，自动下载并校验新版；保存工作并退出 Photoshop 后自动备份及安装，不会强制关闭文档。",
      );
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
              version: release.latestVersion,
              message: "更新程序未启动，请重试。",
            }),
          )
          .catch(() => {});
      if (error instanceof AppError) throw error;
      throw new AppError(
        "UPDATE_LAUNCH",
        "无法准备自动更新程序，请重新加载插件后重试。",
      );
    } finally {
      this.launching = false;
    }
  }
}

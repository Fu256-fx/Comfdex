import { AppError } from "../core/errors";
import { createUuid } from "../core/id";
import { hasAutoUpdatePackage, stableVersion } from "../core/updates";
import type { UpdateRelease } from "../core/updates";
import type { UpdaterLaunchResult, UpdaterPlatform } from "./platform";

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

const VALID_PHASES = new Set<AutoUpdateStatus["phase"]>([
  "starting",
  "downloading",
  "verifying",
  "waiting",
  "installing",
  "completed",
  "cancelled",
  "failed",
]);
const TERMINAL_PHASES = new Set<AutoUpdateStatus["phase"]>([
  "completed",
  "cancelled",
  "failed",
]);
const ACTIVE_DEAD_PID_GRACE_MS = 15_000;
const STARTING_STALE_MS = 30_000;
const HEARTBEAT_STALE_MS = 60_000;
const INSTALLING_STALE_MS = 10 * 60_000;
const LEGACY_STALE_MS = 15 * 60_000;
const stagingName = /^comfdex-update-[a-zA-Z0-9-]{1,80}$/;

async function removeStaging(folder: any): Promise<void> {
  for (const entry of await folder.getEntries()) {
    if (entry.isFolder) await removeStaging(entry);
    else if (entry.isFile) await entry.delete();
  }
  await folder.delete();
}

interface ParsedStatus {
  status: AutoUpdateStatus;
  pid?: number;
  updatedAtMs: number;
  hasUpdatedAt: boolean;
}

function positivePid(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function timestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return Date.parse(value);
  return NaN;
}

function parseStatus(raw: unknown): ParsedStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  if (
    typeof data.phase !== "string" ||
    !VALID_PHASES.has(data.phase as AutoUpdateStatus["phase"]) ||
    typeof data.message !== "string"
  )
    return null;
  const phase = data.phase as AutoUpdateStatus["phase"];
  const version = stableVersion(data.version);
  const percent =
    typeof data.percent === "number" && Number.isFinite(data.percent)
      ? Math.max(0, Math.min(100, data.percent))
      : undefined;
  const updatedAtMs = timestampMs(data.updatedAt);
  return {
    status: {
      phase,
      message: data.message.slice(0, 500),
      version,
      ...(percent !== undefined ? { percent } : {}),
    },
    pid: positivePid(data.pid),
    updatedAtMs,
    hasUpdatedAt: typeof data.updatedAt === "string" && Number.isFinite(updatedAtMs),
  };
}

async function readParsedStatus(file: any): Promise<ParsedStatus | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return parseStatus(JSON.parse(await file.read()));
    } catch {
      if (attempt === 0)
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return null;
}

export class AutoUpdater {
  private launching = false;
  constructor(
    private storage: any,
    private shell: any,
    private updaterPlatform?: UpdaterPlatform,
    private now: () => number = () => Date.now(),
  ) {}

  private async stagingRoot(): Promise<any> {
    if (this.updaterPlatform?.getStagingFolder)
      return this.updaterPlatform.getStagingFolder();
    return this.storage.localFileSystem.getDataFolder();
  }

  async cleanupStaging(): Promise<void> {
    try {
      const entries = await (await this.stagingRoot()).getEntries();
      const pointer = entries.find((entry: any) => entry.name === "comfdex-update-active.json");
      const current = pointer && JSON.parse(await pointer.read())?.folder;
      if (pointer && (typeof current !== "string" || !stagingName.test(current))) return;
      for (const entry of entries) {
        if (!entry.isFolder || !stagingName.test(entry.name) || entry.name === current) continue;
        await removeStaging(entry).catch(() => {}); // Retry locked files on next launch.
      }
    } catch { /* A pointer may be mid-write. Never guess which folder is active. */ }
  }

  async status(): Promise<AutoUpdateStatus | null> {
    const data = await this.stagingRoot();
    const active = (await data.getEntries()).find(
      (entry: any) => entry.name === "comfdex-update-active.json",
    );
    if (!active) return null;
    let ref: Record<string, unknown>;
    try {
      const parsed = JSON.parse(await active.read());
      if (!parsed || typeof parsed !== "object") return null;
      ref = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    if (
      typeof ref.folder !== "string" ||
      !stagingName.test(ref.folder)
    )
      return null;
    const folder = (await data.getEntries()).find(
      (entry: any) => entry.name === ref.folder && entry.isFolder,
    );
    if (!folder) return null;
    const file = (await folder.getEntries()).find(
      (entry: any) => entry.name === "status.json",
    );
    if (!file) return null;
    const parsed = await readParsedStatus(file);
    if (!parsed) return null;
    const terminal = async (status: AutoUpdateStatus) => {
      if (!this.launching) await this.cleanupStaging();
      return status;
    };
    if (TERMINAL_PHASES.has(parsed.status.phase)) return terminal(parsed.status);

    const nowMs = this.now();
    const startedAtMs = timestampMs(ref.startedAt);
    let lastUpdatedMs = Number.isFinite(parsed.updatedAtMs)
      ? parsed.updatedAtMs
      : startedAtMs;
    if (!Number.isFinite(lastUpdatedMs)) {
      const metadata = await file.getMetadata?.().catch(() => undefined);
      lastUpdatedMs = timestampMs(metadata?.dateModified);
    }
    const ageMs = Number.isFinite(lastUpdatedMs) ? nowMs - lastUpdatedMs : NaN;
    const pid = parsed.pid ?? positivePid(ref.pid);

    const recover = async (message: string): Promise<AutoUpdateStatus> => {
      const recovered: AutoUpdateStatus = {
        phase: "failed",
        version: parsed.status.version,
        message,
      };
      await file
        .write(
          JSON.stringify({
            ...recovered,
            percent: 0,
            updatedAt: new Date(nowMs).toISOString(),
          }),
        )
        .catch(() => {});
      return terminal(recovered);
    };

    if (
      this.updaterPlatform?.isProcessRunning &&
      pid !== undefined &&
      !this.updaterPlatform.isProcessRunning(pid)
    ) {
      const fresh = await readParsedStatus(file);
      if (fresh) {
        if (TERMINAL_PHASES.has(fresh.status.phase)) return terminal(fresh.status);
        if (
          fresh.pid !== undefined &&
          fresh.pid !== pid &&
          this.updaterPlatform.isProcessRunning(fresh.pid)
        )
          return fresh.status;
      }
      const currentPhase = fresh?.status.phase ?? parsed.status.phase;
      if (currentPhase === "starting")
        return recover("更新程序未能启动或已退出，请点击自动更新重试。");
      if (!Number.isFinite(ageMs) || ageMs >= ACTIVE_DEAD_PID_GRACE_MS)
        return recover("更新程序已关闭或意外退出，请重新检查并重试更新。");
    }

    if (Number.isFinite(ageMs)) {
      if (parsed.status.phase === "starting" && ageMs >= STARTING_STALE_MS)
        return recover("更新程序启动超时或已被取消，请点击自动更新重试。");
      if (parsed.hasUpdatedAt) {
        if (
          ["downloading", "verifying", "waiting"].includes(
            parsed.status.phase,
          ) &&
          ageMs >= HEARTBEAT_STALE_MS
        )
          return recover("更新程序长时间无响应或已退出，请重新检查并重试更新。");
        if (
          parsed.status.phase === "installing" &&
          ageMs >= INSTALLING_STALE_MS
        )
          return recover("更新程序安装超时或已退出，请重新检查当前版本。");
      } else if (pid === undefined && ageMs >= LEGACY_STALE_MS) {
        return recover("上次更新已中断或超时，请重新检查并重试更新。");
      }
    }

    return parsed.status;
  }

  async launch(release: UpdateRelease | undefined, networkProxy?: string): Promise<AutoUpdateStatus> {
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
      if (existing && !TERMINAL_PHASES.has(existing.phase)) {
        await this.cleanupStaging();
        return existing;
      }

      let requestPayload: Record<string, unknown>;
      let executableBytes: Uint8Array | ArrayBuffer;
      let configText: string;
      let launchExecutable: (
        exePath: string,
        reason: string,
      ) => Promise<UpdaterLaunchResult>;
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
      await request.write(JSON.stringify({
        ...requestPayload,
        ...(networkProxy && { networkProxy }),
        updateSource: release!.updateSource ?? "auto",
        cnbRepository: release!.cnbRepository ?? "",
        mirrorBaseUrl: release!.mirrorBaseUrl ?? "",
      }));
      const startedAt = new Date(this.now()).toISOString();
      const initial: AutoUpdateStatus = {
        phase: "starting",
        version: nextVersion,
        message: "正在启动更新程序…",
      };
      statusFile = await folder.createFile("status.json", { overwrite: true });
      await statusFile.write(
        JSON.stringify({ ...initial, updatedAt: startedAt }),
      );
      const active = await data.createFile("comfdex-update-active.json", {
        overwrite: true,
      });
      await active.write(JSON.stringify({ folder: folder.name, startedAt }));
      await this.cleanupStaging();
      const launchResult = await launchExecutable(
        executable.nativePath,
        launchReason,
      );
      const error =
        typeof launchResult === "string" ? launchResult : launchResult.error;
      const pid =
        typeof launchResult === "string" ? undefined : positivePid(launchResult.pid);
      if (error)
        throw new AppError(
          "UPDATE_LAUNCH",
          "更新程序未能启动，或启动授权被取消。可点击自动更新重试。",
        );
      if (pid !== undefined) {
        await active.write(
          JSON.stringify({ folder: folder.name, pid, startedAt }),
        );
      }
      return initial;
    } catch (error) {
      if (statusFile)
        await statusFile
          .write(
            JSON.stringify({
              phase: "failed",
              version: nextVersion,
              message: "更新程序未启动，请重试。",
              updatedAt: new Date(this.now()).toISOString(),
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

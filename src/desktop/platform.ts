import { app, dialog, shell as electronShell } from "electron";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostPlatform } from "../host/platform";
import { DesktopPhotoshop } from "./photoshop";
import { atomicWrite, openFolder, storage } from "./storage";

const nativeFolder = app.isPackaged
  ? path.join(process.resourcesPath, "native")
  : path.join(__dirname, "native");
const updaterFolder = app.isPackaged
  ? path.join(process.resourcesPath, "updater")
  : path.join(__dirname, "updater");
const photoshop = new DesktopPhotoshop(nativeFolder);

function launchDetached(
  executablePath: string,
): Promise<{ error: string; pid?: number }> {
  return new Promise((resolve) => {
    try {
      const child = spawn(executablePath, [], {
        cwd: path.dirname(executablePath),
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      let settled = false;
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        resolve({ error: error.message || "无法启动更新程序" });
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        const pid = child.pid;
        child.unref();
        resolve({
          error: "",
          ...(typeof pid === "number" && Number.isInteger(pid) && pid > 0
            ? { pid }
            : {}),
        });
      });
    } catch (error) {
      resolve({
        error: error instanceof Error ? error.message : "无法启动更新程序",
      });
    }
  });
}

function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

export const platform: HostPlatform = {
  photoshop: { external: photoshop },
  storage,
  shell: {
    openExternal: (url: string) =>
      electronShell.openExternal(url).then(
        () => "",
        () => "无法打开链接",
      ),
  },
  updater: {
    initiator: "desktop",
    get desktopTarget() {
      return app.isPackaged ? path.dirname(process.execPath) : undefined;
    },
    get desktopUserDataDir() {
      return app.getPath("userData");
    },
    getStagingFolder() {
      return openFolder(path.join(os.tmpdir(), "comfdex-updates"));
    },
    async readHelper() {
      const [executable, config] = await Promise.all([
        readFile(path.join(updaterFolder, "ComfdexUpdater.exe")),
        readFile(path.join(updaterFolder, "ComfdexUpdater.exe.config"), "utf8"),
      ]);
      return { executable: new Uint8Array(executable), config };
    },
    launch: (executablePath) => launchDetached(executablePath),
    isProcessRunning,
  },
  inspect: (sessionId) => photoshop.inspect(sessionId),
  cloudOutput: (sessionId) => photoshop.cloudOutput(sessionId),
  async saveImage(bytes, mime) {
    const extension =
      mime === "image/jpeg"
        ? "jpg"
        : mime === "image/gif"
          ? "gif"
          : mime === "image/webp"
            ? "webp"
            : "png";
    const target = await dialog.showSaveDialog({
      title: "保存生成图片",
      defaultPath: `Comfdex.${extension}`,
      filters: [{ name: "生成图片", extensions: [extension] }],
    });
    if (target.canceled || !target.filePath) return { saved: false };
    await atomicWrite(target.filePath, bytes);
    return { saved: true };
  },
};

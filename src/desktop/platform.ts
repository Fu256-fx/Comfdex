import { app, dialog, shell as electronShell } from "electron";
import { spawn } from "node:child_process";
import { readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostPlatform } from "../host/platform";
import type { OpenNativeWindow } from "../host/native-window";
import { createUxpCliBridge } from "../host/cli-bridge";
import { desktopCliBridge } from "./cli-bridge";
import { DesktopPhotoshop } from "./photoshop";
import { atomicWrite, desktopRuntimeTemp, openFolder, storage, workspaceCacheRoot } from "./storage";
import { workspaceArtifacts } from "./workspace-cache";

const nativeFolder = app.isPackaged
  ? path.join(process.resourcesPath, "native")
  : path.join(__dirname, "native");
const updaterFolder = app.isPackaged
  ? path.join(process.resourcesPath, "updater")
  : path.join(__dirname, "updater");
const photoshop = new DesktopPhotoshop(nativeFolder, workspaceCacheRoot);
const runtimeExits = new Set<Promise<void>>();
let nativeWindowOpener: OpenNativeWindow | undefined;

export function useDesktopNativeWindow(opener: OpenNativeWindow) {
  nativeWindowOpener = opener;
}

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

async function launchWorkflowRuntime(executablePath: string): Promise<string> {
  const directory = await realpath(path.dirname(executablePath));
  const temp = await realpath(await desktopRuntimeTemp());
  if (path.dirname(directory) === temp && /^comfdex-(network|cli)-[0-9a-f-]{36}$/.test(path.basename(directory)) &&
      path.basename(executablePath) === "ComfdexCliBridge.exe") {
    return new Promise(resolve => {
      const helper = spawn(executablePath, [], {cwd:directory, windowsHide:true, stdio:"ignore"});
      helper.once("error", () => resolve("无法启动 Comfdex 助手。"));
      helper.once("spawn", () => { helper.unref(); resolve(""); });
    });
  }
  if (path.dirname(directory) !== temp ||
      !/^comfdex-sdppp-[0-9a-f-]{36}$/.test(path.basename(directory)))
    return "工作流环境目录无效。";
  const child = spawn(executablePath, [], {
    cwd: directory,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  const exit = new Promise<void>((resolve) => {
    child.once("close", () => {
      void rm(directory, { recursive: true, force: true, maxRetries: 3 })
        .catch(() => {})
        .then(resolve);
    });
  });
  runtimeExits.add(exit);
  void exit.then(() => runtimeExits.delete(exit));
  return new Promise((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("spawn", () => {
      child.unref();
      resolve("");
    });
  });
}

export async function waitForWorkflowRuntimes() {
  if (!runtimeExits.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(runtimeExits),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000); }),
  ]);
  clearTimeout(timer);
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

const nativeCli = createUxpCliBridge(storage, {openPath:launchWorkflowRuntime});
export const platform: HostPlatform = {
  openNativeWindow: (...args) => {
    if (!nativeWindowOpener) throw new Error("Comfdex 桌面窗口尚未准备好。");
    return nativeWindowOpener(...args);
  },
  cliBridge: {...nativeCli, ...desktopCliBridge,
    run:(request,signal) => (request.work ? nativeCli : desktopCliBridge).run(request,signal),
  },
  async workspaceArtifacts(clear) {
    if (clear) {
      await waitForWorkflowRuntimes();
      if (runtimeExits.size) throw new Error("工作流环境正在退出，请稍后重试。");
    }
    return photoshop.serial(async () =>
      workspaceArtifacts(await workspaceCacheRoot(), clear, app.getPath("temp")));
  },
  photoshop: { external: photoshop },
  storage,
  shell: {
    openPath: launchWorkflowRuntime,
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

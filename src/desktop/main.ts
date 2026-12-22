import { app, BrowserWindow, ipcMain, net, screen, session } from "electron";
import { randomUUID } from "node:crypto";
import type { IpcMainInvokeEvent } from "electron";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_VERSION } from "../core/updates";
import { closeNativeWindow, closeNetwork, closeSdpppRuntimes, handleHostMessage } from "../host/index";
import { isNativeWindowUrl, isStudioPath, nativeWindowOrigin } from "../core/native-window-target";
import { useDesktopNativeWindow, waitForWorkflowRuntimes } from "./platform";
import { atomicWrite } from "./storage";

app.setName("Comfdex Desktop");
const html = path.join(__dirname, "webview", "index.html");
const rendererUrl = pathToFileURL(html).href;
let main: BrowserWindow | null = null;
let windowWrites = Promise.resolve();
const windowSettingsFile = () => path.join(app.getPath("userData"), "comfdex-window.json");
const stateFile = () => path.join(app.getPath("userData"), "comfdex-state-v1.json");
const TITLEBAR_HEIGHT = 36;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const THEME_PALETTES: Record<string, { color: string; symbolColor: string; background: string }> = {
  "ps-blue": { color: "#151922", symbolColor: "#eef2f8", background: "#11141b" },
  codex: { color: "#17171a", symbolColor: "#f3f4f6", background: "#121214" },
  claude: { color: "#171614", symbolColor: "#f0eee8", background: "#1d1c1a" },
  harness: { color: "#16171a", symbolColor: "#f1f3f6", background: "#111214" },
};

useDesktopNativeWindow(async ({ origin, studioPath, title, windowSize, theme }, receive, closed) => {
  if (nativeWindowOrigin(origin) !== origin || (studioPath !== undefined && !isStudioPath(studioPath)))
    throw new Error("ComfyUI 原生窗口地址无效。");
  const target = origin + (studioPath ?? "/");
  const runtime = path.join(app.isPackaged ? process.resourcesPath : __dirname, "runtime", "native-window.js");
  const script = await readFile(runtime, "utf8");
  const parent = main ?? undefined;
  const { workArea } = parent ? screen.getDisplayMatching(parent.getBounds()) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = Math.min(workArea.width, Math.max(880, windowSize?.width ?? 1280));
  const height = Math.min(workArea.height, Math.max(580, windowSize?.height ?? 840));
  const isolated = session.fromPartition(`comfdex-native-${randomUUID()}`, { cache: false });
  const allowed = (url: string) => isNativeWindowUrl(url, origin);
  isolated.webRequest.onBeforeRequest((details, callback) => {
    const localAsset = /^(?:data:|blob:)/.test(details.url) && !["mainFrame", "subFrame"].includes(details.resourceType);
    callback({ cancel: !localAsset && (!isNativeWindowUrl(details.url, origin, true) ||
      !["GET", "HEAD", "POST", "PUT", "DELETE"].includes(details.method)) });
  });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setDevicePermissionHandler(() => false);
  const denyDownload = (event: { preventDefault(): void }) => event.preventDefault();
  isolated.on("will-download", denyDownload);
  const child = new BrowserWindow({
    parent, title, width, height, x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    minWidth: Math.min(880, workArea.width), minHeight: Math.min(580, workArea.height),
    show: false, autoHideMenuBar: true, backgroundColor: theme.background,
    titleBarStyle: "hidden", titleBarOverlay: { color: theme.background, symbolColor: theme.foreground, height: 35 },
    webPreferences: {
      session: isolated, preload: path.join(__dirname, "native-window-preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false,
    },
  });
  const contents = child.webContents;
  contents.on("before-input-event",(event,input)=>{
    if(input.type!=="keyDown"||input.isAutoRepeat)return;
    if(input.key==="F11" || (input.key==="Escape" && child.isFullScreen())){
      event.preventDefault();
      child.setFullScreen(!child.isFullScreen());
    }
  });
  let failure: string | undefined;
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => { if (!allowed(event.url)) event.preventDefault(); });
  contents.on("will-redirect", (event) => { if (!allowed(event.url)) event.preventDefault(); });
  contents.on("will-frame-navigate", (event) => {
    if (!allowed(event.url) && (event.isMainFrame || event.url !== "about:blank")) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("ipc-message", (event, channel, value: unknown) => {
    if(channel==="comfdex:native-window:fullscreen" && event.senderFrame===contents.mainFrame && allowed(contents.getURL())){
      child.setFullScreen(!child.isFullScreen());
      return;
    }
    if (channel !== "comfdex:native-window:request" || !event.senderFrame || event.senderFrame !== contents.mainFrame ||
        !allowed(event.senderFrame.url) || !value || typeof value !== "object") return;
    try { if (JSON.stringify(value).length <= 8 * 1024 * 1024) receive(value); }
    catch { /* Ignore messages that cannot cross the JSON bridge. */ }
  });
  contents.on("dom-ready", () => {
    if (!allowed(contents.getURL())) return;
    void contents.executeJavaScript(script).catch((error: Error) => {
      if (!allowed(contents.getURL()) || child.isDestroyed()) return;
      failure = error.message;
      child.destroy();
    });
  });
  contents.on("render-process-gone", (_event, details) => {
    failure = `ComfyUI 窗口已退出（${details.reason}）。`;
    if (!child.isDestroyed()) child.destroy();
  });
  child.on("page-title-updated", (event) => event.preventDefault());
  child.once("ready-to-show", () => child.show());
  child.once("closed", () => {
    isolated.removeListener("will-download", denyDownload);
    // Block residual service-worker traffic in the partition between windows.
    isolated.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
    closed(failure);
  });
  try {
    await child.loadURL(target);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    if (!child.isDestroyed()) child.destroy();
    throw error;
  }
  return {
    send: (message: { type?: string; theme?: { background: string; foreground?: string } }) => {
      if (child.isDestroyed() || !allowed(contents.getURL())) return;
      if (message.type === "theme" && message.theme) {
        child.setBackgroundColor(message.theme.background);
        child.setTitleBarOverlay({ color: message.theme.background, symbolColor: message.theme.foreground, height: 35 });
      }
      contents.send("comfdex:native-window:message", message);
    },
    focus: () => {
      if (child.isDestroyed()) return;
      if (child.isMinimized()) child.restore();
      child.show();
      child.focus();
    },
    close: () => { if (!child.isDestroyed()) child.destroy(); },
  };
});

function fromMainFrame(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  target: BrowserWindow | null,
): target is BrowserWindow {
  return !!target && event.sender === target.webContents &&
    event.senderFrame === target.webContents.mainFrame &&
    event.senderFrame?.url === rendererUrl;
}

ipcMain.on("comfdex:host", (event, message) => {
  const target = main;
  if (!fromMainFrame(event, target)) return;
  void handleHostMessage(message, (response) => {
    if (!target.isDestroyed() && target.webContents.getURL() === rendererUrl)
      target.webContents.send("comfdex:renderer", response);
  });
});

ipcMain.handle("comfdex:fullscreen", (event, enabled:unknown)=>{
  const target=main;
  if (!fromMainFrame(event,target)||typeof enabled!=="boolean")throw Error("全屏请求无效。");
  target.setFullScreen(enabled);
});

ipcMain.handle("comfdex:always-on-top", (event, value?: unknown) => {
  const target = main;
  if (!fromMainFrame(event, target))
    throw new Error("无法操作桌面版窗口。");
  if (value === undefined) return target.isAlwaysOnTop();
  if (typeof value !== "boolean") throw new Error("置顶状态无效。");
  const update = windowWrites.then(async () => {
    const file = windowSettingsFile();
    await mkdir(path.dirname(file), { recursive: true });
    await atomicWrite(file, JSON.stringify({ alwaysOnTop: value }));
    if (!target.isDestroyed()) target.setAlwaysOnTop(value, "normal");
    return value;
  });
  windowWrites = update.then(() => {}, () => {});
  return update;
});

ipcMain.handle("comfdex:titlebar-theme", (event, palette?: unknown) => {
  const target = main;
  if (!fromMainFrame(event, target))
    throw new Error("无法操作桌面版窗口。");
  if (!palette || typeof palette !== "object") return false;
  const { color, symbolColor, background } = palette as Record<string, unknown>;
  if (
    typeof color !== "string" || !HEX_COLOR.test(color) ||
    typeof symbolColor !== "string" || !HEX_COLOR.test(symbolColor) ||
    typeof background !== "string" || !HEX_COLOR.test(background)
  )
    return false;
  if (!target.isDestroyed()) {
    if (typeof target.setTitleBarOverlay === "function") {
      target.setTitleBarOverlay({ color, symbolColor, height: TITLEBAR_HEIGHT });
    }
    target.setBackgroundColor(background);
  }
  return true;
});

async function registerDesktopInstall() {
  if (
    !app.isPackaged ||
    process.env.COMFDEX_DESKTOP_BACKGROUND === "1" ||
    process.env.COMFDEX_SKIP_INSTALL_REGISTRY === "1"
  )
    return;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || !/^[a-zA-Z]:\\/.test(localAppData)) return;
  const userData = path.resolve(app.getPath("userData"));
  const tempRoot = path.resolve(os.tmpdir()).toLowerCase();
  if (userData.toLowerCase().startsWith(tempRoot + path.sep)) return;
  const registryPath = path.join(localAppData, "Comfdex", "installations.json");
  try {
    const existing = await readFile(registryPath, "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => ({}));
    const next = {
      ...(existing && typeof existing === "object" ? existing : {}),
      schemaVersion: 1,
      desktopTarget: path.dirname(process.execPath),
      desktopUserDataDir: userData,
      desktopVersion: PLUGIN_VERSION,
      updatedAt: new Date().toISOString(),
    };
    await mkdir(path.dirname(registryPath), { recursive: true });
    await atomicWrite(registryPath, JSON.stringify(next, null, 2) + "\n");
  } catch {
    /* Registration is best-effort and never blocks startup. */
  }
}

async function openWindow() {
  globalThis.fetch = (input, init) =>
    net.fetch(input instanceof URL ? input.toString() : input, init);
  void registerDesktopInstall();
  const [alwaysOnTop, initialTheme] = await Promise.all([
    readFile(windowSettingsFile(), "utf8")
      .then((content) => JSON.parse(content)?.alwaysOnTop === true)
      .catch(() => false),
    readFile(stateFile(), "utf8")
      .then((content) => {
        const theme = JSON.parse(content)?.config?.theme;
        return typeof theme === "string" && theme in THEME_PALETTES ? theme : "ps-blue";
      })
      .catch(() => "ps-blue"),
  ]);
  const palette = THEME_PALETTES[initialTheme] ?? THEME_PALETTES["ps-blue"];
  main = new BrowserWindow({
    title: "Comfdex 桌面版",
    width: 1000,
    height: 800,
    minWidth: 420,
    minHeight: 515,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: palette.color,
      symbolColor: palette.symbolColor,
      height: TITLEBAR_HEIGHT,
    },
    alwaysOnTop,
    backgroundColor: palette.background,
    icon: path.join(__dirname, "webview", "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (alwaysOnTop) main.setAlwaysOnTop(true, "normal");
  const webContents = main.webContents;
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-navigate", (event) => event.preventDefault());
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  main.once("ready-to-show", () => {
    if (process.env.COMFDEX_DESKTOP_BACKGROUND !== "1") main?.show();
  });
  main.on("closed", () => {
    main = null;
  });
  await main.loadFile(html);
}

if (app.requestSingleInstanceLock()) {
  app.on("second-instance", () => {
    if (!main) return;
    if (main.isMinimized()) main.restore();
    main.focus();
  });
  app.on("window-all-closed", () => app.quit());
  let quitting = false;
  let runtimesClosed = false;
  app.on("before-quit", (event) => {
    if (runtimesClosed) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void Promise.all([closeNetwork(), closeSdpppRuntimes(), closeNativeWindow()]).then(waitForWorkflowRuntimes).finally(() => {
      runtimesClosed = true;
      app.quit();
    });
  });
  app
    .whenReady()
    .then(openWindow)
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
} else {
  app.quit();
}

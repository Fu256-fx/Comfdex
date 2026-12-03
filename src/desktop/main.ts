import { app, BrowserWindow, ipcMain, net } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_VERSION } from "../core/updates";
import { closeSdpppRuntimes, handleHostMessage } from "../host/index";
import { waitForWorkflowRuntimes } from "./platform";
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
    if (!target.isDestroyed()) target.setAlwaysOnTop(value);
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
    void closeSdpppRuntimes().then(waitForWorkflowRuntimes).finally(() => {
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

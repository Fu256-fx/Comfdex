import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("comfdexDesktop", true);
contextBridge.exposeInMainWorld("comfdexDesktopWindow", {
  setFullscreen: (enabled:boolean) => ipcRenderer.invoke("comfdex:fullscreen", enabled),
  alwaysOnTop: (enabled?: boolean): Promise<boolean> =>
    ipcRenderer.invoke("comfdex:always-on-top", enabled),
  syncTitleBar: (palette: {
    color: string;
    symbolColor: string;
    background: string;
  }): Promise<boolean> => ipcRenderer.invoke("comfdex:titlebar-theme", palette),
});
contextBridge.exposeInMainWorld("uxpHost", {
  postMessage: (message: unknown) => ipcRenderer.send("comfdex:host", message),
});
ipcRenderer.on("comfdex:renderer", (_event, data) => {
  window.dispatchEvent(new MessageEvent("message", { data }));
});

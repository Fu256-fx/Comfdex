import { contextBridge, ipcRenderer } from "electron";

if (process.isMainFrame) {
  window.addEventListener("keydown",event=>{
    if(!event.isTrusted||event.repeat||event.ctrlKey||event.metaKey||event.altKey||
      event.key.toLowerCase()!=="f"||(event.target as Element)?.closest?.("input,textarea,select,[contenteditable=true]"))return;
    event.preventDefault();
    ipcRenderer.send("comfdex:native-window:fullscreen");
  },true);
  contextBridge.exposeInMainWorld("comfdexNativeBridge", {
    send: (message: unknown) => ipcRenderer.send("comfdex:native-window:request", message),
    onMessage: (listener: (message: unknown) => void) => {
      // Do not expose the Electron event (and its sender) to the page.
      ipcRenderer.on("comfdex:native-window:message", (_event, message) => listener(message));
    },
  });
}

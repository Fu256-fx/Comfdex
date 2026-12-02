// @ts-ignore ComfyUI supplies this module from the running editor.
import { app } from "../../scripts/app.js";
import { installSdpppRuntime } from "./sdppp-runtime";

const token = new URLSearchParams(location.search).get("comfdex_client");
const webview = (window as any).chrome?.webview;
if (token && webview && window === window.top) {
  installSdpppRuntime(app, {
    token,
    send: (message) => webview.postMessage(message),
    listen: (receiver) =>
      webview.addEventListener("message", (event: MessageEvent) =>
        receiver(event.data),
      ),
  });
  webview.postMessage("comfdex-runtime-ready");
}

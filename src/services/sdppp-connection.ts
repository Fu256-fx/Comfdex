import { io } from "socket.io-client";
import { decodeBase64, encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import { decodePng } from "../core/image-result";

function wire(value: any): any {
  if (value instanceof ArrayBuffer)
    return { comfdexBase64: encodeBase64(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value))
    return {
      comfdexBase64: encodeBase64(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ),
    };
  if (Array.isArray(value)) return value.map(wire);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, wire(item)]),
    );
  return value;
}
function unwire(value: any): any {
  if (value?.comfdexBase64) return decodeBase64(value.comfdexBase64);
  if (Array.isArray(value)) return value.map(unwire);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, unwire(item)]),
    );
  return value;
}
export function connectSdppp(
  url: string,
  requestNative: (
    op: "sdppp.inspect" | "sdppp.call",
    payload?: unknown,
    timeout?: number,
  ) => Promise<any>,
  onError: (message: string) => void,
) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(endpoint.hostname))
    throw new AppError("SDPPP_RUNTIME", "SDPPP 工作流环境需要连接本机 ComfyUI。");
  // Use the editor's origin for Socket.IO, including its actual loopback host.
  const socket = io(endpoint.origin, {
    path: "/sd-ppp/",
    transports: ["websocket"],
    query: { api_level: "507" },
    autoConnect: false,
  });
  let version = 0;
  let current: any;
  let stopped = false;
  let updating = false;
  const decorate = (data: any) => ({
    ...data,
    sid: socket.id,
    ssid: socket.id?.slice(0, 4),
  });
  socket.on("connect", async () => {
    try {
      current = decorate(await requestNative("sdppp.inspect"));
      version = 0;
      socket.emit("sdppp_init", { type: "photoshop", data: current, version });
    } catch (error) {
      onError(String(error));
    }
  });
  socket.on("connect_error", (error) =>
    onError(`SDPPP 连接失败：${error.message}`),
  );
  socket.on("store_request", (_data, ack) => ack({ data: current, version }));
  const dispatch = async (data: any, ack: (value: any) => void) => {
    try {
      const result = unwire(
        await requestNative(
          "sdppp.call",
          { action: data.action, params: wire(data.params) },
          60000,
        ),
      );
      if (
        data.action === "getImage" &&
        data.params?.quality !== undefined &&
        Number(data.params.quality) < 100
      ) {
        const image = decodePng(result.jpegData);
        for (let index = 3; index < image.pixels.length; index += 4)
          image.pixels[index] = 255;
        const canvas = new OffscreenCanvas(image.width, image.height);
        canvas
          .getContext("2d")!
          .putImageData(
            new ImageData(
              new Uint8ClampedArray(image.pixels),
              image.width,
              image.height,
            ),
            0,
            0,
          );
        result.jpegData = new Uint8Array(
          await (
            await canvas.convertToBlob({
              type: "image/jpeg",
              quality: Number(data.params.quality) / 100,
            })
          ).arrayBuffer(),
        );
      }
      ack(result);
    } catch (error) {
      ack({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  socket.on("B_photoshop", dispatch);
  socket.on("F_photoshop", dispatch);
  const timer = setInterval(async () => {
    if (stopped || updating || !socket.connected || !current) return;
    updating = true;
    try {
      const data = decorate(await requestNative("sdppp.inspect"));
      if (JSON.stringify(data) !== JSON.stringify(current)) {
        current = data;
        socket.emit("store_flush", {
          fromVersion: version,
          toVersion: ++version,
          operations: [{ op: "replace", path: "", value: current }],
        });
      }
    } catch {
      /* A temporarily busy host is retried on the next tick. */
    } finally {
      updating = false;
    }
  }, 2000);
  socket.connect();
  return () => {
    stopped = true;
    clearInterval(timer);
    socket.disconnect();
  };
}

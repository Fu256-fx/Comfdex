import { AppError } from "../core/errors";
import { proxyAddress } from "../core/network";
import { createUuid } from "../core/id";
import { cleanupHelper } from "./cli-bridge";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const failure = () => new AppError("PROXY_FAILED", "代理连接失败，请检查地址和端口。");
const stopped = () => new AppError("CHAT_STOPPED", "已停止回复。");

function serializeHeaders(input?: HeadersInit): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;
  if (typeof Headers !== "undefined" && input instanceof Headers) {
    input.forEach((value, key) => { result[key] = value; });
    return result;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) result[key] = value;
    return result;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) result[key] = String(value);
  }
  return result;
}

export function createNetwork(storage: any, shell: any, setting: () => Promise<string | undefined>) {
  async function start(proxy: string) {
    const fs = storage.localFileSystem;
    const helper = "ComfdexCliBridge.exe";
    const dir = await (await fs.getTemporaryFolder()).createFolder("comfdex-network-" + createUuid());
    try {
      const binary = { format: storage.formats.binary };
      if (!shell.launchJob) {
        const source = await (await fs.getPluginFolder()).getEntry("cli/" + helper);
        await (await dir.createFile(helper)).write(await source.read(binary), binary);
      }
      await (await dir.createFile("request.json")).write(JSON.stringify({ action: "relay", proxy }));
      const reason = "启动 Comfdex 独立代理助手";
      if (shell.launchJob ? await shell.launchJob(dir,reason)
        : await shell.openPath((await dir.getEntry(helper)).nativePath,reason)) throw failure();
      for (let i = 0; i < 150; i++) {
        const files = await dir.getEntries();
        const ready = files.find((f: any) => f.name === "ready.json");
        if (ready) {
          const { port, key } = JSON.parse(await ready.read());
          if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(key)) throw failure();
          return { dir, key, url: "http://localhost:" + port + "/request" };
        }
        if (files.some((f: any) => f.name === "response.json")) break;
        await delay(80);
      }
      throw failure();
    } catch (error) {
      await stop(dir);
      throw error;
    }
  }
  async function stop(dir: any) {
    try { await (await dir.createFile("cancel", {overwrite:true})).write("1"); } catch {}
    await cleanupHelper(dir);
  }
  let current: { proxy: string; relay: ReturnType<typeof start> } | undefined;
  function close(): Promise<void> {
    const previous = current;
    current = undefined;
    return previous ? previous.relay.then(r => stop(r.dir), () => {}) : Promise.resolve();
  }
  async function connect(proxy: string) {
    const previous = current;
    if (previous && previous.proxy === proxy) {
      const r = await previous.relay;
      if ((await r.dir.getEntries()).some((f: any) => f.name === "ready.json")) return r;
      if (current !== previous) return connect(proxy);
    }
    void close();
    const relay = start(proxy);
    current = { proxy, relay };
    try { return await relay; }
    catch (error) { if (current?.relay === relay) current = undefined; throw error; }
  }
  async function viaProxy(proxy: string, target: string, init: RequestInit = {}) {
    const address = proxyAddress(proxy);
    if (init.signal?.aborted) throw stopped();
    try {
      const relay = await connect(address);
      if (init.signal?.aborted) throw stopped();
      const response = await fetch(relay.url, {
        method: "POST", redirect: "error", credentials: "omit", cache: "no-store",
        signal: init.signal, body: init.body,
        headers: {
          "X-Comfdex-Key": relay.key,
          "X-Comfdex-Request": encodeURIComponent(JSON.stringify({
            url: target, method: init.method ?? "GET", headers: serializeHeaders(init.headers),
          })),
        },
      });
      const status = Number(response.headers.get("x-comfdex-status"));
      if (!response.ok || !(status >= 100 && status <= 599) || status === 407 ||
          (status >= 300 && status < 400 && init.redirect !== "manual")) throw failure();
      return {
        ok: status >= 200 && status < 300, status, headers: response.headers,
        body: response.body, text: () => response.text(), arrayBuffer: () => response.arrayBuffer(),
      } as Response;
    } catch (error) {
      if (init.signal?.aborted || (error instanceof AppError && error.code === "CHAT_STOPPED")) throw stopped();
      throw failure();
    }
  }
  const request: typeof fetch = async (input, init) => {
    const proxy = await setting();
    if (init?.signal?.aborted) throw stopped();
    if (!proxy) return fetch(input, init);
    if (typeof input !== "string" && !(input instanceof URL)) throw failure();
    return viaProxy(proxy, String(input), init);
  };
  async function test(proxy: string) {
    const controller = typeof AbortController === "undefined" ? undefined : new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        viaProxy(proxy, "https://api.github.com/zen", {signal:controller?.signal}),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller?.abort(); reject(failure()); }, 18000); }),
      ]);
      if (!response.ok) throw failure();
      await response.text();
      return { connected:true };
    } finally { clearTimeout(timer); }
  }
  return { request, test, close };
}

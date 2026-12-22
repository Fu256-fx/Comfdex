import { normalizeComfyUrl } from "../core/config";
import { AppError, readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { SDPPP_RUNTIME_CHANNEL } from "../core/sdppp-runtime";
import type { SdpppScope } from "../core/sdppp-runtime";

const helper = "ComfdexSdpppRuntime.exe";
const assets = [
  helper,
  "Microsoft.Web.WebView2.Core.dll",
  "Microsoft.Web.WebView2.WinForms.dll",
  "WebView2Loader.dll",
  "runtime.js",
];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type NativeCall = (
  op: "sdppp.inspect" | "sdppp.call",
  payload: unknown,
) => Promise<unknown>;

/** Stage both companion modes in the UXP-approved temporary launcher path. */
export async function stageClientRuntime(storage: any, plugin: any, token: string, windowMode = false) {
  const temp = await storage.localFileSystem.getTemporaryFolder();
  const directory = await temp.createFolder(`comfdex-sdppp-${token}`);
  const messages = await directory.createFolder("messages");
  const binaries = { format: storage.formats.binary };
  const names = windowMode ? [...assets.filter((name) => name !== "runtime.js"), "native-window.js"] : assets;
  for (const name of names) {
    const source = await plugin.getEntry(`runtime/${name}`);
    const target = await directory.createFile(name);
    await target.write(await source.read(binaries), binaries);
  }
  return { directory, messages, executable: await directory.getEntry(helper) };
}

class ClientSession {
  private readonly token = createUuid();
  private sequence = 0;
  private closed = false;
  private writing = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private leased = 0;
  private directory: any;
  private messages: any;
  private lease: any;
  private readonly pending = new Map<
    string,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(
    private readonly url: string,
    private readonly invoke: NativeCall,
    private readonly notice: (message: string) => void,
  ) {}

  async start(storage: any, shell: any, plugin: any): Promise<void> {
    const staged = await stageClientRuntime(storage, plugin, this.token);
    this.directory = staged.directory;
    this.messages = staged.messages;
    const origin = new URL(this.url);
    origin.hostname = "127.0.0.1";
    const request = await this.directory.createFile("request.json");
    await request.write(
      JSON.stringify({ origin: origin.origin, token: this.token }),
    );
    this.lease = await this.directory.createFile("lease");
    await this.renew();
    if (this.closed) throw new AppError("SDPPP_RUNTIME", "工作流环境已关闭。");
    const executable = staged.executable;
    const failure = shell.launchJob ? await shell.launchJob(this.directory, "启动本机工作流环境") : await shell.openPath(
      executable.nativePath,
      "启动 Comfdex 自带的 SDPPP 工作流环境，读取当前连接的本机 ComfyUI。",
    );
    if (failure)
      throw new AppError(
        "SDPPP_RUNTIME_LAUNCH",
        "Comfdex 工作流环境未启动，无法打开配套程序。",
      );

    const deadline = Date.now() + 35000;
    while (!this.closed && Date.now() < deadline) {
      const statusFile = (await this.directory.getEntries()).find(
        (entry: any) => entry.name === "status.json",
      );
      if (statusFile) {
        const text = await statusFile.read();
        // The status file may be between updates.
        const status = text ? JSON.parse(text) : undefined;
        if (status?.phase === "ready") {
          this.schedulePoll();
          return;
        }
        if (status?.phase === "failed")
          throw new AppError(
            "SDPPP_RUNTIME_START",
            `Comfdex 工作流环境无法打开本机 ComfyUI。请确认 WebView2 运行时及 ComfyUI 已启动。${status.detail ? ` ${String(status.detail).slice(0, 140)}` : ""}`,
          );
      }
      if (Date.now() - this.leased > 4000) await this.renew();
      await pause(120);
    }
    throw new AppError(
      "SDPPP_RUNTIME_START",
      "Comfdex 工作流环境启动超时，请重新读取。",
    );
  }

  private async renew() {
    this.leased = Date.now();
    await this.lease.write(String(this.leased));
  }

  private send(message: object) {
    const operation = this.writing.then(async () => {
      if (this.closed)
        throw new AppError("SDPPP_RUNTIME", "工作流环境已关闭。");
      const name = `in-${String(++this.sequence).padStart(12, "0")}`;
      const file = await this.messages.createFile(`${name}.json`);
      await file.write(
        JSON.stringify({
          channel: SDPPP_RUNTIME_CHANNEL,
          token: this.token,
          ...message,
        }),
      );
      const marker = await this.messages.createFile(`${name}.ready`, { overwrite: true });
      await marker.write("ready");
    });
    this.writing = operation.catch(() => {});
    return operation;
  }

  private schedulePoll() {
    if (!this.closed) this.timer = setTimeout(() => void this.poll(), 90);
  }

  private async poll() {
    try {
      if (Date.now() - this.leased > 4000) await this.renew();
      const entries = (await this.messages.getEntries())
        .filter((entry: any) => /^out-\d{12}\.json$/.test(entry.name))
        .sort((a: any, b: any) => a.name.localeCompare(b.name));
      for (const file of entries) {
        const data = JSON.parse(await file.read());
        await file.delete();
        if (
          this.closed ||
          data?.channel !== SDPPP_RUNTIME_CHANNEL ||
          data.token !== this.token
        )
          continue;
        if (typeof data.errorNotice === "string") {
          this.notice(data.errorNotice);
          continue;
        }
        if (typeof data.id !== "string") continue;
        if (
          data.nativeRequest &&
          (data.op === "sdppp.inspect" || data.op === "sdppp.call")
        ) {
          // The editor can await a native call while a workflow request is pending.
          void this.replyNative(data.op, data.id, data.payload);
          continue;
        }
        const pending = this.pending.get(data.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(data.id);
        if (data.ok) pending.resolve(data.result);
        else
          pending.reject(
            new AppError("SDPPP_RUNTIME", readableError(data.error)),
          );
      }
    } catch (error) {
      if (!this.closed)
        this.notice(`工作流环境通信失败。${readableError(error)}`);
    } finally {
      this.schedulePoll();
    }
  }

  private async replyNative(
    op: "sdppp.inspect" | "sdppp.call",
    id: string,
    payload: unknown,
  ) {
    try {
      const result = await this.invoke(op, payload);
      await this.send({ id, nativeResult: true, ok: true, result });
    } catch (error) {
      await this.send({
        id,
        nativeResult: true,
        ok: false,
        error: readableError(error),
      }).catch(() => {});
    }
  }

  call(action: string, payload: unknown, timeout: number): Promise<unknown> {
    const id = createUuid();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new AppError(
            "SDPPP_RUNTIME_TIMEOUT",
            "Comfdex 工作流环境响应超时，请重新读取。",
          ),
        );
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      void this.send({ id, action, payload }).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AppError("SDPPP_RUNTIME", "工作流环境已关闭。"));
    }
    this.pending.clear();
    if (this.directory)
      await this.directory
        .createFile("stop", { overwrite: true })
        .then((file: any) => file.write("stop"))
        .catch(() => {});
  }
}

export class SdpppClientRuntimes {
  private readonly sessions = new Map<
    string,
    { session: ClientSession; started: Promise<void> }
  >();

  constructor(
    private readonly storage: any,
    private readonly shell: any,
    private readonly invoke: NativeCall,
    private readonly notice: (url: string, scope: SdpppScope, message: string) => void,
  ) {}

  async open(target: string, scope: SdpppScope, restart = false): Promise<boolean> {
    const url = normalizeComfyUrl(target);
    const plugin = await this.storage.localFileSystem.getPluginFolder();
    if (!/^[a-z]:\\/i.test(plugin.nativePath)) return false;
    const key = `${url}/${scope}`;
    let entry = this.sessions.get(key);
    if (entry && restart) {
      entry.session.close();
      this.sessions.delete(key);
      entry = undefined;
    }
    if (!entry) {
      const session = new ClientSession(url, this.invoke, (message) =>
        this.notice(url, scope, message),
      );
      const started = session
        .start(this.storage, this.shell, plugin)
        .catch((error) => {
          session.close();
          if (this.sessions.get(key)?.session === session)
            this.sessions.delete(key);
          throw error;
        });
      entry = { session, started };
      this.sessions.set(key, entry);
    }
    await entry.started;
    return true;
  }

  async call(
    target: string,
    scope: SdpppScope,
    action: string,
    payload: unknown,
    timeout: number,
  ) {
    const key = `${normalizeComfyUrl(target)}/${scope}`;
    const entry = this.sessions.get(key);
    if (!entry) throw new AppError("SDPPP_RUNTIME", "请先打开工作流环境。");
    await entry.started;
    try {
      return await entry.session.call(action, payload, timeout);
    } catch (error) {
      if (
        action !== "hello" &&
        error instanceof AppError &&
        error.code === "SDPPP_RUNTIME_TIMEOUT"
      ) {
        entry.session.close();
        if (this.sessions.get(key) === entry) this.sessions.delete(key);
      }
      throw error;
    }
  }

  async close() {
    const closing = Array.from(this.sessions.values(), ({ session }) => session.close());
    this.sessions.clear();
    await Promise.all(closing);
  }
}

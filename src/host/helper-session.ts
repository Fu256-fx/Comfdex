import { AppError } from "../core/errors";
import { cleanupHelper } from "./cli-bridge";

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const helper = "ComfdexCliBridge.exe";
const sessionFolder = "comfdex-session";
const unavailable = () => new AppError("CLI_START", "本机助手未启动或已退出，请重试。");

function toBytes(data: any): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(0);
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length || !a.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function readText(dir: any, name: string) {
  try {
    const text = await (await dir.getEntry(name)).read();
    return typeof text === "string" ? text.trim() : "";
  } catch {
    return "";
  }
}

// Only UXP needs a launch grant. Keep the helper executable at a stable path so
// Photoshop's "Remember my choice" persists across reloads and restarts.
// A marker contains only a job directory name. No user-supplied command line.
export function createSessionShell(storage: any, uxp: any) {
  let current: Promise<any> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function start(reason: string) {
    const fs = storage.localFileSystem;
    const plugin = await fs.getPluginFolder();
    const source = await plugin.getEntry("cli/" + helper);
    const temp = await fs.getTemporaryFolder();
    let dir: any;
    try {
      dir = await temp.getEntry(sessionFolder);
      if (!dir.isFolder) {
        await dir.delete();
        dir = await temp.createFolder(sessionFolder);
      }
    } catch {
      dir = await temp.createFolder(sessionFolder);
    }
    const binary = { format: storage.formats.binary };
    const sourceData = await source.read(binary);
    const sourceBytes = toBytes(sourceData);
    let existingExe: any;
    let matchesBinary = false;
    try {
      existingExe = await dir.getEntry(helper);
      matchesBinary = sameBytes(toBytes(await existingExe.read(binary)), sourceBytes);
    } catch {}

    const existingReady = await readText(dir, "ready");
    const existingStop = await readText(dir, "stop");
    const existingPlugin = await readText(dir, "session.txt");
    const readyAge = existingReady ? Date.now() - Number(existingReady) : Number.NaN;
    if (matchesBinary && !existingStop && existingPlugin === plugin.nativePath &&
        Number.isFinite(readyAge) && readyAge < 25000) {
      const lease = await dir.createFile("lease", { overwrite: true });
      await lease.write(String(Date.now()));
      return { dir, lease };
    }

    try {
      if (existingReady) {
        try { await (await dir.createFile("stop", { overwrite: true })).write("1"); } catch {}
        for (let n = 0; n < 45; n++) {
          if (!(await dir.getEntries()).some((entry: any) => entry.name === "ready")) break;
          await wait(70);
        }
      }
      for (const entry of await dir.getEntries()) {
        if (entry.name === "stop" || entry.name === "ready" || entry.name === "ready.tmp" ||
            entry.name.endsWith(".start")) {
          try { await entry.delete(); } catch {}
        }
      }
      let exe = existingExe;
      if (!matchesBinary) {
        let wrote = false;
        for (let attempt = 0; attempt < 15; attempt++) {
          try {
            exe = await dir.createFile(helper, { overwrite: true });
            await exe.write(sourceData, binary);
            wrote = true;
            break;
          } catch {
            await wait(150);
          }
        }
        if (!wrote) throw unavailable();
      }
      await (await dir.createFile("session.txt", { overwrite: true })).write(plugin.nativePath);
      const lease = await dir.createFile("lease", { overwrite: true });
      await lease.write(String(Date.now()));
      const error = await uxp.openPath(
        exe.nativePath,
        reason + "。勾选「记住我的选择」后不再重复弹窗；本次面板会话共用此助手。",
      );
      if (error) throw unavailable();
      for (let n = 0; n < 150; n++) {
        if (await readText(dir, "ready")) return { dir, lease };
        await wait(60);
      }
      throw unavailable();
    } catch (e) {
      try { await (await dir.createFile("stop", { overwrite: true })).write("1"); } catch {}
      await cleanupHelper(dir);
      throw e;
    }
  }

  async function close() {
    const previous = current;
    current = undefined;
    clearTimeout(timer);
    if (!previous) return;
    const session = await previous.catch(() => undefined);
    if (!session) return;
    try { await (await session.dir.createFile("stop", { overwrite: true })).write("1"); } catch {}
    await cleanupHelper(session.dir);
  }

  function heartbeat(owner: Promise<any>, failures = 0) {
    if (current !== owner) return;
    timer = setTimeout(async () => {
      try {
        const { lease, dir } = await owner;
        if (current !== owner) return;
        const beat = await readText(dir, "ready");
        const age = beat ? Date.now() - Number(beat) : Number.NaN;
        if (!Number.isFinite(age) || age > 60000) {
          if (failures + 1 >= 3) throw unavailable();
          heartbeat(owner, failures + 1);
          return;
        }
        await lease.write(String(Date.now()));
        heartbeat(owner, 0);
      } catch {
        if (current === owner) void close();
      }
    }, 15000);
    (timer as any)?.unref?.();
  }

  async function ensureSession(reason: string) {
    if (current) {
      const owner = current;
      try {
        const session = await owner;
        if (owner === current && await readText(session.dir, "ready")) {
          await session.lease.write(String(Date.now())).catch(() => {});
          return { owner, session };
        }
      } catch {}
      if (current === owner) {
        current = undefined;
        clearTimeout(timer);
      }
    }
    const owner = current = start(reason);
    void owner.then(() => heartbeat(owner), () => { if (current === owner) current = undefined; });
    const session = await owner;
    if (owner !== current) throw unavailable();
    return { owner, session };
  }

  async function launchJob(job: any, reason: string) {
    if (!/^comfdex-(cli|network|sdppp)-[a-f0-9-]{36}$/.test(job.name)) throw unavailable();
    const { owner, session: { dir } } = await ensureSession(reason);
    if ((await job.getEntries()).some((entry: any) => entry.name === "cancel"))
      throw new AppError("CHAT_STOPPED", "操作已取消。");
    const marker = await dir.createFile(job.name + ".start", { overwrite: true });
    await marker.write("1");
    for (let n = 0; n < 160; n++) {
      if (owner !== current) throw unavailable();
      const files = await job.getEntries();
      if (files.some((f: any) => f.name === "launch.failed")) throw unavailable();
      if (files.some((f: any) => f.name === "launched")) return "";
      await wait(50);
    }
    // Never replay a job whose launch result is unknown.
    if (owner === current) void close();
    throw unavailable();
  }

  return {
    close, launchJob,
    openExternal: (url: string) => uxp.openExternal(url),
    // Updates are explicitly initiated, separately authorized and outlive Photoshop.
    openPath: (path: string, reason: string) => uxp.openPath(path, reason),
  };
}

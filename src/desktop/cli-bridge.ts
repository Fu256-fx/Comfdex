import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLI_ENGINES, CLI_LABELS, CLI_POWERSHELL, CLI_TIMEOUT, cliInvocation, cliPng, requireCli } from "../core/cli-config";
import { AppError } from "../core/errors";
import type { ChatStopSignal } from "../core/prompt-chat";
import type { CliBridge } from "../host/platform";
import type { CliBridgeConfig, CliEngineId } from "../types";

const system = (file: string) => path.join(process.env.SystemRoot || "C:\\Windows", "System32", file);
const extensions = [".exe", ".cmd", ".bat", ".ps1"];
const stopped = () => new AppError("CHAT_STOPPED", "已停止回复。");
const isFile = async (file: string) => stat(file).then(s => s.isFile(), () => false);

// Some Windows accounts can stop their own processes but cannot use WMI (taskkill /T).
// Snapshot the child links once, while the wrapper is still alive.
const stopDescendants = `
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class CliChildren {
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
  struct Entry {
    public uint size, usage, id;
    public UIntPtr heap;
    public uint module, threads, parent, priority, flags;
    [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string name;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint id);
  [DllImport("kernel32.dll")] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static void Stop(int id) {
    using (var root = Process.GetProcessById(id)) {
      var started = root.StartTime;
      var links = new List<Entry>();
      var snapshot = CreateToolhelp32Snapshot(2,0);
      try {
        var entry = new Entry { size = (uint)Marshal.SizeOf(typeof(Entry)) };
        if (Process32FirstW(snapshot, ref entry))
          do { links.Add(entry); } while (Process32NextW(snapshot, ref entry));
      } finally { CloseHandle(snapshot); }
      var tree = new List<int>{id};
      for (int i=0; i<tree.Count; i++)
        foreach(var link in links)
          if (link.parent==tree[i] && !tree.Contains((int)link.id)) tree.Add((int)link.id);
      for (int i=tree.Count-1; i>=0; i--) {
        try {
          using (var child = Process.GetProcessById(tree[i]))
            if (child.StartTime >= started) child.Kill();
        } catch (ArgumentException) { } catch (InvalidOperationException) { }
      }
    }
  }
}
'@
`;

function stopTree(child: ReturnType<typeof spawn>) {
  if (!child.pid || child.exitCode !== null) return;
  const pid = child.pid;
  const options = {windowsHide:true, stdio:"ignore" as const, timeout:5000};
  const killer = spawn(system("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], options);
  killer.once("error", () => {}); // close fires after error, too.
  killer.once("close", code => {
    if (code === 0 || child.exitCode !== null) return;
    const fallback = spawn(system("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoProfile","-NonInteractive","-Command",stopDescendants + "[CliChildren]::Stop(" + pid + ")"],options);
    fallback.once("error", () => {});
    fallback.once("close", () => { if (child.exitCode === null) child.kill(); });
  });
}

function execute(file: string, args: string[], cwd: string, prompt: string, timeout: number, signal?: ChatStopSignal) {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) return reject(stopped());
    const batch = /\.(cmd|bat)$/i.test(file);
    if (batch) {
      const tokens = [file, ...args];
      if (tokens.some(t => /["%\r\n]/.test(t))) throw new AppError("CLI_PATH", "请检查 CLI 路径。");
      args = ["/d", "/s", "/v:off", "/c", '"' + tokens.map(t => '"' + t + '"').join(" ") + '"'];
      file = system("cmd.exe");
    }
    const child = spawn(file, args, {
      cwd, windowsHide: true, windowsVerbatimArguments: batch,
      env: { ...process.env, PYTHONUTF8: "1" },
    });
    let out = "", err = "", failure: AppError | undefined;
    const kill = (reason: AppError) => {
      if (failure) return;
      failure = reason;
      stopTree(child);
    };
    const abort = () => kill(stopped());
    const timer = setTimeout(() => kill(new AppError("CLI_TIMEOUT", "CLI 响应超时。")), timeout);
    signal?.addEventListener("abort", abort);
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { err = (err + chunk).slice(-2048); });
    child.once("error", () => { failure ??= new AppError("CLI_START", "无法启动 CLI，请检查路径和工作目录。"); });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new AppError("CLI_EXIT", err.trim().slice(-240) || "CLI 运行失败。"));
      else resolve(out);
    });
    child.stdin.on("error", () => { /* An early exit is reported by close. */ });
    child.stdin.end(prompt, "utf8");
  });
}

async function locate(config: CliBridgeConfig, engine: CliEngineId, signal?: ChatStopSignal) {
  requireCli(config);
  const custom = config.commands?.[engine];
  if (custom) return await isFile(custom) ? custom : "";
  const output = await execute(system("where.exe"), ["$PATH:" + engine + ".*"], tmpdir(), "", 8000, signal)
    .catch(error => { if (error.code !== "CLI_EXIT") throw error; return ""; });
  // where.exe uses the Windows code page on some systems. Recover Unicode paths from PATH.
  const paths = output.split(/\r?\n/).filter(p => p && !p.includes("\uFFFD"));
  const dirs = (process.env.PATH ?? "").split(";").map(p => p.replace(/^"|"$/g, "")).filter(p => /^[a-z]:[\\/]/i.test(p));
  for (const ext of extensions) {
    const name = engine + ext;
    const candidates = new Set([...paths.filter(p => path.basename(p).toLowerCase() === name),
      ...dirs.map(dir => path.join(dir, name))]);
    for (const candidate of candidates) {
      if (signal?.aborted) throw stopped();
      if (await isFile(candidate)) return candidate;
    }
  }
  return "";
}

export const desktopCliBridge: CliBridge = {
  async detect(config, signal) {
    requireCli(config);
    return Promise.all(CLI_ENGINES.map(async engine => ({ engine, path: await locate(config, engine, signal) })));
  },
  async run(request, signal) {
    const {config, engine} = request;
    requireCli(config);
    const file = await locate(config, engine, signal);
    if (!file) throw new AppError("CLI_MISSING", "未找到 " + CLI_LABELS[engine] + "。");
    const dir = await mkdtemp(path.join(tmpdir(), "comfdex-cli-"));
    try {
      const images: string[] = [];
      for (const url of request.images) {
        if (signal?.aborted) throw stopped();
        const image = path.join(dir, images.length + ".png");
        await writeFile(image, cliPng(url));
        images.push(image);
      }
      const output = path.join(dir, "answer.txt");
      const {args, prompt} = cliInvocation(request, images, output);
      let program = file;
      if (/\.ps1$/i.test(file)) {
        const bootstrap = path.join(dir, "utf8.ps1");
        await writeFile(bootstrap, CLI_POWERSHELL);
        args.unshift("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bootstrap, file);
        program = system("WindowsPowerShell\\v1.0\\powershell.exe");
      }
      const stdout = await execute(program, args, config.workingDirectory || dir, prompt, CLI_TIMEOUT, signal);
      if (engine === "codex") {
        const answer = await readFile(output, "utf8").catch(() => "");
        if (answer.trim()) return answer.trim();
      }
      return stdout.trim();
    } finally {
      await rm(dir, {recursive:true, force:true, maxRetries:5});
    }
  },
};

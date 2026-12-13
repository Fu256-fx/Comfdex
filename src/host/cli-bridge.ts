import type { CliBridge } from "./platform";
import type { CliBridgeConfig } from "../types";
import type { ChatStopSignal } from "../core/prompt-chat";
import { CLI_POWERSHELL, CLI_TIMEOUT, cliInvocation, cliPng, requireCli, type CliRequest } from "../core/cli-config";
import { AppError } from "../core/errors";
import { createUuid } from "../core/id";

const helper = "ComfdexCliBridge.exe";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const stopped = () => new AppError("CHAT_STOPPED", "已停止回复。");

async function cleanup(dir: any) {
  // Windows holds the executable briefly after response.json becomes visible.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      for (const entry of await dir.getEntries()) {
        if (entry.isFolder) await cleanup(entry);
        else await entry.delete();
      }
      await dir.delete();
      return;
    } catch {
      await delay(100);
    }
  }
}

export function createUxpCliBridge(storage: any, shell: any): CliBridge {
  async function invoke(config: CliBridgeConfig, request?: CliRequest, signal?: ChatStopSignal) {
    requireCli(config);
    if (signal?.aborted) throw stopped();
    const fs = storage.localFileSystem;
    const source = await (await fs.getPluginFolder()).getEntry("cli/" + helper);
    const dir = await (await fs.getTemporaryFolder()).createFolder("comfdex-cli-" + createUuid());
    const binary = {format: storage.formats.binary};
    let cancellation: Promise<void> | undefined;
    const cancel = () => {
      cancellation ??= dir.createFile("cancel", {overwrite:true}).then((file:any) => file.write("1")).catch(() => {});
    };
    try {
      const executable = await dir.createFile(helper);
      await executable.write(await source.read(binary), binary);
      const images: string[] = [];
      for (const url of request?.images ?? []) {
        if (signal?.aborted) throw stopped();
        const file = await dir.createFile(images.length + ".png");
        await file.write(cliPng(url).buffer, binary);
        images.push(file.nativePath);
      }
      const timeout = request ? CLI_TIMEOUT : 20000;
      if (request && (!config.commands?.[request.engine] || /\.ps1$/i.test(config.commands[request.engine]!)))
        await (await dir.createFile("utf8.ps1")).write(CLI_POWERSHELL);
      const data = {
        config, timeout,
        ...(request && {
          engine:request.engine,
          ...cliInvocation(request, images, dir.nativePath + "\\answer.txt"),
        }),
      };
      await (await dir.createFile("request.json")).write(JSON.stringify(data));
      if (signal?.aborted) throw stopped();
      signal?.addEventListener("abort", cancel);
      const failure = await shell.openPath(executable.nativePath, request ? "调用本地 CLI" : "检测本机 CLI");
      if (failure) throw new AppError("CLI_START", "未能启动 CLI 助手。");
      const deadline = Date.now() + timeout + 5000;
      let cancelDeadline = 0;
      while (true) {
        const file = (await dir.getEntries()).find((entry:any) => entry.name === "response.json");
        if (file) {
          if (signal?.aborted) throw stopped();
          const result = JSON.parse(await file.read());
          if (result.error) throw new AppError(result.code || "CLI_EXIT", result.error);
          return result;
        }
        if (signal?.aborted || Date.now() >= deadline) {
          cancel();
          cancelDeadline ||= Date.now() + 5000;
          if (Date.now() >= cancelDeadline) {
            if (signal?.aborted) throw stopped();
            throw new AppError("CLI_TIMEOUT", "CLI 响应超时。");
          }
        }
        await delay(100);
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
      await cancellation;
      await cleanup(dir);
    }
  }
  return {
    async detect(config, signal) { return (await invoke(config, undefined, signal)).engines; },
    async run(request, signal) { return (await invoke(request.config, request, signal)).text; },
  };
}

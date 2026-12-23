import type { CliBridge } from "./platform";
import type { CliBridgeConfig, CliEngineId } from "../types";
import type { ChatStopSignal } from "../core/prompt-chat";
import { cliAnswer, agySettings, CLI_POWERSHELL, CLI_TIMEOUT, CLI_WORK_TIMEOUT, cliInvocation, cliPng, requireCli, type CliRequest } from "../core/cli-config";
import { requireCliProxy } from "../core/network";
import { AppError } from "../core/errors";
import { createUuid } from "../core/id";

const helper = "ComfdexCliBridge.exe";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const stopped = () => new AppError("CHAT_STOPPED", "已停止回复。");

export async function cleanupHelper(dir: any) {
  // Windows holds the executable briefly after response.json becomes visible.
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      for (const entry of await dir.getEntries()) {
        if (entry.isFolder) await cleanupHelper(entry);
        else await entry.delete();
      }
      await dir.delete();
      return;
    } catch {
      await delay(100);
    }
  }
}

// The CLI starts a stdio MCP server, which exchanges one request at a time
// with its owning host. Neither user prompts nor CLI stdout are RPC messages.
async function handleMcp(dir:any,entry:any,request:CliRequest,signal?:ChatStopSignal) {
  const id = entry.name.slice(0,-5);
  const data = JSON.parse(await entry.read());
  await entry.delete(); // consume before performing a potentially non-idempotent action
  if (signal?.aborted) throw stopped();
  const work = request.work!;
  if (!work.tools.some(tool => tool.name === data?.name) || !data.arguments ||
      typeof data.arguments !== "object" || Array.isArray(data.arguments))
    throw new AppError("CLI_MCP","拒绝未注册的工具或无效参数。");
  const result = await work.call({id,name:data.name,arguments:data.arguments});
  if (signal?.aborted) throw stopped();
  const content:object[] = [{type:"text",text:result.text}];
  for (const url of result.images ?? []) {
    const prefix = "data:image/png;base64,";
    if (url.startsWith(prefix)) content.push({type:"image",mimeType:"image/png",data:url.slice(prefix.length)});
  }
  await (await dir.createFile(id+".result",{overwrite:true})).write(JSON.stringify({content,isError:result.isError}));
  await (await dir.createFile(id+".ready",{overwrite:true})).write("1");
}

export function createUxpCliBridge(storage: any, shell: any): CliBridge {
  async function invoke(config: CliBridgeConfig, request?: CliRequest, signal?: ChatStopSignal, setup?:
    {action:"install" | "models"; engine:CliEngineId; proxy?:string} |
    {action:"comfyScan" | "comfyStart"; packageRoot?:string}) {
    if (!setup || setup.action === "models") requireCli(config);
    if (request) requireCliProxy(request.proxy);
    if (setup && "engine" in setup) requireCliProxy(setup.proxy);
    if (signal?.aborted) throw stopped();
    const fs = storage.localFileSystem;
    const dir = await (await fs.getTemporaryFolder()).createFolder("comfdex-cli-" + createUuid());
    const binary = {format: storage.formats.binary};
    let cancellation: Promise<void> | undefined;
    const cancel = () => {
      cancellation ??= dir.createFile("cancel", {overwrite:true}).then((file:any) => file.write("1")).catch(() => {});
    };
    try {
      if (!shell.launchJob || request?.work) {
        const source = await (await fs.getPluginFolder()).getEntry("cli/" + helper);
        await (await dir.createFile(helper)).write(await source.read(binary), binary);
      }
      const workspace = request?.work ? await dir.createFolder("workspace") : dir;
      const imageDir = request?.engine === "claude" ? workspace : dir;
      const images: string[] = [];
      for (const url of request?.images ?? []) {
        if (signal?.aborted) throw stopped();
        const file = await imageDir.createFile(images.length + ".png");
        await file.write(cliPng(url).buffer, binary);
        images.push(file.nativePath);
      }
      const timeout = request?.work ? CLI_WORK_TIMEOUT :
        request || setup?.action === "install" ? CLI_TIMEOUT : setup?.action === "models" ? 45000 : 20000;
      if (setup?.action === "models" || request && (!config.commands?.[request.engine] || /\.ps1$/i.test(config.commands[request.engine]!)))
        await (await dir.createFile("utf8.ps1")).write(CLI_POWERSHELL);
      if (request?.engine === "agy") {
        if (request.work) {
          const gemini = await dir.createFolder(".gemini");
          const profile = await gemini.createFolder("antigravity-cli");
          await (await profile.createFile("settings.json")).write(agySettings(true));
        } else await (await dir.createFile("comfdex-settings.json")).write(agySettings(false));
      }
      if (request?.work) {
        const tools = request.work.tools.map(({name,description,parameters}) => ({name,description,inputSchema:parameters}));
        await (await dir.createFile("tools.json")).write(JSON.stringify(tools));
        if (request.engine === "claude") {
          const command = (await dir.getEntry(helper)).nativePath;
          await (await dir.createFile("mcp.json")).write(JSON.stringify({mcpServers:{comfdex:{type:"stdio",command,args:["--mcp"]}}}));
        }
      }
      const data = {
        config, timeout, ...setup,
        ...(request && {
          engine:request.engine,
          ...(request.work && {action:"work",model:config.model,imageCount:images.length}),
          ...(request.proxy ? { proxy: request.proxy } : {}),
          ...cliInvocation(request, images, dir.nativePath + "\\answer.txt"),
        }),
      };
      await (await dir.createFile("request.json")).write(JSON.stringify(data));
      if (signal?.aborted) throw stopped();
      signal?.addEventListener("abort", cancel);
      const reason = setup?.action === "comfyScan" ? "查找本机秋叶整合包和端口"
        : setup?.action === "comfyStart" ? "启动已选的秋叶 ComfyUI"
        : setup?.action === "models" ? "读取 CLI 模型列表"
        : setup ? "从官方源下载并校验 CLI"
        : request ? "调用本地 CLI" : "检测本机 CLI";
      const failure = shell.launchJob ? await shell.launchJob(dir,reason)
        : await shell.openPath((await dir.getEntry(helper)).nativePath, reason);
      const local = setup?.action === "comfyStart" || setup?.action === "comfyScan";
      if (failure) throw new AppError("CLI_START", local ? "未能启动本机助手，请允许 Photoshop 打开配套程序。" : "未能启动 CLI 助手。");
      const deadline = Date.now() + timeout + 5000;
      let cancelDeadline = 0;
      while (true) {
        const entries = await dir.getEntries();
        const file = entries.find((entry:any) => entry.name === "response.json");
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
            throw new AppError("CLI_TIMEOUT", local ? "秋叶助手响应超时，请重新扫描。" : "CLI 响应超时。");
          }
        }
        if (request?.work && !signal?.aborted && !cancelDeadline) {
          const call = entries.find((entry:any) => /^mcp-[a-f0-9]{32}\.json$/.test(entry.name));
          if (call && entries.some((entry:any)=>entry.name==="work.active")) {
            try { await handleMcp(dir,call,request,signal); }
            catch (error) {
              cancel();
              await cancellation;
              try {
                for (let n=0;n<50;n++) {
                  if ((await dir.getEntries()).some((entry:any)=>entry.name==="response.json")) break;
                  await delay(100);
                }
              } catch {}
              throw error;
            }
            continue;
          }
        }
        await delay(80);
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
      await cancellation;
      await cleanupHelper(dir);
    }
  }
  return {
    localComfy(action, packageRoot) {
      return invoke({enabled: false, engine: "codex"}, undefined, undefined, {action, packageRoot});
    },
    async setup(config, action, engine, proxy, signal) {
      if (action !== "install") throw new AppError("PROXY_BROWSER","已禁止启动外部登录。");
      return invoke(config, undefined, signal, { action, engine, proxy });
    },
    async models(config, engine, proxy, signal) {
      return (await invoke(config, undefined, signal, {action:"models", engine, proxy})).models;
    },
    async detect(config, signal) { return (await invoke(config, undefined, signal)).engines; },
    async run(request, signal) {
      const result = await invoke(request.config, request, signal);
      return request.work && request.engine === "agy" ? result.text.trim() : cliAnswer(request.engine, result.text);
    },
  };
}

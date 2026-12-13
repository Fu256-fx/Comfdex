import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { defaultState, restoreState } from "../../src/core/config";
import { CLI_POWERSHELL, buildCliArgs, cliInvocation, normalizeCliConfig, type CliRequest } from "../../src/core/cli-config";
import { CliAdapter, parseCliToolResponse } from "../../src/services/cli-adapter";
import { AgentRunner } from "../../src/host/agent";
import { desktopCliBridge } from "../../src/desktop/cli-bridge";
import { memoryFolder } from "./memory-storage";

const config = normalizeCliConfig({enabled:true});
const png = "data:image/png;base64,iVBORw0KGgo=";
test("CLI defaults, normalization, independent local-only flag and legacy settings", () => {
  const state = defaultState();
  assert.deepEqual(state.config.cliBridge, {...config, enabled:false});
  assert.equal(state.config.localOnly, true);
  const legacy = {...config, enabled:false, offlineWhenDisabled:true};
  assert.deepEqual(restoreState({...state,config:{...state.config,localOnly:false,cliBridge:legacy}}).config.cliBridge, state.config.cliBridge);
  assert.deepEqual(restoreState({...state,config:{...state.config,cliBridge:{
    enabled:"false", engine:"other", effort:"extreme", model:" a ", commands:{agy:' "D:\\my cli.cmd" ',unknown:1}
  }}}).config.cliBridge, {...state.config.cliBridge, model:"a", commands:{agy:"D:\\my cli.cmd"}});
});

test("exact CLI flags, default omissions and prompt attachment paths", () => {
  const custom = normalizeCliConfig({...config, model:"gpt-6.3-astra", effort:"xhigh"});
  const images = ["D:\\1.png","D:\\中文 图.png"];
  assert.deepEqual(buildCliArgs("codex",custom,images,"out"),[
    "exec","--skip-git-repo-check","--sandbox","read-only","--ephemeral","-m",custom.model,
    "-c","model_reasoning_effort=xhigh","-i",images[0],"-i",images[1],"-o","out","-"
  ]);
  for (const engine of ["agy","claude"] as const) {
    const basic = ["-p","--output-format","text",...(engine === "agy" ? ["--disable-slash-commands"] : [])];
    assert.deepEqual(buildCliArgs(engine,config),basic);
    const call = cliInvocation({engine,config:custom,images:[png,png],prompt:"读取"},images,"out");
    assert.deepEqual(call.args,[...basic,"--model",custom.model,"--effort","xhigh"]);
    assert.ok(call.prompt.endsWith(images.join("\n")));
  }
  assert.throws(() => buildCliArgs("agy",{...config,model:'a" & echo x'}),{code:"CLI_MODEL"});
});

test("CLI parses JSON and fences, rejects malformed calls as plain text", () => {
  const data = {text:"检查",toolCalls:[{name:"ps_document",arguments:{action:"listDocuments"}}]};
  const body = JSON.stringify(data);
  for (const raw of [body, "```json\n" + body + "\n```"]) {
    assert.deepEqual(parseCliToolResponse(raw,5),{text:"检查",toolCalls:[{...data.toolCalls[0],id:"cli-5-0"}]});
  }
  for (const raw of [" 完成 ", "{invalid", '{"toolCalls":[{"name":"ps_document","arguments":[]}]}']) {
    assert.deepEqual(parseCliToolResponse(raw),{text:raw.trim(),toolCalls:[]});
  }
  assert.deepEqual(parseCliToolResponse('{"text":"完成","toolCalls":[]}'),{text:"完成",toolCalls:[]});
});

test("CLI Chat and AgentRunner share vision, tool results and plain summary", async () => {
  const requests: CliRequest[] = [];
  const adapter = new CliAdapter(config, async request => {
    requests.push(request);
    return requests.length === 2 ? '{"text":"查看","toolCalls":[{"name":"ps_capture_preview","arguments":{}}]}' : "完成";
  });
  const input = {modelId:"agy", uploadConsent:true, messages:[{role:"user" as const,text:"看图", images:[png]}]};
  const events:string[] = [];
  assert.equal((await adapter.executeChat({...input,kind:"chat"}, e => events.push(e.phase))).text,"完成");
  assert.deepEqual(events,["thinking","answer"]);
  const runner = new AgentRunner({
    async photoshop(action) {
      assert.equal(action,"capture_preview");
      return {documentId:1,width:42,height:80,dataUrl:png};
    },
    async comfdex() { assert.fail(); },
  });
  const result = await runner.run(adapter,{...input,vision:true});
  assert.equal(result.text,"完成");
  assert.equal(result.toolLogs[0].ok,true);
  assert.match(requests[1].prompt,/ps_capture_preview.*layerId/);
  assert.match(requests[2].prompt,/42/);
  assert.ok(!requests[2].prompt.includes("base64"));
  assert.deepEqual(requests[2].images,[png,png]);
  await adapter.executeToolStep({...input, tools:[]});
  assert.doesNotMatch(requests[3].prompt,/toolCalls/);
  assert.deepEqual(requests[3].images,[png]);
});

test("built UXP host ignores legacy CLI settings and keeps local-only restrictions independent", async () => {
  const data = memoryFolder("data"), temp = memoryFolder("temp"), plugin = memoryFolder("plugin");
  await (await (await plugin.createFolder("cli")).createFile("ComfdexCliBridge.exe")).write(new Uint8Array([77,90]));
  let network = 0, launches = 0, tempAccess = 0;
  const host:any = {
    URL, Uint8Array, setTimeout, clearTimeout,
    fetch:async () => { network++; return new Response("online"); },
    require:(name:string) => name !== "uxp" ? {} : {
      storage:{formats:{binary:"binary"},localFileSystem:{
        getDataFolder:async () => data, getPluginFolder:async () => plugin,
        getTemporaryFolder:async () => { tempAccess++; return temp; },
      }},
      shell:{
        openExternal:async () => {network++;},
        openPath:async () => {
          launches++;
          const dir = await temp.getEntry((await temp.getEntries())[0].name);
          const req = JSON.parse(await (await dir.getEntry("request.json")).read());
          assert.equal(req.config.enabled,true);
          assert.equal(req.engine,"claude");
          assert.doesNotMatch(req.prompt,/web_search\{/);
          await (await dir.createFile("response.json")).write(JSON.stringify({text:"本地回复"}));
          return "";
        },
      },
    },
  };
  runInNewContext(await readFile("../Comfdex/host.js","utf8"), host);
  const dispatch = (op:string,payload?:unknown) => host.dispatch(op,payload,()=>{});
  const payload = {id:"cli",modelId:"claude",messages:[{role:"user",text:"测试"}],webEnabled:true};
  await dispatch("state.patch",{config:{localOnly:false,cliBridge:{...config,enabled:false,offlineWhenDisabled:true}}});
  for (const op of ["cli.detect","api.chat","agent.run"])
    await assert.rejects(dispatch(op,payload),{code:"CLI_DISABLED"});
  await assert.rejects(dispatch("api.chat",{...payload,id:"missing"}),{code:"API_CONFIG"});
  assert.deepEqual([network,launches,tempAccess],[0,0,0]);
  assert.equal((await host.agent.host.web("web_fetch",{url:"https://example.com/"})).content,"online");
  assert.equal(network,1);
  await dispatch("state.patch",{config:{localOnly:true,cliBridge:config}});
  await assert.rejects(dispatch("api.chat",{...payload,id:"missing"}),{code:"LOCAL_ONLY"});
  await assert.rejects(host.agent.host.web("web_search",{}),{code:"LOCAL_ONLY"});
  for (const op of ["api.chat","agent.run"]) assert.equal((await dispatch(op,payload)).text,"本地回复");
  assert.equal(launches,2);
  assert.equal(network,1);
  assert.equal((await temp.getEntries()).length,0);
});

async function nativeRequest(root:string, data:object) {
  const exe = path.join(root,"ComfdexCliBridge.exe");
  await copyFile("../Comfdex/cli/ComfdexCliBridge.exe",exe);
  const response = path.join(root,"response.json");
  await rm(response,{force:true});
  await writeFile(path.join(root,"request.json"),JSON.stringify({timeout:10000,...data}));
  const child = spawn(exe,[],{windowsHide:true,stdio:"ignore"});
  await new Promise<void>((resolve,reject) => {
    child.on("error",reject);
    child.on("exit",code => code === 0 ? resolve() : reject(Error("exit " + code)));
  });
  return JSON.parse(await readFile(response,"utf8"));
}

test("Windows Desktop and compiled UXP bridge read UTF-8 stdin, quote CMD paths and prefer the Codex file", {skip:process.platform !== "win32"}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex 测试-"));
  try {
    const cmd = path.join(root,"mock cli.cmd");
    await writeFile(cmd,'@echo off\r\n"'+process.execPath+'" "%~dp0mock.cjs" %*\r\n');
    await writeFile(path.join(root,"mock.cjs"),String.raw`
      const fs = require("node:fs"), args = process.argv.slice(2);
      const prompt = fs.readFileSync(0,"utf8");
      if (args.includes("-o")) {
        if (!fs.readFileSync(args[args.indexOf("-i")+1]).length) process.exit(2);
        fs.writeFileSync(args[args.indexOf("-o")+1], prompt);
      }
      console.log("stdout");
    `);
    const request: CliRequest = {engine:"codex",config:{...config,commands:{codex:cmd}},prompt:"你好，图片",images:[png]};
    assert.equal(await desktopCliBridge.run(request),request.prompt);
    const file = path.join(root,"0.png");
    await writeFile(file,"image");
    assert.deepEqual(await nativeRequest(root,{
      config:request.config,engine:"codex",...cliInvocation(request,[file],path.join(root,"answer.txt")),
    }),{text:request.prompt});
    const ps = path.join(root,"mock.ps1");
    await writeFile(ps,'[Console]::Out.Write([Console]::In.ReadToEnd() + " " + ($args -join " "))');
    await writeFile(path.join(root,"utf8.ps1"), CLI_POWERSHELL);
    const claude: CliRequest = {engine:"claude", config:{...config, commands:{claude:ps}}, prompt:"中文❤", images:[]};
    const expected = "中文❤ -p --output-format text";
    assert.equal(await desktopCliBridge.run(claude), expected);
    assert.deepEqual(await nativeRequest(root,{
      config:claude.config,engine:"claude",...cliInvocation(claude,[],""),
    }),{text:expected});
  } finally {
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows abort stops the wrapper and its child via desktop signal or UXP cancel file", {skip:process.platform !== "win32"}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-cancel-"));
  try {
    const batch = path.join(root,"mock.bat");
    await writeFile(batch,'@echo off\r\n"'+process.execPath+'" "%~dp0wait.cjs"\r\n');
    await writeFile(path.join(root,"wait.cjs"),
      'require("fs").writeFileSync("child.pid",String(process.pid));setTimeout(()=>{},15000);');
    const job:CliRequest = {engine:"agy",config:{...config,commands:{agy:batch},workingDirectory:root},prompt:"等待",images:[]};
    for (const uxp of [false,true]) {
      const signal = new AbortController();
      const pidFile = path.join(root,"child.pid");
      await rm(pidFile,{force:true});
      const result = uxp ?
        nativeRequest(root,{config:job.config,engine:"agy",...cliInvocation(job,[],"")}) :
        desktopCliBridge.run(job,signal.signal).catch(e=>e);
      let pid = 0;
      for (let i=0; i<100 && !pid; i++) {
        await new Promise(r=>setTimeout(r,40));
        pid = Number(await readFile(pidFile,"utf8").catch(()=>""));
      }
      if (uxp) await writeFile(path.join(root,"cancel"),"1");
      else signal.abort();
      assert.equal((await result).code,"CHAT_STOPPED");
      assert.ok(pid > 0);
      assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});
    }
  } finally {
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

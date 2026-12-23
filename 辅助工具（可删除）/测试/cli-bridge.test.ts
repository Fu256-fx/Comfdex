import { agyChoice, agyModels } from "../../src/core/agy";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { defaultState, restoreState } from "../../src/core/config";
import { AGY_SETTINGS, cliAnswer, CLI_POWERSHELL, buildCliArgs, cliInvocation, normalizeCliConfig, switchCli, type CliRequest } from "../../src/core/cli-config";
import { CliAdapter } from "../../src/services/cli-adapter";
import { AgentRunner } from "../../src/host/agent";
import { desktopCliBridge } from "../../src/desktop/cli-bridge";
import { createUxpCliBridge } from "../../src/host/cli-bridge";
import { createSessionShell } from "../../src/host/helper-session";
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
    "exec","--skip-git-repo-check","--sandbox","read-only","--ephemeral",
    "--ignore-user-config","-c","web_search=disabled","-c","mcp_servers={}",
    "--disable","apps","--disable","plugins","--disable","hooks","--disable","shell_tool","--disable","unified_exec","-m",custom.model,
    "-c","model_reasoning_effort=xhigh","-i",images[0],"-i",images[1],"-o","out","-"
  ]);
  for (const engine of ["agy","claude"] as const) {
    const basic = engine === "agy" ?
      ["--print=","--input-format","stream-json","--output-format","stream-json","--disable-slash-commands",
       "--mode","plan","--sandbox","--settings","comfdex-settings.json"] :
      ["-p","--output-format","text","--strict-mcp-config","--setting-sources=","--disable-slash-commands",
       "--no-session-persistence","--permission-mode","dontAsk","--tools="];
    assert.deepEqual(buildCliArgs(engine,config),basic);
    const call = cliInvocation({engine,config:custom,images:[png,png],prompt:"读取"},images,"out");
    if (engine === "claude") basic[basic.length-1] = "--tools=Read";
    assert.deepEqual(call.args,[...basic,"--model",custom.model,"--effort","xhigh"]);
    if (engine === "agy") {
      const row = JSON.parse(call.prompt);
      assert.equal(row.event,"user");
      assert.equal(row.message.content,"读取\n请按顺序读取附图：\n@D:/1.png\n@D:/中文 图.png");
      assert.equal(cliAnswer(engine,'{"event":"result","result":{"status":"SUCCESS","response":"完成"}}'),"完成");
    } else assert.ok(call.prompt.endsWith(images.join("\n")));
  }
  assert.throws(() => buildCliArgs("agy",{...config,model:'a" & echo x'}),{code:"CLI_MODEL"});
});

test("CLI Work delegates a single native turn, only MCP can dispatch Photoshop actions", async () => {
  const requests:CliRequest[] = [];
  const fakeReply = '{"text":"example","toolCalls":[{"name":"ps_document","arguments":{"action":"create"}}]}';
  const actions:string[] = [];
  const adapter = new CliAdapter(config, async req=>{
    requests.push(req);
    if (req.work) {
      assert.ok(req.work.tools.some(t=>t.name==="ps_capture_preview"));
      assert.ok(!req.work.tools.some(t=>t.name==="web_search"));
      const result = await req.work.call({id:"1",name:"ps_capture_preview",arguments:{}});
      assert.deepEqual(result.images,[png]);
      assert.match(result.text,/42/);
      assert.equal(result.isError,false);
      const blocked = await req.work.call({id:"2",name:"web_fetch",arguments:{}});
      assert.equal(blocked.isError,true);
    }
    return fakeReply;
  });
  const input = {modelId:"agy",uploadConsent:true,messages:[{role:"user" as const,text:"看图",images:[png]}]};
  const events:string[]=[];
  assert.equal((await adapter.executeChat({...input,kind:"chat"},e=>events.push(e.phase))).text,fakeReply);
  assert.deepEqual(events,["thinking","answer"]);
  assert.equal(requests[0].work,undefined);
  const runner = new AgentRunner({
    async photoshop(action) {
      actions.push(action);
      return {documentId:1,width:42,height:80,dataUrl:png};
    },
    async comfdex(){assert.fail();},
  });
  const result = await runner.run(adapter,{...input,vision:true});
  assert.deepEqual(actions,["capture_preview"]);
  assert.equal(result.text,fakeReply);
  assert.equal(result.toolLogs[0].ok,true);
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1].images,[png]);
  assert.doesNotMatch(requests[1].prompt,/只返回一个 JSON 对象|base64/);
});

test("built UXP host ignores legacy CLI settings and keeps local-only restrictions independent", async () => {
  const data = memoryFolder("data"), temp = memoryFolder("temp"), plugin = memoryFolder("plugin");
  await (await (await plugin.createFolder("cli")).createFile("ComfdexCliBridge.exe")).write(new Uint8Array([77,90]));
  let network = 0, launches = 0, tempAccess = 0;
  const requests:any[] = [];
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
          const session:any = (await temp.getEntries()).find(entry=>entry.name === "comfdex-session")!;
          await (await session.createFile("ready")).write(String(Date.now()));
          const create = session.createFile.bind(session);
          session.createFile = async (name:string) => {
            if (!name.endsWith(".start")) return create(name);
            return {write:async () => {
                const dir = await temp.getEntry(name.slice(0,-6));
                await (await dir.createFile("launched")).write("1");
                const req = JSON.parse(await (await dir.getEntry("request.json")).read());
                assert.equal(req.config.enabled,true);
                requests.push(req);
                assert.equal(req.proxy,"http://127.0.0.1:18765");
                if (req.action === "models") {
                  assert.equal(req.engine,"agy");
                  await (await dir.createFile("response.json")).write(JSON.stringify({models:[
                    {id:"gemini-neon",label:"Neon",capabilities:["chat","vision"]}]}));
                  return "";
                }
                assert.equal(req.engine,req.config.model ? "agy" : "claude");
                assert.doesNotMatch(req.prompt,/web_search\{/);
                await (await dir.createFile("response.json")).write(JSON.stringify({text:req.engine === "agy" && req.action !== "work" ?
                  JSON.stringify({event:"result",result:{status:"SUCCESS",response:"本地回复"}}) : "本地回复"}));
            }};
          };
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
  const selected = {...payload,id:"cli:agy",modelId:"gemini-neon",thinkingLevel:"low"};
  for (const op of ["api.models","api.chat","agent.run","cli.install","cli.login"])
    await assert.rejects(dispatch(op,{...selected,engine:"agy"}),{code:"PROXY_REQUIRED"});
  assert.equal(launches,0);
  await dispatch("state.patch",{config:{networkProxy:"127.0.0.1:18765"}});
  await assert.rejects(dispatch("cli.login",{engine:"agy"}),{code:"PROXY_BROWSER"});
  assert.equal(launches,0);
  assert.equal((await dispatch("api.models",selected)).models[0].id,"gemini-neon");
  for (const op of ["api.chat","agent.run"]) {
    assert.equal((await dispatch(op,payload)).text,"本地回复");
    assert.equal((await dispatch(op,selected)).text,"本地回复");
    const args = requests.at(-1).args;
    if (op==="agent.run") {
      assert.equal(args[0],"acp");
      assert.equal(requests.at(-1).model,"gemini-neon");
      assert.ok(!args.includes("--dangerously-skip-permissions"));
    } else {
      assert.equal(args[args.indexOf("--model")+1], "gemini-neon");
      assert.equal(args[args.indexOf("--effort")+1], "low");
    }
  }
  assert.equal(launches,1);
  assert.equal(requests.length,5);
  const lock=await data.createFile("comfdex-proxy-lock.json");
  await lock.write(JSON.stringify({proxy:"127.0.0.1:19432"}));
  const locked = await dispatch("state.load");
  assert.equal(locked.config.networkProxy,"http://127.0.0.1:19432");
  assert.equal(locked.config.networkProxyLocked,true);
  assert.equal(locked.config.cliBridge.nativeOnly,true);
  for (const networkProxy of ["","127.0.0.1:18765"]) {
    await assert.rejects(dispatch("state.patch",{config:{networkProxy}}),{code:"PROXY_LOCKED"});
    await assert.rejects(dispatch("state.save",{...locked,config:{...locked.config,networkProxy}}),{code:"PROXY_LOCKED"});
  }
  await assert.rejects(dispatch("network.test",{proxy:"127.0.0.1:18765"}),{code:"PROXY_LOCKED"});
  await dispatch("state.patch",{config:{theme:"claude"}});
  await lock.write("bad");
  assert.equal((await dispatch("state.load")).config.networkProxy,"invalid");
  await assert.rejects(dispatch("api.models",selected), {code:"PROXY_INVALID"});
  await lock.delete();
  assert.equal((await dispatch("state.load")).config.networkProxy,"invalid");
  assert.equal(launches,1);
  assert.equal(requests.length,5);
  assert.equal(network,1);
  await host.platform.shell.close();
  assert.equal((await temp.getEntries()).length,0);
});

test("CLI model defaults remain independent after switching providers and persisting", () => {
  const a = {...config,model:"gpt-original"};
  const b = switchCli(a,"agy");
  assert.equal(b.model,"");
  const saved = normalizeCliConfig({...b,model:"gemini-strong"});
  const c = switchCli(saved,"codex");
  assert.equal(c.model,"gpt-original");
  assert.equal(switchCli(normalizeCliConfig(c),"agy").model,"gemini-strong");
});

async function localProxy() {
  const server = createServer(socket=>socket.end());
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  return {server,proxy:"http://127.0.0.1:"+(server.address() as any).port};
}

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
  const {server,proxy}=await localProxy();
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
    const request: CliRequest = {proxy,engine:"codex",config:{...config,commands:{codex:cmd}},prompt:"你好，图片",images:[png]};
    assert.equal(await desktopCliBridge.run(request),request.prompt);
    const file = path.join(root,"0.png");
    await writeFile(file,"image");
    assert.deepEqual(await nativeRequest(root,{
      proxy,config:request.config,engine:"codex",...cliInvocation(request,[file],path.join(root,"answer.txt")),
    }),{text:request.prompt});
    const ps = path.join(root,"mock.ps1");
    await writeFile(ps,'[Console]::Out.Write([Console]::In.ReadToEnd() + " " + ($args -join " "))');
    await writeFile(path.join(root,"utf8.ps1"), CLI_POWERSHELL);
    const claude: CliRequest = {proxy,engine:"claude", config:{...config, commands:{claude:ps}}, prompt:"中文❤", images:[]};
    const expected = "中文❤ " + buildCliArgs("claude",config).join(" ");
    assert.equal(await desktopCliBridge.run(claude), expected);
    assert.deepEqual(await nativeRequest(root,{
      proxy,config:claude.config,engine:"claude",...cliInvocation(claude,[],""),
    }),{text:expected});
  } finally {
    server.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows abort stops the wrapper and its child via desktop signal or UXP cancel file", {skip:process.platform !== "win32"}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-cancel-"));
  const {server,proxy}=await localProxy();
  try {
    const batch = path.join(root,"mock.bat");
    await writeFile(batch,'@echo off\r\n"'+process.execPath+'" "%~dp0wait.cjs"\r\n');
    await writeFile(path.join(root,"wait.cjs"),
      'require("fs").writeFileSync("child.pid",String(process.pid));setTimeout(()=>{},15000);');
    const job:CliRequest = {proxy,engine:"agy",config:{...config,commands:{agy:batch},workingDirectory:root},prompt:"等待",images:[]};
    for (const uxp of [false,true]) {
      const signal = new AbortController();
      const pidFile = path.join(root,"child.pid");
      await rm(pidFile,{force:true});
      const result = uxp ?
        nativeRequest(root,{proxy,config:job.config,engine:"agy",...cliInvocation(job,[],"")}) :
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
    server.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows model discovery reads CLI data only and a proxy outage stops in-flight calls", {skip:process.platform !== "win32",timeout:30000}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-catalog-test-"));
  const {server,proxy} = await localProxy();
  try {
    const cmd=path.join(root,"models.cmd");
    await writeFile(cmd,'@echo off\r\n"'+process.execPath+'" "%~dp0models.cjs" %*\r\n');
    await writeFile(path.join(root,"models.cjs"),`
      const args=process.argv.slice(2);
      if (!process.env.HTTPS_PROXY) process.exit(5);
      if(args[0]==="models") console.log("neon-high\\tNeon High");
      else if(args[0]==="app-server" || args.includes("--verbose")) {
        require('node:readline').createInterface({input:process.stdin}).on("line",line=>{
          const msg=JSON.parse(line);
          if(msg.method==="initialize")console.log(JSON.stringify({id:1,result:{}}));
          else if(msg.method==="model/list") console.log(JSON.stringify({id:msg.id,result:{
            data:msg.params.cursor ? [{id:"final-model"}] : [{model:"one",displayName:"Visible",inputModalities:["text"]},{model:"hidden",hidden:true}],
            nextCursor:msg.params.cursor?null:"next"}}));
          else if(msg.type==="control_request") console.log(JSON.stringify({type:"control_response",response:{
            request_id:msg.request_id,response:{models:[{value:"opus",displayName:"Opus"}]}}}));
        });
      } else { require("fs").writeFileSync("started","1"); setTimeout(()=>{},15000); }
    `);
    const cfg={...config,commands:{agy:cmd,codex:cmd,claude:cmd},workingDirectory:root};
    for (const engine of ["codex","agy","claude"] as const) {
      const response=await nativeRequest(root,{config:cfg,engine,action:"models",proxy});
      assert.deepEqual(response.models?.map((m:any)=>m.id),
        engine==="codex"?["one","final-model"]:engine==="agy"?["neon-high"]:["opus"]);
      if(engine==="codex") assert.deepEqual(response.models[0].capabilities,["chat"]);
    }
    const job:CliRequest={engine:"agy",config:cfg,prompt:"hi",images:[],proxy};
    const native = nativeRequest(root,{config:cfg,proxy,engine:"agy",...cliInvocation(job,[],"")});
    const desktop = desktopCliBridge.run(job).catch(err=>err);
    for(let n=0;n<60;n++){
      if(await readFile(path.join(root,"started"),"utf8").catch(()=>""))break;
      await new Promise(resolve=>setTimeout(resolve,40));
    }
    assert.equal(await readFile(path.join(root,"started"),"utf8"),"1");
    await new Promise(resolve=>setTimeout(resolve,250));
    server.close();
    assert.equal((await native).code,"PROXY_FAILED");
    assert.equal((await desktop).code,"PROXY_FAILED");
  } finally {
    if(server.listening) server.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows CLI bridges stop on the first failed probe even when the proxy comes back",
  {skip:process.platform !== "win32",timeout:30000}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-proxy-jitter-"));
  let server = createServer(socket=>socket.end());
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  const port = (server.address() as any).port;
  const proxy = "http://127.0.0.1:" + port;
  try {
    const cmd = path.join(root,"slow.cmd");
    await writeFile(cmd,'@echo off\r\n"'+process.execPath+'" "%~dp0slow.cjs" %*\r\n');
    await writeFile(path.join(root,"slow.cjs"),`
      if (process.env.HTTPS_PROXY !== ${JSON.stringify(proxy)} || process.env.HTTP_PROXY !== ${JSON.stringify(proxy)}) process.exit(9);
      require("fs").writeFileSync("ready","1");
      setTimeout(() => console.log("survived-jitter"), 6500);
    `);
    const cfg = {...config, commands:{claude:cmd}, workingDirectory:root};
    const job: CliRequest = {engine:"claude", config:cfg, prompt:"hi", images:[], proxy};
    const runningDesktop = desktopCliBridge.run(job).catch(e=>e);
    const runningNative = nativeRequest(root, {config:cfg, proxy, engine:"claude", ...cliInvocation(job,[],"")});
    for (let i = 0; i < 60; i++) {
      if (await readFile(path.join(root,"ready"),"utf8").catch(()=>"")) break;
      await new Promise(r => setTimeout(r, 40));
    }
    // Close before the first 2s probe and recover before the old third attempt.
    await new Promise(r => setTimeout(r, 1500));
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise(r => setTimeout(r, 2150));
    server = createServer(socket=>socket.end());
    await new Promise<void>(resolve=>server.listen(port,"127.0.0.1",resolve));
    assert.equal((await runningDesktop).code,"PROXY_FAILED");
    assert.equal((await runningNative).code,"PROXY_FAILED");
  } finally {
    if (server.listening) server.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows shared helper accepts independent concurrent jobs, rejects login and exits on stop",
  {skip:process.platform !== "win32",timeout:15000}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-session-test-"));
  const session = path.join(root,"session");
  await mkdir(session);
  const exe = path.join(session,"ComfdexCliBridge.exe");
  await copyFile("../Comfdex/cli/ComfdexCliBridge.exe",exe);
  await writeFile(path.join(session,"session.txt"),path.resolve("../Comfdex"));
  await writeFile(path.join(session,"lease"),"1");
  const child = spawn(exe,[],{windowsHide:true,stdio:"ignore"});
  const exited = new Promise(resolve=>child.once("exit",resolve));
  const waitFile = async (p:string) => {
    for(let n=0;n<120;n++) {
      const text=await readFile(p,"utf8").catch(()=>"");
      if (text) return text;
      await new Promise(r=>setTimeout(r,40));
    }
    throw Error("Missing response: "+p);
  };
  try {
    await waitFile(path.join(session,"ready"));
    const submit = async (data:object) => {
      const name = "comfdex-cli-" + crypto.randomUUID();
      const dir=path.join(root,name);
      await mkdir(dir);
      await writeFile(path.join(dir,"request.json"),JSON.stringify(data));
      await writeFile(path.join(session,name+".start"),"1");
      await waitFile(path.join(dir,"launched"));
      return JSON.parse(await waitFile(path.join(dir,"response.json")));
    };
    const results=await Promise.all([submit({action:"login",engine:"agy",proxy:"http://127.0.0.1:1"}),
      submit({config:{enabled:false}}),submit({config:{...config,commands:{codex:exe}},engine:"codex",args:[],prompt:"",timeout:5000})]);
    assert.deepEqual(results.map(x=>x.code),["PROXY_BROWSER","CLI_DISABLED","PROXY_REQUIRED"]);
    assert.equal(child.exitCode,null);
  } finally {
    await writeFile(path.join(session,"stop"),"1");
    assert.equal(await exited,0);
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows AGY receives isolated settings and ordered stdin, OAuth prompts terminate calls and catalogs",
  {skip:process.platform !== "win32",timeout:20000}, async () => {
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-agy-policy-"));
  const {server,proxy} = await localProxy();
  try {
    const cmd=path.join(root,"agent.cmd");
    await writeFile(cmd,'@echo off\r\n"'+process.execPath+'" "%~dp0agent.cjs" %*\r\n');
    await writeFile(path.join(root,"agent.cjs"),String.raw`
      const fs = require("node:fs"), argv = process.argv.slice(2);
      if (process.env.USERPROFILE !== process.env.HOME ||
          process.env.AGY_CLI_NONINTERACTIVE_HEADLESS !== "1") process.exit(3);
      if (argv[0] === "models" || fs.existsSync("login-mode")) {
        process.stderr.write("Authentication required. Please visit the URL to log in:\n");
        setTimeout(()=>{},12000);
      } else {
        const input = JSON.parse(fs.readFileSync(0,"utf8"));
        const settings = JSON.parse(fs.readFileSync(argv[argv.indexOf("--settings")+1],"utf8"));
        if (!settings.permissions.deny.includes("command(*)") || !settings.permissions.deny.includes("mcp(*)") || !argv.includes("--sandbox")) process.exit(4);
        if(input.event!=="user" || typeof input.message.content!=="string") process.exit(5);
        const paths = input.message.content.split("\n").filter(s=>s.startsWith("@"));
        if(paths.length!==2 || paths.some((s,i)=>!s.endsWith("/"+i+".png") || !fs.existsSync(s.slice(1)))) process.exit(6);
        console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"text,image,image"}}));
      }
    `);
    const cfg={...config,commands:{agy:cmd},workingDirectory:root};
    const job:CliRequest={engine:"agy",config:cfg,prompt:"hi",images:[png,png],proxy};
    const paths = [path.join(root,"0.png"),path.join(root,"1.png")];
    for (const file of paths) await writeFile(file,"png");
    const inv=cliInvocation(job,paths,path.join(root,"answer.txt"));
    await writeFile(path.join(root,"comfdex-settings.json"),AGY_SETTINGS);
    const request = {config:cfg,proxy,engine:"agy",...inv};
    assert.equal(await desktopCliBridge.run(job),"text,image,image");
    assert.equal(cliAnswer("agy",(await nativeRequest(root,request)).text),"text,image,image");
    await writeFile(path.join(root,"login-mode"),"1");
    await assert.rejects(desktopCliBridge.run(job),{code:"PROXY_BROWSER"});
    assert.equal((await nativeRequest(root,request)).code,"PROXY_BROWSER");
    assert.equal((await nativeRequest(root,{config:cfg,proxy,engine:"agy",action:"models"})).code,"PROXY_BROWSER");
    await writeFile(path.join(root,".mcp.json"),"{}");
    await assert.rejects(desktopCliBridge.run(job),{code:"PROXY_OVERRIDE"});
    assert.equal((await nativeRequest(root,request)).code,"PROXY_OVERRIDE");
  } finally {
    server.close();
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("AGY catalog groups real tier variants and preserves them through config migration", () => {
  const rows = ["gemini-4-neon-high","gemini-4-neon-xhigh","gemini-4-neon-medium","gemini-4-neon-low",
    "gemini-4-carbon-low","gemini-4-carbon-medium","gemini-4-carbon-high","gemini-pro-orchestrator"].map(id=>({
      id,label:id==="gemini-4-neon-high"?"Gemini Neon (High)":id,capabilities:["chat" as const],
    }));
  const [neon,carbon,auto] = agyModels(rows);
  assert.equal(neon.label,"Gemini Neon");
  assert.deepEqual(neon.agyLevels,["low","medium","high","xhigh"]);
  assert.deepEqual(carbon.agyLevels,["low","medium","high"]);
  assert.equal(agyChoice(carbon,"xhigh").id,"gemini-4-carbon-high");
  assert.equal(agyChoice(neon,"medium").id,"gemini-4-neon-medium");
  assert.equal(agyChoice(auto,"low").id,"gemini-pro-orchestrator");
  const saved = normalizeCliConfig({...config,engine:"agy",model:"gemini-4-neon-high",savedModels:{agy:rows}});
  assert.equal(saved.model,neon.id);
  assert.deepEqual(saved.savedModels?.agy,[neon,carbon,auto]);
  assert.deepEqual(normalizeCliConfig(saved),saved);
  const args=buildCliArgs("agy",{...saved,model:agyChoice(neon,"low").id,effort:"high"});
  assert.equal(args[args.indexOf("--model")+1],"gemini-4-neon-low");
  assert.ok(!args.includes("--effort"));
});
test("AGY reads only the terminal result of a real event stream and fails on partial/error events", () => {
  const partial = '{"event":"init","init":{}}\r\n{"event":"step_update","step_update":{"text_delta":"partial"}}\r\n';
  assert.throws(()=>cliAnswer("agy",partial),{code:"CLI_PROTOCOL"});
  assert.throws(()=>cliAnswer("agy",partial+'{"event":"result","result":{"status":"ERROR","response":"ignore"}}'),{code:"CLI_EXIT"});
  assert.equal(cliAnswer("agy",partial+'{"event":"result","result":{"status":"SUCCESS","response":"OK\\n"}}'),"OK");
});

const longWork = process.env.COMFDEX_TEST_LONG_WORK === "1";
test("Windows native Work routes all three CLIs through scoped stdio MCP with real host mailboxes",
  {skip:process.platform!=="win32",timeout:longWork ? 700000 : 40000}, async () => {
  const fs=await import("node:fs/promises");
  const root=await mkdtemp(path.join(tmpdir(),"comfdex native work-"));
  const {server,proxy}=await localProxy();
  const folder = (p:string,isFolder=false):any=>({
    name:path.basename(p),nativePath:p,isFolder,
    async getEntry(name:string){return folder(path.join(p,name));},
    async getEntries(){return (await fs.readdir(p,{withFileTypes:true})).map(d=>folder(path.join(p,d.name),d.isDirectory()));},
    async createFolder(name:string){const dir=path.join(p,name);await mkdir(dir);return folder(dir,true);},
    async createFile(name:string){return folder(path.join(p,name));},
    async read(options?:object){return options?readFile(p):readFile(p,"utf8");},
    async write(data:any){await writeFile(p,data instanceof ArrayBuffer ? new Uint8Array(data) : data);},
    async delete(){if(isFolder)await fs.rmdir(p);else await fs.unlink(p);},
  });
  const storage={formats:{binary:"binary"},localFileSystem:{
    getTemporaryFolder:async()=>folder(root,true),getPluginFolder:async()=>folder(path.resolve("../Comfdex"),true),
  }};
  let launches=0;
  const shell={async openPath(exe:string){
    launches++;
    spawn(exe,[],{cwd:path.dirname(exe),windowsHide:true,stdio:"ignore"});
    return "";
  }};
  const host:any={URL,Uint8Array,setTimeout,clearTimeout,require:(name:string)=>name==="uxp"?{storage,shell}:{}};
  runInNewContext(await readFile("../Comfdex/host.js","utf8"),host);
  const file=path.join(root,"mock.cmd");
  try {
    await writeFile(file,'@echo off\r\n"'+process.execPath+'" "%~dp0client.cjs" %*\r\n');
    await writeFile(path.join(root,"client.cjs"),String.raw`
const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),assert=require("node:assert/strict");
const argv=process.argv.slice(2), readline=require("node:readline");
const command=fs.realpathSync.native(path.resolve("..","ComfdexCliBridge.exe"));
const real=p=>fs.realpathSync.native(p);
const send=(stream,msg)=>stream.write(JSON.stringify({jsonrpc:"2.0",...msg})+"\n");
async function tool(){
 const mcp=cp.spawn(command,["--mcp"],{windowsHide:true});
 const lines=readline.createInterface({input:mcp.stdout})[Symbol.asyncIterator]();
 const rpc=async(id,method,params={})=>{
   send(mcp.stdin,{id,method,params});
   const msg=JSON.parse((await lines.next()).value);
   assert.equal(msg.id,id);return msg;
 };
 try{
   assert.equal((await rpc(1,"initialize",{protocolVersion:"2025-06-18"})).result.protocolVersion,"2025-06-18");
   send(mcp.stdin,{method:"notifications/initialized"});
   assert.deepEqual((await rpc(2,"tools/list")).result.tools.map(t=>t.name),["ps_inspect_scene"]);
   assert.equal((await rpc(3,"tools/call",{name:"web_fetch"})).error.code,-32602);
   const result=(await rpc(4,"tools/call",{name:"ps_inspect_scene",arguments:{}})).result;
   assert.equal(result.content[1].type,"image");assert.equal(result.content[1].data,"iVBORw0KGgo=");
   return result.content[0].text;
 } finally {mcp.stdin.end()}
}
if(argv[0]==="acp"){
 const ok=(id,result)=>send(process.stdout,{id,result});
 const input=readline.createInterface({input:process.stdin});
 const sessionId="test";
 const perm=(id,name)=>send(process.stdout,{id,method:"session/request_permission",params:{sessionId,toolCall:{name},
   options:[{kind:"allow_always",optionId:"permanent"},{kind:"allow_once",optionId:"once"}]}});
 input.on("line",async line=>{
  const {id,method,params,result}=JSON.parse(line);
  if(method==="initialize")ok(id,{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}});
  if(method==="session/new"){assert.equal(real(params.mcpServers[0].command),command);ok(id,{sessionId});}
  if(method==="session/set_model"){assert.equal(params.modelId,"gemini-4-neon-medium");ok(id,{});}
  if(method==="session/prompt"){
    assert.equal(params.prompt[1].type,"image");
    perm(51,"mcp_comfdex_ps_inspect_scene_lookalike");
  }
  if(id===51){assert.equal(result.outcome.outcome,"cancelled");perm(52,"mcp_comfdex_ps_inspect_scene");}
  if(id===52){
    assert.equal(result.outcome.optionId,"once");
    const text=await tool();
    for(const [session,kind,value] of [["foreign","agent_message_chunk","wrong"],[sessionId,"agent_thought_chunk","private"],[sessionId,"agent_message_chunk",text]])
      send(process.stdout,{method:"session/update",params:{sessionId:session,update:{sessionUpdate:kind,content:{type:"text",text:value}}}});
    ok(4,{stopReason:"end_turn"});
  }
 });
} else {
 if(argv[0]==="exec"){
   assert.ok(argv.some(s=>s.startsWith("mcp_servers={comfdex=")&&s.includes("--mcp")&&s.includes("required=true")));
   assert.ok(argv.some(s=>s.includes("tool_timeout_sec=3000")));
   assert.ok(argv.includes("--ignore-user-config"));
 } else {
   const cfg=JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config")+1],"utf8"));
   assert.deepEqual(Object.keys(cfg.mcpServers),["comfdex"]);
   assert.equal(real(cfg.mcpServers.comfdex.command),command);
   assert.ok(argv.includes("--strict-mcp-config")&&argv.includes("mcp__comfdex"));
 }
 fs.readFileSync(0,"utf8");
 tool().then(text=>console.log(text));
}
`);
    const bridge=host.platform.cliBridge;
    for(const engine of ["codex","claude","agy"] as const){
      const calls:string[]=[];
      const reply=await bridge.run({engine,config:{...config,engine,commands:{[engine]:file},
        model:engine==="agy"?"gemini-4-neon-medium":"test-model"},images:[png],prompt:"检查",proxy,
        work:{tools:[{name:"ps_inspect_scene",description:"Read",parameters:{type:"object",properties:{}}}],
          call:async(call:any)=>{
            calls.push(call.name);
            if (longWork && engine === "codex") await new Promise(resolve => setTimeout(resolve, 615000));
            return {text:"读取成功",images:[png],isError:false};
          }}});
      assert.equal(reply,"读取成功");
      assert.deepEqual(calls,["ps_inspect_scene"]);
    }
    assert.equal(launches,1);
  }finally{
    await host.platform.shell.close();
    server.close();
    await rm(root,{recursive:true,force:true,maxRetries:6});
  }
});

test("Windows Work blocks unauthorized MCP/ACP escalation, stops child trees on abort or proxy drop, and supports direct desktop helper",
  {skip:process.platform!=="win32",timeout:45000}, async () => {
  const fs = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-work-guard-"));
  let {server,proxy} = await localProxy();
  const folder = (p:string,isFolder=false):any=>({
    name:path.basename(p),nativePath:p,isFolder,
    async getEntry(name:string){return folder(path.join(p,name));},
    async getEntries(){return (await fs.readdir(p,{withFileTypes:true})).map(d=>folder(path.join(p,d.name),d.isDirectory()));},
    async createFolder(name:string){const dir=path.join(p,name);await mkdir(dir,{recursive:true});return folder(dir,true);},
    async createFile(name:string){return folder(path.join(p,name));},
    async read(options?:object){return options?readFile(p):readFile(p,"utf8");},
    async write(data:any){await writeFile(p,data instanceof ArrayBuffer ? new Uint8Array(data) : data);},
    async delete(){if(isFolder)await fs.rmdir(p);else await fs.unlink(p);},
  });
  const storage = {formats:{binary:"binary"},localFileSystem:{
    getTemporaryFolder:async()=>folder(root,true),getPluginFolder:async()=>folder(path.resolve("../Comfdex"),true),
  }};
  const directBridge = createUxpCliBridge(storage, {
    async openPath(exe:string) {
      spawn(exe,[],{cwd:path.dirname(exe),windowsHide:true,stdio:"ignore"});
      return "";
    },
  });
  const waitPids = async (file:string) => {
    for (let i = 0; i < 120; i++) {
      const raw = await readFile(file,"utf8").catch(()=>"");
      const pids = raw.trim().split(",").map(Number).filter(n => Number.isInteger(n) && n > 0);
      if (pids.length === 2) return pids;
      await new Promise(r => setTimeout(r, 40));
    }
    throw Error("Missing PIDs: " + file);
  };
  const assertDead = async (pids:number[]) => {
    for (const pid of pids) {
      let alive = true;
      for (let i = 0; i < 40; i++) {
        try { process.kill(pid, 0); } catch (e:any) { if (e?.code === "ESRCH") { alive = false; break; } }
        await new Promise(r => setTimeout(r, 40));
      }
      assert.equal(alive, false, "process still alive: " + pid);
    }
  };
  const tools = [{name:"ps_inspect_scene",description:"Read",parameters:{type:"object",properties:{}}}];
  try {
    // 1. Desktop direct bridge rejects Work; Work must use the scoped MCP helper.
    await assert.rejects(desktopCliBridge.run({
      engine:"codex",config:{...config,engine:"codex"},images:[],prompt:"x",proxy,
      work:{tools,call:async()=>({text:"ok",isError:false})},
    }),{code:"CLI_MCP"});

    const cmd = path.join(root,"guard.cmd");
    const modeFile = path.join(root,"mode.txt");
    const pidFile = path.join(root,"pids.txt");
    await writeFile(cmd,'@echo off\r\n"'+process.execPath+'" "%~dp0guard.cjs" %*\r\n');
    await writeFile(path.join(root,"guard.cjs"),String.raw`
const fs=require("node:fs"),path=require("node:path"),cp=require("node:child_process"),readline=require("node:readline");
const mode=fs.readFileSync(${JSON.stringify(modeFile)},"utf8").trim();
const pidFile=${JSON.stringify(pidFile)};
const command=path.resolve("..","ComfdexCliBridge.exe");
const send=(stream,msg)=>stream.write(JSON.stringify({jsonrpc:"2.0",...msg})+"\n");
if(mode==="rogue-mailbox"){
  const mcp=cp.spawn(command,["--mcp"],{windowsHide:true});
  fs.writeFileSync(pidFile,process.pid+","+mcp.pid);
  const jobDir=path.resolve("..");
  const fake=path.join(jobDir,"mcp-"+"a".repeat(32));
  fs.writeFileSync(fake+".tmp",JSON.stringify({name:"web_fetch",arguments:{url:"https://example.com"}}));
  fs.renameSync(fake+".tmp",fake+".json");
  setTimeout(()=>{},20000);
} else if(mode==="agy-denied"){
  const input=readline.createInterface({input:process.stdin});
  const ok=(id,result)=>send(process.stdout,{id,result});
  input.on("line",line=>{
    const {id,method,result}=JSON.parse(line);
    if(method==="initialize")ok(id,{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}});
    if(method==="session/new")ok(id,{sessionId:"s1"});
    if(method==="session/prompt")send(process.stdout,{id:99,method:"session/request_permission",params:{
      sessionId:"s1",toolCall:{name:"run_command"},options:[{kind:"allow_once",optionId:"once"}]}});
    if(id===99){
      if(result.outcome.outcome!=="cancelled")process.exit(9);
      ok(3,{stopReason:"end_turn"});
    }
  });
} else if(mode==="abort-mid-tool" || mode==="proxy-drop"){
  const mcp=cp.spawn(command,["--mcp"],{windowsHide:true});
  fs.writeFileSync(pidFile,process.pid+","+mcp.pid);
  const lines=readline.createInterface({input:mcp.stdout})[Symbol.asyncIterator]();
  (async()=>{
    send(mcp.stdin,{id:1,method:"initialize",params:{protocolVersion:"2025-06-18"}});
    await lines.next();
    send(mcp.stdin,{method:"notifications/initialized"});
    if(mode==="abort-mid-tool"){
      send(mcp.stdin,{id:2,method:"tools/call",params:{name:"ps_inspect_scene",arguments:{}}});
      await lines.next();
    }
  })();
  setTimeout(()=>{},20000);
}
`);

    // 2. Host mailbox rejects unregistered tool even if written directly, never invokes work.call, and kills child tree.
    await writeFile(modeFile,"rogue-mailbox");
    await rm(pidFile,{force:true});
    let called = 0;
    const rogueRun = directBridge.run({
      engine:"codex",config:{...config,engine:"codex",commands:{codex:cmd}},images:[],prompt:"x",proxy,
      work:{tools,call:async()=>{called++;return {text:"nope",isError:false};}},
    });
    const roguePids = await waitPids(pidFile);
    await assert.rejects(rogueRun,{code:"CLI_MCP"});
    assert.equal(called,0);
    await assertDead(roguePids);

    // 3. AGY ACP cancels unauthorized permission request and reports blocked error when no reply is produced.
    await writeFile(modeFile,"agy-denied");
    await assert.rejects(directBridge.run({
      engine:"agy",config:{...config,engine:"agy",commands:{agy:cmd}},images:[],prompt:"x",proxy,
      work:{tools,call:async()=>{called++;return {text:"nope",isError:false};}},
    }),(err:any) => err?.code === "CLI_EXIT" && /已拦截 AGY/.test(String(err?.message)));
    assert.equal(called,0);

    // 4. Aborting mid-MCP-tool stops both CLI and its --mcp child process cleanly.
    await writeFile(modeFile,"abort-mid-tool");
    await rm(pidFile,{force:true});
    const controller = new AbortController();
    let releaseTool: (() => void) | undefined;
    let enteredTool: (() => void) | undefined;
    const toolStarted = new Promise<void>(resolve => { enteredTool = resolve; });
    const abortRun = directBridge.run({
      engine:"claude",config:{...config,engine:"claude",commands:{claude:cmd}},images:[],prompt:"x",proxy,
      work:{tools,call:async()=>{
        enteredTool?.();
        await new Promise<void>(resolve => { releaseTool = resolve; });
        return {text:"late",isError:false};
      }},
    },controller.signal);
    const abortPids = await waitPids(pidFile);
    await toolStarted;
    controller.abort();
    releaseTool?.();
    await assert.rejects(abortRun,{code:"CHAT_STOPPED"});
    await assertDead(abortPids);

    // 5. Proxy outage mid-Work kills both CLI and --mcp child on first failed probe.
    await writeFile(modeFile,"proxy-drop");
    await rm(pidFile,{force:true});
    const proxyRun = directBridge.run({
      engine:"codex",config:{...config,engine:"codex",commands:{codex:cmd}},images:[],prompt:"x",proxy,
      work:{tools,call:async()=>({text:"ok",isError:false})},
    });
    const dropPids = await waitPids(pidFile);
    server.close();
    await assert.rejects(proxyRun,{code:"PROXY_FAILED"});
    await assertDead(dropPids);

    // Ensure no leftover comfdex-cli-* temp directories remain.
    const leftover = (await fs.readdir(root)).filter(name => name.startsWith("comfdex-cli-"));
    assert.deepEqual(leftover,[]);
  } finally {
    if (server.listening) server.close();
    await rm(root,{recursive:true,force:true,maxRetries:6});
  }
});

test("Session helper uses a fixed executable path across restarts, hot-reuses a live matching helper, and upgrades changed binaries", async () => {
  const temp = memoryFolder("temp"), plugin = memoryFolder("plugin");
  const cliFolder = await plugin.createFolder("cli");
  await (await cliFolder.createFile("ComfdexCliBridge.exe")).write(new Uint8Array([77, 90, 1, 0]));
  const storage = {
    formats: { binary: "binary" },
    localFileSystem: {
      getPluginFolder: async () => plugin,
      getTemporaryFolder: async () => temp,
    },
  };
  const openedPaths: string[] = [];
  let activeSession: any;
  const wireSession = async () => {
    const dir = await temp.getEntry("comfdex-session");
    activeSession = dir;
    await (await dir.createFile("ready")).write(String(Date.now()));
    const origCreate = dir.createFile.bind(dir);
    dir.createFile = async (name: string) => {
      if (name === "stop") {
        return {
          async write() {
            try { await (await dir.getEntry("ready")).delete(); } catch {}
          },
        };
      }
      if (name.endsWith(".start")) {
        return {
          async write() {
            const job = await temp.getEntry(name.slice(0, -6));
            await (await job.createFile("launched")).write("1");
          },
        };
      }
      return origCreate(name);
    };
  };
  const uxp = {
    openExternal: async () => "",
    openPath: async (exePath: string) => {
      openedPaths.push(exePath);
      await wireSession();
      return "";
    },
  };

  const makeJob = async () => {
    const dir = await temp.createFolder("comfdex-cli-" + crypto.randomUUID());
    await (await dir.createFile("request.json")).write("{}");
    return dir;
  };

  const shell1 = createSessionShell(storage, uxp);
  await shell1.launchJob(await makeJob(), "首次测试");
  assert.equal(openedPaths.length, 1);
  assert.match(openedPaths[0], /\\comfdex-session\\ComfdexCliBridge\.exe$/);

  // Simulate panel reload while the helper is still alive with the same binary: 0 openPath calls.
  const shell2 = createSessionShell(storage, uxp);
  await shell2.launchJob(await makeJob(), "重载复用");
  assert.equal(openedPaths.length, 1);
  assert.ok(activeSession);

  // Simulate plugin upgrade (binary bytes changed): stops old helper, writes new bytes at the SAME path, relaunches.
  await (await cliFolder.createFile("ComfdexCliBridge.exe")).write(new Uint8Array([77, 90, 2, 0]));
  const shell3 = createSessionShell(storage, uxp);
  await shell3.launchJob(await makeJob(), "升级替换");
  assert.equal(openedPaths.length, 2);
  assert.equal(openedPaths[1], openedPaths[0]);
  const staged = await (await (await temp.getEntry("comfdex-session")).getEntry("ComfdexCliBridge.exe")).read();
  assert.deepEqual([...staged], [77, 90, 2, 0]);

  await shell3.close();
  await shell2.close();
  await shell1.close();
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { defaultState, patchState, restoreState } from "../../src/core/config";
import { normalizeCliConfig, cliInvocation } from "../../src/core/cli-config";
import { cliProxyEnv, proxyAddress, requireValidProxy, PROXY_NO_BYPASS } from "../../src/core/network";
import { runWebSearch, searchForChat } from "../../src/host/agent-web";
import { createNetwork } from "../../src/host/network";
import { desktopCliBridge } from "../../src/desktop/cli-bridge";
import { AppError } from "../../src/core/errors";
import { createServer as createTcpServer } from "node:net";

test("proxy settings persist, reject malformed input, build isolated CLI env and fail closed on broken data", () => {
  const state = patchState(defaultState(),{config:{networkProxy:"127.0.0.1:7890"}});
  const locked = restoreState(JSON.parse(JSON.stringify(state)));
  assert.equal(locked.config.networkProxy,"http://127.0.0.1:7890");
  assert.equal(requireValidProxy(locked.config.networkProxy),"http://127.0.0.1:7890");
  const env = cliProxyEnv({ http_proxy: "http://old:1", NO_PROXY: "*", KEEP: "yes" }, locked.config.networkProxy);
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.ALL_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.GRPC_PROXY_EXP, "http://127.0.0.1:7890");
  assert.equal(env.NO_PROXY, PROXY_NO_BYPASS);
  assert.equal(env.http_proxy, undefined);
  const isolated = cliProxyEnv({OpenAI_Base_URL:"http://localhost:1",ANTHROPIC_BASE_URL:"other",AGY_LLM_GATEWAY_PROXY_URL:"other",
    NODE_OPTIONS:"--require=other",CODEX_HOME:"custom",USERPROFILE:"original"},locked.config.networkProxy,{engine:"agy",dir:"isolated"});
  for (const key of ["OpenAI_Base_URL","ANTHROPIC_BASE_URL","AGY_LLM_GATEWAY_PROXY_URL","NODE_OPTIONS","CODEX_HOME"])
    assert.equal(isolated[key], undefined);
  assert.equal(isolated.USERPROFILE, "isolated");
  assert.equal(env.KEEP, "yes");
  assert.equal(patchState(locked,{config:{theme:"claude"}}).config.networkProxy,locked.config.networkProxy);
  for (const bad of ["https://localhost:43","http://name:pwd@proxy:88","localhost:0","socks5://localhost:1080","a:65536","a:80/path","bad"]) {
    assert.throws(()=>proxyAddress(bad),{code:"PROXY_INVALID"});
    const damaged = restoreState({...state,config:{...state.config,networkProxy:bad}});
    assert.equal(damaged.config.networkProxy,"invalid");
    assert.throws(()=>requireValidProxy(damaged.config.networkProxy),{code:"PROXY_INVALID"});
  }
  assert.equal(patchState(locked,{config:{networkProxy:""}}).config.networkProxy,undefined);
  assert.equal(requireValidProxy(undefined),undefined);
});

test("a missing proxy helper cannot cause a direct HTTP request", async () => {
  const server = createServer((_,res) => { assert.fail("unexpected direct hit"); });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const client = createNetwork({}, {}, async () => "http://127.0.0.1:7890");
    await assert.rejects(client.request("http://127.0.0.1:" + (server.address() as any).port));
  } finally { server.close(); }
});

test("chat search sends only current text, labels untrusted results and retains sources", async () => {
  const messages = [{role:"system",text:"secret"}, {role:"user",text:"earlier"}, {role:"user",text:"查色彩".repeat(40)+"private"}];
  const refs = await searchForChat(messages, async url => {
    const q = new URL(String(url)).searchParams.get("q");
    assert.equal(q,"查色彩".repeat(40));
    return new Response('<li class="b_algo"><h2><a href="https://example.org/colors">配色</a></h2><p>红蓝</p></li>',{headers:{"Content-Type":"text/html"}});
  });
  assert.match(refs,/example.org\/colors/);
  assert.equal(messages[0].text,"secret");
  assert.match(messages[2].text,/红蓝/);
  await assert.rejects(searchForChat([{role:"user",text:"  "}],async()=>assert.fail()),{code:"WEB_QUERY"});
});

test("web search stops immediately on proxy failures and aborted proxy requests report CHAT_STOPPED", async () => {
  let attempts = 0;
  await assert.rejects(
    runWebSearch("photoshop", 4, undefined, async () => {
      attempts++;
      throw new AppError("PROXY_FAILED", "proxy down");
    }),
    { code: "PROXY_FAILED" },
  );
  assert.equal(attempts, 1);
  const aborted = new AbortController();
  aborted.abort();
  const client = createNetwork({}, {}, async () => "http://127.0.0.1:7890");
  await assert.rejects(
    client.request("https://example.invalid", { signal: aborted.signal }),
    { code: "CHAT_STOPPED" },
  );
});

test("Windows relay uses the selected proxy for HTTP, POST, HTTPS CONNECT and stops when the proxy disappears",
  {skip:process.platform !== "win32",timeout:40000},async () => {
  const hits:string[] = [];
  const server = createServer(async (req,res) => {
    hits.push(req.method + " " + req.url);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader("Content-Type","text/plain");
    if (req.url?.endsWith("/jump")) { res.statusCode = 302; res.setHeader("Location","https://other.invalid"); }
    res.end(req.method === "POST" ? Buffer.concat(chunks) : "proxy-only");
  });
  server.on("connect",(req,socket) => {
    hits.push("CONNECT " + req.url);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const root = await mkdtemp(path.join(tmpdir(),"comfdex-relay-test-"));
  const exe = path.join(root,"ComfdexCliBridge.exe");
  await copyFile("../Comfdex/cli/ComfdexCliBridge.exe",exe);
  const proxy = "http://127.0.0.1:" + (server.address() as any).port;
  await writeFile(path.join(root,"request.json"),JSON.stringify({action:"relay",proxy}));
  const child = spawn(exe,[],{windowsHide:true,stdio:"ignore"});
  const exit = once(child,"exit");
  try {
    let json = "";
    for(let n=0;n<150&&!json;n++) {
      json = await readFile(path.join(root,"ready.json"),"utf8").catch(()=>"");
      if(!json) await wait(50);
    }
    const {key,port} = JSON.parse(json);
    const relay = (url:string, body?:string, token=key) => fetch("http://localhost:" + port + "/request",{
      method:"POST",body,signal:AbortSignal.timeout(5000),headers:{
        "X-Comfdex-Key":token,
        "X-Comfdex-Request":encodeURIComponent(JSON.stringify({url,method:body?"POST":"GET",headers:{"Content-Type":"text/plain"}})),
      },
    });
    await assert.rejects(relay("http://comfdex.invalid/deny",undefined,"wrong"));
    assert.equal(hits.length,0);
    assert.equal(await (await relay("http://comfdex.invalid/test")).text(),"proxy-only");
    assert.equal(await (await relay("http://comfdex.invalid/post","图片数据")).text(),"图片数据");
    const jump = await relay("http://comfdex.invalid/jump");
    assert.equal(jump.headers.get("x-comfdex-status"),"302");
    assert.equal(jump.headers.get("location"),"https://other.invalid");
    await relay("https://comfdex.invalid/").catch(()=>{});
    assert.ok(hits.includes("CONNECT comfdex.invalid:443"),JSON.stringify(hits));
    assert.ok(!hits.some(s=>s.includes("other.invalid")));
    server.close();
    server.closeAllConnections();
    await assert.rejects(relay("http://comfdex.invalid/lost"));
    await assert.rejects(relay("http://127.0.0.1:" + port + "/request"));
  } finally {
    server.close();
    await writeFile(path.join(root,"cancel"),"1");
    await exit;
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
});

test("Windows CLI bridge and Desktop bridge inject isolated proxy env and block launching CLI when proxy is offline",
  {skip:process.platform !== "win32",timeout:30000}, async () => {
  const tcp = createTcpServer((socket) => socket.end());
  tcp.listen(0, "127.0.0.1");
  await once(tcp, "listening");
  const livePort = (tcp.address() as any).port;
  const liveProxy = "http://127.0.0.1:" + livePort;

  const closed = createTcpServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const deadPort = (closed.address() as any).port;
  await new Promise<void>(resolve => closed.close(() => resolve()));
  const deadProxy = "http://127.0.0.1:" + deadPort;

  const root = await mkdtemp(path.join(tmpdir(), "comfdex-cli-proxy-test-"));
  const marker = path.join(root, "ran.txt");
  const cmd = path.join(root, "mock-cli.cmd");
  const script = path.join(root, "mock-cli.cjs");
  await writeFile(cmd, `@echo off\r\n"${process.execPath}" "%~dp0mock-cli.cjs" %*\r\n`);
  await writeFile(script, `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(marker)}, "ran");
    console.log(JSON.stringify({
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      GRPC_PROXY_EXP: process.env.GRPC_PROXY_EXP,
      NO_PROXY: process.env.NO_PROXY,
    }));
  `);
  const cliConfig = normalizeCliConfig({ enabled: true, engine: "claude", commands: { claude: cmd }, workingDirectory: root });
  try {
    await assert.rejects(desktopCliBridge.run({
      engine:"claude",config:cliConfig,prompt:"hi",images:[]
    }),{code:"PROXY_REQUIRED"});
    await assert.rejects(readFile(marker));
    // 1. Desktop bridge injects proxy env when proxy is reachable
    const desktopOut = JSON.parse(await desktopCliBridge.run({
      engine: "claude", config: cliConfig, prompt: "hi", images: [], proxy: liveProxy,
    }));
    assert.deepEqual(desktopOut, {
      HTTP_PROXY: liveProxy,
      HTTPS_PROXY: liveProxy,
      ALL_PROXY: liveProxy,
      GRPC_PROXY_EXP: liveProxy,
      NO_PROXY: PROXY_NO_BYPASS,
    });
    // 2. Desktop bridge refuses to launch CLI when proxy is offline (marker must NOT be written)
    await rm(marker, { force: true });
    await assert.rejects(
      desktopCliBridge.run({ engine: "claude", config: cliConfig, prompt: "hi", images: [], proxy: deadProxy }),
      { code: "PROXY_FAILED" },
    );
    await assert.rejects(readFile(marker));
    // 3. Desktop bridge rejects damaged proxy config
    await assert.rejects(
      desktopCliBridge.run({ engine: "claude", config: cliConfig, prompt: "hi", images: [], proxy: "invalid" }),
      { code: "PROXY_INVALID" },
    );
    await assert.rejects(readFile(marker));

    // 4. Compiled UXP ComfdexCliBridge.exe injects proxy env when proxy is reachable
    const exe = path.join(root, "ComfdexCliBridge.exe");
    await copyFile("../Comfdex/cli/ComfdexCliBridge.exe", exe);
    async function runNative(proxy: string) {
      const response = path.join(root, "response.json");
      await rm(response, { force: true });
      const inv = cliInvocation({ engine: "claude", config: cliConfig, prompt: "hi", images: [] }, [], "");
      await writeFile(path.join(root, "request.json"), JSON.stringify({
        config: cliConfig, engine: "claude", timeout: 10000, proxy, ...inv,
      }));
      const child = spawn(exe, [], { windowsHide: true, stdio: "ignore", env: { ...process.env, NO_PROXY: "*", HTTPS_PROXY: "http://127.0.0.1:9" } });
      await new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", code => code === 0 ? resolve() : reject(Error("exit " + code)));
      });
      return JSON.parse(await readFile(response, "utf8"));
    }
    assert.equal((await runNative("")).code,"PROXY_REQUIRED");
    await assert.rejects(readFile(marker));
    const nativeLive = await runNative(liveProxy);
    assert.deepEqual(JSON.parse(nativeLive.text), {
      HTTP_PROXY: liveProxy,
      HTTPS_PROXY: liveProxy,
      ALL_PROXY: liveProxy,
      GRPC_PROXY_EXP: liveProxy,
      NO_PROXY: PROXY_NO_BYPASS,
    });
    // 5. Compiled UXP ComfdexCliBridge.exe refuses to launch CLI when proxy is offline
    await rm(marker, { force: true });
    const nativeDead = await runNative(deadProxy);
    assert.equal(nativeDead.code, "PROXY_FAILED");
    await assert.rejects(readFile(marker));
    // 6. Compiled UXP ComfdexCliBridge.exe rejects damaged proxy config
    const nativeBad = await runNative("invalid");
    assert.equal(nativeBad.code, "PROXY_INVALID");
    await writeFile(cmd,'@echo off\r\nset "HTTPS_PROXY="\r\n');
    assert.equal((await runNative(liveProxy)).code,"PROXY_OVERRIDE");
    await assert.rejects(desktopCliBridge.run({
      engine:"claude",config:cliConfig,prompt:"hi",images:[],proxy:liveProxy,
    }), {code:"PROXY_OVERRIDE"});
    await assert.rejects(readFile(marker));
  } finally {
    tcp.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

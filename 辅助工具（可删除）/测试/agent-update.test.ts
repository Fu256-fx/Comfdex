import { test } from "node:test";
import assert from "node:assert/strict";
import { AppError } from "../../src/core/errors";
import { chatImageSize, CHAT_IMAGE_PIXELS, emptyChatCache, newConversation,
  sentSkillRefs, validateChatCache, type ChatProgress } from "../../src/core/prompt-chat";
import { withModelReconnect } from "../../src/host/model-reconnect";
import { AgentRunner } from "../../src/host/agent";
import { ApiDiscoveryAdapter } from "../../src/services/api-center";
import { ChatCache } from "../../src/host/chat-cache";
import { decodePng } from "../../src/core/image-result";

test("Chat keeps source pixels within budget and preserves dimensions in a cache round trip", async () => {
  assert.deepEqual(chatImageSize(2048,2048),{width:2048,height:2048});
  assert.deepEqual(chatImageSize(8000,1000),{width:4096,height:512});
  const size = chatImageSize(6000,4000);
  assert.ok(size.width > 2500 && size.width * size.height <= CHAT_IMAGE_PIXELS);
  let bytes!: Uint8Array;
  const cache = new ChatCache({async write(data: Uint8Array) {bytes=data;}} as any, {});
  const doc = {id:1,title:"mock",activeLayers:[],width:6000,height:4000,
    selection:{bounds:{left:8,top:9,right:3208,bottom:509}}};
  const result = await cache.capture({
    app:{documents:[doc],activeDocument:doc},
    core:{executeAsModal:(f:any)=>f()},
    imaging:{getPixels({sourceBounds,targetSize}:any) {
      assert.deepEqual(sourceBounds,doc.selection.bounds);
      assert.deepEqual(targetSize,{width:3200,height:500});
      const pixels = new Uint8Array(3200 * 500 * 4);
      for(let i=0; i<pixels.length; i+=4) {
        pixels[i] = (i/4)%2 ? 255 : 0;
        pixels[i+3] = 255;
      }
      return {imageData:{...targetSize,components:4,getData:()=>pixels,dispose(){}}};
    }}}, "test");
  const decoded = decodePng(bytes);
  assert.equal(decoded.width,3200);
  assert.deepEqual([...decoded.pixels.slice(-8)], [0,0,0,255,255,0,0,255]);
  const conversation = {...newConversation(),images:[result.image]};
  const data = {...emptyChatCache(),conversations:[conversation]};
  assert.deepEqual(validateChatCache(data).conversations[0].images,[result.image]);
  assert.throws(()=>validateChatCache({...data,conversations:[{...conversation,
    images:[{...result.image,height:3200}]}]}),{code:"CHAT_DATA"});
});

test("old and new skill snapshots survive edits and invalid refs fail validation", () => {
  const cache = emptyChatCache();
  const c = newConversation();
  cache.conversations.push(c);
  cache.skillSnapshots = {a:{id:"one",name:"A",content:"one"},b:{id:"two",name:"B",content:"two"}};
  c.messages.push({id:"old",role:"user",text:"x",images:[],skillRef:"a"},
    {id:"new",role:"user",text:"x",images:[],skillRefs:["b","a"]});
  c.skills = [{id:"two",ref:"b"},{id:"one"}];
  const checked = validateChatCache(cache);
  assert.deepEqual(checked.conversations[0].messages.map(sentSkillRefs),[["a"],["b","a"]]);
  assert.deepEqual(checked.conversations[0].skills,c.skills);
  c.messages[1].skillRefs = ["missing"];
  assert.throws(()=>validateChatCache(cache),{code:"CHAT_DATA"});
});

test("model reconnect stops after exactly five retries", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const events:ChatProgress[] = [];
  let calls = 0;
  const result = withModelReconnect(async () => {
    calls++;
    throw new AppError("API_TIMEOUT","timeout");
  },e => events.push(e));
  for (const ms of [1000,2000,4000,8000,16000]) {
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(ms);
  }
  await assert.rejects(result,/重连 5 次/);
  assert.equal(calls,6);
  assert.deepEqual(events.map(e=>e.phase === "reconnect" && e.attempt),[1,2,3,4,5]);
});

test("cancel during backoff, partial text and permanent failures never replay", async () => {
  const stop = new AbortController();
  let calls=0;
  const pending = withModelReconnect(async () => {
    calls++;
    throw new AppError("API_NETWORK","dropped");
  },()=>{}, stop.signal);
  await new Promise(resolve=>setImmediate(resolve));
  stop.abort();
  await assert.rejects(pending,{code:"CHAT_STOPPED"});
  assert.equal(calls,1);
  for(const code of ["API_HTTP","API_QUOTA","API_RATE_LIMIT","CHAT_STOPPED","API_VISION","CLI_TIMEOUT","API_NETWORK"]) {
    await assert.rejects(withModelReconnect(async report => {
      if(code==="API_NETWORK") report({phase:"answer",delta:"partial"});
      throw new AppError(code,"failure",true);
    },e=>assert.notEqual(e.phase,"reconnect")),{code});
  }
});

test("Work recovers from an empty body and a gateway timeout after a PS edit without replaying the edit", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const actions:string[] = [], requests:string[] = [];
  const adapter = new ApiDiscoveryAdapter({
    id:"s",name:"service",protocol:"openai-compatible",baseUrl:"https://example.test/v1",
    models:[{id:"llm",label:"test",capabilities:["chat"]}]},
    "test",["https://example.test"],async (_,init)=>{
      requests.push(String(init?.body));
      switch(requests.length) {
        case 1: return Response.json({choices:[{message:{tool_calls:[{id:"edit",type:"function",
          function:{name:"ps_edit_text_layer",arguments:JSON.stringify({layerId:3,contents:"Hi"})}}]}}]});
        case 2: return new Response("");
        case 3: return new Response("timeout",{status:504});
        default: return Response.json({choices:[{message:{content:"done"}}]});
      }
    });
  const runner = new AgentRunner({
    async photoshop(name,args) {
      actions.push(name);
      if(name==="snapshot_create") return {documentId:4,documentName:"mock",snapshotName:args.snapshotName};
      return {layerId:3};
    },
    async comfdex(){},
  });
  const pending = runner.run(adapter,{modelId:"llm",messages:[{role:"user",text:"edit"}],
    vision:false,uploadConsent:false});
  for(const ms of [1000,2000]) {
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(ms);
  }
  const result = await pending;
  assert.equal(result.text,"done");
  assert.deepEqual(actions,["snapshot_create","edit_text_layer"]);
  assert.equal(requests.length,4);
  assert.equal(new Set(requests.slice(1)).size,1);
});

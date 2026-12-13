import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CHAT_CACHE_FILE, emptyChatCache, newConversation, validateChatCache,
  type ChatProgress } from "../../src/core/prompt-chat";
import { ApiDiscoveryAdapter, type ToolCall, type ToolStep } from "../../src/services/api-center";
import { AgentRunner } from "../../src/host/agent";
import { uxpAgentAction } from "../../src/host/uxp-agent";
import { awaitAgentJob, localRequest, cloudRequest } from "../../src/host/agent-jobs";
import { defaultState } from "../../src/core/config";
import { ComfyClient } from "../../src/services/comfy-client";
import { ImageCache } from "../../src/host/image-cache";
import { workspaceArtifacts } from "../../src/desktop/workspace-cache";
import { memoryFolder } from "./memory-storage";

const baseline = {documentId:4, documentName:"poster.psd", snapshotName:"before", createdAt:10};

function uxpHost() {
  const commands:any[] = [], commits:boolean[] = [], moves:number[][] = [];
  const text:any = {id:7, name:"Title", kind:"textLayer", visible:true, opacity:80, blendMode:"normal",
    bounds:{left:10,top:20,right:50,bottom:40}, translate:(...offset:number[]) => moves.push(offset),
    textItem:{contents:"Hello",position:{x:10,y:40},paragraphStyle:{justification:"left"},
      characterStyle:{font:"ArialMT",size:40,color:{rgb:{hexValue:"ABCDEF"}},leading:48,tracking:10}}};
  const doc:any = {id:4,title:"poster.psd",width:200,height:100,resolution:144,bitsPerChannel:"bitDepth16",
    mode:"RGB",activeLayers:[text],selection:{bounds:text.bounds},
    layers:[{id:6,kind:"group",name:"Headings",layers:[text]}],
    async createTextLayer({contents}:any) {
      const layer = {...text,id:8,textItem:{...text.textItem,contents}};
      doc.layers.push(layer);
      return layer;
    }};
  const hostControl = {
    suspendHistory:({documentID}:any) => { assert.equal(documentID,4); return 33; },
    resumeHistory:(id:number,commit:boolean) => { assert.equal(id,33); commits.push(commit); },
  };
  const ps:any = {
    app:{documents:[doc],activeDocument:doc,SolidColor:class {rgb = {hexValue:""};}},
    constants:{LayerKind:{TEXT:"textLayer"},BlendMode:{COLOR:"color",LUMINOSITY:"luminosity"},
      Justification:{LEFT:"left",CENTER:"center"}},
    core:{executeAsModal:(run:any) => run({hostControl})},
    action:{async batchPlay(batch:any[]) {
      commands.push(...batch);
      return batch.map(c => {
        const ref = c._target[0];
        if (ref._ref === "snapshotClass") return ref._name === "missing" ? {_obj:"error"} : {};
        const layer = [text,...doc.layers].find(l => l.id === ref._id);
        if (c._obj === "get") return {hasUserMask:layer === text,group:layer.grouped};
        if (c._obj === "select") doc.activeLayers = [layer];
        if (c._obj === "make") {
          const created = {id:10+doc.layers.length,name:c.using.name,grouped:c.using.group};
          doc.layers.push(created);
          doc.activeLayers = [created];
        }
        return {};
      });
    }},
  };
  const run = (action:string, args = {}, expected?:number) => uxpAgentAction(ps,action,args,expected);
  return {ps,doc,text,commands,commits,moves,run};
}

test("UXP snapshots pin the document, reactivate on restore and never suspend history", async () => {
  const {run,ps,doc,commands,commits} = uxpHost();
  const saved = await run("snapshot_create",{snapshotName:"before"},4);
  assert.deepEqual(saved,{documentId:4,documentName:"poster.psd",snapshotName:"before"});
  assert.deepEqual(commands[0].from,{_ref:"historyState",_property:"currentHistoryState"});
  ps.app.activeDocument = {id:9};
  ps.app.documents.push(ps.app.activeDocument);
  await assert.rejects(run("manage_layer",{action:"delete",layerId:7},4),{code:"PS_DOCUMENT_CHANGED"});
  assert.deepEqual(await run("snapshot_restore",saved),{restored:true,documentId:4,snapshotName:"before"});
  assert.equal(ps.app.activeDocument,doc);
  assert.deepEqual(commands[1]._target,[{_ref:"snapshotClass",_name:"before"}]);
  await assert.rejects(run("snapshot_restore",{...saved,snapshotName:"missing"}),{code:"PS_SNAPSHOT"});
  ps.app.documents = [];
  await assert.rejects(run("snapshot_restore",saved),{code:"PS_DOCUMENT_CHANGED"});
  assert.equal(await run("snapshot_create",{snapshotName:"empty"}),null);
  assert.deepEqual(commits,[]);
});

test("UXP inspects nested text, masks, selection and a global 200-layer cap", async () => {
  const {run,doc,commits} = uxpHost();
  doc.layers.push(...Array.from({length:200},(_,i) => ({id:100+i,kind:"normal"})));
  const scene = await run("scene_inspect");
  assert.deepEqual([scene.id,scene.depth,scene.truncated,scene.layers.length],[4,16,true,199]);
  assert.deepEqual(scene.selection,{x:10,y:20,width:40,height:20});
  const layer = scene.layers[0].children[0];
  assert.deepEqual([layer.kind,layer.hasMask,layer.opacity],["text",true,80]);
  assert.deepEqual(layer.text,{contents:"Hello",font:"ArialMT",size:20,colorHex:"#ABCDEF",
    leading:24,tracking:10,justification:"left"});
  assert.deepEqual(commits,[]);
});

test("UXP creates editable curves, hue/saturation and solid fill with clipping", async () => {
  const {run,doc,commands,commits} = uxpHost();
  const points = [{horizontal:0,vertical:8},{horizontal:255,vertical:250}];
  for (const params of [{kind:"curves",curves:[{channel:"Cmps",points}]},
    {kind:"hueSaturation",hue:-15,saturation:30},{kind:"solidColor",colorHex:"#123456"}]) {
    const result = await run("add_adjustment_layer",{...params,targetLayerId:7,name:"Grade",
      clipToLayer:true,opacity:60,blendMode:"color"});
    const layer = doc.activeLayers[0];
    assert.deepEqual(result,{layerId:layer.id,name:"Grade"});
    assert.deepEqual([layer.grouped,layer.opacity,layer.blendMode],[true,60,"color"]);
  }
  const [curve,hue,fill] = commands.filter(c => c._obj === "make").map(c => c.using);
  assert.equal(curve.type.adjustment[0].channel._value,"composite");
  assert.equal(curve.type.adjustment[0].curve[0].vertical,8);
  assert.equal(hue.type.adjustment[0].hue,-15);
  assert.deepEqual([fill._obj,fill.type._obj,fill.type.color.grain],["contentLayer","solidColorLayer",52]);
  assert.deepEqual(commits,[true,true,true]);
});

test("UXP edits and creates type, aligns a layer and rolls back ambiguous names", async () => {
  const {run,text,moves,commits} = uxpHost();
  const edited = await run("edit_text_layer",{layerName:"Title",contents:"a\nb",font:"TestPS",
    size:12,leading:17,tracking:0,colorHex:"#012345",justification:"center",x:50});
  assert.deepEqual(edited.text,{contents:"a\rb",font:"TestPS",size:12,leading:17,tracking:0,
    colorHex:"#012345",justification:"center"});
  assert.deepEqual(text.textItem.position,{x:50,y:40});
  const created = await run("edit_text_layer",{create:true,layerName:"Title",contents:"New"});
  assert.equal(created.text.contents,"New");
  assert.deepEqual(await run("manage_layer",{action:"align",layerId:7,align:"centerX"}),
    {action:"align",layerId:7,name:"Title"});
  assert.deepEqual(moves,[[70,0]]);
  await assert.rejects(run("manage_layer",{action:"delete",layerName:"Title"}),{code:"PS_LAYER"});
  assert.deepEqual(commits,[true,true,true,false]);
});

test("UXP bounds preview size and restores visibility and buffers on failed color sampling", async () => {
  const {run,ps,doc,text,commits} = uxpHost();
  doc.width = 2048;
  let disposed = 0;
  ps.imaging = {async getPixels({layerID,targetSize}:any) {
    assert.equal(text.visible,!!layerID);
    assert.equal(targetSize.width,1024);
    return {imageData:{...targetSize,components:3,dispose() { disposed++; },getData() {
      if (!layerID) throw Error("reference failed");
      return new Uint8Array(targetSize.width * targetSize.height * 3);
    }}};
  }};
  const preview = await run("capture_preview",{layerId:7});
  assert.deepEqual([preview.documentId,preview.width,preview.height],[4,1024,50]);
  assert.match(preview.dataUrl,/^data:image\/png;base64,iVBOR/);
  await assert.rejects(run("match_color",{targetLayerId:7}),/reference failed/);
  assert.equal(text.visible,true);
  assert.equal(disposed,3);
  assert.deepEqual(commits,[false]);
});

test("UXP matches a color cast against a reference layer in one clipped history step", async () => {
  const {run,ps,doc,commands,commits} = uxpHost();
  doc.width = doc.height = 64;
  doc.layers.push({id:9,kind:"normal"});
  const samples:number[] = [];
  ps.imaging = {async getPixels({layerID}:any) {
    samples.push(layerID);
    const data = new Uint8Array(64*64*3);
    for (let i=0; i<4096; i++) {
      const v = 45 + Math.floor((i%64)*1.8 + Math.floor(i/64)*0.8);
      data.set(layerID === 7 ? [v+12,v-3,v+2] : [v,v+3,v-2],3*i);
    }
    return {imageData:{width:64,height:64,components:3,getData:() => data,dispose() {}}};
  }};
  const result = await run("match_color",{targetLayerId:7,referenceLayerId:9});
  assert.deepEqual(samples,[7,9]);
  assert.equal(result.targetLayerId,7);
  assert.ok(result.layerIds.length > 0);
  const made = commands.filter(c => c._obj === "make");
  assert.equal(made.length,result.layerIds.length);
  assert.ok(made.every(c => c.using.group && c.using.type._obj === "curves"));
  assert.deepEqual(commits,[true]);
});

test("chat cache preserves old conversations and whitelists Work fields", () => {
  const old = {...newConversation(), messages:[{id:"u",role:"user",images:[],text:"hello"}]};
  const cache = {...emptyChatCache(),activeId:old.id, conversations:[old]};
  assert.deepEqual(validateChatCache(cache),cache);
  const log = {name:"ps_manage_layer",label:"图层",ok:true,summary:"已移动"};
  const answer = {id:"a",role:"assistant",mode:"work",images:[],text:"done",
    toolLogs:[log],baseline:{...baseline,rolledBack:false}};
  const sample = (message:object, mode = "work") => ({...cache, conversations:[{...old, mode,
    messages:[...old.messages,message]}]});
  assert.deepEqual(validateChatCache(sample({...answer,toolLogs:[{...log,extra:1}],
    baseline:{...answer.baseline,extra:1}})),sample(answer));
  assert.throws(() => validateChatCache(sample(answer,"wrong")));
  for (const bad of [{mode:null},{toolLogs:{}},{toolLogs:[{...log,ok:1}]},{toolLogs:[null]},
    ...[{documentId:0},{snapshotName:""},{documentName:5},{createdAt:NaN},{rolledBack:1}]
      .map(fields => ({baseline:{...baseline,...fields}}))])
    assert.throws(() => validateChatCache(sample({...answer,...bad})));
});

const png = "data:image/png;base64,YQ==";
const input = {modelId:"llm",messages:[{role:"user" as const,text:"check"}],vision:true,uploadConsent:true};
for (const protocol of ["openai-compatible","google-genai"] as const) {
  test(protocol + " round trips tool calls and preview attachments", async () => {
    const google = protocol === "google-genai";
    const bodies:any[] = [];
    const name = "ps_capture_preview", args = {layerId:8};
    const step:ToolStep = {...input, tools:[{name,description:"preview",parameters:{type:"object"}}]};
    const baseUrl = "https://example.test/v1";
    const adapter = new ApiDiscoveryAdapter({id:"s",name:"test",protocol,baseUrl,
      models:[{id:"llm",label:"model",capabilities:["chat","vision"]}]},
      "test-key",["https://example.test"],async (url,init) => {
        assert.equal(init?.redirect,"error");
        assert.equal(String(url),baseUrl + (google ? "/models/llm:generateContent" : "/chat/completions"));
        bodies.push(JSON.parse(String(init?.body)));
        const first = bodies.length === 1;
        return Response.json(google ? {candidates:[{content:{parts:first ?
          [{functionCall:{name,args},thoughtSignature:"signature"}] : [{text:"done"}]}}]} :
          {choices:[{message:first ? {tool_calls:[{id:"abc",type:"function",
            function:{name,arguments:JSON.stringify(args)}}]} : {content:"done"}}]});
      });
    const first = await adapter.executeToolStep(step);
    const call = first.toolCalls[0];
    assert.equal(call.name,name);
    assert.deepEqual(call.arguments,args);
    assert.ok(call.id);
    assert.deepEqual(await adapter.executeToolStep({...step,messages:[...step.messages,
      {role:"assistant",...first},{role:"tool",toolCallId:call.id,name,text:"preview",images:[png]}]}),
      {text:"done",toolCalls:[]});
    const body = bodies[1];
    if (google) {
      assert.deepEqual(body.tools[0].functionDeclarations,step.tools);
      assert.equal(body.contents[1].parts[0].thoughtSignature,"signature");
      assert.deepEqual(body.contents[1].parts[0].functionCall,{name,args});
      assert.equal(body.contents[2].parts[0].functionResponse.name,name);
      assert.equal(body.contents[2].parts[1].inlineData.data,"YQ==");
    } else {
      assert.deepEqual(body.tools,[{type:"function",function:step.tools[0]}]);
      assert.equal(body.messages[1].tool_calls[0].function.arguments,JSON.stringify(args));
      assert.deepEqual(body.messages[2],{role:"tool",tool_call_id:"abc",content:"preview"});
      assert.equal(body.messages[3].content[0].image_url.url,png);
    }
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(adapter.executeToolStep(step,stop.signal),{code:"CHAT_STOPPED"});
    await assert.rejects(adapter.executeToolStep({...step,uploadConsent:false,
      messages:[{role:"user",text:"hi",images:[png]}]}),{code:"API_VISION"});
    assert.equal(bodies.length,2);
  });
}

function calls(...steps:ToolCall[][]) {
  return {async executeToolStep() {
    const toolCalls = steps.shift() ?? [];
    return {toolCalls,text:toolCalls.length ? "" : "done"};
  }};
}
function call(name:string,args:Record<string,unknown> = {}):ToolCall {
  return {id:name,name,arguments:args};
}
test("Work snapshots once before mutation and logs PS and Comfdex results, then restores by id", async () => {
  const events:ChatProgress[] = [], actions:string[] = [];
  const runner = new AgentRunner({
    async photoshop(action,args) {
      actions.push(action);
      if (action === "snapshot_create") return {...baseline,snapshotName:args.snapshotName};
      if (action === "snapshot_restore") return {restored:true,...args};
      if (action === "scene_inspect") return {id:4,name:"poster",width:80,height:90};
      return {layerId:5};
    },
    async comfdex(name) { actions.push(name); return {layerId:6}; },
  });
  const result = await runner.run(calls([call("ps_inspect_scene"),call("comfdex_list_capabilities")],
    [call("ps_edit_text_layer",{layerId:3,contents:"Hi"}),call("comfdex_run_local_tool",{toolId:"image-edit"})],
    [call("comfdex_run_cloud_image",{prompt:"edit"}),call("ps_manage_layer",{action:"delete"})]),
    input,event => events.push(event));
  assert.deepEqual(actions,["scene_inspect","comfdex_list_capabilities","snapshot_create",
    "edit_text_layer","comfdex_run_local_tool","comfdex_run_cloud_image"]);
  assert.equal(events.filter(e => e.phase === "baseline").length,1);
  assert.equal(events.filter(e => e.phase === "tool").length,12);
  assert.deepEqual(result.toolLogs.map(t => t.ok),[true,true,true,true,true,false]);
  assert.equal(result.baseline?.documentId,4);
  assert.deepEqual(await runner.rollback(result.baseline!),{restored:true,documentId:4,
    snapshotName:result.baseline!.snapshotName});
  assert.equal(actions.pop(),"snapshot_restore");
});
test("read-only previews send pixels only with vision, never snapshot or expose paths", async () => {
  const actions:string[] = [];
  const runner = new AgentRunner({
    async photoshop(action) { actions.push(action); return {dataUrl:png,path:"private",width:2,height:1}; },
    async comfdex() {},
  });
  for (const vision of [true,false]) {
    const model = calls([call("ps_capture_preview")]);
    const result = await runner.run({async executeToolStep(step) {
      const last = step.messages[step.messages.length-1];
      if (last.role === "tool") {
        assert.doesNotMatch(last.text,/private|base64/);
        assert.deepEqual(last.images,vision ? [png] : undefined);
      }
      return model.executeToolStep();
    }},{...input,vision});
    assert.equal(result.baseline,undefined);
  }
  assert.deepEqual(actions,["capture_preview","capture_preview"]);
});
test("abort after snapshot prevents mutation and cancels waiting jobs", async () => {
  const controller = new AbortController();
  const actions:string[] = [];
  const runner = new AgentRunner({
    async photoshop(action) { actions.push(action); controller.abort(); return baseline; },
    async comfdex() { actions.push("run"); },
  });
  await assert.rejects(runner.run(calls([call("comfdex_run_local_tool",{toolId:"upscale"})]),
    input,undefined,controller.signal),{code:"CHAT_STOPPED"});
  assert.deepEqual(actions,["snapshot_create"]);
  await assert.rejects(awaitAgentJob("1",()=>[{id:"1",toolId:"upscale",message:"",status:"queued"}],
    () => actions.push("cancel"),controller.signal),{code:"CHAT_STOPPED"});
  assert.equal(actions.pop(),"cancel");
});
test("saved API presets bind prompt, PS input and output without editing saved graph", async () => {
  const state = defaultState();
  state.presets = [{id:"p",name:"retouch",schemaVersion:1,bindings:[],outputs:["3"],createdAt:"now",
    workflow:{"1":{class_type:"LoadImage",inputs:{image:"a.png"}},
      "2":{class_type:"Edit",inputs:{image:["1",0],prompt:"old"},_meta:{title:"#编辑要求"}},
      "3":{class_type:"SaveImage",inputs:{images:["2",0],filename_prefix:"result"}}}}];
  const request = await localRequest(state,new ComfyClient(state.config.comfyUrl,"test"),
    {presetId:"p",prompt:"new",fullReference:true});
  assert.equal(JSON.parse(request.workflowText!)["2"].inputs.prompt,"new");
  assert.equal(state.presets[0].workflow["2"].inputs.prompt,"old");
  assert.deepEqual(request.workflowInputNodes,["1"]);
  assert.equal(request.workflowOutputNode,"3");
  state.apiServices = [{id:"s",protocol:"openai-compatible",baseUrl:"https://example.test",name:"image",
    models:[{id:"m",label:"model",capabilities:["image-edit"]}]}];
  assert.equal(cloudRequest(state,{prompt:"new",useSelection:true}).modelId,"m");
});
test("one cleanup removes script tasks, previews, runtime, chat and images but keeps user data", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"comfdex-workspace-test-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  for (const relative of ["scripts/comfdex-ps-task/task.jsx","agent/preview.png",
    "comfdex-desktop-runtime/session/file","credentials/key","settings.json","SKILL.md","preset.json"]) {
    const file = path.join(root,relative);
    await mkdir(path.dirname(file),{recursive:true});
    await writeFile(file,"a");
  }
  const data = memoryFolder("data");
  const cache = new ImageCache({formats:{binary:"binary"},localFileSystem:{getDataFolder:async () => data}});
  await cache.write(new Uint8Array([1]),"comfdex-"+"a".repeat(36)+".png");
  await (await (await cache.folder()).createFile(CHAT_CACHE_FILE)).write("{}");
  assert.deepEqual(await workspaceArtifacts(root,false),{scripts:1,agent:1,runtime:1,artifactBytes:3});
  const result = await cache.clear(() => workspaceArtifacts(root,true));
  assert.deepEqual([result.scriptsRemoved,result.previewsRemoved,result.runtimeRemoved,result.removed,result.chatsRemoved],
    [1,1,1,1,1]);
  assert.deepEqual((await readdir(root)).sort(),["SKILL.md","credentials","preset.json","settings.json"]);
  assert.equal((await cache.status()).bytes,0);
});

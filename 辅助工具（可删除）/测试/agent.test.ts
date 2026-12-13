import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CHAT_CACHE_FILE, emptyChatCache, newConversation, validateChatCache,
  type ChatProgress } from "../../src/core/prompt-chat";
import { ApiDiscoveryAdapter, type ToolCall, type ToolStep } from "../../src/services/api-center";
import { AgentRunner, DEFAULT_MAX_TOOL_CALLS } from "../../src/host/agent";
import { documentCommand, shapeCommand, getAgentTools, validateTool } from "../../src/host/agent-tools";
import { parseBingResults, parseDuckDuckGoResults, runWebFetch, runWebSearch, stripHtmlToText, validatePublicWebUrl } from "../../src/host/agent-web";
import { planTurnGroup, type TurnLayer } from "../../src/host/turn-layers";
import { uxpAgentAction } from "../../src/host/uxp-agent";
import { aestheticSkills, builtinSkills, promptBuiltinSkills } from "../../src/data/builtin-skills";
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
        const ref = c._target?.[0];
        if (ref?._ref === "snapshotClass") return ref._name === "missing" ? {_obj:"error"} : {};
        const layer = ref?._id ? [text,...doc.layers].find(l => l.id === ref._id) : doc.activeLayers[0];
        if (c._obj === "get") return {hasUserMask:layer === text,group:layer?.grouped};
        if (c._obj === "select" && ref?._ref === "layer") doc.activeLayers = [layer];
        if (c._obj === "make" && c.using) {
          const created = {id:10+doc.layers.length,name:c.using.name,grouped:c.using.group,kind:"pixel",bounds:text.bounds,translate:(...o:number[]) => moves.push(o)};
          doc.layers.push(created);
          doc.activeLayers = [created];
        }
        if (c._obj === "newPlacedLayer" && doc.activeLayers[0]) {
          doc.activeLayers[0].kind = "smartObject";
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
  assert.deepEqual(saved,{documentId:4,documentName:"poster.psd",snapshotName:"before",layerIds:[6,7]});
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

test("UXP silently unlocks Background, replaces masks, and guards empty selections and invisible stamps", async () => {
  for (const [mode, fallback] of [["revealSelection","revealAll"],["hideSelection","hideAll"]]) {
    const {run,doc,text,commands,ps,commits} = uxpHost();
    text.isBackgroundLayer = true;
    doc.selection = {get bounds() { throw new Error("no selection"); }};
    const play = ps.action.batchPlay;
    ps.action.batchPlay = async (batch:any[], options:any) => {
      assert.equal(options.modalBehavior,"execute");
      if (batch[0]._target?.[0]?._property === "background") text.isBackgroundLayer = false;
      return play(batch);
    };
    const result = await run("selection_mask",{action:"addMask",mode,layerId:7});
    assert.equal(result.mode,fallback);
    assert.equal(text.isBackgroundLayer,false);
    assert.deepEqual(commands.slice(-4).map(c => c._obj),["set","get","delete","make"]);
    assert.equal(commands.at(-1).using._value,fallback);
    assert.ok(commands.every(c => c._options.dialogOptions === "silent"));
    text.visible = false;
    await assert.rejects(run("manage_layer",{action:"stampVisible"}),{code:"PS_LAYER"});
    assert.equal(commands.filter(c => c._obj === "make").length,1);
    assert.deepEqual(commits,[true,false]);
  }
  const {run,text,commands} = uxpHost();
  text.isBackgroundLayer = true;
  await run("add_adjustment_layer",{kind:"vibrance",clipToLayer:true});
  assert.equal(commands.find(c => c._obj === "make").using.group,undefined);
  assert.ok(commands.some(c => c._obj === "groupEvent"));
});

test("Work can recover from no document, create and switch, and snapshot once per edited document", async () => {
  const trace:any[] = [];
  let active = 0;
  const runner = new AgentRunner({
    async photoshop(action,args,expected) {
      trace.push([action,expected]);
      if (action === "snapshot_create") return active ? {...baseline,layerIds:[active],documentId:active,snapshotName:args.snapshotName} : null;
      if (action === "list_fonts") return {matched:0};
      if (args.action === "listDocuments") return {documents:[]};
      if (args.action === "create") active++;
      if (args.action === "switchDocument") active = Number(args.documentId);
      return {documentId:active};
    },
    async comfdex() { throw new Error(); },
  });
  const create = call("ps_document",{action:"create",width:800,height:600});
  const edit = call("ps_document",{action:"resizeCanvas",width:500,height:500});
  const result = await runner.run(calls([
    edit,call("ps_list_fonts"),call("ps_document",{action:"listDocuments"}),create,
    call("ps_batch_play",{commands:[{_obj:"get",_target:[{_ref:"layer"}]}],readOnly:true}),
    edit,create,edit,call("ps_document",{action:"switchDocument",documentId:1}),edit,
  ]),input);
  assert.deepEqual(trace,[
    ["snapshot_create",undefined],["list_fonts",undefined],["document",undefined],
    ["document",undefined],["batch_play",1],["snapshot_create",1],["document",1],
    ["document",undefined],["snapshot_create",2],["document",2],["document",undefined],["document",1],
    ["group_turn",1],["group_turn",2],
  ]);
  assert.equal(result.toolLogs[0].ok,false);
  assert.ok(result.toolLogs.slice(1).every(log => log.ok));
  assert.equal(result.baseline?.documentId,1);
});

test("UXP lists installed fonts and documents with no canvas, creates and edits a poster, then switches by name or ID", async () => {
  const {ps,doc,commands,run,commits} = uxpHost();
  const app = ps.app;
  app.documents = [];
  app.activeDocument = null;
  app.fonts = [
    {name:"Title",postScriptName:"Book-Bold",family:"Book",style:"Bold"},
    {name:"Body",postScriptName:"Book-Regular",family:"Book",style:"Regular"},
    {name:"Sans",postScriptName:"Sans",family:"Other",style:"Light"},
  ];
  assert.deepEqual(await run("list_fonts",{query:"bOoK",limit:1}),{total:3,matched:2,fonts:[app.fonts[0]]});
  assert.equal((await run("list_fonts",{query:"-BOLD"})).matched,1);
  assert.equal((await run("list_fonts",{query:"body"})).matched,1);
  assert.deepEqual(await run("document",{action:"listDocuments"}),{documents:[],activeDocumentId:null});
  const play = ps.action.batchPlay;
  ps.action.batchPlay = async (batch:any[]) => {
    const c = batch[0];
    if (c._obj === "make" && c.using._obj === "document") {
      commands.push(c);
      app.documents.push(doc);
      app.activeDocument = doc;
      doc.resolution = c.using.resolution._value;
      return [{}];
    }
    if (c._obj === "canvasSize") Object.assign(doc,{width:c.width._value,height:c.height._value});
    return play(batch);
  };
  const made = await run("document",{action:"create",width:200,height:100,depth:16,fill:"solidColor",colorHex:"#102030"});
  assert.deepEqual(made,{documentId:4,name:"poster.psd",width:200,height:100,resolution:72});
  assert.equal(commands[0].using.fillColor.grain,32);
  assert.equal(commands[0].using.depth,16);
  assert.deepEqual(commits,[]);
  const resized = await run("document",{action:"resizeCanvas",width:400,height:280,anchor:"bottomLeft",colorHex:"#FF0000"});
  assert.equal(resized.width,400);
  assert.equal(commands[1].vertical._value,"bottom");
  assert.equal(commands[1].horizontal._value,"left");
  await run("document",{action:"resizeImage",width:200,resample:"bilinear"});
  assert.equal(commands[2].constrainProportions,true);
  assert.equal(commands[2].height,undefined);
  await run("document",{action:"crop",x:3,y:7,width:120,height:60,deletePixels:false});
  assert.equal(commands[3].to.bottom._value,67);
  assert.equal(commands[3].delete,false);
  await run("document",{action:"rotateCanvas",angle:-90});
  await run("document",{action:"rotateCanvas",flip:"vertical"});
  await run("document",{action:"flatten"});
  assert.deepEqual(commands.slice(4).map(c=>c._obj),["rotate","flip","flattenImage"]);
  assert.equal(commands[4].angle._value,-90);
  assert.equal(commands[5].axis._value,"vertical");
  app.documents.push({id:9,title:"other.psd",width:12,height:14});
  assert.equal((await run("document",{action:"switchDocument",name:"other.psd"})).documentId,9);
  assert.equal((await run("document",{action:"listDocuments"})).activeDocumentId,9);
  assert.equal((await run("document",{action:"switchDocument",documentId:4})).documentId,4);
  assert.deepEqual(commits,Array(6).fill(true));
});

test("UXP makes editable vector rectangles, rounded corners, stroke-only ellipses and lines", async () => {
  const {run,commands,doc} = uxpHost();
  const box = {x:1,y:2,width:80,height:50};
  for (const args of [
    {...box,kind:"rectangle"}, {...box,kind:"roundedRectangle",radius:8,fillHex:"#2200FF"},
    {...box,kind:"ellipse",strokeHex:"#123456"}, {kind:"line",x1:1,y1:2,x2:30,y2:15,lineWeight:6},
  ]) {
    const result = await run("create_shape",{...args,name:"Vector",opacity:85});
    assert.deepEqual(result,{layerId:doc.activeLayers[0].id,name:"Vector",kind:args.kind});
    assert.equal(doc.activeLayers[0].opacity,85);
  }
  const layers = commands.filter(c => c._obj === "make").map(c => c.using);
  assert.ok(layers.every(l => l._obj === "contentLayer" && l.type._obj === "solidColorLayer"));
  assert.equal(layers[0].type.color.red,204);
  assert.equal(layers[1].shape.topLeft._value,8);
  assert.equal(layers[2].strokeStyle.fillEnabled,false);
  assert.equal(layers[2].strokeStyle.strokeStyleLineWidth._value,2);
  assert.equal(layers[3].shape.width._value,6);
  assert.equal(layers[3].shape.end.horizontal._value,30);
});

test("ActionJSON supports creative commands, read-only get, silent override, and atomic failure", async () => {
  const {ps,run,commands,commits} = uxpHost();
  const get = {_obj:"get",_target:[{_ref:"layer",_id:7}]};
  assert.equal((await run("batch_play",{commands:[get],readOnly:true})).results[0].hasUserMask,true);
  assert.deepEqual(commits,[]);
  await run("batch_play",{commands:[
    {_obj:"transform",_options:{dialogOptions:"display"},width:{_unit:"percentUnit",_value:120}},
    {_obj:"liquify"},{_obj:"contentAwareFill"},{_obj:"channelMixer"},
  ]});
  assert.ok(commands.every(c=>c._options.dialogOptions === "silent"));
  ps.action.batchPlay = async () => [{},{_obj:"error",message:"native failure"}];
  await assert.rejects(run("batch_play",{commands:[get,{_obj:"warp"}]}),/native failure/);
  assert.deepEqual(commits,[true,false]);
  for (const _obj of ["AdobeScriptAutomation Scripts","JavaScript","open","save","export","quit","$Opn ","$save","placeEvent","play","close"]) {
    await assert.rejects(run("batch_play",{commands:[{_obj}]}),{code:"AGENT_ARGS"});
  }
  for (const args of [
    {commands:[{_obj:"transform"}],readOnly:true}, {commands:[]},{commands:Array(21).fill(get)},
    {commands:[{}]},{commands:[{_obj:"set",to:{_obj:"save"}}]},
    {commands:[{_obj:"set",to:{_path:"file:/C:/unsafe"}}]},
    {commands:[{_obj:"select",_target:[{_ref:"document",_id:8}]}]},
  ]) assert.throws(()=>validateTool("ps_batch_play",args),{code:"AGENT_ARGS"});
  assert.deepEqual(commits,[true,false]);
});

test("Poster tools enforce action-specific fields, numeric ranges, local paths and matching file types", () => {
  for (const args of [
    {action:"create",width:2.5,height:50},{action:"create",width:1,height:2,depth:12},
    {action:"resizeImage"},{action:"resizeCanvas",height:12},{action:"crop",width:100,height:50},
    {action:"rotateCanvas",flip:"vertical",angle:1},{action:"rotateCanvas",angle:361},
    {action:"switchDocument"},{action:"flatten",width:10},
  ]) assert.throws(()=>validateTool("ps_document",args),{code:"AGENT_ARGS"});
  assert.throws(()=>validateTool("ps_list_fonts",{limit:201}),{code:"AGENT_ARGS"});
  assert.throws(()=>validateTool("ps_create_shape",{kind:"line",x:1,y:2}),{code:"AGENT_ARGS"});
  assert.throws(()=>validateTool("ps_create_shape",{kind:"ellipse",x:1,y:2,width:5,height:5,fillHex:"123456"}),{code:"AGENT_ARGS"});
  for (const filePath of ["a.png","D:photo.png","D:/art/../file.png","C:\\Windows\\Temp\\x.png",
    "c:/PROGRAM FILES/x.png","D:/Program Files (x86)/x.png","D:/PROGRA~1/x.png","//server/foo.png",
    "C:/art/x.png:ads.png","C:/art/%2e%2e/x.png","C:/art/file.jsx","/System/a.png"]) {
    assert.throws(()=>validateTool("ps_place_image",{filePath}),{code:"AGENT_ARGS"});
    assert.throws(()=>validateTool("ps_export_document",{outputPath:filePath,format:"png"}),{code:"AGENT_ARGS"});
  }
  validateTool("ps_place_image",{filePath:"D:\\海报\\图 1.TIFF"});
  validateTool("ps_export_document",{format:"jpg",outputPath:"D:/art/图.jpeg"});
  assert.throws(()=>validateTool("ps_export_document",{format:"png",outputPath:"D:/art/图.jpg"}),{code:"AGENT_ARGS"});
});

test("UXP places via session token, centers cover on a placeholder and exports copies without accidental overwrite", async () => {
  const {ps,doc,text,commands,commits} = uxpHost();
  const fs = {
    getEntryWithUrl:async (url:string) => url.endsWith("/") ? {
      getEntries:async () => [{name:"out.png"}],
      createFile:async (name:string,options:any) => {
        assert.equal(options.overwrite,false);
        return {name};
      },
    } : {name:"in.jpg",isFile:true},
    createSessionToken:(file:any) => "token-" + file.name,
  };
  const run = (action:string,args:any) => uxpAgentAction(ps,action,args,4,fs);
  ps.constants.AnchorPosition = {MIDDLECENTER:"center"};
  ps.constants.ElementPlacement = {PLACEBEFORE:"before"};
  const play = ps.action.batchPlay, moves:any[] = [];
  ps.action.batchPlay = async (batch:any[]) => {
    if (batch[0]._obj === "placeEvent") {
      const layer:any = {id:20,bounds:{left:0,top:0,right:20,bottom:20},
        move:(target:any,pos:string)=>moves.push([target.id,pos]),
        scale(x:number,y:number) {
          moves.push([x,y]);
          this.bounds.right = 20*x/100;
          this.bounds.bottom = 20*y/100;
        },
        translate:(x:number,y:number)=>moves.push([x,y])};
      doc.activeLayers = [layer];
      doc.layers.push(layer);
    }
    return play(batch);
  };
  const placed = await run("place_image",{filePath:"D:/art/in.jpg",clipToLayerId:text.id,fitMode:"cover",name:"Hero"});
  assert.equal(placed.layerId,20);
  assert.deepEqual(moves,[[7,"before"],[200,200],[10,10]]);
  assert.equal(commands.find(c=>c._obj === "placeEvent").null._path,"token-in.jpg");
  assert.ok(commands.some(c=>c._obj === "groupEvent"));
  await assert.rejects(run("export_document",{outputPath:"D:/art/out.png",format:"png"}),/overwrite: true/);
  const saved:any[] = [];
  const save = (file:any,options:any,copy:boolean) => saved.push([file.name,options,copy]);
  doc.saveAs = {jpg:save,png:save,psd:save};
  let closed = 0;
  doc.duplicate = async () => {
    const copy = {id:8,saveAs:doc.saveAs,closeWithoutSaving() { closed++; ps.app.activeDocument = doc; }};
    ps.app.activeDocument = copy;
    return copy;
  };
  for (const format of ["jpg","png","psd","webp"]) {
    await run("export_document",{format,outputPath:"D:/art/out."+format,overwrite:format === "png"});
  }
  assert.equal(closed,2);
  assert.equal(ps.app.activeDocument,doc);
  assert.equal(commands.filter(c=>c._obj === "convertMode" && c.depth === 8).length,2);
  assert.deepEqual(saved,[["out.jpg",{quality:11},true],["out.png",{},true],["out.psd",{layers:true},true]]);
  const webp = commands.find(c=>c._obj === "save");
  assert.deepEqual([webp.in._path,webp.as._obj,webp.as.quality,webp.copy],["token-out.webp","WebPFormat",92,true]);
  assert.deepEqual(commits,[true]);
  await assert.rejects(uxpAgentAction(ps,"place_image",{filePath:"D:/art/in.jpg"},4,{}),{code:"PS_FILE"});
  assert.deepEqual(commits,[true,false]);
});

test("Desktop JSX converts ActionJSON recursively, returns get data, and rolls back failed batches", () => {
  const source = readFileSync(path.resolve("../desktop/native/photoshop.jsx"), "utf8");
  const jsx = source.slice(0,source.indexOf("var dialogs = app.displayDialogs;"));
  const log:any[] = [], effects:string[] = [];
  const doc:any = {id:4, name:"Design",activeHistoryState:"before",activeLayer:{id:7},resolution:72,
    width:{as:()=>80},height:{as:()=>100},layers:[]};
  const app:any = {documents:[],fonts:[{name:"Title",family:"Serif",postScriptName:"Serif-Bold",style:"Bold"}]};
  class Recorder {
    data:any[] = [];
    constructor() {
      return new Proxy(this,{get:(obj:any,key:string) => key.startsWith("put") ?
        (...args:any[]) => obj.data.push([key,...args]) : obj[key]});
    }
  }
  const host:any = {
    app, ActionDescriptor:Recorder,ActionReference:Recorder,ActionList:Recorder,
    DialogModes:{NO:0},DescValueType:{STRINGTYPE:1},charIDToTypeID:(s:string)=>"$"+s,
    stringIDToTypeID:(s:string)=>s,typeIDToStringID:(s:string)=>s,
    executeActionGet(ref:any) {
      log.push(ref.data);
      return {count:1,getKey:()=>"name",getType:()=>1,getString:()=>"Design"};
    },
    executeAction(event:string,d:any,mode:number) {
      assert.equal(mode,0);
      log.push([event,d.data]);
      if (event === "make" && !app.documents.length) {
        app.documents.push(doc);
        app.activeDocument = doc;
      } else if (event === "make") doc.activeLayer = {id:8,name:"Rect"};
      if (event === "warp") {
        doc.activeHistoryState = "modified";
        throw new Error("rejected");
      }
    },
  };
  runInNewContext(jsx,host);
  doc.suspendHistory = (_name:string,expression:string) => {
    effects.push(expression);
    host.agentInHistory();
  };
  // Convert literals in the JSX realm so instanceof Array behaves like ExtendScript.
  const invoke = (action:string,args:any,command?:any) =>
    runInNewContext("agentDispatch("+JSON.stringify({action,args,command})+")",host);
  assert.equal(invoke("list_fonts",{query:"serif"}).matched,1);
  assert.equal(invoke("document",{action:"listDocuments"}).activeDocumentId,null);
  const create = {action:"create",width:80,height:100};
  assert.equal(invoke("document",create,documentCommand(create)).documentId,4);
  assert.ok(JSON.stringify(log[0]).includes("RGBColorMode"));
  const get = {_obj:"get",_target:[{_ref:"property",_property:"name"},{_ref:"layer",_id:7}]};
  assert.equal(invoke("batch_play",{commands:[get],readOnly:true}).results[0].name,"Design");
  assert.deepEqual(log[1],[["putProperty","property","name"],["putIdentifier","layer",7]]);
  assert.equal(effects.length,0);
  const shape = {kind:"rectangle",x:0,y:4,width:40,height:20};
  assert.equal(invoke("create_shape",shape,shapeCommand(shape)).layerId,8);
  assert.match(JSON.stringify(log[2]),/strokeStyle/);
  invoke("batch_play",{commands:[{_obj:"$Trnf",_target:[{_ref:"layer",_name:"Title"}],
    angle:{_unit:"angleUnit",_value:10.5},mode:{_enum:"blendMode",_value:"screen"},
    values:[1,true,"test",{_obj:"point",x:2.5}]}]});
  const trace = JSON.stringify(log[3]);
  for (const key of ["$Trnf","putName","putUnitDouble","putEnumerated","putList","putObject","putDouble"])
    assert.ok(trace.includes(key));
  assert.throws(()=>invoke("batch_play",{commands:[{_obj:"warp"}]}),/rejected/);
  assert.equal(doc.activeHistoryState,"before");
  assert.equal(effects.length,3);
});

test("Desktop JSX places a smart object, fits the placeholder, and exports copies with overwrite protection", () => {
  const source = readFileSync(path.resolve("../desktop/native/photoshop.jsx"),"utf8");
  const rect = (...values:number[]) => values.map(n=>({as:()=>n}));
  const saved:any[] = [], files = new Set(["D:/art/in.jpg","D:/art/out.png"]);
  const moves:any[] = [];
  const doc:any = {
    id:5, bitsPerChannel:8,
    saveAs:(file:any,options:any,copy:boolean) => { files.add(file.name); saved.push([file.name,options,copy]); },
  };
  const placeholder = {id:3,parent:doc,bounds:rect(10,20,50,40),isBackgroundLayer:true};
  doc.activeLayer = placeholder;
  doc.layers = [placeholder];
  class Descriptor {
    file:any;
    putPath(_key:string,file:any) { this.file = file; }
    putEnumerated() {}
    putBoolean() {}
    putObject() {}
    putInteger() {}
  }
  const context:any = {
    File: class {
      parent = {exists:true};
      constructor(public name:string) {}
      get exists() { return files.has(this.name); }
    },
    JPEGSaveOptions:class {},PNGSaveOptions:class {},PhotoshopSaveOptions:class {},
    Extension:{LOWERCASE:1},BitsPerChannelType:{SIXTEEN:16},DialogModes:{NO:0},
    AnchorPosition:{MIDDLECENTER:1},ActionDescriptor:Descriptor,doc,
    stringIDToTypeID:(s:string)=>s,charIDToTypeID:(s:string)=>s,
    executeAction(event:string,d:Descriptor) {
      if (event === "placeEvent") {
        assert.equal(d.file.name,"D:/art/in.jpg");
        const placed:any = {id:4,bounds:rect(0,0,10,10),
          resize(x:number,y:number) { moves.push([x,y]); this.bounds = rect(0,0,x/10,y/10); },
          translate(x:number,y:number) { moves.push([x,y]); }};
        doc.layers.unshift(placed);
        doc.activeLayer = placed;
      } else if (event === "save") files.add(d.file.name);
      else assert.fail(event);
    },
  };
  runInNewContext(source.slice(0,source.indexOf("var dialogs = app.displayDialogs;")),context);
  context.placeImage(doc,{filePath:"D:/art/in.jpg",clipToLayerId:3,name:"Hero"});
  assert.equal(placeholder.isBackgroundLayer,false);
  assert.equal(doc.activeLayer.grouped,true);
  assert.deepEqual(moves,[[200,200],[20,20]]);
  assert.throws(()=>context.exportDocument(doc,{format:"png",outputPath:"D:/art/out.png"}),/overwrite: true/);
  for (const format of ["jpg","png","psd","webp"]) {
    const outputPath = "D:/art/out."+format;
    context.exportDocument(doc,{outputPath,format,overwrite:format === "png"});
    assert.ok(files.has(outputPath));
  }
  assert.ok(saved.every(([, ,copy]) => copy));
  assert.equal(saved[0][1].quality,11);
  assert.equal(saved[2][1].layers,true);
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
      if (action === "snapshot_create") return {...baseline,layerIds:[3],snapshotName:args.snapshotName};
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
    "edit_text_layer","comfdex_run_local_tool","comfdex_run_cloud_image","group_turn"]);
  assert.equal(events.filter(e => e.phase === "baseline").length,1);
  assert.equal(events.filter(e => e.phase === "tool").length,12);
  assert.deepEqual(result.toolLogs.map(t => t.ok),[true,true,true,true,true,false]);
  assert.equal(result.baseline?.documentId,4);
  assert.deepEqual(await runner.rollback(result.baseline!),{restored:true,documentId:4,
    snapshotName:result.baseline!.snapshotName});
  assert.equal(actions.pop(),"snapshot_restore");
});
test("Work groups once at the tool cap, sanitizes the last request and preserves answers on failure", async () => {
  for (const text of ["\n调色 / 人像:*?" + "🌸".repeat(50), "\0<>?"]) {
    const actions:string[] = [];
    const runner = new AgentRunner({
      async photoshop(action,args,id) {
        actions.push(action);
        if (action === "snapshot_create") return {...baseline,layerIds:[7,8]};
        if (action === "group_turn") {
          assert.equal(id,4);
          assert.deepEqual(args.before,[7,8]);
          assert.equal(args.name,text.includes("人像") ? "调色 人像 " + "🌸".repeat(26) : "AI 作业");
          throw new Error("文档已关闭");
        }
        return {layerId:9};
      },
      async comfdex() { assert.fail(); },
    });
    const result = await runner.run(calls([call("ps_manage_layer",{action:"createGroup"})]),
      {...input,maxToolCalls:1,messages:[...input.messages,{role:"user",text}]});
    assert.deepEqual(actions,["snapshot_create","manage_layer","group_turn"]);
    assert.equal(result.text,"done");
    assert.equal(result.limitReached,true);
    assert.equal(result.toolLogs.at(-1)?.summary,"文档已关闭");
    assert.equal(result.toolLogs.at(-1)?.ok,false);
    assert.ok(!("layerIds" in result.baseline!));
  }
});

test("Chat dispatch leaves Photoshop untouched even for a tool-shaped reply", async () => {
  const host:any = {URL,Uint8Array,setTimeout,clearTimeout,require:()=>({})};
  runInNewContext(readFileSync("../Comfdex/host.js","utf8"),host);
  const data = defaultState();
  data.config.cliBridge!.enabled = true;
  host.loadState = async () => data;
  const body = JSON.stringify({toolCalls:[call("ps_manage_layer",{action:"createGroup"})]});
  host.cliBridge = () => ({run:async () => body});
  const actions:string[] = [];
  host.agent.host.photoshop = async (name:string) => actions.push(name);
  const result = await host.dispatch("api.chat",{...input,id:"cli",modelId:"codex",mode:"chat"},()=>{});
  assert.equal(result.text,body);
  assert.deepEqual(actions,[]);
});

const rootLayer = (id:number, clipped=false, group=false):TurnLayer => ({id,clipped,group});
test("Work plans only surviving new roots, with no empty or nested wrapper and safe clipping boundaries", () => {
  const old = rootLayer(1), child = rootLayer(2), group = rootLayer(3,false,true);
  assert.equal(planTurnGroup([child,old],[1,2,9]),null);
  assert.equal(planTurnGroup([group,old],[1]),null);
  assert.deepEqual(planTurnGroup([child,old],[1])?.children,[child]);
  const clipped = planTurnGroup([rootLayer(5,true),rootLayer(4,true),old],[1])!;
  assert.equal(clipped.clipGroup,true);
  assert.deepEqual(clipped.outer.slice(1),[old]);
  assert.deepEqual(clipped.children,[rootLayer(5),rootLayer(4)]);
  assert.throws(()=>planTurnGroup([group,rootLayer(5,true),old],[1]),/剪贴/);
  assert.throws(()=>planTurnGroup([rootLayer(1,true),child],[1]),/剪贴/);
});

test("UXP Work uses one modal history step, exact selection order, masks and Pass Through, restores focus and rolls back reordering", async () => {
  for (const fault of ["none","reverse","unclip"]) {
    const {ps,doc,run,commits} = uxpHost();
    const previous = {id:5};
    ps.app.documents.push(previous);
    ps.app.activeDocument = previous;
    ps.constants.BlendMode.PASSTHROUGH = "passThrough";
    const mask = {id:14,kind:"adjustment",grouped:true,hasUserMask:true};
    const base = {id:12,kind:"pixel"};
    const old = doc.layers[0];
    const nested = {id:13,kind:"group",layers:[{id:9}]};
    doc.layers = [mask,base,nested,old];
    const selected:number[] = [];
    const group:any = {id:16,kind:"group"};
    ps.action.batchPlay = async (batch:any[]) => batch.map(command => {
      assert.equal(ps.app.activeDocument.id,4);
      const ref = command._target[0];
      if (command._obj === "get") return {group:ref._id === mask.id && !(fault === "unclip" && group.layers)};
      if (command._obj === "select") {
        assert.equal(command.makeVisible,false);
        assert.equal(command.selectionModifier?._value,selected.length ? "addToSelection" : undefined);
        selected.push(ref._id);
      } else if (command._obj === "make") {
        assert.equal(ref._ref,"layerSection");
        assert.equal(command.from._value,"targetEnum");
        group.layers = fault === "reverse" ? [nested,base,mask] : [mask,base,nested];
        doc.activeLayers = [group];
        doc.layers = [group,old];
      }
      return {};
    });
    const attempt = run("group_turn",{before:[6,7],name:"调色"},4);
    if (fault !== "none") await assert.rejects(attempt,/顺序|剪贴/);
    else {
      assert.equal((await attempt).layerId,16);
      assert.equal(group.name,"调色");
      assert.equal(group.blendMode,"passThrough");
      assert.equal(group.layers[0].hasUserMask,true);
    }
    assert.deepEqual(selected,[14,12,13]);
    assert.deepEqual(commits,[fault === "none"]);
    assert.equal(ps.app.activeDocument,previous);
    ps.app.documents = [previous];
    await assert.rejects(run("group_turn",{before:[6]},4),{code:"PS_DOCUMENT_CHANGED"});
  }
});

// Photoshop releases only the bottom adjustment on make. Clipping the new
// group can also reset its blend mode, so a pre-clipping assignment won't do.
function clippedAdjustments(count: number) {
  const old = {id:7,typename:"ArtLayer",kind:"pixel"};
  const layers = Array.from({length:count}, (_, i) => ({
    id:8 + count - i, typename:"ArtLayer", kind:"adjustment",
  }));
  const group = {id:15,typename:"LayerSet",kind:"group",layers,blendMode:"normal",name:""};
  const doc:any = {id:4,layers:[...layers,old],activeHistoryState:"before"};
  const clipped = new Set(layers.map(layer => layer.id));
  const events:string[] = [];
  function execute(cmd:any) {
    const id = cmd._target[0]._id;
    if (cmd._obj === "get") return {group:clipped.has(id)};
    events.push(cmd._obj);
    if (cmd._obj === "make") {
      assert.equal(cmd._target[0]._ref,"layerSection");
      doc.activeLayer = group;
      doc.activeLayers = [group];
      doc.layers = [group,old];
      clipped.delete(layers[count - 1].id);
    } else if (cmd._obj === "groupEvent") {
      assert.equal(id,group.id);
      clipped.add(id);
      group.blendMode = "normal";
    } else if (cmd._obj === "ungroup") {
      assert.ok(clipped.delete(id));
    }
    return {};
  }
  function verify() {
    assert.deepEqual(events,[...Array(count).fill("select"),"make","groupEvent",...Array(count - 1).fill("ungroup")]);
    assert.deepEqual([...clipped],[group.id]);
    assert.equal(group.name,"提亮");
    assert.equal(group.blendMode,"passThrough");
  }
  return {doc,group,clipped,execute,verify};
}

test("UXP transfers clipping from all new adjustments to the Pass Through group", async () => {
  for (const count of [1,2,3]) {
    const {ps,run,commits} = uxpHost();
    const {doc,group,execute,verify} = clippedAdjustments(count);
    ps.app.documents = [doc];
    ps.app.activeDocument = doc;
    ps.constants.BlendMode.PASSTHROUGH = "passThrough";
    ps.action.batchPlay = async (batch:any[]) => batch.map(execute);
    assert.equal((await run("group_turn",{before:[7],name:"提亮"},4)).layerId,group.id);
    verify();
    assert.deepEqual(commits,[true]);
  }
});

for (const count of [1,2,3]) test("Desktop JSX transfers clipping from " + count + " adjustment(s) and restores document and history", () => {
  const source = readFileSync("../desktop/native/photoshop.jsx","utf8");
  const {doc,group,clipped,execute,verify} = clippedAdjustments(count);
  const previous = {id:5}, app = {documents:[doc,previous],activeDocument:previous};
  const host:any = {app,BlendMode:{PASSTHROUGH:"passThrough"},
    charIDToTypeID:String,stringIDToTypeID:String,
    ActionReference:class { id=0; putIdentifier(_:string,id:number){this.id=id;} },
    executeActionGet:(ref:any)=>({hasKey:()=>true,getBoolean:()=>clipped.has(ref.id)}),
  };
  runInNewContext(source.slice(0,source.indexOf("var dialogs = app.displayDialogs;")),host);
  host.activeId = () => app.activeDocument.id;
  host.executeJson = execute;
  doc.suspendHistory = (_name:string,expression:string) => {
    assert.equal(expression,"agentInHistory()");
    doc.activeHistoryState = "after";
    host.agentInHistory();
  };
  const invoke = (action:string,args={}) => host.agentDispatch({action,args,documentId:4});
  const plan = planTurnGroup(invoke("turn_layers"),[7])!;
  assert.equal(invoke("group_turn",{...plan,name:"提亮"}).layerId,group.id);
  verify();
  assert.equal(app.activeDocument,previous);
  doc.activeHistoryState = "before";
  assert.throws(()=>invoke("group_turn",plan),/顺序|数量/);
  assert.equal(doc.activeHistoryState,"before");
  assert.equal(app.activeDocument,previous);
  app.documents = [previous];
  assert.throws(()=>invoke("turn_layers"),/关闭/);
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

test("UXP Camera Raw applies smart filter with basic, HSL, split toning, detail and grain keys", async () => {
  const {run,doc,commands,commits} = uxpHost();
  const result = await run("camera_raw",{
    stampVisible:true, name:"Film Grade", temperature:8, tint:-3, exposure:0.35,
    contrast:14, highlights:-25, shadows:18, whites:6, blacks:-8,
    texture:-4, clarity:8, dehaze:5, vibrance:10, saturation:-6,
    hslHue:{red:5, green:20}, hslSaturation:{orange:-8}, hslLuminance:{blue:-15},
    shadowHue:195, shadowSaturation:18, highlightHue:42, highlightSaturation:12, colorBalance:-5,
    sharpening:35, luminanceNoiseReduction:15, colorNoiseReduction:20,
    grainAmount:16, grainSize:30, grainRoughness:45, vignetteAmount:-10, opacity:85,
  });
  assert.equal(result.smartFilter,true);
  assert.equal(result.name,"Film Grade");
  assert.equal(doc.activeLayers[0].kind,"smartObject");
  assert.equal(doc.activeLayers[0].opacity,85);
  const acr = commands.find(c => c._obj === "Adobe Camera Raw Filter");
  assert.ok(acr);
  assert.equal(acr.$CMod,"Filter");
  assert.deepEqual(acr.$WBal,{_enum:"$WBal",_value:"$Cst "});
  assert.equal(acr.$Ex12,0.35);
  assert.equal(acr.$Temp,8);
  assert.equal(acr.$CrTx,-4);
  assert.equal(acr.$HA_R,5);
  assert.equal(acr.$HA_G,20);
  assert.equal(acr.$SA_O,-8);
  assert.equal(acr.$LA_B,-15);
  assert.equal(acr.$STSH,195);
  assert.equal(acr.$Shrp,35);
  assert.equal(acr["$LNR "],15);
  assert.equal(acr.$Grna,16);
  assert.equal(acr.$PCVA,-10);
  await assert.rejects(run("camera_raw",{layerId:7}),{code:"PS_ACR"});
  assert.deepEqual(commits,[true,false]);
});

test("UXP applies native filters, lists/plays actions, edits masks, layer styles and batches layers", async () => {
  const {run,ps,text,commands,commits} = uxpHost();
  const played:string[] = [];
  ps.app.actionTree = [{name:"Retouch4me",actions:[{name:"Heal",play:async () => played.push("Heal")}]}];
  ps.constants.BlendMode.SOFTLIGHT = "softLight";

  const listed = await run("list_actions");
  assert.deepEqual(listed,{sets:[{name:"Retouch4me",actions:["Heal"]}]});

  const act = await run("play_action",{actionSet:"Retouch4me",actionName:"Heal",layerId:7});
  assert.equal(act.played,true);
  assert.deepEqual(played,["Heal"]);

  const hp = await run("apply_filter",{kind:"highPass",layerId:7,radius:2.2,blendMode:"softLight",opacity:45});
  assert.equal(hp.kind,"highPass");
  assert.equal(commands.find(c => c._obj === "highPass")?.radius._value,2.2);

  await run("selection_mask",{action:"selectSubject"});
  await run("selection_mask",{action:"feather",radius:12});
  await run("selection_mask",{action:"addMask",layerId:7,mode:"revealSelection"});
  assert.ok(commands.some(c => c._obj === "autoCutout"));
  assert.ok(commands.some(c => c._obj === "feather" && c.radius._value === 12));

  const styled = await run("layer_style",{
    layerId:7,
    dropShadow:{colorHex:"#112233",opacity:35,distance:8,size:20},
    stroke:{colorHex:"#FFFFFF",size:2,position:"outside"},
  });
  assert.equal(styled.styled,true);
  const fx = commands.find(c => c._obj === "set" && c._target?.[0]?._property === "layerEffects");
  assert.equal(fx.to.dropShadow.color.red,0x11);
  assert.equal(fx.to.frameFX.size._value,2);

  const editedAdj = await run("edit_adjustment_layer",{layerId:7,kind:"vibrance",vibrance:18,saturation:-5,opacity:70});
  assert.equal(editedAdj.edited,true);
  assert.equal(text.opacity,70);

  const batch = await run("batch_layers",{operations:[
    {action:"rename",layerId:7,name:"Headline"},
    {action:"set",layerId:7,opacity:90},
    {action:"stampVisible",name:"Merged"},
  ]});
  assert.equal(batch.results.length,3);
  assert.equal(text.name,"Headline");
  assert.equal(text.opacity,90);
  assert.ok(commits.every(Boolean));
});

test("zero-config web search parses results, falls back across engines, and blocks SSRF on fetch", async () => {
  const bingHtml = `<ol><li class="b_algo"><h2><a href="https://example.org/color">Film Color Guide</a></h2><div class="b_caption"><p>Warm shadows &amp; subtle grain.</p></div></li></ol>`;
  assert.deepEqual(parseBingResults(bingHtml,5),[{
    title:"Film Color Guide",url:"https://example.org/color",snippet:"Warm shadows & subtle grain.",
  }]);
  const ddgHtml = `<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.net%2Fposter">Swiss Grid</a><a class="result__snippet">Editorial typography</a>`;
  assert.deepEqual(parseDuckDuckGoResults(ddgHtml,5),[{
    title:"Swiss Grid",url:"https://example.net/poster",snippet:"Editorial typography",
  }]);

  const seenUrls:string[] = [];
  const searchRes = await runWebSearch("胶片调色",4,undefined,async url => {
    seenUrls.push(String(url));
    if (String(url).includes("bing.com")) return new Response("blocked",{status:503});
    return new Response(ddgHtml,{status:200,headers:{"content-type":"text/html"}});
  });
  assert.equal(searchRes.engine,"DuckDuckGo");
  assert.equal(searchRes.results[0].url,"https://example.net/poster");
  assert.ok(seenUrls.some(u => u.includes("cn.bing.com")));

  assert.throws(() => validatePublicWebUrl("http://127.0.0.1:8188"),{code:"WEB_URL"});
  assert.throws(() => validatePublicWebUrl("https://localhost/secret"),{code:"WEB_URL"});
  assert.throws(() => validatePublicWebUrl("https://192.168.1.5/admin"),{code:"WEB_URL"});
  assert.throws(() => validatePublicWebUrl("file:///C:/Windows/win.ini"),{code:"WEB_URL"});

  const fetched = await runWebFetch("https://example.org/guide",500,undefined,async () =>
    new Response(`<html><head><title>Color &amp; Tone</title><script>evil()</script></head><body><h1>Header</h1><p>${"Clean editorial text for photographers and designers. ".repeat(15)}</p></body></html>`,
      {status:200,headers:{"content-type":"text/html; charset=utf-8"}}));
  assert.equal(fetched.title,"Color & Tone");
  assert.equal(fetched.truncated,true);
  assert.doesNotMatch(fetched.content,/evil/);
  assert.equal(stripHtmlToText("<p>A</p><p>B</p>").text,"A\nB");

  await assert.rejects(runWebFetch("https://example.org/redir",500,undefined,async () =>
    new Response("",{status:302,headers:{location:"http://127.0.0.1:8188/prompt"}})),{code:"WEB_URL"});
});

test("Work raises tool limit past 24, runs graceful no-tools summary on cap, and toggles web tools", async () => {
  assert.ok(DEFAULT_MAX_TOOL_CALLS >= 60);
  assert.ok(getAgentTools(true).some(t => t.name === "web_search"));
  assert.ok(!getAgentTools(false).some(t => t.name === "web_search"));
  validateTool("ps_camera_raw",{temperature:5,hslHue:{orange:-4}});
  validateTool("web_search",{query:"Portra 400"});

  let webCalls = 0;
  const runner = new AgentRunner({
    async photoshop(action) {
      if (action === "scene_inspect") return {id:4,name:"doc",width:100,height:100};
      return {dataUrl:png,width:10,height:10,documentId:4};
    },
    async comfdex() { return {ok:true}; },
    async web(name) { webCalls++; return {engine:"Bing CN",results:[{title:name,url:"https://example.org",snippet:"ok"}]}; },
  });

  // 28 consecutive calls exceed old 24 cap cleanly.
  let remaining = 28;
  const longResult = await runner.run({
    async executeToolStep(step) {
      if (remaining-- > 0) return {text:"",toolCalls:[{id:"c"+remaining,name:"ps_capture_preview",arguments:{}}]};
      // Verify older preview images were compacted so vision budget stays bounded.
      const toolImages = step.messages.reduce((n,m) => n + (m.role === "tool" ? (m.images?.length ?? 0) : 0),0);
      assert.ok(toolImages <= 6, `expected <=6 compacted tool previews, got ${toolImages}`);
      return {text:"completed 28 calls",toolCalls:[]};
    },
  },{...input,vision:true,webEnabled:true});
  assert.equal(longResult.toolLogs.length,28);
  assert.equal(longResult.text,"completed 28 calls");
  assert.equal(longResult.limitReached,undefined);

  // Hitting cap triggers a final tools=[] summary turn and sets limitReached=true.
  const toolCounts:number[] = [];
  const capped = await runner.run({
    async executeToolStep(step) {
      toolCounts.push(step.tools.length);
      if (step.tools.length === 0) return {text:"已完成 3 步，剩余 1 步可继续。",toolCalls:[]};
      return {text:"",toolCalls:[{id:"w"+toolCounts.length,name:"web_search",arguments:{query:"test"}}]};
    },
  },{...input,vision:true,webEnabled:true,maxToolCalls:3});
  assert.equal(capped.toolLogs.length,3);
  assert.equal(webCalls,3);
  assert.equal(capped.limitReached,true);
  assert.equal(capped.text,"已完成 3 步，剩余 1 步可继续。");
  assert.equal(toolCounts[toolCounts.length-1],0);
});

test("builtin aesthetic library contains 6 skills and chat cache accepts webSearch & limitReached", () => {
  assert.equal(aestheticSkills.length,6);
  assert.equal(promptBuiltinSkills.length,9);
  assert.equal(builtinSkills.length,15);
  assert.ok(aestheticSkills.every(s => s.category === "aesthetic" && s.content.length > 200));
  const conv = {...newConversation(),mode:"work" as const,webSearch:false,messages:[
    {id:"u1",role:"user" as const,images:[],text:"grade"},
    {id:"a1",role:"assistant" as const,mode:"work" as const,images:[],text:"summary",limitReached:true,
      toolLogs:Array.from({length:120},(_,i) => ({name:"ps_camera_raw",label:"ACR",ok:true,summary:"step "+i}))},
  ]};
  const cache = {...emptyChatCache(),activeId:conv.id,conversations:[conv]};
  const validated = validateChatCache(cache);
  assert.equal(validated.conversations[0].webSearch,false);
  assert.equal(validated.conversations[0].messages[1].limitReached,true);
  assert.equal(validated.conversations[0].messages[1].toolLogs?.length,120);
});

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CHAT_CACHE_FILE, chatContext, emptyChatCache, formatWorkTurnMemory, newConversation, validateChatCache,
  type ChatProgress } from "../../src/core/prompt-chat";
import { ApiDiscoveryAdapter, type ToolCall, type ToolStep } from "../../src/services/api-center";
import { AgentRunner, DEFAULT_MAX_TOOL_CALLS } from "../../src/host/agent";
import { withModelReconnect } from "../../src/host/model-reconnect";
import { PreviewHistory } from "../../src/host/agent-vision";
import { encodePng } from "../../src/core/image-input";
import { checkLocalWorkflow, glowRequest, listCapabilities, readLocalImageBytes, runLocalComfy } from "../../src/host/agent-jobs";
import { classifyImageSource, documentCommand, shapeCommand, getAgentTools, validateTool, transformCommand, frequencyCommand } from "../../src/host/agent-tools";
import { normalizeRelightRequest, renderRelightLayerPair } from "../../src/core/relight-render";
import { extractScreenLayer } from "../../src/core/layer-extract";
import { brushBounds, sampleClusters, retouchBounds, renderRetouch, sampleColors, strokeCoverage } from "../../src/core/retouch";
import { expandFontQueries, filterAndFormatFonts } from "../../src/core/fonts";
import { planCrossDocumentColor } from "../../src/desktop/natural-color";
import { AppError } from "../../src/core/errors";
import { perspectiveBounds, projectPatch } from "../../src/core/perspective";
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
    assert.equal(targetSize.width,disposed === 0 ? 2048 : 1024);
    return {imageData:{...targetSize,components:3,dispose() { disposed++; },getData() {
      if (!layerID) throw Error("reference failed");
      return new Uint8Array(targetSize.width * targetSize.height * 3);
    }}};
  }};
  const preview = await run("capture_preview",{layerId:7});
  assert.deepEqual([preview.documentId,preview.width,preview.height],[4,2048,100]);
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
      assert.deepEqual(body.messages[3].content[0].image_url, {url:png,detail:"high"});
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
  data.config.networkProxy = "http://127.0.0.1:17891";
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
test("UXP detail crop is bounded without editing the selection, shape selections use native modes", async () => {
  const {run, ps, doc, commits} = uxpHost();
  doc.width = 4000; doc.height = 3000;
  const original = doc.selection.bounds;
  ps.imaging = {getPixels({sourceBounds,targetSize}:any) {
    assert.deepEqual(sourceBounds,{left:2200,top:1800,right:4000,bottom:1900});
    assert.deepEqual(targetSize,{width:1800,height:100});
    return {imageData:{...targetSize,components:4,dispose(){},getData:()=>new Uint8Array(1800*100*4)}};
  }};
  const region = {x:2200,y:1800,width:2100,height:100};
  const detail = await run("capture_preview",{region,maxSide:2048});
  assert.deepEqual(detail.area,{...region,width:1800});
  assert.equal(doc.selection.bounds,original);
  assert.deepEqual(commits,[]);
  for (const args of [{region,selection:true},{region,maxSide:2049},{region:{...region,width:0}}])
    assert.throws(()=>validateTool("ps_capture_preview",args),{code:"AGENT_ARGS"});
  const points = [{x:1,y:1},{x:2,y:5},{x:7,y:2}];
  assert.throws(()=>validateTool("ps_selection_mask",{action:"polygonSelection",points:points.map(p=>({...p,y:1}))}));
  ps.constants.SelectionType = {EXTEND:1, DIMINISH:2, INTERSECT:3, REPLACE:4};
  const selections:any[] = [];
  for (const key of ["selectPolygon","selectEllipse","selectRectangle"])
    doc.selection[key] = (geometry:any,mode:number)=>selections.push([key,geometry,mode]);
  await run("selection_mask",{action:"polygonSelection",points,combine:"add"});
  await run("selection_mask",{action:"ellipseSelection",...region,combine:"subtract"});
  await run("selection_mask",{action:"rectSelection",...region,combine:"intersect"});
  assert.deepEqual(selections.map(([fn,,mode])=>[fn,mode]),[["selectPolygon",1],["selectEllipse",2],["selectRectangle",3]]);
  assert.deepEqual(selections[0][1],points);
  assert.deepEqual(selections[1][1],{top:1800,left:2200,bottom:1900,right:4300});
  assert.deepEqual(commits,[true,true,true]);
});

function comparisonFrame(tone:number) {
  const image = encodePng(Uint8Array.of(0,0,0,255,tone,tone,tone,255),2,1,4);
  return {documentId:4, canvasWidth:900, canvasHeight:800, width:2, height:1,
    area:{x:20,y:30,width:40,height:20}, maxSide:1024,
    dataUrl:"data:image/png;base64," + Buffer.from(image).toString("base64")};
}
test("Work compares the same region and layer in order, respecting vision and upload permissions", async () => {
  for (const [vision,uploadConsent] of [[true,true],[false,true],[true,false]]) {
    const frames = [comparisonFrame(0),comparisonFrame(255)];
    let n=0;
    const runner = new AgentRunner({
      async photoshop(action,args,id) {
        assert.equal(action,"capture_preview");
        if (n) {
          assert.equal(id,4);
          assert.deepEqual(args,{layerId:7,region:frames[0].area,maxSide:1024});
        }
        return {...frames[n++],path:"private"};
      },
      async comfdex(){assert.fail();}
    });
    const model = calls([call("ps_capture_preview",{layerId:7,selection:true})],[call("ps_compare_preview",{previewId:1})]);
    let seen = false;
    const result = await runner.run({async executeToolStep(step) {
      const last = step.messages.at(-1)!;
      if (last.name==="ps_compare_preview") {
        seen = true;
        const report = JSON.parse(last.text);
        assert.doesNotMatch(last.text,/private|base64/);
        assert.deepEqual(last.images,vision && uploadConsent ? frames.map(f=>f.dataUrl) : undefined);
        assert.equal(report.changedPercent,uploadConsent ? 50 : undefined);
        if (uploadConsent) {
          assert.deepEqual(report.nearWhitePercent,[0,50]);
          assert.deepEqual(report.changedBounds,{x:40,y:30,width:20,height:20});
        }
      }
      return model.executeToolStep();
    }},{...input,vision,uploadConsent});
    assert.ok(seen);
    assert.equal(result.baseline,undefined);
    assert.ok(result.toolLogs.every(l=>l.ok));
  }
});
test("comparison rejects stale previews, switched documents and resized canvases", () => {
  const history = new PreviewHistory();
  const frame = comparisonFrame(10);
  for (let i=0;i<5;i++) history.remember(frame);
  assert.throws(()=>history.get(1,4),/过期/);
  assert.throws(()=>history.get(2,5),/另一份/);
  assert.throws(()=>history.compare(history.get(2,4),{...frame, canvasHeight:999},true),/尺寸/);
  assert.throws(()=>new PreviewHistory().get(2,4),/过期/);
});
test("Work preflight checks model options and memory without submitting or leaking server arguments", async () => {
  const state = defaultState();
  state.basicWorkflows["white-studio"] = {name:"test",text:JSON.stringify({
    1:{class_type:"LoadImage",inputs:{image:""}},
    2:{class_type:"Loader",inputs:{model:"missing.safetensors"}},
    3:{class_type:"SaveImage",inputs:{images:["1",0]}}
  })};
  const client = new ComfyClient("http://localhost:8190","check",async (url,init)=>{
    assert.equal(init?.method ?? "GET","GET");
    if (url.endsWith("/system_stats")) return Response.json({
      system:{argv:["private"]},devices:[{type:"cuda",vram_total:16777216,vram_free:1048576}],
    });
    assert.ok(url.endsWith("/object_info"));
    return Response.json({LoadImage:{output:["IMAGE"]},Loader:{input:{required:{model:[["available.safetensors"]]}}},SaveImage:{output_node:true}});
  });
  const report = await checkLocalWorkflow(state,client,{toolId:"white-studio"});
  assert.equal(report.valid,false);
  assert.match(report.errors.join(" "),/模型或选项/);
  assert.doesNotMatch(JSON.stringify(report),/private|尚未选择输入图片/);
  assert.equal(report.devices[0].freeMiB,1);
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
test("Work stop cancels the exact running job synchronously between polls and handles rejection once", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const wait = awaitAgentJob("1", () => [{ id:"1", toolId:"upscale", status:"running", message:"" }],
    async () => { calls.push("stop"); throw new Error("offline"); }, controller.signal);
  controller.abort();
  const immediate = calls.length;
  await assert.rejects(wait, {code:"CHAT_STOPPED"});
  assert.equal(immediate, 1);
  assert.deepEqual(calls, ["stop"]);
});

test("Work stop does not interrupt a Photoshop write or report success after abort", async () => {
  const controller = new AbortController();
  let writing = true, calls = 0;
  const wait = awaitAgentJob("1", () => [{ id:"1", toolId:"upscale", status:writing ? "writing" : "completed", message:"" }],
    () => { calls++; }, controller.signal);
  controller.abort();
  writing = false;
  await assert.rejects(wait, {code:"CHAT_STOPPED"});
  assert.equal(calls, 0);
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

test("retouch engine samples colors and renders paint, dodge/burn, clone, heal, smooth/sharpen and warps in 8/16-bit", () => {
  const w = 60, h = 60;
  const makePixels = (sixteen = false) => {
    const arr = sixteen ? new Uint16Array(w * h * 4) : new Uint8Array(w * h * 4);
    const max = sixteen ? 65535 : 255;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const k = (y * w + x) * 4;
        const base = Math.round(((100 + x) / 255) * max);
        arr[k] = base;
        arr[k + 1] = Math.round(((120 + y) / 255) * max);
        arr[k + 2] = Math.round((140 / 255) * max);
        arr[k + 3] = max;
      }
    }
    // Dark blemish centered at (30, 30)
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const k = ((30 + dy) * w + (30 + dx)) * 4;
        arr[k] = arr[k + 1] = arr[k + 2] = Math.round((20 / 255) * max);
      }
    }
    return sixteen
      ? { width: w, height: h, pixels: Uint8Array.from(arr, v => Math.round(v / 257)), pixels16: arr as Uint16Array }
      : { width: w, height: h, pixels: arr as Uint8Array };
  };

  const area = { x: 0, y: 0, width: w, height: h };
  const img8 = makePixels(false);
  const img16 = makePixels(true);
  const sampled8 = sampleColors(img8, area, [{ x: 10, y: 10 }, { x: 30, y: 30 }], 0);
  assert.deepEqual(sampled8[0].rgb, [110, 130, 140]);
  assert.equal(sampled8[0].hex, "#6E828C");
  assert.deepEqual(sampled8[1].rgb, [20, 20, 20]);
  const sampled16 = sampleColors(img16, area, [{ x: 10, y: 10 }], 0);
  assert.deepEqual(sampled16[0].rgb, [110, 130, 140]);

  assert.throws(() => brushBounds({ width: w, height: h }, { points: [{ x: w, y: 0 }], radius: 4 }), { code: "PS_RETOUCH" });
  assert.throws(() => retouchBounds({ width: w, height: h }, { mode: "clone", points: [{ x: 50, y: 10 }, { x: 10, y: 10 }], source: { x: 20, y: 10 }, radius: 4 }), { code: "PS_RETOUCH" });

  // Selection mask limits coverage and rejects empty overlap.
  const sel = new Uint8Array(w * h);
  assert.throws(() => strokeCoverage({ points: [{ x: 10, y: 10 }], radius: 5 }, area, sel), { code: "PS_RETOUCH" });
  sel[10 * w + 10] = 255;
  const cov = strokeCoverage({ points: [{ x: 10, y: 10 }], radius: 5 }, area, sel);
  assert.ok(cov[10 * w + 10] > 0 && cov[10 * w + 11] === 0);

  const pxAt = (img: { pixels: Uint8Array }, x: number, y: number) => Array.from(img.pixels.slice((y * w + x) * 4, (y * w + x) * 4 + 4));

  const painted = renderRetouch(img8, area, { mode: "paint", colorHex: "#FF8000", points: [{ x: 10, y: 10 }], radius: 4, hardness: 100 });
  assert.deepEqual(pxAt(painted.image, 10, 10), [255, 128, 0, 255]);

  const dodged = renderRetouch(img8, area, { mode: "dodge", points: [{ x: 10, y: 10 }], radius: 4, opacity: 100, hardness: 100 });
  const burned = renderRetouch(img8, area, { mode: "burn", points: [{ x: 10, y: 10 }], radius: 4, opacity: 100, hardness: 100 });
  assert.ok(pxAt(dodged.image, 10, 10)[0] > 110);
  assert.ok(pxAt(burned.image, 10, 10)[0] < 110);

  const cloned = renderRetouch(img8, area, { mode: "clone", source: { x: 10, y: 10 }, points: [{ x: 30, y: 30 }], radius: 4, hardness: 100 });
  assert.deepEqual(pxAt(cloned.image, 30, 30), [110, 130, 140, 255]);

  const healed = renderRetouch(img8, area, { mode: "spotHeal", points: [{ x: 30, y: 30 }], radius: 6 });
  assert.ok(pxAt(healed.image, 30, 30)[0] > 95, "spotHeal should replace dark blemish with matching skin tone");

  const smooth = renderRetouch(img8, area, { mode: "smooth", points: [{ x: 30, y: 30 }], radius: 6, strength: 100 });
  assert.ok(pxAt(smooth.image, 30, 30)[0] >= 20);
  const sharp = renderRetouch(img8, area, { mode: "sharpen", points: [{ x: 28, y: 30 }], radius: 6, strength: 100 });
  assert.ok(sharp.painted > 0);

  for (const mode of ["push", "pinch", "bloat"] as const) {
    const pts = mode === "push" ? [{ x: 30, y: 30 }, { x: 34, y: 30 }] : [{ x: 30, y: 30 }];
    const warped = renderRetouch(img16, area, { mode, points: pts, radius: 10, strength: 80 });
    assert.ok(warped.image.pixels16 instanceof Uint16Array);
    assert.ok(warped.painted > 0);
  }
});

test("perspective projection validates convex quads, preserves 16-bit and avoids dark fringes", () => {
  const canvas = { width: 200, height: 200 };
  const source = { x: 10, y: 10, width: 40, height: 40 };
  const quad = [{ x: 20, y: 20 }, { x: 90, y: 30 }, { x: 80, y: 90 }, { x: 15, y: 80 }];
  assert.deepEqual(perspectiveBounds(canvas, { source, corners: quad }), { x: 15, y: 20, width: 75, height: 70 });
  // Counter-clockwise / concave / out-of-bounds rejected.
  assert.throws(() => perspectiveBounds(canvas, { source, corners: [...quad].reverse() }), { code: "PS_BOUNDS" });
  assert.throws(() => perspectiveBounds(canvas, { source: { x: 180, y: 10, width: 30, height: 20 }, corners: quad }), { code: "PS_BOUNDS" });
  assert.throws(() => validateTool("ps_perspective", { source, corners: [...quad].reverse() }), { code: "AGENT_ARGS" });

  // Build 40x40 patch: left half transparent, right half bright red (255,0,0,255) in 16-bit.
  const pixels16 = new Uint16Array(40 * 40 * 4);
  for (let y = 0; y < 40; y++) {
    for (let x = 20; x < 40; x++) {
      const k = (y * 40 + x) * 4;
      pixels16[k] = 65535;
      pixels16[k + 3] = 65535;
    }
  }
  const inputImg = { width: 40, height: 40, pixels: Uint8Array.from(pixels16, v => Math.round(v / 257)), pixels16 };
  const area = perspectiveBounds(canvas, { source, corners: quad });
  const projected = projectPatch(inputImg, { source, corners: quad }, area);
  assert.ok(projected.pixels16 instanceof Uint16Array);
  assert.equal(projected.width, area.width);
  assert.equal(projected.height, area.height);
  // Every opaque or semi-transparent pixel should stay pure red (no dark fringe from premultiplied interpolation).
  let opaqueCount = 0;
  for (let i = 0; i < projected.width * projected.height; i++) {
    const a = projected.pixels[i * 4 + 3];
    if (a > 0) {
      opaqueCount++;
      assert.equal(projected.pixels[i * 4], 255);
      assert.equal(projected.pixels[i * 4 + 1], 0);
      assert.equal(projected.pixels[i * 4 + 2], 0);
    }
  }
  assert.ok(opaqueCount > 500);

  // Fully transparent source fails without creating a blank layer.
  assert.throws(() => projectPatch({ width: 40, height: 40, pixels: new Uint8Array(40 * 40 * 4) }, { source, corners: quad }, area), { code: "PS_PIXELS" });
});

test("WorkToolServer exposes MCP-style catalog, checkpoints, color sampling and automatic before/after verification", async () => {
  assert.throws(() => validateTool("ps_transform", { layerId: 5 }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("ps_retouch", { mode: "paint", points: [{ x: 5, y: 5 }], radius: 4 }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("ps_retouch", { mode: "clone", points: [{ x: 5, y: 5 }], radius: 4 }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("ps_retouch", { mode: "push", points: [{ x: 5, y: 5 }, { x: 20, y: 5 }], radius: 5 }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("ps_checkpoint", { action: "restore" }), { code: "AGENT_ARGS" });
  assert.equal(transformCommand({ angle: 15, flipX: true, dx: 5 }).width._value, -100);
  assert.equal(frequencyCommand(9, false).with.offset, 128);
  assert.equal(frequencyCommand(9, true).with.invert, true);

  const actions: string[] = [];
  const frames = [comparisonFrame(0), comparisonFrame(255)];
  let previewCalls = 0;
  const runner = new AgentRunner({
    maskBrush: false,
    async photoshop(action, args, docId) {
      actions.push(action);
      if (action === "snapshot_create") return { documentId: 4, documentName: "test.psd", snapshotName: args.snapshotName, layerIds: [1] };
      if (action === "snapshot_restore") {
        assert.equal(args.activeOnly, true);
        assert.equal(docId, 4);
        return { restored: true, documentId: 4, snapshotName: args.snapshotName };
      }
      if (action === "sample_colors") return { documentId: 4, colors: [{ x: 10, y: 10, alpha: 1, hex: "#808080", rgb: [128, 128, 128] }] };
      if (action === "capture_preview") return frames[previewCalls++ % 2];
      if (action === "retouch") return { layerId: 12, name: "Work · 污点修复", painted: 40, area: { x: 0, y: 0, width: 40, height: 40 } };
      if (action === "perspective") return { layerId: 13, name: "Work · 透视变形", source: args.source, area: { x: 20, y: 20, width: 40, height: 40 } };
      if (action === "group_turn") return { grouped: true, layerId: 20 };
      return {};
    },
    async comfdex() { assert.fail(); },
  });

  const model = calls(
    [call("ps_tool_catalog", { query: "透视" }), call("ps_tool_catalog", { toolName: "ps_perspective" }), call("ps_mask_brush", { layerId: 1, value: 0, points: [{ x: 5, y: 5 }], radius: 4 })],
    [call("ps_checkpoint", { action: "create" }), call("ps_sample_colors", { points: [{ x: 10, y: 10 }] })],
    [call("ps_retouch", { mode: "spotHeal", points: [{ x: 30, y: 30 }], radius: 5 })],
    [call("ps_perspective", { source: { x: 10, y: 10, width: 20, height: 20 }, corners: [{ x: 20, y: 20 }, { x: 50, y: 20 }, { x: 45, y: 50 }, { x: 25, y: 50 }] })],
    [call("ps_checkpoint", { action: "restore", checkpointId: 1 })],
  );
  const seenToolMsgs: Record<string, any> = {};
  const result = await runner.run({
    async executeToolStep(step) {
      assert.ok(!step.tools.some(t => t.name === "ps_mask_brush"), "mask_brush hidden when host.maskBrush is false");
      assert.ok(step.tools.some(t => t.name === "ps_perspective"));
      for (const m of step.messages) if (m.role === "tool" && m.name) seenToolMsgs[m.name] = m;
      return model.executeToolStep();
    },
  }, { ...input, vision: true, uploadConsent: true });

  assert.equal(result.toolLogs[0].ok, true);
  assert.equal(result.toolLogs[1].ok, true);
  assert.equal(result.toolLogs[2].ok, false); // ps_mask_brush rejected on host without maskBrush
  assert.ok(result.toolLogs.slice(3).every(l => l.ok));
  assert.equal(seenToolMsgs.ps_retouch.images?.length, 2);
  assert.equal(seenToolMsgs.ps_perspective.images?.length, 2);
  assert.equal(JSON.parse(seenToolMsgs.ps_retouch.text).verification.changedPercent, 50);
  assert.equal(JSON.parse(seenToolMsgs.ps_perspective.text).verification.changedPercent, 50);
  assert.ok(actions.includes("snapshot_restore"));
});

test("UXP executes retouch, mask brush, transform, perspective, frequency separation and activeOnly checkpoint", async () => {
  const { run, ps, doc, text, commands, commits } = uxpHost();
  doc.width = 64;
  doc.height = 64;
  doc.selection = { bounds: null };
  doc.layers = [text];
  doc.activeLayers = [text];
  text.bounds = { left: 0, top: 0, right: 64, bottom: 64 };
  text.duplicate = async () => {
    const dup: any = { ...text, id: 20 + doc.layers.length, name: text.name + " copy", bounds: { left: 5, top: 5, right: 55, bottom: 55 } };
    dup.duplicate = text.duplicate;
    doc.layers.unshift(dup);
    doc.activeLayers = [dup];
    return dup;
  };
  const origPlay = ps.action.batchPlay;
  ps.action.batchPlay = async (batch: any[]) => {
    const res = await origPlay(batch);
    for (const l of doc.layers) if (!l.duplicate) l.duplicate = text.duplicate;
    return res;
  };
  doc.createLayer = async ({ name }: any) => {
    const created: any = { id: 30 + doc.layers.length, name, kind: "pixel", move: async () => {}, duplicate: text.duplicate };
    doc.layers.unshift(created);
    doc.activeLayers = [created];
    return created;
  };
  ps.constants.DocumentMode = { RGB: "RGB" };
  ps.constants.ElementPlacement = { PLACEBEFORE: 1 };
  ps.constants.BlendMode.LINEARLIGHT = "linearLight";
  let maskWritten: Uint8Array | undefined;
  let pixelsPut = 0;
  ps.imaging = {
    async getPixels({ sourceBounds }: any) {
      const w = sourceBounds.right - sourceBounds.left;
      const h = sourceBounds.bottom - sourceBounds.top;
      const buf = new Uint16Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        buf[i * 4] = 32768;
        buf[i * 4 + 1] = 16384;
        buf[i * 4 + 2] = 49152;
        buf[i * 4 + 3] = 65535;
      }
      return { sourceBounds, imageData: { width: w, height: h, components: 4, getData: async () => buf, dispose() {} } };
    },
    async getLayerMask({ sourceBounds }: any) {
      const w = sourceBounds.right - sourceBounds.left;
      const h = sourceBounds.bottom - sourceBounds.top;
      return { sourceBounds, imageData: { width: w, height: h, components: 1, getData: async () => new Uint8Array(w * h).fill(255), dispose() {} } };
    },
    async createImageDataFromBuffer(data: any) {
      return { data, dispose() {} };
    },
    async putPixels() { pixelsPut++; },
    async putLayerMask({ imageData, replace }: any) {
      assert.equal(replace, false);
      maskWritten = imageData.data;
    },
  };

  const sampled = await run("sample_colors", { points: [{ x: 10, y: 10 }], radius: 1 });
  assert.equal(sampled.colors[0].rgb[0], 128);
  assert.equal(commits.length, 0);

  const retouched = await run("retouch", { mode: "dodge", points: [{ x: 20, y: 20 }], radius: 4 });
  assert.ok(retouched.layerId > 0 && retouched.painted > 0);

  const masked = await run("mask_brush", { layerId: 7, value: 0, points: [{ x: 20, y: 20 }], radius: 4, opacity: 50 });
  const writtenMask = maskWritten as Uint8Array | undefined;
  assert.ok(masked.edited > 0 && writtenMask && writtenMask.some(v => v < 255));

  const transformed = await run("transform", { layerId: 7, angle: 12, duplicate: true, name: "Rotated" });
  assert.equal(transformed.duplicated, true);
  assert.ok(commands.some(c => c._obj === "transform" && c.angle._value === 12));

  const persp = await run("perspective", {
    layerId: 7,
    source: { x: 10, y: 10, width: 20, height: 20 },
    corners: [{ x: 10, y: 10 }, { x: 40, y: 12 }, { x: 38, y: 40 }, { x: 12, y: 38 }],
    name: "Warped",
  });
  assert.equal(persp.name, "Warped");
  assert.equal(pixelsPut, 2);

  const freq = await run("frequency_separation", { radius: 4 });
  assert.equal(freq.layerIds.length, 2);
  assert.ok(commands.some(c => c._obj === "applyImageEvent" && c.with.invert === true && c.with.offset === 0));

  // activeOnly snapshot restore rejects switched active document.
  const other = { id: 99 };
  ps.app.documents.push(other);
  ps.app.activeDocument = other;
  await assert.rejects(run("snapshot_restore", { documentId: 4, snapshotName: "before", activeOnly: true }), { code: "PS_DOCUMENT_CHANGED" });
  assert.ok(commits.every(Boolean));
});

test("Desktop JSX handles transform, 8/16-bit frequency separation and activeOnly checkpoint", () => {
  const source = readFileSync("../desktop/native/photoshop.jsx", "utf8");
  const executed: any[] = [];
  let nextId = 10;
  const makeLayer = (name: string) => {
    const layer: any = {
      id: nextId++,
      name,
      typename: "ArtLayer",
      visible: true,
      isBackgroundLayer: false,
      bounds: [0, 0, 100, 100].map(v => ({ as: () => v })),
      applyGaussianBlur(r: number) { executed.push({ _obj: "gaussianBlur", radius: r }); },
      duplicate() {
        const copy = makeLayer(this.name + " copy");
        doc.layers.unshift(copy);
        doc.activeLayer = copy;
        return copy;
      },
      move() {},
    };
    return layer;
  };
  const base = makeLayer("base");
  const doc: any = {
    id: 4,
    name: "test.psd",
    width: { as: () => 100 },
    height: { as: () => 100 },
    mode: "RGB",
    bitsPerChannel: "BitsPerChannelType.SIXTEEN",
    layers: [base],
    activeLayer: base,
    selection: { get bounds() { throw new Error("none"); } },
    artLayers: {
      add() {
        const l = makeLayer("Layer");
        doc.layers.unshift(l);
        doc.activeLayer = l;
        return l;
      },
    },
  };
  const host: any = {
    app: { documents: [doc], activeDocument: doc },
    DocumentMode: { RGB: "RGB" },
    BlendMode: { LINEARLIGHT: "linearLight" },
    ElementPlacement: { PLACEBEFORE: 1 },
    DialogModes: { NO: 0 },
    ActionReference: class {},
    ActionDescriptor: class { putBoolean() {} },
    charIDToTypeID: String,
    stringIDToTypeID: String,
    executeAction: (id: string) => { executed.push({ _obj: id }); },
  };
  runInNewContext(source.slice(0, source.indexOf("var dialogs = app.displayDialogs;")), host);
  host.activeId = (kind: string) => (kind === "document" ? host.app.activeDocument.id : doc.activeLayer.id);
  host.executeJson = (cmd: any) => { executed.push(cmd); return {}; };

  const tr = host.transformTool(doc, { args: { layerId: base.id, duplicate: true, name: "T" }, command: transformCommand({ angle: 10 }) });
  assert.equal(tr.duplicated, true);
  assert.ok(executed.some(c => c._obj === "transform" && c.angle._value === 10));

  const fs16 = host.frequencyTool(doc, { radius: 5 });
  assert.equal(fs16.layerIds.length, 2);
  const apply16 = executed.find(c => c._obj === "applyImageEvent");
  assert.equal(apply16.with.calculation._value, "add");
  assert.equal(apply16.with.invert, true);
  assert.equal(apply16.with.offset, 0);

  executed.length = 0;
  doc.bitsPerChannel = "BitsPerChannelType.EIGHT";
  host.frequencyTool(doc, { radius: 3 });
  const apply8 = executed.find(c => c._obj === "applyImageEvent");
  assert.equal(apply8.with.calculation._value, "subtract");
  assert.equal(apply8.with.invert, false);
  assert.equal(apply8.with.offset, 128);

  host.app.activeDocument = { id: 99 };
  assert.throws(() => host.agentSnapshot({ action: "snapshot_restore", args: { documentId: 4, snapshotName: "s", activeOnly: true } }), /不一致/);
});

test("Work exposes all 10 Comfdex tools including relight, glow and arbitrary server workflowPath in capabilities and catalog", async () => {
  const state = defaultState();
  const sampleGlowWorkflow = JSON.stringify({
    "1": { class_type: "ComfdexLoadImage16", inputs: { image: "", file_path: "" } },
    "2": { class_type: "LoadMoGeModel", inputs: { model_name: "moge_2_vitl_normal_fp16.safetensors" } },
    "3": { class_type: "ComfdexGlowPrepare", inputs: { image: ["1", 0], analysis_mp: 4, moge_model: ["2", 0] } },
    "4": {
      class_type: "CinematicLensGlow",
      inputs: {
        image: ["1", 0], glow_context: ["3", 0], source_mode: "原图高光",
        exposure: 1.05, threshold: 0.4, radius: 192, surface: 0.7,
        spatial_depth: 0.65, lens_model: "现代摄影镜头", dispersion: 0.48, glow_tint: "#ffffff",
      },
    },
    "17": { class_type: "ComfdexSaveImage16", inputs: { images: ["4", 0], filename_prefix: "Comfdex/glow", output_format: "png16", direct_output_path: "" } },
  });
  const serverWorkflow = JSON.stringify({
    "1": { class_type: "ComfdexLoadImage16", inputs: { image: "", file_path: "" } },
    "2": { class_type: "RetouchNode", inputs: { image: ["1", 0], strength: 0.6 }, _meta: { title: "#精修强度" } },
    "3": { class_type: "ComfdexSaveImage16", inputs: { images: ["2", 0], filename_prefix: "Comfdex/4k" } },
  });
  const client = new ComfyClient("http://localhost:8189", "cap-test", async (url) => {
    if (url.includes("/userdata?dir=workflows")) {
      return Response.json([
        { path: "Comfdex_影视辉光.json", size: 100, modified: 1 },
        { path: "4K精修.json", size: 100, modified: 1 },
      ]);
    }
    if (url.includes("4K")) return Response.json(JSON.parse(serverWorkflow));
    if (url.includes("userdata/workflows")) return Response.json(JSON.parse(sampleGlowWorkflow));
    if (url.endsWith("/object_info")) {
      return Response.json({
        ComfdexLoadImage16: { output: ["IMAGE", "MASK"], input: { required: { image: [["a.png"]] } } },
        ComfdexSaveImage16: { output_node: true, input: { required: { images: ["IMAGE"] } } },
        LoadMoGeModel: { output: ["MOGE_MODEL"], input: { required: { model_name: [["moge_2_vitl_normal_fp16.safetensors"]] } } },
        ComfdexGlowPrepare: { output: ["COMFDEX_GLOW_CONTEXT", "IMAGE", "IMAGE"], input: { required: { image: ["IMAGE"], analysis_mp: ["FLOAT"], moge_model: ["MOGE_MODEL"] } } },
        CinematicLensGlow: { output: ["IMAGE"], input: { required: { image: ["IMAGE"], glow_context: ["COMFDEX_GLOW_CONTEXT"] } } },
        ComfdexCinematicGlow: { output: ["IMAGE"], input: { required: { image: ["IMAGE"], glow_context: ["COMFDEX_GLOW_CONTEXT"] } } },
        RetouchNode: { output: ["IMAGE"], input: { required: { image: ["IMAGE"], strength: ["FLOAT"] } } },
      });
    }
    return Response.json({});
  });

  const caps = await listCapabilities(state, client, {});
  assert.equal(caps.comfy.connected, true);
  assert.equal(caps.tools.length, 10);
  assert.ok(caps.tools.every((t) => t.available === true), "every built-in Comfdex tool should be available to Work");
  assert.equal((caps.tools.find((t) => t.id === "relight") as any).dedicatedTool, "comfdex_run_relight");
  assert.equal((caps.tools.find((t) => t.id === "glow") as any).dedicatedTool, "comfdex_run_glow");

  const relightInfo = await listCapabilities(state, client, { toolId: "relight" });
  assert.equal((relightInfo.details as any).tool, "comfdex_run_relight");
  const glowInfo = await listCapabilities(state, client, { toolId: "glow" });
  assert.equal((glowInfo.details as any).tool, "comfdex_run_glow");
  const wfInfo = await listCapabilities(state, client, { workflowPath: "4K精修.json" });
  assert.ok((wfInfo.details as any).parameters.some((p: any) => p.key === "2.strength"));

  // ps_tool_catalog discovers Comfdex tools alongside PS tools.
  const runner = new AgentRunner({
    async photoshop() { return {}; },
    async comfdex() { return {}; },
  });
  let relightSearch: any;
  let comfyToolDetail: any;
  const model = calls([
    call("ps_tool_catalog", { query: "打光" }),
    call("ps_tool_catalog", { toolName: "comfdex_local_comfy" }),
  ]);
  await runner.run({
    async executeToolStep(step) {
      for (const m of step.messages) {
        if (m.role === "tool" && m.name === "ps_tool_catalog") {
          const parsed = JSON.parse(m.text);
          if (parsed.tools) relightSearch = parsed.tools;
          if (parsed.name === "comfdex_local_comfy") comfyToolDetail = parsed;
        }
      }
      return model.executeToolStep();
    },
  }, input);
  assert.ok(relightSearch.some((t: any) => t.name === "comfdex_run_relight"));
  assert.ok(Array.isArray(comfyToolDetail?.examples) && comfyToolDetail.examples.length >= 3);
});

test("Work preflight validates relight, glow and arbitrary server workflowPath cleanly", async () => {
  const state = defaultState();
  state.basicWorkflows.glow = {
    name: "Comfdex_影视辉光.json",
    text: JSON.stringify({
      "1": { class_type: "ComfdexLoadImage16", inputs: { image: "", file_path: "" } },
      "2": { class_type: "LoadMoGeModel", inputs: { model_name: "moge_2_vitl_normal_fp16.safetensors" } },
      "3": { class_type: "ComfdexGlowPrepare", inputs: { image: ["1", 0], analysis_mp: 4, moge_model: ["2", 0] } },
      "4": {
        class_type: "CinematicLensGlow",
        inputs: {
          image: ["1", 0], glow_context: ["3", 0], source_mode: "原图高光",
          exposure: 1.05, threshold: 0.4, radius: 192, surface: 0.7,
          spatial_depth: 0.65, lens_model: "现代摄影镜头", dispersion: 0.48, glow_tint: "#ffffff",
        },
      },
      "17": { class_type: "ComfdexSaveImage16", inputs: { images: ["4", 0], filename_prefix: "Comfdex/glow", output_format: "png16", direct_output_path: "" } },
    }),
  };
  let includeGaussian = false;
  const client = new ComfyClient("http://localhost:8189", "preflight-test", async (url) => {
    if (url.endsWith("/system_stats")) {
      return Response.json({ system: {}, devices: [{ type: "cuda", vram_total: 16 * 1024 * 1024 * 1024, vram_free: 8 * 1024 * 1024 * 1024 }] });
    }
    if (url.endsWith("/object_info")) {
      return Response.json({
        LoadMoGeModel: { output: ["MOGE_MODEL"], input: { required: { model_name: [["moge_2_vitl_normal_fp16.safetensors"]] } } },
        MoGeInference: { output: ["GEOMETRY"] },
        MoGeRender: { output: ["IMAGE"] },
        LMPixelBudget: { output: ["IMAGE"] },
        ...(includeGaussian ? { ComfdexGaussianGeometry: { output: ["IMAGE", "IMAGE", "IMAGE"] } } : {}),
        ComfdexLoadImage16: { output: ["IMAGE", "MASK"], input: { required: { image: [["a.png"]] } } },
        ComfdexSaveImage16: { output_node: true, input: { required: { images: ["IMAGE"] } } },
        ComfdexGlowPrepare: { output: ["COMFDEX_GLOW_CONTEXT"], input: { required: { image: ["IMAGE"], analysis_mp: ["FLOAT"], moge_model: ["MOGE_MODEL"] } } },
        CinematicLensGlow: { output: ["IMAGE"], input: { required: { image: ["IMAGE"], glow_context: ["COMFDEX_GLOW_CONTEXT"] } } },
        ComfdexCinematicGlow: { output: ["IMAGE"], input: { required: { image: ["IMAGE"], glow_context: ["COMFDEX_GLOW_CONTEXT"] } } },
      });
    }
    return Response.json([]);
  });

  const missingRelight = await checkLocalWorkflow(state, client, { toolId: "relight" });
  assert.equal(missingRelight.valid, false);
  assert.match(missingRelight.errors.join(" "), /ComfdexGaussianGeometry/);

  includeGaussian = true;
  const okRelight = await checkLocalWorkflow(state, client, { toolId: "relight" });
  assert.equal(okRelight.valid, true);
  assert.equal((okRelight as any).supports16Bit, true);

  const okGlow = await checkLocalWorkflow(state, client, { toolId: "glow" });
  assert.equal(okGlow.valid, true);
  assert.equal(okGlow.selectionRequired, false);
});

test("relight request normalization and 16-bit empty-pixels render/screen-extract work cleanly", () => {
  validateTool("comfdex_run_relight", {
    lights: [{ type: "directional", azimuth: 45, elevation: 30, intensity: 1.2, color: "#fff1dc" }],
    ambient: 0.5, shadowStrength: 0.4, eyes: [{ x: 0.42, y: 0.35, radius: 0.02 }],
    catchlight: { shape: "box", brightness: 1.1, size: 0.3, softness: 0.2 },
    reuseGeometry: true,
  });
  assert.throws(() => validateTool("comfdex_run_relight", { lights: [] }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("comfdex_run_relight", { lights: [{ color: "red" }] }), { code: "AGENT_ARGS" });

  const normalized = normalizeRelightRequest({
    lights: [{ type: "directional", azimuth: 45, elevation: 30, intensity: 1.2, color: "#FFF1DC" }],
    ambient: 0.5, shadowStrength: 0.4,
  });
  assert.equal(normalized.lights.length, 1);
  assert.equal(normalized.lights[0].color, "#fff1dc");
  assert.ok(normalized.lights[0].x > 0.5 && normalized.lights[0].y < 0.5);
  assert.equal(normalized.options.ambient, 0.5);

  // 16-bit base with empty 8-bit pixels (as returned by readInput with preserve16Bit=true) renders properly.
  const w = 16, h = 16;
  const base16 = new Uint16Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    base16[i * 4] = 32768; base16[i * 4 + 1] = 28000; base16[i * 4 + 2] = 24000; base16[i * 4 + 3] = 65535;
  }
  const flatPass = (r: number, g: number, b: number) => {
    const px = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) { px[i * 4] = r; px[i * 4 + 1] = g; px[i * 4 + 2] = b; px[i * 4 + 3] = 255; }
    return { width: w, height: h, pixels: px };
  };
  const { shadowLayer, lightLayer } = renderRelightLayerPair(
    { width: w, height: h, pixels: new Uint8Array(), pixels16: base16 },
    { normals: flatPass(128, 128, 255), depth: flatPass(128, 128, 128), confidence: flatPass(255, 255, 255) },
    normalized.lights,
    normalized.options,
  );
  assert.ok(shadowLayer.pixels16 instanceof Uint16Array && lightLayer.pixels16 instanceof Uint16Array);
  assert.ok(lightLayer.pixels16.some((v, idx) => idx % 4 < 3 && v > 0));

  // extractScreenLayer handles mixed 16-bit empty-pixels base with 8-bit composite without NaN.
  const comp8 = flatPass(200, 180, 160);
  const extracted = extractScreenLayer({ width: w, height: h, pixels: new Uint8Array(), pixels16: base16 }, comp8);
  assert.ok(extracted.pixels[0] > 0 && extracted.pixels[0] <= 255);
});

test("comfdex_run_glow builds 16-bit screen-diff and composite requests and validates pins", async () => {
  validateTool("comfdex_run_glow", {
    preset: "film_halation", lens_model: "cine", exposure: 0.9, threshold: 0.3,
    source_mode: "lamps", pins: [[0.5, 0.25, 1], [0.2, 0.8, -1]], glow_tint: "#fff1dc", screenLayer: true,
  });
  assert.throws(() => validateTool("comfdex_run_glow", { pins: [[0.5, 0.5, 0]] }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("comfdex_run_glow", { pins: [[1.5, 0.5, 1]] }), { code: "AGENT_ARGS" });

  const state = defaultState();
  state.basicWorkflows.glow = {
    name: "Comfdex_影视辉光.json",
    text: JSON.stringify({
      "1": { class_type: "ComfdexLoadImage16", inputs: { image: "", file_path: "" } },
      "2": { class_type: "LoadMoGeModel", inputs: { model_name: "moge_2_vitl_normal_fp16.safetensors" } },
      "3": { class_type: "ComfdexGlowPrepare", inputs: { image: ["1", 0], analysis_mp: 2, moge_model: ["2", 0] } },
      "4": {
        class_type: "CinematicLensGlow",
        inputs: {
          image: ["1", 0], glow_context: ["3", 0], source_mode: "原图高光",
          exposure: 1.05, threshold: 0.4, radius: 192, surface: 0.7,
          spatial_depth: 0.65, lens_model: "现代摄影镜头", dispersion: 0.48, glow_tint: "#ffffff",
        },
      },
      "17": { class_type: "ComfdexSaveImage16", inputs: { images: ["4", 0], filename_prefix: "Comfdex/glow", output_format: "png16", direct_output_path: "" } },
    }),
  };
  const client = new ComfyClient("http://localhost:8189", "glow-req", async () => Response.json({
    ComfdexLoadImage16: {}, LoadMoGeModel: {}, ComfdexGlowPrepare: {}, CinematicLensGlow: {}, ComfdexCinematicGlow: {}, ComfdexSaveImage16: {},
  }));

  const screenReq = await glowRequest(state, client, {
    preset: "pro_mist", lens_model: "vintage", falloff: 0.72, screenLayer: true,
  });
  assert.equal(screenReq.request.toolId, "glow");
  assert.equal(screenReq.request.preserve16Bit, true);
  assert.equal(screenReq.request.workflowOutputRange, "document");
  assert.deepEqual(screenReq.request.workflowInputNodes, ["1"]);
  assert.equal(screenReq.request.workflowOutputLayers?.[0]?.extractMode, "screen-diff");
  assert.equal(screenReq.request.workflowOutputLayers?.[0]?.blendMode, "screen");
  const parsedGraph = JSON.parse(screenReq.request.workflowText!);
  assert.equal(parsedGraph["3"].inputs.analysis_mp, 4);
  assert.equal(parsedGraph["4"].class_type, "ComfdexCinematicGlow");

  const normalReq = await glowRequest(state, client, { preset: "cinematic", screenLayer: false });
  assert.equal(normalReq.request.workflowOutputLayers?.[0]?.blendMode, "normal");
  assert.equal(normalReq.request.workflowOutputLayers?.[0]?.extractMode, undefined);
});

test("outfit secondary image inputs, atmosphere layered toggle, workflowPath and cloud local references work safely", async () => {
  assert.deepEqual(classifyImageSource("ps:document"), { kind: "ps-document" });
  assert.deepEqual(classifyImageSource("ps:layer:12"), { kind: "ps-layer", layerId: 12 });
  assert.deepEqual(classifyImageSource("D:/clothes/coat.jpg"), { kind: "local-path", path: "D:/clothes/coat.jpg" });
  assert.deepEqual(classifyImageSource("subdir/dress.png"), { kind: "comfy-input", name: "subdir/dress.png" });
  assert.throws(() => classifyImageSource("../secret.png"), { code: "AGENT_ARGS" });
  assert.throws(() => classifyImageSource("C:/Windows/win.png"), { code: "AGENT_ARGS" });
  assert.throws(() => classifyImageSource("\\\\server\\share\\a.png"), { code: "AGENT_ARGS" });

  validateTool("comfdex_run_local_tool", { toolId: "outfit", referenceImages: { default: "D:/clothes/dress.jpg" } });
  validateTool("comfdex_run_local_tool", { workflowPath: "4K精修.json", layered: false });
  assert.throws(() => validateTool("comfdex_run_local_tool", { toolId: "outfit", workflowPath: "4K精修.json" }), { code: "AGENT_ARGS" });
  assert.throws(() => validateTool("comfdex_run_local_tool", { toolId: "outfit", referenceImages: { default: "C:/Windows/a.png" } }), { code: "AGENT_ARGS" });

  // Outfit exposes clothing reference and resolves it via secondary image resolver.
  const state = defaultState();
  state.basicWorkflows.outfit = {
    name: "一键换衣.json",
    text: JSON.stringify({
      "1": { class_type: "LoadImage", inputs: { image: "" }, _meta: { title: "#人物原图选区" } },
      "2": { class_type: "LoadImage", inputs: { image: "" }, _meta: { title: "#衣服参考图" } },
      "3": { class_type: "TryOn", inputs: { person: ["1", 0], cloth: ["2", 0] } },
      "4": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "Comfdex/outfit" } },
    }),
  };
  state.basicWorkflows.atmosphere = {
    name: "Comfdex_吻君自然光雾.json",
    text: JSON.stringify({
      nodes: [
        { id: 1, type: "ComfdexLoadImage16", inputs: [{ name: "image", type: "COMBO", link: null, widget: { name: "image" } }, { name: "file_path", type: "STRING", link: null, widget: { name: "file_path" } }], outputs: [{ name: "IMAGE", type: "IMAGE", links: [1] }], widgets_values: ["", ""] },
        { id: 4, type: "LMNaturalAtmosphere", inputs: [{ name: "image", type: "IMAGE", link: 1 }, { name: "amount", type: "INT", link: null, widget: { name: "amount" } }], outputs: [{ name: "comp", type: "IMAGE", links: [2] }, { name: "fog", type: "IMAGE", links: [3] }], widgets_values: [40] },
        { id: 5, type: "ComfdexSaveImage16", inputs: [{ name: "images", type: "IMAGE", link: 2 }, { name: "filename_prefix", type: "STRING", link: null, widget: { name: "filename_prefix" } }], outputs: [], widgets_values: ["comp"] },
        { id: 7, type: "ComfdexSaveImage16", inputs: [{ name: "images", type: "IMAGE", link: 3 }, { name: "filename_prefix", type: "STRING", link: null, widget: { name: "filename_prefix" } }], outputs: [], widgets_values: ["fog"] },
      ],
      links: [[1, 1, 0, 4, 0, "IMAGE"], [2, 4, 0, 5, 0, "IMAGE"], [3, 4, 1, 7, 0, "IMAGE"]],
      extra: {
        comfdex: {
          schemaVersion: 1,
          preview: { module: "atmosphere", effectNode: "4", outputNode: "5" },
          outputs: [{ nodeId: "7", name: "吻君 · 景深雾", blendMode: "normal" }],
          outputGroup: "吻君 · 自然光雾",
          controls: [{ nodeId: "1", field: "image", label: "原片" }, { nodeId: "4", field: "amount", label: "雾气浓度" }],
        },
      },
    }),
  };
  const client = new ComfyClient("http://localhost:8189", "sec-img", async (url) => {
    if (url.includes("/userdata?dir=workflows")) return Response.json([{ path: "4K精修.json", size: 50, modified: 1 }]);
    if (url.includes("4K")) {
      return Response.json({
        "1": { class_type: "ComfdexLoadImage16", inputs: { image: "", file_path: "" } },
        "2": { class_type: "ComfdexSaveImage16", inputs: { images: ["1", 0], filename_prefix: "out" } },
      });
    }
    return Response.json({
      LoadImage: { input: { required: { image: [["old.png"]] } } },
      ComfdexLoadImage16: { input: { required: { image: [["old.png"]], file_path: ["STRING"] } } },
      ComfdexSaveImage16: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } } },
      LMNaturalAtmosphere: { input: { required: { image: ["IMAGE"], amount: ["INT"] } } },
      TryOn: {}, SaveImage: {},
    });
  });

  const outfitCaps = await listCapabilities(state, client, { toolId: "outfit" });
  const clothParam = (outfitCaps.details as any).parameters.find((p: any) => p.key === "2.image");
  assert.equal(clothParam.kind, "image");
  assert.equal(clothParam.required, true);

  const resolvedCalls: string[] = [];
  const outfitReq = await localRequest(
    state,
    client,
    { toolId: "outfit", referenceImages: { default: "D:/clothes/dress.jpg" } },
    async (raw) => {
      resolvedCalls.push(raw);
      return "comfdex-ref-uploaded.jpg";
    },
  );
  assert.deepEqual(resolvedCalls, ["D:/clothes/dress.jpg"]);
  assert.deepEqual(outfitReq.values, [{ nodeId: "2", field: "image", value: "comfdex-ref-uploaded.jpg" }]);

  // Atmosphere layered=false targets composite output 5 without grouping; layered=true targets declared output 7 with group.
  const atmoComp = await localRequest(state, client, { toolId: "atmosphere", layered: false, params: { amount: 55 } });
  assert.equal(atmoComp.workflowOutputGroup, false);
  assert.deepEqual(atmoComp.workflowOutputLayers?.map((l) => l.nodeId), ["5"]);
  const atmoLayered = await localRequest(state, client, { toolId: "atmosphere", layered: true });
  assert.equal(atmoLayered.workflowOutputGroup, "吻君 · 自然光雾");
  assert.deepEqual(atmoLayered.workflowOutputLayers?.map((l) => l.nodeId), ["7"]);

  // workflowPath executes arbitrary server workflow and auto-enables 16-bit for ComfdexLoadImage16/SaveImage16.
  const directWf = await localRequest(state, client, { workflowPath: "4K精修.json" });
  assert.equal(directWf.toolId, "workflow");
  assert.equal(directWf.preserve16Bit, true);
  assert.deepEqual(directWf.workflowInputNodes, ["1"]);
  assert.equal(directWf.workflowOutputNode, "2");

  // Cloud image accepts local referenceImagePaths and selects image-edit capability.
  validateTool("comfdex_run_cloud_image", { prompt: "try on", referenceImagePaths: ["D:/ref/coat.png"], naturalColor: false });
  assert.throws(() => validateTool("comfdex_run_cloud_image", { prompt: "x", referenceImagePaths: ["C:/Windows/x.png"] }), { code: "AGENT_ARGS" });
  state.apiServices = [{
    id: "s1", protocol: "openai-compatible", baseUrl: "https://example.test", name: "img",
    models: [
      { id: "gen-only", label: "Gen", capabilities: ["image-generate"] },
      { id: "edit-model", label: "Edit", capabilities: ["image-edit"] },
    ],
  }];
  assert.equal(cloudRequest(state, { prompt: "try on", referenceImagePaths: ["D:/ref/coat.png"] }).modelId, "edit-model");

  // readLocalImageBytes reads PNG bytes safely and ComfyClient.uploadImage supports jpg/webp content types.
  const pngBytes = encodePng(Uint8Array.of(255, 0, 0, 255), 1, 1, 4);
  const mockStorage = {
    formats: { binary: "binary" },
    localFileSystem: {
      async getEntryWithUrl() {
        return { isFolder: false, nativePath: "D:/ref/coat.png", getMetadata: async () => ({ size: pngBytes.length }), read: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength) };
      },
    },
  };
  const loaded = await readLocalImageBytes(mockStorage, "D:/ref/coat.png");
  assert.equal(loaded.mime, "image/png");
  assert.equal(loaded.ext, "png");

  let seenMime = "";
  const uploadClient = new ComfyClient("http://localhost:8189", "u", async (_u, init) => {
    seenMime = Buffer.from(init?.body as Uint8Array).toString("latin1");
    return Response.json({ name: "ref.jpg", subfolder: "" });
  });
  assert.equal(await uploadClient.uploadImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), "ref.jpg"), "ref.jpg");
  assert.match(seenMime, /Content-Type: image\/jpeg/);
});

test("comfdex_local_comfy scans, connects, enforces saved-package trust boundary on start, and runs app-level without open PS doc", async () => {
  const packages = [
    { root: "D:\\Comfyui\\low memory", port: 8189, status: "offline" as const },
    { root: "D:\\Comfyui\\aki-v3", port: 8188, status: "online" as const },
  ];
  const state = defaultState();
  state.config.comfyUrl = "http://localhost:8189";
  let savedPatch: any;
  let startCalls = 0;
  let healthCalls = 0;
  const makeDeps = () => ({
    loadState: async () => state,
    saveComfyConfig: async (patch: any) => {
      savedPatch = patch;
      state.config.comfyUrl = patch.comfyUrl;
      if (patch.comfyPackageRoot) state.config.comfyPackageRoot = patch.comfyPackageRoot;
    },
    createClient: (url: string) => ({
      async health() {
        healthCalls++;
        if (url.includes("8188") || startCalls > 0) return { ok: true as const };
        throw new Error("ECONNREFUSED");
      },
      async deviceMemory() { return [{ type: "cuda", totalMiB: 16384, freeMiB: 10240 }]; },
    }),
    localComfy: async (action: "comfyScan" | "comfyStart", root?: string) => {
      if (action === "comfyStart") {
        startCalls++;
        return { packages: packages.map((p) => (p.root === root ? { ...p, status: "online" as const } : p)) };
      }
      return { packages };
    },
    pollIntervalMs: 5,
    startTimeoutMs: 200,
  });

  const st = await runLocalComfy({ action: "status" }, makeDeps());
  assert.equal(st.connected, false);

  // Refuses to auto-start an unselected offline package when no saved comfyPackageRoot exists.
  const refused = await runLocalComfy({ action: "start", root: "D:\\Comfyui\\low memory" }, makeDeps());
  assert.equal((refused as any).started, false);
  assert.equal((refused as any).needsUserSelection, true);
  assert.equal(startCalls, 0);

  // Connects to the single online package and saves its URL/root.
  const connected = await runLocalComfy({ action: "connect" }, makeDeps());
  assert.equal(connected.connected, true);
  assert.equal(connected.url, "http://localhost:8188");
  assert.equal(savedPatch.comfyPackageRoot, "D:\\Comfyui\\aki-v3");

  // Once user has saved a trusted offline package root, start launches ONLY that saved package.
  state.config.comfyPackageRoot = "D:\\Comfyui\\low memory";
  const started = await runLocalComfy({ action: "start" }, makeDeps());
  assert.equal((started as any).started, true);
  assert.equal(started.connected, true);
  assert.equal(started.url, "http://localhost:8189");
  assert.equal(startCalls, 1);
  assert.ok(healthCalls >= 2);

  // App-level in AgentRunner: runs cleanly with NO open PS document and creates NO snapshot.
  const psCalls: string[] = [];
  const runner = new AgentRunner({
    async photoshop(action) { psCalls.push(action); return null; },
    async comfdex(name, args, _sig, docId) {
      assert.equal(name, "comfdex_local_comfy");
      assert.equal(docId, undefined);
      return { connected: true, url: "http://localhost:8189", action: args.action };
    },
  });
  const res = await runner.run(calls([call("comfdex_local_comfy", { action: "status" })]), input);
  assert.equal(res.toolLogs[0].ok, true);
  assert.deepEqual(psCalls, []);
});

test("ps_match_color validates deepMatch mode and UXP deepMatch restores layer visibility cleanly", async () => {
  validateTool("ps_match_color", { targetLayerId: 7, mode: "deepMatch", colorStrength: 80 });
  const { run, ps, doc, text, commits } = uxpHost();
  doc.width = 64;
  doc.height = 64;
  doc.layers = [text];
  doc.activeLayers = [text];
  text.visible = true;
  text.boundsNoEffects = { left: 0, top: 0, right: 64, bottom: 64 };
  ps.constants.DocumentMode = { RGB: "RGB" };
  const visibleDuringReads: boolean[] = [];
  ps.imaging = {
    async getPixels({ sourceBounds, layerID }: any) {
      visibleDuringReads.push(text.visible);
      const w = sourceBounds.right - sourceBounds.left;
      const h = sourceBounds.bottom - sourceBounds.top;
      // Uniform color triggers a clean skipped result after reading both reference and target.
      const data = new Uint8Array(w * h * 4).fill(128);
      for (let i = 0; i < w * h; i++) data[i * 4 + 3] = 255;
      return {
        sourceBounds,
        level: 0,
        imageData: {
          width: w, height: h, components: 4, colorProfile: "sRGB IEC61966-2.1",
          getData: async () => data, dispose() {},
        },
        layerID,
      };
    },
  };
  const res = await run("match_color", { targetLayerId: 7, mode: "deepMatch" });
  assert.equal(res.mode, "deepMatch");
  assert.equal(res.targetLayerId, 7);
  assert.equal(text.visible, true, "target layer visibility must be restored after reading composite reference");
  assert.equal(visibleDuringReads[0], false, "target layer must be temporarily hidden when reading composite reference");
  assert.equal(commits.at(-1), true);
});

test("sampleClusters splits wide-apart points on huge canvases and UXP sample_colors preserves order", async () => {
  const huge = { width: 9393, height: 3997 };
  const pts = [
    { x: 100, y: 120 },
    { x: 112, y: 125 }, // near first point -> clustered
    { x: 9100, y: 3800 }, // far corner -> separate cluster
    { x: 4500, y: 2000 }, // center -> separate cluster
    { x: 120, y: 3700 }, // bottom-left -> separate cluster
  ];
  const clusters = sampleClusters(huge, pts, 8);
  assert.equal(clusters.length, 4);
  for (const c of clusters) {
    assert.ok(c.area.width * c.area.height <= 262144, "each cluster read stays compact");
  }
  const { run, ps, doc } = uxpHost();
  doc.width = huge.width;
  doc.height = huge.height;
  const readSizes: number[] = [];
  ps.imaging = {
    async getPixels({ sourceBounds }: any) {
      const w = sourceBounds.right - sourceBounds.left;
      const h = sourceBounds.bottom - sourceBounds.top;
      readSizes.push(w * h);
      const buf = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          buf[i] = Math.min(255, Math.floor((sourceBounds.left + x) / 40));
          buf[i + 1] = Math.min(255, Math.floor((sourceBounds.top + y) / 20));
          buf[i + 2] = 180;
          buf[i + 3] = 255;
        }
      }
      return {
        sourceBounds,
        imageData: { width: w, height: h, components: 4, getData: async () => buf, dispose() {} },
      };
    },
  };
  const sampled = await run("sample_colors", { points: pts, radius: 4 });
  assert.equal(sampled.colors.length, pts.length);
  assert.equal(readSizes.length, 4);
  assert.ok(readSizes.every((px) => px < 262144));
  assert.deepEqual(sampled.colors.map((c: any) => ({ x: c.x, y: c.y })), pts);
  assert.equal(sampled.colors[2].rgb[0], Math.floor(9100 / 40));
});

test("ps_match_color matches across different-sized documents without exporting or switching", async () => {
  validateTool("ps_match_color", { referenceDocumentId: 9, mode: "precisionCurves", colorStrength: 90, toneStrength: 80 });
  const makeImage = (w: number, h: number, rShift: number, bShift: number, lumaBoost: number) => {
    const pixels = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const base = 40 + Math.round(((x / w) * 0.6 + (y / h) * 0.4) * 140) + lumaBoost;
        pixels[i] = Math.max(0, Math.min(255, base + rShift));
        pixels[i + 1] = Math.max(0, Math.min(255, base));
        pixels[i + 2] = Math.max(0, Math.min(255, base + bShift));
        pixels[i + 3] = 255;
      }
    }
    return { width: w, height: h, pixels };
  };
  const warmDark = makeImage(64, 48, 22, -18, -10);
  const coolBright = makeImage(48, 72, -14, 24, 20);
  const planned = planCrossDocumentColor(warmDark, coolBright, { mode: "deepMatch", colorStrength: 100, toneStrength: 100 });
  assert.equal(planned.mode, "precisionCurves");
  assert.ok(planned.note?.includes("自动采用全局色彩分布曲线匹配"));
  assert.equal(planned.adjustments.length, 2);
  assert.ok(planned.diagnostics && planned.diagnostics.referenceMeanLuma > planned.diagnostics.targetMeanLuma);

  const { run, ps, doc, commands, commits } = uxpHost();
  ps.constants.ElementPlacement = { PLACEBEFORE: "placeBefore", PLACEAFTER: "placeAfter" };
  doc.width = 64;
  doc.height = 48;
  doc.layers = [{ id: 1, name: "Background", kind: "pixel", isBackgroundLayer: true, visible: true, bounds: { left: 0, top: 0, right: 64, bottom: 48 } }];
  doc.activeLayers = [doc.layers[0]];
  const refDoc: any = { id: 9, title: "DSC07020.jpg", width: 48, height: 72, layers: [{ id: 1, kind: "normal" }], activeLayers: [{ id: 1 }] };
  ps.app.documents = [doc, refDoc];
  const requestedDocs: number[] = [];
  ps.imaging = {
    async getPixels({ documentID }: any) {
      requestedDocs.push(documentID);
      const src = documentID === 9 ? coolBright : warmDark;
      return {
        imageData: {
          width: src.width,
          height: src.height,
          components: 4,
          getData: async () => src.pixels,
          dispose() {},
        },
      };
    },
  };
  const result = await run("match_color", { referenceDocumentId: 9, mode: "precisionCurves" });
  assert.deepEqual(requestedDocs, [4, 9]);
  assert.equal(result.referenceDocumentId, 9);
  assert.equal(result.referenceDocumentName, "DSC07020.jpg");
  assert.equal(result.layerIds.length, 2);
  assert.equal(commits.at(-1), true);
  assert.ok(commands.some((c) => c._obj === "make" && c.using?.type?._obj === "curves"));
  await assert.rejects(run("match_color", { referenceDocumentId: 999 }), { code: "PS_DOCUMENT" });
});

test("UXP executeAsModal preserves AppError code/message and recovers cleanly from batch_play document switches", async () => {
  const { ps, doc, commits } = uxpHost();
  const rawModal = ps.core.executeAsModal;
  // Simulate real Photoshop UXP mangling thrown errors across the native modal boundary.
  ps.core.executeAsModal = async (fn: any, opts: any) => {
    try {
      return await rawModal(fn, opts);
    } catch (err: any) {
      throw new Error("AppError: " + (err?.message ?? String(err)));
    }
  };
  await assert.rejects(
    uxpAgentAction(ps, "manage_layer", { action: "delete", layerId: 7 }, 99),
    (err: any) => err instanceof AppError && err.code === "PS_DOCUMENT_CHANGED" && !err.message.startsWith("AppError:"),
  );

  // batch_play switching activeDocument rolls back, restores activeDocument, and throws recoverable PS_AGENT.
  const other = { id: 99, title: "other.jpg" };
  ps.app.documents = [doc, other];
  const origPlay = ps.action.batchPlay;
  ps.action.batchPlay = async (batch: any[]) => {
    if (batch[0]?._obj === "select") ps.app.activeDocument = other;
    return origPlay(batch);
  };
  await assert.rejects(
    uxpAgentAction(ps, "batch_play", { commands: [{ _obj: "select", _target: [{ _ref: "layer", _id: 7 }] }] }, 4),
    (err: any) => err instanceof AppError && err.code === "PS_AGENT" && err.message.includes("ps_document(switchDocument)"),
  );
  assert.equal(ps.app.activeDocument.id, 4);
  assert.equal(commits.at(-1), false);
});

test("ps_list_fonts supports Chinese aliases, multi-queries, family grouping, and ps_camera_raw replaceSmartFilter + scene openDocuments", async () => {
  validateTool("ps_list_fonts", { queries: ["宋体", "Inter"], groupByFamily: true, limit: 20 });
  validateTool("ps_camera_raw", { layerId: 7, replaceSmartFilter: true, temperature: -8 });
  assert.ok(expandFontQueries("宋体").includes("simsun"));
  assert.ok(expandFontQueries("宋体, Inter").includes("inter"));

  const { run, ps, doc, commands } = uxpHost();
  ps.app.documents = [doc, { id: 12, title: "ref.jpg", width: 800, height: 1200 }];
  const scene = await run("scene_inspect");
  assert.equal(scene.openDocuments.length, 2);
  assert.deepEqual(scene.openDocuments.map((d: any) => [d.id, d.active]), [[4, true], [12, false]]);

  ps.app.fonts = [
    { name: "Source Han Serif CN Bold", postScriptName: "SourceHanSerifCN-Bold", family: "Source Han Serif CN", style: "Bold" },
    { name: "Source Han Serif CN Regular", postScriptName: "SourceHanSerifCN-Regular", family: "Source Han Serif CN", style: "Regular" },
    { name: "Inter Regular", postScriptName: "Inter-Regular", family: "Inter", style: "Regular" },
    { name: "Consolas", postScriptName: "Consolas", family: "Consolas", style: "Regular" },
  ];
  const grouped = await run("list_fonts", { queries: ["宋体", "Inter"], groupByFamily: true });
  assert.equal(grouped.matched, 3);
  assert.equal(grouped.familyCount, 2);
  assert.equal(grouped.families[0].family, "Source Han Serif CN");
  assert.equal(grouped.families[0].styles.length, 2);
  assert.equal(filterAndFormatFonts(ps.app.fonts, { query: "等宽", groupByFamily: true }).families?.[0].family, "Consolas");

  // replaceSmartFilter deletes existing filterFX before applying new ACR without stamping a second layer.
  doc.activeLayers[0].kind = "smartObject";
  const acrRes = await run("camera_raw", { layerId: 7, replaceSmartFilter: true, exposure: 0.2, temperature: -10 });
  assert.equal(acrRes.replacedSmartFilter, true);
  assert.ok(commands.some((c) => c._obj === "delete" && c._target?.[0]?._ref === "filterFX"));
  assert.ok(!commands.some((c) => c._obj === "mergeVisible"));
});

test("chat cache persists extended Work logs, chatContext retains interrupted Work memory, and AgentRunner guardrails + summaries work", async () => {
  const conv = newConversation();
  conv.mode = "work";
  conv.messages = [
    { id: "u1", role: "user", mode: "work", text: "给图调色", images: [] },
    {
      id: "a1",
      role: "assistant",
      mode: "work",
      text: "本轮已中断（CLI 响应超时。）",
      images: [],
      incomplete: true,
      errorReason: "CLI 响应超时。",
      errorCode: "CLI_TIMEOUT",
      elapsedMs: 12500,
      modelKey: "cli:codex",
      baseline,
      toolLogs: [
        { name: "ps_camera_raw", label: "Camera Raw 调色", ok: true, summary: "调色 · 图层 #4 · 8 项参数", durationMs: 320, argsSummary: "stampVisible=true" },
      ],
    },
    { id: "u2", role: "user", mode: "work", text: "继续", images: [] },
  ];
  const cache = validateChatCache({ ...emptyChatCache("c1"), activeId: conv.id, conversations: [conv] });
  const storedA1 = cache.conversations[0].messages[1];
  assert.equal(storedA1.errorReason, "CLI 响应超时。");
  assert.equal(storedA1.errorCode, "CLI_TIMEOUT");
  assert.equal(storedA1.elapsedMs, 12500);
  assert.equal(storedA1.toolLogs?.[0].durationMs, 320);
  assert.equal(storedA1.toolLogs?.[0].argsSummary, "stampVisible=true");

  // Interrupted Work message with toolLogs is retained for continuation, while empty Chat interruption is skipped.
  const ctx = chatContext(cache.conversations[0].messages);
  assert.equal(ctx.length, 3);
  const memory = formatWorkTurnMemory(ctx[1]);
  assert.match(memory, /CLI 响应超时/);
  assert.match(memory, /图层 #4/);
  const chatOnly = chatContext([
    { id: "cu1", role: "user", mode: "chat", text: "hi", images: [] },
    { id: "ca1", role: "assistant", mode: "chat", text: "中断", images: [], incomplete: true },
    { id: "cu2", role: "user", mode: "chat", text: "再试", images: [] },
  ]);
  assert.equal(chatOnly.length, 2);

  // AgentRunner injects UXP sandbox note, enriches summaries/durations, and triggers repeated-failure guardrail.
  const seenSteps: ToolStep[] = [];
  let stepIdx = 0;
  const scriptCalls = [
    [
      { id: "1", name: "ps_document", arguments: { action: "listDocuments" } },
      { id: "2", name: "ps_batch_play", arguments: { commands: [{ _obj: "warp" }] } },
    ],
    [{ id: "3", name: "ps_batch_play", arguments: { commands: [{ _obj: "warp" }] } }],
    [],
  ];
  const runner = new AgentRunner({
    runtime: "uxp",
    async photoshop(action, args) {
      if (action === "snapshot_create") return { ...baseline, snapshotName: args.snapshotName, layerIds: [1] };
      if (action === "document") return { activeDocumentId: 4, documents: [{ id: 4, name: "a.jpg" }, { id: 9, name: "b.jpg" }] };
      if (action === "batch_play") throw new AppError("PS_AGENT", "命令不可用");
      return { grouped: false };
    },
    async comfdex() { assert.fail(); },
  });
  const res = await runner.run(
    {
      async executeToolStep(step) {
        seenSteps.push(step);
        const toolCalls = scriptCalls[stepIdx++] ?? [];
        return { text: toolCalls.length ? "" : "已完成", toolCalls };
      },
    },
    { modelId: "m", vision: false, uploadConsent: false, messages: [{ role: "user", text: "测试" }] },
  );
  assert.match(seenSteps[0].messages[0].text, /UXP 插件沙箱/);
  assert.equal(res.toolLogs[0].summary, "共 2 个文档");
  assert.ok(typeof res.toolLogs[0].durationMs === "number");
  assert.equal(res.toolLogs[0].argsSummary, "action=listDocuments");
  const thirdStepMsgs = seenSteps[2].messages;
  const secondFailMsg = thirdStepMsgs[thirdStepMsgs.length - 1];
  assert.match(secondFailMsg.text, /已连续失败 2 次/);
});

test("withModelReconnect cli mode retries transient failures up to 2 times and fails closed immediately on proxy lock/required errors", async () => {
  let calls = 0;
  const reconnectEvents: number[] = [];
  const ok = await withModelReconnect(
    async () => {
      calls++;
      if (calls < 3) throw new AppError("CLI_EMPTY", "CLI 未返回内容。");
      return "recovered";
    },
    (e) => { if (e.phase === "reconnect") reconnectEvents.push(e.attempt); },
    undefined,
    { mode: "cli", delays: [1, 1] },
  );
  assert.equal(ok, "recovered");
  assert.deepEqual(reconnectEvents, [1, 2]);

  for (const code of ["PROXY_FAILED", "PROXY_REQUIRED", "PROXY_INVALID", "PROXY_LOCKED", "PROXY_OVERRIDE", "CLI_EXIT"]) {
    let attempts = 0;
    await assert.rejects(
      withModelReconnect(
        async () => { attempts++; throw new AppError(code, "blocked"); },
        () => {},
        undefined,
        { mode: "cli", delays: [1, 1] },
      ),
      { code },
    );
    assert.equal(attempts, 1, `${code} must never retry`);
  }
});

test("Desktop JSX supports Chinese font aliases, family grouping, replaceSmartFilter, scene openDocuments, and batch_play switch recovery", () => {
  const source = readFileSync(path.resolve("../desktop/native/photoshop.jsx"), "utf8");
  const jsx = source.slice(0, source.indexOf("var dialogs = app.displayDialogs;"));
  const actions: string[] = [];
  const layer: any = { id: 7, name: "Smart", kind: "SMARTOBJECT", typename: "ArtLayer", visible: true, opacity: 100, blendMode: "NORMAL", bounds: [{ as: () => 0 }, { as: () => 0 }, { as: () => 80 }, { as: () => 100 }] };
  const doc: any = { id: 4, name: "Main.jpg", activeHistoryState: "before", activeLayer: layer, resolution: 72, mode: "RGB", bitsPerChannel: "EIGHT", width: { as: () => 80 }, height: { as: () => 100 }, layers: [layer] };
  const refDoc: any = { id: 9, name: "Ref.jpg", width: { as: () => 60 }, height: { as: () => 90 }, layers: [] };
  const app: any = {
    documents: [doc, refDoc],
    activeDocument: doc,
    fonts: [
      { name: "SimSun", family: "SimSun", postScriptName: "SimSun", style: "Regular" },
      { name: "Source Han Serif CN Bold", family: "Source Han Serif CN", postScriptName: "SourceHanSerifCN-Bold", style: "Bold" },
      { name: "Source Han Serif CN Regular", family: "Source Han Serif CN", postScriptName: "SourceHanSerifCN-Regular", style: "Regular" },
      { name: "Inter Regular", family: "Inter", postScriptName: "Inter-Regular", style: "Regular" },
    ],
  };
  class Recorder {
    data: any[] = [];
    constructor() {
      return new Proxy(this, { get: (obj: any, key: string) => key.startsWith("put") ? (...args: any[]) => obj.data.push([key, ...args]) : obj[key] });
    }
  }
  const host: any = {
    app,
    LayerKind: { SMARTOBJECT: "SMARTOBJECT", TEXT: "TEXT" },
    DocumentMode: { RGB: "RGB" },
    BitsPerChannelType: { EIGHT: "EIGHT", SIXTEEN: "SIXTEEN" },
    ActionDescriptor: Recorder, ActionReference: Recorder, ActionList: Recorder,
    DialogModes: { NO: 0 }, DescValueType: { STRINGTYPE: 1 },
    charIDToTypeID: (s: string) => "$" + s,
    stringIDToTypeID: (s: string) => s,
    typeIDToStringID: (s: string) => s,
    executeActionGet() { return { count: 0, hasKey: () => false, getInteger: () => 5, getBoolean: () => false }; },
    executeAction(event: string) {
      actions.push(event);
      if (event === "switchMe") app.activeDocument = refDoc;
    },
  };
  runInNewContext(jsx, host);
  doc.suspendHistory = (_name: string, _expr: string) => { host.agentInHistory(); };
  const invoke = (action: string, args: any) =>
    runInNewContext("agentDispatch(" + JSON.stringify({ action, args }) + ")", host);

  const grouped = invoke("list_fonts", { queries: ["宋体", "Inter"], groupByFamily: true });
  assert.equal(grouped.matched, 4);
  assert.equal(grouped.familyCount, 3);
  assert.equal(grouped.families[1].styles.length, 2);

  const scene = invoke("scene_inspect", {});
  assert.equal(scene.openDocuments.length, 2);
  assert.deepEqual(Array.from(scene.openDocuments, (d: any) => [d.id, d.active]), [[4, true], [9, false]]);

  const acr = invoke("camera_raw", { layerId: 7, replaceSmartFilter: true, temperature: -6 });
  assert.equal(acr.replacedSmartFilter, true);
  assert.ok(actions.includes("$Dlt "));
  assert.ok(actions.includes("Adobe Camera Raw Filter"));

  let caught: any;
  try {
    invoke("batch_play", { commands: [{ _obj: "switchMe" }] });
  } catch (err) {
    caught = err;
  }
  assert.equal(caught?.code, "PS_AGENT");
  assert.equal(app.activeDocument.id, 4);
});

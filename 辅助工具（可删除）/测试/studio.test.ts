import {test} from "node:test";
import assert from "node:assert/strict";
import {parseWorkflowDocument,parsePreviewSpec} from "../../src/core/workflow-document";
import {studioControl} from "../../src/core/studio-controls";
import {photoViewport} from "../../src/ui/photo-viewport";
import {configureTileFilter,pixelOrigin} from "../../src/ui/image-tiles";
import {livePreview} from "../../src/core/live-preview";
import {analyzeWorkflowInvocation} from "../../src/core/native-invocation";
import {defaults as atmosphereDefaults,fractionalBox,transferParams} from "../../src/ui/atmosphere-preview";
import {LENS_MODELS} from "../../src/ui/glow-preview";
import type {ApiWorkflow,NodeCatalog} from "../../src/types";
const workflow:ApiWorkflow={
  "1":{class_type:"LoadImage",inputs:{image:"unused.png"}},
  "2":{class_type:"ComfdexLoadImage16",inputs:{image:"original.png"}},
  "3":{class_type:"Filter",inputs:{image:["2",0],gain:.65,seed:12345,tint:"#FFF1DB",enabled:false,style:"A",size:64}},
  "4":{class_type:"PreviewImage",inputs:{images:["3",0]}},
};
test("minimal preview declarations select a connected pair and preserve explicit fields",()=>{
  const spec={module:"image",version:1,inputNode:"2",outputNode:"4"};
  assert.deepEqual(parsePreviewSpec(true,workflow),spec);
  assert.deepEqual(parsePreviewSpec({title:"柔光"},workflow),{...spec,title:"柔光"});
  assert.throws(()=>parsePreviewSpec({outputNode:"77"},workflow),/输出节点.*77/);
  assert.throws(()=>parsePreviewSpec({inputNode:"1"},workflow),/未连接/);
});
test("studio controls honor schema, override field bounds and avoid huge seed sliders",()=>{
  const catalog:NodeCatalog={Filter:{input:{required:{
    gain:["FLOAT",{min:-1e9,max:1e9,step:.01,default:.5}],size:["INT",{min:0,max:0xffffffffffffffff}],
    seed:["INT",{min:0,max:0xffffffffffffffff}],style:[["A","B"]]
  }}}};
  const control=(field:string,extra={})=>studioControl({nodeId:"3",field,label:field,...extra},workflow,catalog);
  const gain=control("gain");
  assert.equal(gain.controlType,"slider");
  assert.ok(gain.max<100&&gain.min<=.5);
  assert.equal(gain.default,.5);
  assert.equal(gain.step,.01);
  assert.equal(control("gain",{min:-5}).min,-5);
  assert.equal(control("gain",{default:.1}).default,.1);
  assert.equal(control("seed").controlType,"seed");
  assert.equal(control("enabled").controlType,"toggle");
  assert.equal(control("tint").controlType,"color");
  assert.deepEqual(control("style").options,["A","B"]);
  assert.ok(control("size").max<10000);
});
test("named canvas widgets keep FLOAT semantics without object_info",()=>{
  const {workflow:graph,descriptor}=parseWorkflowDocument(JSON.stringify({nodes:[
    {id:1,type:"LoadImage",widgets_values:["a.png"]},
    {id:2,type:"Filter",inputs:[{name:"image",type:"IMAGE",link:1},{name:"gain",type:"FLOAT",widget:{name:"gain"}}],widgets_values:[1]},
    {id:3,type:"PreviewImage",inputs:[{name:"images",type:"IMAGE",link:2}]}
  ],links:[[1,1,0,2,0,"IMAGE"],[2,2,0,3,0,"IMAGE"]],extra:{comfdex:{preview:true}}}));
  assert.equal(descriptor.preview?.inputNode,"1");
  assert.equal(studioControl({nodeId:"2",field:"gain",label:"增益"},graph).step,.1);
});
test("100MP viewport coalesces frames, tiles once, restores lost contexts and releases textures",()=>{
  const original=Object.getOwnPropertyDescriptors(globalThis);
  let uploads=0,released=0,frame:(()=>void)|undefined;
  const rects:number[][]=[],scissors:number[][]=[];
  const gl=new Proxy({
    drawingBufferWidth:1000,drawingBufferHeight:600,NO_ERROR:0,
    getParameter:()=>2048,getError:()=>0,getProgramParameter:()=>true,
    createTexture:()=>({}),deleteTexture:()=>released++,getUniformLocation:(_:unknown,key:string)=>key,
    texImage2D:(...args:any[])=>{const photo=args[5];assert.ok(photo.width<=2048&&photo.height<=2048);uploads++;},
    uniform4f:(key:string,...rect:number[])=>{if(key==="rect")rects.push(rect);},
    scissor:(...rect:number[])=>scissors.push(rect),
  },{get:(obj,key)=>Reflect.get(obj,key)??(()=>{})});
  const canvas=Object.assign(new EventTarget(),{getContext:(type:string)=>type==="2d"?{drawImage(){}}:gl,setAttribute(){},remove(){}});
  const host=Object.assign(new EventTarget(),{clientWidth:500,clientHeight:300,prepend(){},getBoundingClientRect:()=>({left:0,top:0,width:500,height:300})});
  const globals={document:Object.assign(new EventTarget(),{createElement:()=>canvas,hidden:false}),
    window:Object.assign(new EventTarget(),{devicePixelRatio:2}),ResizeObserver:class {observe(){} disconnect(){}},
    requestAnimationFrame:(cb:()=>void)=>{assert.ok(!frame);frame=cb;return 1;},cancelAnimationFrame:()=>{frame=undefined;}};
  const tick=()=>{const cb=frame!;frame=undefined;cb();};
  try{
    Object.assign(globalThis,globals);
    const photo={naturalWidth:10000,naturalHeight:10000} as HTMLImageElement;
    const view=photoViewport(host as unknown as HTMLElement,[photo,photo],()=>{});
    view.wipe(.5);view.zoom(1);tick();
    assert.equal(uploads,50);
    assert.equal(rects[0][2],2046/1000);
    assert.deepEqual(scissors.slice(-2),[[500,0,500,600],[0,0,500,600]]);
    for(let i=0;i<100;i++){view.pan(2,1);view.zoom(2);view.wipe(.4);}
    tick();assert.equal(uploads,50);
    canvas.dispatchEvent(new Event("webglcontextlost",{cancelable:true}));
    view.fit();assert.equal(frame,undefined);
    canvas.dispatchEvent(new Event("webglcontextrestored"));tick();
    assert.equal(uploads,100);
    view.dispose();assert.equal(released,50);
  }finally{
    for(const k of Object.keys(globals)){
      const key=k as keyof typeof original;
      if(original[key])Object.defineProperty(globalThis,key,original[key]!);
      else Reflect.deleteProperty(globalThis,k);
    }
  }
});
test("configureTileFilter switches crisply at 1:1, 0.5-1.0, and <0.5 and pixelOrigin snaps 1:1",()=>{
  const calls:number[][]=[];
  const gl={
    TEXTURE_2D:3553,TEXTURE_MIN_FILTER:10241,TEXTURE_MAG_FILTER:10240,
    NEAREST:9728,LINEAR:9729,LINEAR_MIPMAP_LINEAR:9987,
    texStorage2D(){},bindTexture(){},
    texParameteri(_:number,p:number,v:number){calls.push([p,v]);},
  } as any;
  const tiles=[{texture:{} as WebGLTexture,x:0,y:0,w:100,h:100,origin:[0,0],extent:[1,1]}];
  configureTileFilter(gl,tiles,1);
  assert.deepEqual(calls.slice(-2),[[10241,9728],[10240,9728]]);
  configureTileFilter(gl,tiles,0.75);
  assert.deepEqual(calls.slice(-2),[[10241,9729],[10240,9729]]);
  configureTileFilter(gl,tiles,0.25);
  assert.deepEqual(calls.slice(-2),[[10241,9987],[10240,9729]]);
  assert.equal(pixelOrigin(12.6,1),13);
  assert.equal(pixelOrigin(12.6,0.5),12.6);
});
test("livePreview aborts superseded work and atmosphere auto-matches with matching transfer math",async()=>{
  let ran=0,aborted=0;
  const cancelFirst=livePreview(async signal=>{ran++;signal.addEventListener("abort",()=>aborted++);},15);
  cancelFirst();
  await new Promise(r=>setTimeout(r,30));
  assert.equal(ran,0);
  const cancelSecond=livePreview(async signal=>{
    ran++;
    await new Promise<void>(resolve=>signal.addEventListener("abort",()=>{aborted++;resolve();}));
  },5);
  await new Promise(r=>setTimeout(r,20));
  cancelSecond();
  assert.equal(ran,1);assert.equal(aborted,1);
  assert.deepEqual(transferParams(atmosphereDefaults),[71,0,100/49]);
  const [k,frac]=fractionalBox(12,0.5);
  assert.ok(k>=1&&frac>=0&&frac<=1);
  const atmWorkflow:ApiWorkflow={
    "1":{class_type:"ComfdexLoadImage16",inputs:{image:"a.png",file_path:""}},
    "4":{class_type:"LMNaturalAtmosphere",inputs:{image:["1",0],depth:["1",0],amount:20}},
    "5":{class_type:"ComfdexSaveImage16",inputs:{images:["4",0]}},
  };
  const matched=analyzeWorkflowInvocation({rawText:JSON.stringify(atmWorkflow)});
  assert.equal(matched.mode,"studio");
  assert.equal(matched.studio,"atmosphere");
  assert.deepEqual(LENS_MODELS.photo[2],[-0.096,0,0.106]);
  assert.deepEqual(LENS_MODELS.cine[2],[-0.085,0,0.09]);
  assert.deepEqual(LENS_MODELS.vintage[2],[0.123,0,-0.136]);
});

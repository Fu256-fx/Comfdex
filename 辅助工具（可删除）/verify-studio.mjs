// Run with the installed Playwright Chromium or an isolated local CDP test session.
import {chromium} from "playwright";
import {build} from "esbuild";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
const root=fileURLToPath(new URL(".",import.meta.url));
const bundle=await build({stdin:{contents:`
  import {GlowWebGLRenderer,DEFAULT_GLOW_CONFIG} from "../src/ui/glow-preview";
  import {photoViewport} from "../src/ui/photo-viewport";
  import {loadRelightRenderer} from "../src/ui/relight-preview";
  Object.assign(window,{GlowWebGLRenderer,DEFAULT_GLOW_CONFIG,photoViewport,loadRelightRenderer});
`,resolveDir:root},bundle:true,nodePaths:[root+"node_modules"],write:false});
const browser=process.env.COMFDEX_TEST_CDP?await chromium.connectOverCDP(process.env.COMFDEX_TEST_CDP):await chromium.launch();
try {
  const page=process.env.COMFDEX_TEST_CDP?browser.contexts()[0].pages()[0]:await browser.newPage({deviceScaleFactor:2});
  if(process.env.COMFDEX_TEST_CDP){
    const cdp=await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride",{width:1280,height:720,deviceScaleFactor:2,mobile:false});
  }
  page.on("pageerror",console.error);
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const metrics=await page.evaluate(async()=>{
    const W=320,H=192;
    const canvas=document.createElement("canvas");
    canvas.width=W;canvas.height=H;
    const renderer=new window.GlowWebGLRenderer(canvas),gl=renderer.gl;
    const pass=channels=>({width:W,height:H,channels,data:new Float32Array(W*H*channels)});
    const rgb=pass(3),normal=pass(3),depth=pass(1);
    for(let y=0;y<H;y++)for(let x=0;x<W;x++){
      const i=(y*W+x)*3;
      normal.data.set([.5,.5,1],i);
      if(x>=222&&x<252&&y>=80&&y<112)rgb.data.set([1,1,1],i);
    }
    renderer.load({rgb,normal,depth,sourceWidth:W,sourceHeight:H,warnings:[]});
    const pixels=new Uint8Array(W*H*4);
    const metrics={};
    for(const lens_model of ["photo","cine","vintage"]){
      const scores=[];
      for(const dispersion of [0,.3,.48,.75,1]){
        renderer.configure({...window.DEFAULT_GLOW_CONFIG,lens_model,dispersion});
        renderer.render({mode:"final",zoom:1,pan:[0,0],wipe:.5,original:false,split:false});
        gl.readPixels(0,0,W,H,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
        if(gl.getError())throw Error("WebGL error");
        let sum=0,warm=0,cool=0;
        for(let i=0;i<pixels.length;i+=4){
          const delta=pixels[i]-pixels[i+2];
          sum+=Math.abs(delta);warm=Math.max(warm,delta);cool=Math.max(cool,-delta);
        }
        if(dispersion>=.3&&Math.min(warm,cool)<4)throw Error("weak fringe "+lens_model);
        if(pixels.slice((96*W+237)*4,(96*W+237)*4+3).some(v=>v!==255))throw Error("core");
        scores.push(sum);
      }
      metrics[lens_model]=scores;
    }
    renderer.dispose();
    return metrics;
  });
  console.log("WebGL R/B",metrics);
  for(const scores of Object.values(metrics)){
    assert.equal(scores[0],0);
    for(let i=1;i<scores.length;i++)assert.ok(scores[i]>scores[i-1]);
  }
  for(const backend of ["webgl2","webgl","2d"]){
    const result=await page.evaluate(async backend=>{
      const host=document.createElement("div");
      host.style.cssText="width:128px;height:64px";
      document.body.appendChild(host);
      const sample=async color=>{
        const c=document.createElement("canvas");c.width=8200;c.height=128;
        const ctx=c.getContext("2d");ctx.fillStyle=color;ctx.fillRect(0,0,c.width,c.height);
        ctx.fillStyle="white";ctx.fillRect(4094,0,1,128);
        const photo=new Image();photo.src=c.toDataURL();await photo.decode();return photo;
      };
      const images=await Promise.all([sample("red"),sample("blue")]);
      const original=HTMLCanvasElement.prototype.getContext;
      let uploads=0;
      HTMLCanvasElement.prototype.getContext=function(type,attrs){
        if(type.startsWith("webgl")&&type!==backend)return null;
        const ctx=original.call(this,type,{...attrs,preserveDrawingBuffer:true});
        if(type.startsWith("webgl")&&ctx){
          const upload=ctx.texImage2D.bind(ctx);
          ctx.texImage2D=(...args)=>{uploads++;return upload(...args);};
        }
        return ctx;
      };
      const viewport=window.photoViewport(host,images,()=>{});
      const wait=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      viewport.zoom(1);viewport.wipe(.5);await wait();
      const canvas=host.querySelector("canvas");
      const ctx=original.call(canvas,backend);
      const read=x=>{
        if(backend==="2d")return [...ctx.getImageData(x,50,1,1).data];
        const p=new Uint8Array(4);ctx.readPixels(x,50,1,1,ctx.RGBA,ctx.UNSIGNED_BYTE,p);return [...p];
      };
      const checks=[read(121),read(122),read(123),read(152)];
      viewport.pan(5,0);viewport.zoom(2);viewport.wipe(.25);await wait();
      const before=uploads;
      if(backend!=="2d"){
        const ext=ctx.getExtension("WEBGL_lose_context");
        if(ext){
          const lost=new Promise(r=>canvas.addEventListener("webglcontextlost",r,{once:true}));
          const restored=new Promise(r=>canvas.addEventListener("webglcontextrestored",r,{once:true}));
          ext.loseContext();await lost;await wait();ext.restoreContext();await restored;await wait();
          if(uploads!==2*before)throw Error("context restore");
        }
      }
      viewport.dispose();host.remove();HTMLCanvasElement.prototype.getContext=original;
      return {checks,before};
    },backend);
    assert.deepEqual(result.checks,[[0,0,255,255],[255,255,255,255],[0,0,255,255],[255,0,0,255]]);
    assert.equal(result.before,backend==="2d"?0:6);
    console.log(backend,"DPR 2, 1:1, seam, wipe and upload count passed");
  }
}finally{await browser.close();}

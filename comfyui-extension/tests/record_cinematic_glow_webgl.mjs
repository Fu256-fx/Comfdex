// Records the real renderer API calls for test_cinematic_glow_webgl.py.
import {readFile,writeFile} from 'node:fs/promises';import path from 'node:path';import {fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
let src=await readFile(path.join(here,'../web/cinematic_glow_editor.js'),'utf8');src=src.replace(/^import .* from "\.\.\/\.\.\/scripts\/.*";$/gm,'');
src='const app={registerExtension(){}};const api={};\n'+src;
const m=await import('data:text/javascript;base64,'+Buffer.from(src).toString('base64'));
const constants={TEXTURE_2D:3553,TEXTURE_2D_ARRAY:35866,FRAMEBUFFER:36160,FRAMEBUFFER_COMPLETE:36053,COLOR_ATTACHMENT0:36064,RGBA:6408,RGBA32F:34836,RGBA16F:34842,RGBA8:32856,FLOAT:5126,UNSIGNED_BYTE:5121,TEXTURE_MIN_FILTER:10241,TEXTURE_MAG_FILTER:10240,LINEAR:9729,NEAREST:9728,TEXTURE_WRAP_S:10242,TEXTURE_WRAP_T:10243,CLAMP_TO_EDGE:33071,VERTEX_SHADER:35633,FRAGMENT_SHADER:35632,COMPILE_STATUS:35713,LINK_STATUS:35714,COLOR_BUFFER_BIT:16384,TEXTURE0:33984,TRIANGLES:4};
let next=1;const calls=[];
const gl=new Proxy(constants,{get(obj,key){if(key in obj)return obj[key];if(key==='getExtension')return ()=>({loseContext(){}});if(['getShaderParameter','getProgramParameter'].includes(key))return ()=>true;if(key==='checkFramebufferStatus')return ()=>36053;
if(key==='getUniformLocation')return (program,name)=>({program,name});
if(key.startsWith('create'))return (...args)=>{const id=next++;calls.push([key,args,id]);return id;};
return (...args)=>{calls.push([key,args.map(a=>ArrayBuffer.isView(a)?{float:Buffer.from(a.buffer,a.byteOffset,a.byteLength).toString('base64')}:a)]);};}});
const canvas={width:256,height:256,getContext:()=>gl};const r=new m.GlowRenderer(canvas);
const passes={};for(const [key,name]of Object.entries({rgb:'rgb',depth:'depth',normal:'rgb',matte:'depth'})){const b=await readFile(path.join(here,`e2e_preview/decoder_${name}.png`));passes[key]=await m.decodePng16(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));}
// A constant facing normal separates optical reception from the decoder ramp.
for(let i=0;i<256*256;i++){passes.normal.data[i*3]=.5;passes.normal.data[i*3+1]=.5;passes.normal.data[i*3+2]=1;}
await r.load(passes,{matte_active:false});r.configure(m.SCENE_CONFIG);const state={mode:'final',original:false,wipe:.5,split:false,pan:[0,0],zoom:1};
calls.push(['__start']);r.render(state);calls.push(['__read',['final']]);calls.push(['__rebuildDone']);
for(const mode of m.VIEW_MODES.slice(1)){r.render({...state,mode});calls.push(['__read',[mode]]);}
r.render({...state,original:true});calls.push(['__read',['original']]);r.render({...state,split:true});calls.push(['__read',['split']]);
calls.push(['__framesStart']);for(let i=0;i<60;i++)r.render(state);calls.push(['__framesEnd']);
// Gray off-axis source, with exactly the same framing as the Python test.
canvas.width=256;canvas.height=256;
passes.depth.data.fill(0);passes.rgb.data.fill(0);
for(let y=112;y<144;y++)for(let x=177;x<201;x++)passes.rgb.data.fill(1,(y*256+x)*3,(y*256+x)*3+3);
r.load(passes);
for(const lens_model of ["photo","cine","vintage"])for(const dispersion of [0,.3,.48,.75,1]){
  r.configure({...m.SCENE_CONFIG,lens_model,dispersion});
  r.render(state);
  calls.push(["__read",["prism_"+lens_model+"_"+dispersion]]);
}
const floatEnd=calls.length;r.dispose();
// Floating-point effects must report unsupported devices explicitly.
const fallback=new m.GlowRenderer(canvas);
fallback.floatColor=false;
try { await fallback.load(passes); throw Error('expected float framebuffer requirement'); }
catch(error) { if(!/浮点/.test(error.message)) throw error; }
finally {fallback.dispose();}
await writeFile(path.join(here,'e2e_preview/webgl_commands.json'),JSON.stringify({calls,floatEnd,parameters:m.SCENE_CONFIG}));
console.log(JSON.stringify({calls:calls.length}));

// Deterministic DOM lifecycle/sync checks. This is not a browser layout test.
import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import path from 'node:path';import {fileURLToPath} from 'node:url';import {setMaxListeners,getEventListeners} from 'node:events';
setMaxListeners(0);
let resource=1,contextLosses=0;
const gl=new Proxy({}, {get(_,key){if(key.toUpperCase()===key)return key;if(['getShaderParameter','getProgramParameter'].includes(key))return ()=>true;if(key==='checkFramebufferStatus')return ()=>'FRAMEBUFFER_COMPLETE';if(key==='getExtension')return ()=>({loseContext(){contextLosses++;}});if(key.startsWith('create'))return ()=>resource++;return ()=>{};}});
class Element extends EventTarget {
    constructor(tag){super();this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.style={};this.className='';this.attributes={};this.value='';this.clientWidth=360;this.clientHeight=190;this.width=360;this.height=190;this.classList={toggle:(cls,on)=>{const items=new Set(this.className.split(' ').filter(Boolean));const add=on??!items.has(cls);if(add)items.add(cls);else items.delete(cls);this.className=[...items].join(' ');},remove:cls=>this.classList.toggle(cls,false)};}
    contains(el){return this===el||this.children.some(c=>c.contains(el));}
    querySelector(sel){return this.querySelectorAll(sel)[0];}
    append(...els){for(const el of els){el.remove();this.children.push(el);el.parentElement=this;}}
    insertBefore(el,before){if(before!==null&&!this.children.includes(before))throw new Error('NotFoundError: reference is not a child');el.remove();const i=before===null?this.children.length:this.children.indexOf(before);this.children.splice(i,0,el);el.parentElement=this;}
    remove(){if(this.parentElement){const p=this.parentElement;p.children.splice(p.children.indexOf(this),1);this.parentElement=null;}}
    get lastChild(){return this.children.at(-1);}
    setAttribute(k,v){this.attributes[k]=String(v);}
    getBoundingClientRect(){return {left:0,top:0,width:this.clientWidth,height:this.clientHeight};}
    getClientRects(){return [this.getBoundingClientRect()];}
    getContext(){return gl;}
    setPointerCapture(){}
    focus(){document.activeElement=this;}
    querySelectorAll(selector){const queries=selector.split(',');return this.children.flatMap(el=>[...(queries.some(q=>q.startsWith('.')?el.className.split(' ').includes(q.slice(1)):el.tagName===q.toUpperCase())?[el]:[]),...el.querySelectorAll(selector)]);}
}
globalThis.document={head:new Element('head'),body:new Element('body'),activeElement:null,createElement:tag=>new Element(tag),getElementById:id=>[...document.head.children,...document.body.children].find(x=>x.id===id)};
globalThis.window=new EventTarget();window.devicePixelRatio=1;globalThis.ResizeObserver=class{observe(){}disconnect(){}};
const frames=new Map();let frame=1;globalThis.requestAnimationFrame=fn=>{const id=frame++;frames.set(id,fn);return id;};globalThis.cancelAnimationFrame=id=>frames.delete(id);
const here=path.dirname(fileURLToPath(import.meta.url));let source=await readFile(path.join(here,'../web/cinematic_glow_editor.js'),'utf8');source=source.replace(/^import .* from "\.\.\/\.\.\/scripts\/.*";$/gm,'');
source='const app={registerExtension(e){globalThis.extension=e;},async queuePrompt(...a){globalThis.queueArgs=a;}};const api=globalThis.testApi=new EventTarget();\n'+source;
const mod=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
assert.equal(extension.name,'Comfdex.CinematicGlowEditor');
const node={id:4,properties:{},widgets:[{name:'config_source',value:'interactive_json'},{name:'preset',value:'cinematic'},{name:'glow_config',value:JSON.stringify(mod.DEFAULT_CONFIG)},...mod.PANEL_FIELDS.map(name=>({name,value:mod.DEFAULT_CONFIG[name]}))],graph:{setDirtyCanvas(){}}};
const widget=name=>node.widgets.find(w=>w.name===name);
const before=getEventListeners(window,'keydown').length;
const editor=new mod.GlowEditor(node);document.body.append(editor.root);
const decoded=await mod.decodePng16(await readFile(path.join(here,'e2e_preview/decoder_depth.png')).then(b=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength)));
editor.passes={depth:decoded};editor.renderer.w=256;editor.renderer.h=256;
editor.open();assert.equal(document.body.querySelectorAll('.cg-field').length,7);
editor.controls.exposure[0].value='.81';editor.controls.exposure[0].dispatchEvent(new Event('input'));
assert.equal(JSON.parse(widget('glow_config').value).exposure,.81);assert.equal(widget('exposure').value,.81);
widget('config_source').value='panel_sliders';widget('exposure').value=.42;assert.equal(editor.config.exposure,.42);
widget('glow_config').value='invalid JSON is ignored by panel mode';assert.equal(editor.config.exposure,.42);
editor.close();widget('glow_config').value=JSON.stringify(mod.SCENE_CONFIG);widget('config_source').value='interactive_json';
editor.open();assert.equal(document.body.querySelectorAll('.cg-field').length,8);
assert.equal(editor.controls.halation,undefined);
assert.equal(editor.controls.volume,undefined);
assert.equal(editor.controls.falloff,undefined);
assert.equal(editor.controls.lens_model[0].children.length,3);
for(const lens of ['cine','vintage','photo']){
  editor.controls.lens_model[0].value=lens;editor.controls.lens_model[0].dispatchEvent(new Event('change'));
  assert.equal(JSON.parse(widget('glow_config').value).lens_model,lens);
}
editor.controls.surface[0].value='.35';editor.controls.surface[0].dispatchEvent(new Event('input'));
assert.equal(JSON.parse(widget('glow_config').value).volume,.29);
editor.controls.threshold[0].value='50';editor.controls.threshold[0].dispatchEvent(new Event('input'));
assert.equal(JSON.parse(widget('glow_config').value).threshold,.0005);
assert.equal(editor.controls.threshold[0].value,50);
assert.equal(JSON.parse(widget('glow_config').value).halation,0);
await editor.queue();assert.deepEqual(queueArgs,[0,1]);
let received=[];editor.load=(...args)=>received.push(args);
const event=id=>{const e=new Event('comfdex-glow-passes');Object.defineProperty(e,'detail',{value:{node:id,cache_key:'a'.repeat(64),meta:{cache_hit:true}}});testApi.dispatchEvent(e);};
event('4');event(4);event('8');assert.equal(received.length,2);
editor.renderer.dirty=false;editor.renderer.config={...mod.DEFAULT_CONFIG};editor.renderer.configure({...mod.DEFAULT_CONFIG,exposure:.7});assert.equal(editor.renderer.dirty,false);editor.renderer.configure({...mod.DEFAULT_CONFIG,radius:200});assert.equal(editor.renderer.dirty,true);
editor.close();assert.equal(document.body.querySelectorAll('.cg-overlay').length,0);assert.equal(editor.stage.parentElement,editor.root);assert.equal(editor.status.parentElement,editor.root);
editor.open();window.dispatchEvent(new KeyboardEventShim('keydown','Escape'));assert.equal(document.body.querySelectorAll('.cg-overlay').length,0);
editor.dispose();assert.equal(getEventListeners(window,'keydown').length,before);assert.equal(getEventListeners(testApi,'comfdex-glow-passes').length,0);assert.equal(contextLosses,1);
// Properties restored by ComfyUI after creation are handled by onConfigure;
// properties already present when attaching are reloaded by the microtask.
const node2={...node,id:5,properties:{_comfdexGlowCacheKey:'b'.repeat(64)},widgets:node.widgets.map(w=>({...w}))};
const editor2=new mod.GlowEditor(node2);let restored;editor2.load=key=>restored=key;await Promise.resolve();assert.equal(restored,'b'.repeat(64));editor2.dispose();
const lensNode={id:4,properties:{},widgets:Object.entries({source_mode:"原图高光",exposure:1.05,threshold:.4,radius:192,surface:.7,spatial_depth:.65,lens_model:"现代摄影镜头",dispersion:.48,glow_tint:"#ffffff"}).map(([name,value])=>({name,value}))};
const lensEditor=new mod.GlowEditor(lensNode);
lensEditor.open();
assert.equal(lensEditor.config.lens_model,"photo");
lensEditor.edit({lens_model:"vintage",source_mode:"lamps",threshold:.0005,surface:.35});
const values=Object.fromEntries(lensNode.widgets.map(w=>[w.name,w.value]));
assert.equal(values.lens_model,"复古电影镜头");
assert.equal(values.source_mode,"识别灯光");
assert.equal(values.threshold,.0005);
lensEditor.readWidgets();
assert.equal(lensEditor.config.volume,.29);
assert.equal(lensEditor.config.lens_model,"vintage");
lensEditor.dispose();
console.log(JSON.stringify({direct_lens:"pass",dom_sync:'pass',controls:8,v1_controls:7,string_node_event_match:'pass',cache_reattach:'pass',modal_open_close:'pass',teardown:'pass',layout:'requires browser visual inspection'}));
function KeyboardEventShim(type,key){const e=new Event(type,{cancelable:true});Object.defineProperties(e,{key:{value:key},code:{value:key}});return e;}

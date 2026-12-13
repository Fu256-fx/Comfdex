import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// No browser image decoder participates in the high precision path.
export async function decodePng16(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const signature = [137,80,78,71,13,10,26,10];
    if (!signature.every((v,i) => bytes[i] === v)) throw new Error("Invalid PNG signature");
    let width, height, bitDepth, channels, ended = false;
    const chunks = [];
    for (let p = 8; p + 12 <= bytes.length;) {
        const size = view.getUint32(p), end = p + size + 12;
        if (end > bytes.length) throw new Error("Truncated PNG chunk");
        const type = String.fromCharCode(...bytes.subarray(p+4,p+8));
        if (type === "IHDR") {
            if (size !== 13 || width) throw new Error("Invalid IHDR");
            width = view.getUint32(p+8); height = view.getUint32(p+12);
            bitDepth = bytes[p+16]; channels = ({0:1,2:3,4:2,6:4})[bytes[p+17]];
            if (!width || !height || width*height > 100000000 || !channels || ![8,16].includes(bitDepth) ||
                bytes[p+18] || bytes[p+19] || bytes[p+20]) throw new Error("Unsupported PNG format (noninterlaced 8/16 bit required)");
        } else if (type === "IDAT") chunks.push(bytes.subarray(p+8,p+8+size));
        else if (type === "IEND") { ended = true; break; }
        p = end;
    }
    if (!ended || !width || !chunks.length) throw new Error("Incomplete PNG");
    const packed = new Uint8Array(chunks.reduce((n,c)=>n+c.length,0));
    let cursor=0; for (const chunk of chunks) { packed.set(chunk,cursor); cursor+=chunk.length; }
    let inflated;
    if (typeof DecompressionStream !== "undefined") {
        inflated = new Uint8Array(await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    } else if (typeof process !== "undefined" && process.versions?.node) {
        const { inflateSync } = await import("node:zlib"); inflated = inflateSync(packed);
    } else throw new Error("This browser needs DecompressionStream");
    const bpp=channels*(bitDepth/8), stride=width*bpp;
    if (inflated.length !== height*(stride+1)) throw new Error("Invalid PNG scanline length");
    const raw = new Uint8Array(height*stride);
    const paeth=(a,b,c)=>{const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c;};
    for (let y=0;y<height;y++) {
        const filter=inflated[y*(stride+1)]; if(filter>4) throw new Error("Invalid PNG filter");
        for(let x=0;x<stride;x++) {
            const i=y*stride+x,a=x>=bpp?raw[i-bpp]:0,b=y?raw[i-stride]:0,c=y&&x>=bpp?raw[i-stride-bpp]:0;
            const prediction=[0,a,b,(a+b)>>1,paeth(a,b,c)][filter];
            raw[i]=(inflated[y*(stride+1)+1+x]+prediction)&255;
        }
    }
    const data=new Float32Array(width*height*channels);
    for(let i=0;i<data.length;i++) data[i]=bitDepth===16?(raw[2*i]*256+raw[2*i+1])/65535:raw[i]/255;
    return {width,height,channels,bitDepth,data};
}

// Generated from the Phase 1 contract; meta.json is checked against these on load.
export const PARAMETERS = {
    threshold:[.52,0,8],knee:[.3,.001,2],highlight_gain:[1.35,0,8],chroma_preserve:[.85,0,1],
    temperature_shift:[.12,-1,1],radius:[180,1,4096],falloff_exponent:[2,1,3.5],strength:[.85,0,4],
    occlusion_strength:[1,0,1],occlusion_feather:[.06,.001,.5],depth_focus:[.35,0,1],depth_range:[1,.01,2],
    halation_strength:[.12,0,2],halation_radius:[35,1,1024],halation_warmth:[.8,0,1],normal_influence:[.45,0,1],
    micro_normal_strength:[.3,0,2],rim_strength:[.32,0,2],rim_power:[3,1,12],light_wrap_strength:[.28,0,2],
    light_wrap_radius:[12,1,128],pro_mist_strength:[.055,0,.5],highlight_rolloff:[.8,0,1]
};
export const DEFAULT_CONFIG=Object.freeze({version:1,...Object.fromEntries(Object.entries(PARAMETERS).map(([k,v])=>[k,v[0]])),glow_tint:"#fff2de"});
export const PRESETS=Object.freeze({cinematic:{},subtle_pro_mist:{strength:.3,halation_strength:.04,pro_mist_strength:.025},optical_bloom:{radius:260,strength:.9,halation_strength:0},film_halation:{strength:.3,halation_strength:.45,halation_warmth:1}});
export const PANEL_FIELDS=["threshold","radius","strength","occlusion_strength","normal_influence","rim_strength","light_wrap_strength","pro_mist_strength","highlight_rolloff","glow_tint"];
export function mergeConfig(json="",source="interactive_json",preset="cinematic",sliders={},clamp=false) {
    if(!["interactive_json","panel_sliders"].includes(source) || !Object.hasOwn(PRESETS,preset)) throw new Error("Unknown config source/preset");
    const values=source==="interactive_json"?(typeof json==="string"?(json.trim()?JSON.parse(json):{}):json):sliders;
    if(!values || Array.isArray(values) || typeof values!=="object") throw new Error("glow_config must be a JSON object");
    for(const key of Object.keys(values)) if(!Object.hasOwn(DEFAULT_CONFIG,key)) throw new Error(`Unknown glow_config field: ${key}`);
    const c={...DEFAULT_CONFIG,...PRESETS[preset],...values};
    if(c.version!==1 || !/^#[0-9a-fA-F]{6}$/.test(c.glow_tint)) throw new Error("Invalid version or glow_tint");
    for(const [key,[,lo,hi]] of Object.entries(PARAMETERS)) {
        if(typeof c[key]!=="number" || !Number.isFinite(c[key])) throw new Error(`${key} must be finite`);
        if(clamp)c[key]=Math.min(hi,Math.max(lo,c[key]));
        else if(c[key]<lo||c[key]>hi)throw new Error(`${key} out of range`);
    }
    return c;
}
export function octavePlan(radius,exponent,longEdge) {
    const entries=Array.from({length:7},(_,i)=>({sigma:Math.max(.45,radius*longEdge/2048*2**(i-6)),weight:2**(-(exponent-1.15)*i*.18)}));
    const sum=entries.reduce((s,e)=>s+e.weight,0); return entries.map(e=>({...e,weight:e.weight/sum}));
}
export const VIEW_MODES=["final","glow_only","occlusion","normal_response","depth","matte"];
const VIEW_LABELS=["最终成片","只看光晕层","检查前景遮挡","检查立体受光","查看景深层次","查看发丝遮罩"];
export const VERT=`#version 300 es
out vec2 uv;
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);uv=p;gl_Position=vec4(p*2.-1.,0,1);}`;
export const COMMON=`precision highp float;
precision highp sampler2DArray;
in vec2 uv;out vec4 outColor;
uniform sampler2D rgb,depth,normal,matte;
${Object.keys(PARAMETERS).map(k=>`uniform float ${k};`).join("\n")}
uniform vec3 tint;uniform vec2 size;uniform float matteActive;
const vec3 LUMA=vec3(.2126,.7152,.0722);
float ss(float x){x=clamp(x,0.,1.);return x*x*(3.-2.*x);}
vec3 linearize(vec3 x){return mix(pow(max((x+.055)/1.055,vec3(0)),vec3(2.4)),x/12.92,lessThanEqual(x,vec3(.04045)));}
vec3 encode(vec3 x){return mix(1.055*pow(max(x,vec3(0)),vec3(1./2.4))-.055,x*12.92,lessThanEqual(x,vec3(.0031308)));}
vec3 emission(vec2 p){vec3 c=linearize(texture(rgb,p).rgb);float l=dot(c,LUMA),e=l-threshold;float s=pow(clamp(e+knee,0.,2.*knee),2.)/(4.*knee);return max(max(e,s),0.)*highlight_gain*mix(vec3(1),c/max(l,1e-6),chroma_preserve)*linearize(tint);}
float basis(float d,float center){float sum=0.;for(int i=0;i<5;i++)sum+=.5+.5*cos(3.141592653589793*min(1.,abs(d-float(i)*.25)*4.));return (.5+.5*cos(3.141592653589793*min(1.,abs(d-center)*4.)))/max(sum,1e-8);}
vec2 scharr(sampler2D t,vec2 p,int kind){vec2 g=vec2(0);for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec4 v=texture(t,p+vec2(x,y)/size);float a=kind==1?dot(v.rgb,LUMA):v.r;g.x+=a*float(x)*(y==0?10.:3.);g.y+=a*float(y)*(x==0?10.:3.);}return g/32.;}
`;
export const SHADERS={
    extract:`uniform float center,hot;
void main(){float d=texture(depth,uv).r,w=basis(d,center),support=1.-ss((d-center-occlusion_feather)/occlusion_feather);vec3 e=emission(uv)*w;if(hot>.5)e*=ss((dot(linearize(texture(rgb,uv).rgb),LUMA)-threshold*1.15)/max(.1,knee));else e*=support;outColor=vec4(e,hot>.5?1.:support);}`,
    copy:`uniform sampler2D source;void main(){outColor=texture(source,uv);}`,
    downsample:`uniform sampler2D source;uniform vec2 targetSize;
void main(){vec2 d=.25/targetSize;outColor=(texture(source,uv+vec2(-d.x,-d.y))+texture(source,uv+vec2(d.x,-d.y))+texture(source,uv+vec2(-d.x,d.y))+texture(source,uv+d))*.25;}`,
    blur:`uniform sampler2D source;uniform vec2 axis;uniform float sigma;
void main(){vec4 s=vec4(0);float w=0.;for(int i=-10;i<=10;i++){float k=exp(-float(i*i)/(2.*sigma*sigma));s+=texture(source,uv+axis*float(i))*k;w+=k;}outColor=s/w;}`,
    accumulate:`uniform sampler2D source,previous;uniform float weight,focus,hot;
void main(){vec4 b=texture(source,uv);vec3 v=hot>.5?b.rgb*vec3(1,1.-.65*halation_warmth,1.-.9*halation_warmth):b.rgb/max(b.a,.08)*ss(b.a/.08)*focus;outColor=vec4(texture(previous,uv).rgb+v*weight,1);}`,
    sum:`uniform sampler2DArray layers;void main(){vec3 s=vec3(0);for(int i=0;i<5;i++)s+=texture(layers,vec3(uv,i)).rgb;outColor=vec4(s,1);}`,
    direction:`uniform sampler2D source;void main(){vec2 g=scharr(source,uv,1),d=scharr(depth,uv,0);outColor=vec4(normalize(vec3(g.x+.05*d.x,-g.y-.05*d.y,max(length(g)*.35,.001)))*.5+.5,1);}`,
    edge:`void main(){float d=texture(depth,uv).r,a=texture(matte,uv).r;vec2 g=matteActive>.5?scharr(matte,uv,0):scharr(depth,uv,0);outColor=vec4(min(1.,length(g)*4.),d,a,1);}`,
    final:`uniform sampler2DArray layers,halos;uniform sampler2D direction,edges,wrapped,veil,micro;
uniform int mode;uniform float original,wipe,split;uniform vec2 viewport,pan;uniform float zoom;
void main(){vec2 screen=vec2(uv.x,1.-uv.y);vec2 p=(screen*viewport-viewport*.5-pan)/(size*zoom)+.5;
if(any(lessThan(p,vec2(0)))||any(greaterThan(p,vec2(1)))){outColor=vec4(vec3(.035),1);return;}
vec3 base=texture(rgb,p).rgb;float d=texture(depth,p).r,a=texture(matte,p).r;
vec3 n=normalize(texture(normal,p).rgb*2.-1.);vec2 g=scharr(rgb,p,1)-scharr(micro,p,1);
vec3 detail=normalize(vec3(-tanh(g.x*micro_normal_strength),tanh(g.y*micro_normal_strength),1));
vec3 t=n+vec3(0,0,1),u=detail*vec3(-1,-1,1);n=normalize(t*dot(t,u)/max(t.z,1e-5)-u);
vec3 glow=vec3(0),blocked=vec3(0);float total=0.,hidden=0.;
for(int i=0;i<5;i++){vec3 l=texture(layers,vec3(p,i)).rgb*strength+texture(halos,vec3(p,i)).rgb*halation_strength;float near=ss((d-float(i)*.25-occlusion_feather*.5)/occlusion_feather),tr=1.-occlusion_strength*near;glow+=l*tr;blocked+=l*(1.-tr);float e=dot(l,LUMA);total+=e;hidden+=e*(1.-tr);}
glow*=vec3(1.+.25*temperature_shift,1,1.-.35*temperature_shift);
float edge=texture(edges,p).r,fresnel=pow(1.-clamp(n.z,0.,1.),rim_power);
float rim=edge*(.25+.75*fresnel)*rim_strength;
float wrapField=texture(wrapped,p).r;
float wrap=wrapField*ss((wrapField-.001)/.009)*(matteActive>.5?a:d)*light_wrap_strength;
vec3 light=normalize(texture(direction,p).rgb*2.-1.);float response=(1.-normal_influence)+normal_influence*(.2+.8*max(dot(n,light),0.));glow*=response;
glow+=blocked*(rim+wrap)+texture(veil,vec2(.5)).rgb*pro_mist_strength;
vec3 result=linearize(base)+glow;
if(highlight_rolloff>0.){float k=1.-.65*highlight_rolloff,s=1.-k;result=mix(k+s*(1.-exp(-max(result-k,vec3(0))/s)),result,lessThanEqual(result,vec3(k)));}
vec3 c=encode(result);
if(mode==1)c=encode(glow);if(mode==2)c=vec3(hidden/max(total,1e-8));if(mode==3)c=vec3(response);
if(mode==4)c=mix(vec3(d),vec3(.15,.85,1.),.6*(1.-smoothstep(depth_range*.06,depth_range*.06+.015,abs(d-depth_focus))));
if(mode==5)c=vec3(a);
if(original>.5||(split>.5&&uv.x<wipe))c=base;
if(split>.5&&abs(uv.x-wipe)<1./viewport.x)c=vec3(.95,.7,.32);
outColor=vec4(c,1);}`
};

export class GlowRenderer {
    constructor(canvas) {
        this.canvas=canvas;this.gl=canvas.getContext("webgl2",{alpha:false,antialias:false,preserveDrawingBuffer:true});
        if(!this.gl)throw new Error("WebGL2 不可用");
        const g=this.gl;
        this.floatColor=!!(g.getExtension("EXT_color_buffer_float")||g.getExtension("EXT_color_buffer_half_float"));
        this.floatLinear=!!g.getExtension("OES_texture_float_linear");g.getExtension("OES_texture_half_float_linear");
        this.programs={};this.textures=new Set();this.targets=[];this.inputs={};this.config={...DEFAULT_CONFIG};
        this.fbo=g.createFramebuffer();this.vao=g.createVertexArray();g.bindVertexArray(this.vao);
        for(const [name,body] of Object.entries(SHADERS))this.programs[name]=this.program(VERT,`#version 300 es\n${COMMON}\n${body}`);
        // Test the actual attachment, rather than assuming extension presence is enough.
        const probe=this.target(2,2);
        if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE){this.floatColor=false;g.deleteTexture(probe.texture);this.textures.delete(probe.texture);}
        else {g.deleteTexture(probe.texture);this.textures.delete(probe.texture);}
        g.bindFramebuffer(g.FRAMEBUFFER,null);
    }
    program(vs,fs) {
        const g=this.gl,compile=(kind,src)=>{const s=g.createShader(kind);g.shaderSource(s,src);g.compileShader(s);if(!g.getShaderParameter(s,g.COMPILE_STATUS)) {const log=g.getShaderInfoLog(s);g.deleteShader(s);throw new Error(log);}return s;};
        const v=compile(g.VERTEX_SHADER,vs),f=compile(g.FRAGMENT_SHADER,fs),p=g.createProgram();g.attachShader(p,v);g.attachShader(p,f);g.linkProgram(p);g.deleteShader(v);g.deleteShader(f);
        if(!g.getProgramParameter(p,g.LINK_STATUS))throw new Error(g.getProgramInfoLog(p));return p;
    }
    texture(w,h,data=null,array=false,input=false) {
        const g=this.gl,t=g.createTexture(),kind=array?g.TEXTURE_2D_ARRAY:g.TEXTURE_2D;this.textures.add(t);g.bindTexture(kind,t);
        const internal=this.floatColor?(input&&this.floatLinear?g.RGBA32F:g.RGBA16F):g.RGBA8;
        const format=this.floatColor?g.FLOAT:g.UNSIGNED_BYTE;
        if(data&&!this.floatColor)data=Uint8Array.from(data,x=>Math.round(Math.min(1,Math.max(0,x))*255));
        if(array)g.texImage3D(kind,0,internal,w,h,5,0,g.RGBA,format,null);
        else g.texImage2D(kind,0,internal,w,h,0,g.RGBA,format,data);
        g.texParameteri(kind,g.TEXTURE_MIN_FILTER,g.LINEAR);g.texParameteri(kind,g.TEXTURE_MAG_FILTER,g.LINEAR);
        g.texParameteri(kind,g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE);g.texParameteri(kind,g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE);
        return {texture:t,w,h,array};
    }
    target(w,h){const t=this.texture(w,h);this.gl.bindFramebuffer(this.gl.FRAMEBUFFER,this.fbo);this.gl.framebufferTexture2D(this.gl.FRAMEBUFFER,this.gl.COLOR_ATTACHMENT0,this.gl.TEXTURE_2D,t.texture,0);return t;}
    clear(t){const g=this.gl;g.bindFramebuffer(g.FRAMEBUFFER,this.fbo);g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,t.texture,0);g.clearColor(0,0,0,0);g.clear(g.COLOR_BUFFER_BIT);}
    draw(name,target,textures={},values={}) {
        const g=this.gl,p=this.programs[name];g.useProgram(p);g.bindVertexArray(this.vao);g.bindFramebuffer(g.FRAMEBUFFER,target?this.fbo:null);
        if(target)g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,target.texture,0);
        g.viewport(0,0,target?.w??this.canvas.width,target?.h??this.canvas.height);
        const uniforms={...this.config,size:[this.w,this.h],tint:[1,3,5].map(i=>parseInt(this.config.glow_tint.slice(i,i+2),16)/255),matteActive:this.meta?.matte_active?1:0,...values};
        for(const [key,value]of Object.entries(uniforms)){const loc=g.getUniformLocation(p,key);if(loc===null)continue;if(Array.isArray(value))g[`uniform${value.length}fv`](loc,value);else if(key==="mode")g.uniform1i(loc,value);else if(typeof value==="number")g.uniform1f(loc,value);}
        let unit=0;for(const [key,t]of Object.entries({...this.inputs,...textures})){const loc=g.getUniformLocation(p,key);if(loc===null||!t)continue;g.activeTexture(g.TEXTURE0+unit);g.bindTexture(t.array?g.TEXTURE_2D_ARRAY:g.TEXTURE_2D,t.texture);g.uniform1i(loc,unit++);}
        g.drawArrays(g.TRIANGLES,0,3);
    }
    releaseTargets(){for(const t of this.targets){this.gl.deleteTexture(t.texture);this.textures.delete(t.texture);}this.targets=[];}
    work(w=this.w,h=this.h){const t=this.target(w,h);this.targets.push(t);return t;}
    discard(t){this.gl.deleteTexture(t.texture);this.textures.delete(t.texture);const i=this.targets.indexOf(t);if(i>=0)this.targets.splice(i,1);}
    blur(source,sigma) {
        const factor=Math.max(1,sigma/2),w=Math.max(1,Math.round(source.w/factor)),h=Math.max(1,Math.round(source.h/factor));
        const a=this.work(w,h),b=this.work(w,h),s=Math.max(.3,sigma*Math.max(w,h)/Math.max(source.w,source.h));
        let reduced=source;
        // Area-like half-scale pyramid retains small bright emitters which a
        // single bilinear resize would miss at large optical radii.
        while(reduced.w>w*2||reduced.h>h*2){const next=this.work(Math.max(w,Math.ceil(reduced.w/2)),Math.max(h,Math.ceil(reduced.h/2)));this.draw("downsample",next,{source:reduced},{targetSize:[next.w,next.h]});if(reduced!==source)this.discard(reduced);reduced=next;}
        this.draw(reduced.w===w&&reduced.h===h?"copy":"downsample",a,{source:reduced},{targetSize:[w,h]});if(reduced!==source)this.discard(reduced);
        this.draw("blur",b,{source:a},{axis:[1/w,0],sigma:s});this.draw("blur",a,{source:b},{axis:[0,1/h],sigma:s});this.discard(b);return a;
    }
    async load(passes,meta) {
        this.releaseTargets();for(const t of Object.values(this.inputs)){this.gl.deleteTexture(t.texture);this.textures.delete(t.texture);}this.inputs={};
        this.w=passes.rgb.width;this.h=passes.rgb.height;this.meta=meta;
        for(const [key,p]of Object.entries(passes)) {
            if(p.width!==this.w||p.height!==this.h)throw new Error("Pass dimensions disagree");
            const rgba=new Float32Array(p.width*p.height*4);
            for(let i=0;i<p.width*p.height;i++) {const a=i*p.channels,b=i*4;
                rgba[b]=p.data[a];rgba[b+1]=p.channels<=2?p.data[a]:p.data[a+1];rgba[b+2]=p.channels<=2?p.data[a]:p.data[a+2];rgba[b+3]=p.channels===2?p.data[a+1]:p.channels===4?p.data[a+3]:1;
            }
            this.inputs[key]=this.texture(this.w,this.h,rgba,false,true);
        }
        this.dirty=true;
    }
    configure(config) {
        const globalFields=["threshold","knee","highlight_gain","chroma_preserve","glow_tint","radius","falloff_exponent","occlusion_feather","depth_focus","depth_range","halation_radius","halation_warmth","light_wrap_radius"];
        this.dirty ||= globalFields.some(key=>this.config[key]!==config[key]);this.config={...config};
    }
    rebuild() {
        this.releaseTargets();const g=this.gl,c=this.config;
        const layers=this.texture(this.w,this.h,null,true),halos=this.texture(this.w,this.h,null,true);this.targets.push(layers,halos);
        this.fields={layers,halos};
        for(let k=0;k<5;k++)for(let hot=0;hot<2;hot++) {
            const src=this.work();this.draw("extract",src,{}, {center:k*.25,hot});
            let a=this.work(),b=this.work();this.clear(a);
            const plan=hot?[{sigma:c.halation_radius*Math.max(this.w,this.h)/2048,weight:1}]:octavePlan(c.radius,c.falloff_exponent,Math.max(this.w,this.h));
            for(const {sigma,weight}of plan) {const blurred=this.blur(src,sigma);this.draw("accumulate",b,{source:blurred,previous:a},{weight,focus:Math.exp(-.5*((k*.25-c.depth_focus)/c.depth_range)**2),hot});[a,b]=[b,a];this.discard(blurred);}
            g.bindFramebuffer(g.FRAMEBUFFER,this.fbo);g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,a.texture,0);
            g.bindTexture(g.TEXTURE_2D_ARRAY,(hot?halos:layers).texture);g.copyTexSubImage3D(g.TEXTURE_2D_ARRAY,0,0,0,k,0,0,this.w,this.h);
            this.discard(src);this.discard(a);this.discard(b);
        }
        const sum=this.work();this.draw("sum",sum,{layers});
        let avg=sum;while(avg.w>1||avg.h>1){const next=this.work(Math.max(1,Math.floor(avg.w/2)),Math.max(1,Math.floor(avg.h/2)));this.draw("downsample",next,{source:avg},{targetSize:[next.w,next.h]});if(avg!==sum)this.discard(avg);avg=next;}
        this.fields.veil=avg;
        const mid=this.blur(sum,Math.max(.5,c.radius*Math.max(this.w,this.h)/2048/8));
        this.fields.direction=this.work();this.draw("direction",this.fields.direction,{source:mid});this.discard(mid);if(sum!==avg)this.discard(sum);
        this.fields.edges=this.work();this.draw("edge",this.fields.edges);
        this.fields.wrapped=this.blur(this.fields.edges,Math.min(30,Math.max(.5,c.light_wrap_radius*Math.max(this.w,this.h)/2048)));
        this.fields.micro=this.blur(this.inputs.rgb,2);this.dirty=false;
    }
    render(state) {if(!this.w)return;if(this.dirty)this.rebuild();this.draw("final",null,this.fields,{mode:VIEW_MODES.indexOf(state.mode),original:state.original?1:0,wipe:state.wipe,split:state.split?1:0,viewport:[this.canvas.width,this.canvas.height],pan:state.pan,zoom:state.zoom});}
    dispose(){this.releaseTargets();for(const t of this.textures)this.gl.deleteTexture(t);for(const p of Object.values(this.programs))this.gl.deleteProgram(p);this.gl.deleteFramebuffer(this.fbo);this.gl.deleteVertexArray(this.vao);this.gl.getExtension("WEBGL_lose_context")?.loseContext();}
}

const LABELS={
    strength:"辉光强弱",radius:"光晕扩散范围",threshold:"哪些亮处会发光",occlusion_strength:"前景遮挡明显度",
    light_wrap_strength:"边缘裹光融边",glow_tint:"辉光色调",
    knee:"起晕柔和过渡",highlight_gain:"高光爆发感",chroma_preserve:"保留原图色彩",temperature_shift:"光晕冷暖倾向",
    falloff_exponent:"光晕中心聚散",pro_mist_strength:"整体黑柔空气感",highlight_rolloff:"高光防死白保护",
    occlusion_feather:"遮挡边缘柔和度",depth_focus:"对焦景深位置",depth_range:"起效景深厚度",
    halation_strength:"胶片红晕强弱",halation_radius:"胶片红晕范围",halation_warmth:"红晕暖红程度",
    normal_influence:"立体朝向受光",micro_normal_strength:"发丝与皮肤微纹理受光",
    rim_strength:"逆光轮廓亮边",rim_power:"轮廓亮边集中度",light_wrap_radius:"裹光渗透宽度"
};
const HINTS={
    strength:"越往右，高光散发的影视柔光越明显",
    radius:"控制光晕向外铺开的宽窄，越大越有空气感",
    threshold:"越往左越多亮处发光，越往右只让最亮高光起晕",
    occlusion_strength:"越高，近景人物/物体越能明显挡住背后强光，不糊脸",
    light_wrap_strength:"让背后强光轻裹发丝与轮廓边缘，消除生硬切边与白边",
    glow_tint:"点击下方色球快速切换，也可点击色块自定义颜色",
    knee:"数值越大，亮部与暗部之间起晕过渡越平顺",
    highlight_gain:"提升强光核心的能量亮度",
    chroma_preserve:"越高越保留原本灯光颜色，越低越偏向所选辉光色调",
    temperature_shift:"负值偏清冷蓝，正值偏暖金氛围",
    falloff_exponent:"越低外围光晕越宽广，越高能量越集中在亮核附近",
    pro_mist_strength:"模拟电影黑柔滤镜的轻微全画面柔雾统一感",
    highlight_rolloff:"柔化最亮高光，防止大光比画面过曝死白",
    occlusion_feather:"调大让前景遮挡边界更柔和，调小则遮挡更利落",
    depth_focus:"配合画面「点画面选景深」按钮，指定哪一层景深最容易起辉光",
    depth_range:"数值越大，前后景一起起晕的范围越广",
    halation_strength:"在极亮高光边缘叠出经典电影胶片的暖红光晕",
    halation_radius:"控制胶片红晕向外扩散的宽窄",
    halation_warmth:"越往右红橙胶片感越浓",
    normal_influence:"根据物体 3D 朝向自然衰减：迎光面亮、背光面保持立体暗部",
    micro_normal_strength:"结合原图高频纹理，让发丝、衣褶和皮肤细节更自然地接光",
    rim_strength:"在逆光边缘勾出细腻发丝与肩线轮廓光",
    rim_power:"数值越高，轮廓光越细越贴边",
    light_wrap_radius:"控制背景强光向人物暗部边缘渗透的像素宽度"
};
const CORE_KEYS=["strength","radius","threshold","occlusion_strength","light_wrap_strength","glow_tint"];
const ADVANCED_GROUPS={
    "进阶 · 亮部过渡与黑柔氛围":["pro_mist_strength","highlight_rolloff","knee","highlight_gain","chroma_preserve","temperature_shift","falloff_exponent"],
    "进阶 · 复古胶片红晕":["halation_strength","halation_radius","halation_warmth"],
    "进阶 · 景深与遮挡细节":["occlusion_feather","depth_focus","depth_range"],
    "进阶 · 立体受光与发丝微光":["normal_influence","micro_normal_strength","rim_strength","rim_power","light_wrap_radius"]
};
const PRESET_CARDS=[
    ["cinematic","经典电影柔光","高光自然晕开，人物稳挡强光"],
    ["subtle_pro_mist","黑柔滤镜感","轻柔亮部，暗部扎实不发灰"],
    ["optical_bloom","梦幻光学光晕","光晕宽广顺滑，空气感十足"],
    ["film_halation","复古胶片红晕","高光边缘泛出暖红胶片晕染"]
];
const TINT_SWATCHES=[
    ["#fff2de","电影暖白"],
    ["#ffffff","纯净自然白"],
    ["#ffd9a8","落日暖金"],
    ["#cfe4ff","清冷电影蓝"],
    ["#ffd6e6","梦幻柔粉"]
];
const HIDDEN_WIDGETS=new Set(["config_source","preset","glow_config","tile_size",...PANEL_FIELDS]);

function element(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text)e.textContent=text;return e;}
function hideNodeWidgets(node){
    for(const w of node.widgets??[]){
        if(!HIDDEN_WIDGETS.has(w.name))continue;
        w.hidden=true;w.computedHeight=0;w.computeSize=()=>[0,-4];
        if(w.inputEl)w.inputEl.style.display="none";
        if(w.labelEl)w.labelEl.style.display="none";
    }
}
function styles(){if(document.getElementById("comfdex-glow-style"))return;const s=element("style");s.id="comfdex-glow-style";s.textContent=`
.cg{font:12px/1.5 "Microsoft YaHei UI",system-ui,sans-serif;color:#e6e7ec;background:#14151a;border-radius:10px;overflow:hidden;min-width:280px;box-sizing:border-box}
.cg *{box-sizing:border-box}
.cg button,.cg select{font:inherit;color:#e6e7ec;background:#262831;border:1px solid #3c3f4c;border-radius:7px;padding:5px 10px;cursor:pointer;transition:border-color .15s,background .15s}
.cg button:hover,.cg button.active,.cg select:hover{border-color:#e5ae64;color:#ffe4b8;background:#312d28}
.cg button:focus-visible,.cg input:focus-visible,.cg select:focus-visible{outline:2px solid #e5ae64;outline-offset:1px}
.cg-inline{height:350px;display:flex;flex-direction:column;border:1px solid #2c2e38}
.cg-stage{position:relative;overflow:hidden;min-height:220px;background:#0b0c10;touch-action:none;flex:1}
.cg canvas{display:block;width:100%;height:100%;position:absolute;inset:0}
.cg-pill-pop{position:absolute;right:10px;bottom:10px;z-index:3;background:rgba(24,25,32,.86)!important;backdrop-filter:blur(8px);border-color:rgba(229,174,100,.55)!important;color:#ffe4b8!important;font-weight:600;padding:6px 12px!important;border-radius:999px!important;box-shadow:0 6px 20px rgba(0,0,0,.45)}
.cg-pill-pop:hover{background:rgba(97,69,45,.92)!important}
.cg-hud{position:absolute;bottom:10px;left:10px;z-index:2;pointer-events:none;color:#f3d8ae;background:rgba(12,13,18,.78);backdrop-filter:blur(6px);padding:3px 9px;border-radius:999px;font-size:11px;border:1px solid rgba(255,255,255,.08)}
.cg-float{position:absolute;top:12px;z-index:4;display:flex;gap:6px;align-items:center;padding:5px 7px;border-radius:999px;background:rgba(18,20,27,.82);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.1);box-shadow:0 8px 24px rgba(0,0,0,.4)}
.cg-float-l{left:12px}.cg-float-r{right:12px}
.cg-float-b{position:absolute;right:12px;bottom:10px;z-index:4;display:flex;gap:4px;padding:4px 6px;border-radius:999px;background:rgba(18,20,27,.82);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.1)}
.cg-float button,.cg-float select,.cg-float-b button{background:transparent;border-color:transparent;padding:4px 9px;border-radius:999px;font-size:11.5px}
.cg-float button:hover,.cg-float button.active,.cg-float-b button:hover,.cg-float-b button.active{background:rgba(229,174,100,.2);border-color:rgba(229,174,100,.55);color:#ffe4b8}
.cg-float select{background:rgba(36,38,48,.9);border:1px solid rgba(255,255,255,.12);padding:3px 8px}
.cg-status{padding:6px 10px 4px;color:#9fa7b8;font-size:11.5px;white-space:pre-wrap;background:#181920;border-top:1px solid #292b35}
.cg-node-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:4px 10px 8px;background:#181920}
.cg-bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:9px 12px}
.cg-overlay{position:fixed;inset:0;z-index:100000;display:grid;place-items:center;background:rgba(0,0,0,.76);backdrop-filter:blur(8px)}
.cg-modal{width:92vw;height:92vh;display:flex;flex-direction:column;border:1px solid #3c3e49;box-shadow:0 24px 90px rgba(0,0,0,.72)}
.cg-head{background:#181921;border-bottom:1px solid #2b2d37;padding:8px 14px}
.cg-body{display:flex;flex:1;min-height:0}
.cg-viewport{flex:1;display:flex;flex-direction:column;min-width:0;position:relative}
.cg-modal .cg-stage{min-height:0}
.cg-sidebar{width:340px;display:flex;flex-direction:column;border-left:1px solid #2d2f3a;background:#171820}
.cg-scroll{flex:1;overflow:auto;padding:12px 14px}
.cg-sec-title{font-size:12px;font-weight:700;color:#f1cfa0;margin:4px 0 8px;letter-spacing:.3px}
.cg-presets{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-bottom:14px}
.cg-pcard{display:flex;flex-direction:column;align-items:flex-start;text-align:left;padding:8px 9px!important;border-radius:8px!important;background:#20222b!important;border:1px solid #343746!important}
.cg-pcard b{font-size:12px;color:#f2f3f7;font-weight:600}
.cg-pcard span{font-size:10.5px;color:#98a0b2;line-height:1.35;margin-top:2px}
.cg-pcard.active{background:rgba(229,174,100,.14)!important;border-color:#e5ae64!important}
.cg-pcard.active b{color:#ffe4b8}
.cg-field{display:grid;grid-template-columns:1fr 66px;gap:4px 8px;margin:11px 0}
.cg-field label{grid-column:1/-1;font-weight:600;color:#e8e9ef;font-size:12px}
.cg-hint{grid-column:1/-1;font-size:11px;color:#8e96a8;margin-top:-2px;line-height:1.35}
.cg-swatches{grid-column:1/-1;display:flex;gap:7px;align-items:center;margin:2px 0 3px}
.cg-swatch{width:22px;height:22px;border-radius:999px!important;padding:0!important;border:2px solid rgba(255,255,255,.22)!important;flex:none}
.cg-swatch.active{border-color:#e5ae64!important;transform:scale(1.12)}
.cg input{min-width:0;accent-color:#e5ae64;color:#e6e7ec;background:#22242d;border:1px solid #3c3f4d;border-radius:5px;padding:3px 5px;width:100%;font-size:11.5px}
.cg input[type=range]{padding:0;border:none;background:transparent}
.cg input[type=color]{height:28px;padding:2px}
.cg details{border-top:1px solid #2b2d38;padding:9px 0}
.cg summary{cursor:pointer;font-weight:600;color:#b8c0d2;font-size:12px;user-select:none}
.cg summary:hover{color:#f1cfa0}
.cg-side-foot{padding:10px 14px;border-top:1px solid #2b2d37;background:#14151c;display:flex;flex-direction:column;gap:6px}
.cg-primary{background:linear-gradient(135deg,#8d6133,#684626)!important;border-color:#d8a35c!important;color:#fff0d4!important;font-weight:600;padding:7px 12px!important}
.cg-primary:hover{filter:brightness(1.08)}
.cg-version{color:#8f97a8;font-size:11px}
@media(max-width:780px){.cg-sidebar{width:260px}.cg-presets{grid-template-columns:1fr}}`;document.head.append(s);}

export class GlowEditor {
    constructor(node) {
        styles();this.node=node;this.abort=new AbortController();this.bindings=[];this.state={mode:"final",original:false,wipe:.5,split:true,pan:[0,0],zoom:1};
        this.root=element("div","cg cg-inline");
        this.stage=element("div","cg-stage");
        this.canvas=element("canvas");
        this.hud=element("div","cg-hud","运行一次后即可实时调光与全屏预览");
        this.popBtn=this.button("全屏调光预览",()=>this.open(),"cg-pill-pop");
        this.stage.append(this.canvas,this.hud,this.popBtn);
        this.status=element("div","cg-status","按原图尺寸无损 16-bit 输出 · 等待首次运行");
        this.foot=element("div","cg-node-foot");
        this.foot.append(this.button("打开全屏",()=>this.open()),this.button("按原图出图",()=>this.queue(),"cg-primary"));
        this.root.append(this.stage,this.status,this.foot);
        try{this.renderer=new GlowRenderer(this.canvas);}catch(e){this.status.textContent=`预览不可用：${e.message}`;}
        this.resize=new ResizeObserver(()=>this.resizeCanvas());this.resize.observe(this.stage);
        this.listen(this.stage,"wheel",e=>{e.preventDefault();const r=this.stage.getBoundingClientRect();this.zoomAt(this.state.zoom*Math.exp(-e.deltaY*.001),e.clientX-r.left,e.clientY-r.top);},{passive:false});
        this.listen(this.stage,"pointerdown",e=>this.pointerDown(e));this.listen(this.stage,"pointermove",e=>this.pointerMove(e));
        for(const name of ["pointerup","pointercancel","lostpointercapture"])this.listen(this.stage,name,()=>{this.drag=null;});
        this.listen(window,"keydown",e=>{if(!this.overlay)return;const input=/INPUT|TEXTAREA|SELECT/.test(e.target.tagName);if(e.key==="Escape"){e.preventDefault();this.close();}else if(!input&&(e.key==="\\"||e.code==="Space")){e.preventDefault();if(e.code==="Space")this.space=true;else this.state.original=true;this.schedule();}});
        this.listen(window,"keyup",e=>{if(e.code==="Space")this.space=false;if(e.key==="\\"){this.state.original=false;this.schedule();}});
        this.listen(window,"blur",()=>{this.space=false;this.state.original=false;this.drag=null;this.schedule();});
        this.event=e=>{if(String(e.detail.node)===String(node.id))this.load(e.detail.cache_key,e.detail.meta);};api.addEventListener("comfdex-glow-passes",this.event);
        for(const w of node.widgets??[])if(["preset","config_source","glow_config",...PANEL_FIELDS].includes(w.name)) {
            const desc=Object.getOwnPropertyDescriptor(w,"value");if(desc?.configurable===false)continue;let value=w.value;
            Object.defineProperty(w,"value",{configurable:true,enumerable:true,get:()=>desc?.get?desc.get.call(w):value,set:v=>{if(desc?.set)desc.set.call(w,v);else value=v;if(!this.syncing)this.readWidgets();}});
            this.bindings.push(()=>{const v=w.value;if(desc)Object.defineProperty(w,"value",desc);else {delete w.value;w.value=v;}});
        }
        this.readWidgets();
        queueMicrotask(()=>{if(!this.disposed&&node.properties?._comfdexGlowCacheKey)this.load(node.properties._comfdexGlowCacheKey);});
    }
    listen(target,name,fn,options={}){target.addEventListener(name,fn,{...options,signal:this.abort.signal});}
    button(text,fn,cls=""){const b=element("button",cls,text);b.type="button";this.listen(b,"click",fn);return b;}
    widget(name){return this.node.widgets?.find(w=>w.name===name);}
    readWidgets(){try{const sliders=Object.fromEntries(PANEL_FIELDS.filter(k=>this.widget(k)).map(k=>[k,this.widget(k).value]));this.activePreset=this.widget("preset")?.value??"cinematic";this.config=mergeConfig(this.widget("glow_config")?.value??"",this.widget("config_source")?.value??"interactive_json",this.activePreset,sliders);this.updateControls();if(this.renderer){this.renderer.configure(this.config);this.schedule();}}catch(e){this.status.textContent=`参数提示：${e.message}`;}}
    edit(patch,preset) {
        try{this.config=mergeConfig({...this.config,...patch},"interactive_json",preset??"cinematic",{},true);}catch(e){this.status.textContent=e.message;return;}
        if(preset)this.activePreset=preset;
        this.syncing=true;
        try{if(preset&&this.widget("preset"))this.widget("preset").value=preset;for(const [k,v]of Object.entries({glow_config:JSON.stringify(this.config),config_source:"interactive_json",...Object.fromEntries(PANEL_FIELDS.map(k=>[k,this.config[k]]))})){const w=this.widget(k);if(w){w.value=v;w.callback?.(v);}}}finally{this.syncing=false;}
        this.node.graph?.setDirtyCanvas(true,true);this.updateControls();if(this.renderer){this.renderer.configure(this.config);this.schedule();}
    }
    updateControls(){
        for(const [key,els]of Object.entries(this.controls??{}))for(const el of els)el.value=this.config[key];
        for(const [key,btn]of Object.entries(this.presetButtons??{}))btn.classList.toggle("active",key===this.activePreset);
        for(const [hex,btn]of Object.entries(this.swatchButtons??{}))btn.classList.toggle("active",hex.toLowerCase()===String(this.config.glow_tint).toLowerCase());
    }
    async load(key,eventMeta) {
        if(!/^[0-9a-f]{64}$/.test(key)||this.disposed)return;
        this.fetchAbort?.abort();const controller=new AbortController();this.fetchAbort=controller;this.status.textContent="正在载入 16-bit 预览画布…";
        const get=async path=>{const r=await api.fetchApi(path,{signal:controller.signal});if(!r.ok)throw new Error(r.status===404?"预览缓存已过期，请点一次运行重新准备":`HTTP ${r.status}`);return r;};
        try{
            const meta=await (await get(`/comfdex/glow/passes/${key}/meta.json`)).json();
            if(meta.cache_version!==1||meta.radii_units!=="pixels_at_2048_long_edge"||meta.pass_bit_depth!==16)throw new Error("预览数据版本不匹配，请重新运行");
            const entries=await Promise.all(["rgb","depth","normal","matte"].map(async name=>[name,await decodePng16(await (await get(`/comfdex/glow/passes/${key}/${name}`)).arrayBuffer())]));
            if(controller.signal.aborted||this.disposed)return;
            this.passes=Object.fromEntries(entries);this.meta=meta;this.node.properties??={};this.node.properties._comfdexGlowCacheKey=key;
            if(this.renderer)await this.renderer.load(this.passes,meta);this.fit();
            this.status.textContent=`原图 ${meta.width}×${meta.height} · 16-bit · ${eventMeta?.cache_hit===false?"分析完成":"命中缓存"}${meta.warnings.length?"\n提示："+meta.warnings.join("；"):""}`;
        }catch(e){if(e.name!=="AbortError"&&!this.disposed)this.status.textContent=e.message;}
    }
    resizeCanvas(){const d=Math.min(window.devicePixelRatio||1,2),r=this.stage.getBoundingClientRect();this.canvas.width=Math.max(1,Math.round(r.width*d));this.canvas.height=Math.max(1,Math.round(r.height*d));this.dpr=d;if(!this.overlay)this.fit();else this.schedule();}
    fit(){if(!this.renderer?.w)return;this.state.zoom=Math.min(this.canvas.width/this.renderer.w,this.canvas.height/this.renderer.h);this.state.pan=[0,0];this.schedule();}
    zoomAt(zoom,x=this.stage.clientWidth/2,y=this.stage.clientHeight/2){const next=Math.max(.5,Math.min(8,zoom)),old=this.state.zoom,d=this.dpr||1,px=x*d-this.canvas.width/2,py=y*d-this.canvas.height/2;this.state.pan=[px-(px-this.state.pan[0])*next/old,py-(py-this.state.pan[1])*next/old];this.state.zoom=next;this.schedule();}
    point(e){const r=this.stage.getBoundingClientRect(),d=this.dpr||1;return {x:(e.clientX-r.left)*d,y:(e.clientY-r.top)*d};}
    sample(p){if(!this.passes)return null;const z=this.state.zoom,w=this.renderer.w,h=this.renderer.h,x=(p.x-this.canvas.width/2-this.state.pan[0])/z+w/2,y=(p.y-this.canvas.height/2-this.state.pan[1])/z+h/2;if(x<0||x>=w||y<0||y>=h)return null;return this.passes.depth.data[Math.floor(y)*w+Math.floor(x)];}
    pointerDown(e){if(e.button!==0&&e.button!==1)return;const p=this.point(e);this.stage.setPointerCapture(e.pointerId);
        if(this.eyedropper){const value=this.sample(p);if(value!==null){this.edit({depth_focus:value});this.eyedropper=false;this.focusButton?.classList.remove("active");}return;}
        const wipe=this.state.split&&!this.space&&e.button===0&&(!this.overlay||Math.abs(p.x/this.canvas.width-this.state.wipe)<.035);
        this.drag={...p,pan:[...this.state.pan],wipe};if(wipe){this.state.wipe=p.x/this.canvas.width;this.schedule();}
    }
    pointerMove(e){const p=this.point(e),v=this.sample(p);this.hud.textContent=`缩放 ${Math.round(this.state.zoom*100)}%${v===null?"":` · 景深 ${Math.round(v*100)}%`}${this.eyedropper?" · 点击画面设定发光景深层":""}`;if(!this.drag)return;if(this.drag.wipe)this.state.wipe=Math.max(0,Math.min(1,p.x/this.canvas.width));else this.state.pan=[this.drag.pan[0]+p.x-this.drag.x,this.drag.pan[1]+p.y-this.drag.y];this.schedule();}
    schedule(){if(this.raf||this.disposed)return;this.raf=requestAnimationFrame(()=>{this.raf=null;try{this.renderer?.render(this.state);}catch(e){this.status.textContent=`预览提示：${e.message}`;}});}
    async queue(){try{await app.queuePrompt(0,1);}catch(e){this.status.textContent=`出图失败：${e.message}`;}}
    makeField(key){
        const row=element("div","cg-field"),id=`cg-${this.node.id}-${key}`,label=element("label","",LABELS[key]);
        label.htmlFor=id;row.append(label);
        if(HINTS[key])row.append(element("div","cg-hint",HINTS[key]));
        if(key==="glow_tint"){
            const bar=element("div","cg-swatches");
            for(const [hex,name]of TINT_SWATCHES){
                const sw=this.button("",()=>this.edit({glow_tint:hex}),"cg-swatch");
                sw.style.background=hex;sw.setAttribute("title",name);sw.setAttribute("aria-label",name);
                this.swatchButtons[hex]=sw;bar.append(sw);
            }
            row.append(bar);
        }
        this.controls[key]=[];
        const types=key==="glow_tint"?["color","text"]:["range","number"];
        for(const type of types){
            const input=element("input");input.type=type;input.setAttribute("aria-label",LABELS[key]);
            if(type===types[0])input.id=id;
            if(key!=="glow_tint"){input.min=PARAMETERS[key][1];input.max=PARAMETERS[key][2];input.step=["radius","halation_radius","light_wrap_radius"].includes(key)?1:.01;}
            input.value=this.config[key];
            this.listen(input,"input",()=>{const value=key==="glow_tint"?input.value:Number(input.value);if(key==="glow_tint"&&!/^#[0-9a-fA-F]{6}$/.test(value))return;if(key!=="glow_tint"&&(input.value===""||!Number.isFinite(value)))return;this.edit({[key]:value});});
            row.append(input);this.controls[key].push(input);
        }
        return row;
    }
    open(){if(this.overlay)return;this.savedFocus=document.activeElement;this.overlay=element("div","cg-overlay");const modal=element("div","cg cg-modal");modal.setAttribute("role","dialog");modal.setAttribute("aria-modal","true");modal.setAttribute("aria-label","影视辉光全屏调光");modal.tabIndex=-1;
        this.popBtn.style.display="none";
        const head=element("div","cg-bar cg-head");head.append(element("strong","","影视辉光 · 实时全屏调光"),element("span","cg-version","按原图像素无损 16-bit 输出"));const close=this.button("完成并返回 (Esc)",()=>this.close());close.style.marginLeft="auto";head.append(close);
        const body=element("div","cg-body"),viewport=element("div","cg-viewport");
        const floatL=element("div","cg-float cg-float-l");
        const ab=this.button("按住看原图 (\\)",()=>{});this.listen(ab,"pointerdown",e=>{ab.setPointerCapture(e.pointerId);this.state.original=true;this.schedule();});for(const key of ["pointerup","pointercancel","lostpointercapture"])this.listen(ab,key,()=>{this.state.original=false;this.schedule();});
        const splitBtn=this.button("左右对比线",e=>{this.state.split=!this.state.split;e.currentTarget.classList.toggle("active",this.state.split);this.schedule();},this.state.split?"active":"");
        this.focusButton=this.button("点画面选景深",()=>{this.eyedropper=!this.eyedropper;this.focusButton.classList.toggle("active",this.eyedropper);});
        floatL.append(ab,splitBtn,this.focusButton);
        const floatR=element("div","cg-float cg-float-r");
        const modeSel=element("select");modeSel.setAttribute("aria-label","检查视图");
        VIEW_MODES.forEach((m,i)=>{const opt=element("option","",VIEW_LABELS[i]);opt.value=m;modeSel.append(opt);});
        modeSel.value=this.state.mode;
        this.listen(modeSel,"change",()=>{this.state.mode=modeSel.value;this.schedule();});
        floatR.append(modeSel,this.button("重设默认",()=>this.edit({...DEFAULT_CONFIG},"cinematic")));
        const floatB=element("div","cg-float-b");
        floatB.append(this.button("适应屏幕",()=>this.fit()));for(const v of [1,2,4,8])floatB.append(this.button(`${v*100}%`,()=>this.zoomAt(v)));
        viewport.append(floatL,floatR,floatB,this.stage,this.status);
        const sidebar=element("aside","cg-sidebar"),scroll=element("div","cg-scroll");
        this.controls={};this.presetButtons={};this.swatchButtons={};
        scroll.append(element("div","cg-sec-title","一键电影风格"));
        const pgrid=element("div","cg-presets");
        for(const [key,title,desc]of PRESET_CARDS){
            const card=this.button("",()=>this.edit({...DEFAULT_CONFIG,...PRESETS[key]},key),"cg-pcard");
            card.append(element("b","",title),element("span","",desc));
            this.presetButtons[key]=card;pgrid.append(card);
        }
        scroll.append(pgrid,element("div","cg-sec-title","常用调光"));
        for(const key of CORE_KEYS)scroll.append(this.makeField(key));
        for(const [group,keys]of Object.entries(ADVANCED_GROUPS)){
            const section=element("details");section.open=false;
            section.append(element("summary","",group));
            for(const key of keys)section.append(this.makeField(key));
            scroll.append(section);
        }
        const sfoot=element("div","cg-side-foot");
        sfoot.append(this.button("按原图尺寸输出 16-bit 成片",()=>this.queue(),"cg-primary"),element("div","cg-version","滚轮缩放查发丝 · 拖动金色对比线 · 按住 \\ 对比原图"));
        sidebar.append(scroll,sfoot);
        body.append(viewport,sidebar);modal.append(head,body);this.overlay.append(modal);document.body.append(this.overlay);
        this.updateControls();
        this.listen(this.overlay,"pointerdown",e=>{if(e.target===this.overlay)this.close();});
        this.listen(modal,"keydown",e=>{if(e.key!=="Tab")return;const all=[...modal.querySelectorAll("button,input,select,summary")].filter(x=>x.getClientRects().length);const first=all[0],last=all.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}});
        close.focus();requestAnimationFrame(()=>{if(this.overlay){this.resizeCanvas();this.fit();}});
    }
    close(){if(!this.overlay)return;this.popBtn.style.display="";this.root.insertBefore(this.stage,this.foot);this.root.insertBefore(this.status,this.foot);this.overlay.remove();this.overlay=null;this.controls={};this.presetButtons={};this.swatchButtons={};this.eyedropper=false;this.space=false;this.state.original=false;this.savedFocus?.focus?.();this.resizeCanvas();}
    dispose(){this.disposed=true;this.fetchAbort?.abort();if(this.raf)cancelAnimationFrame(this.raf);this.close();this.abort.abort();this.resize.disconnect();api.removeEventListener("comfdex-glow-passes",this.event);for(const restore of this.bindings)restore();this.renderer?.dispose();this.root.remove();}
}

app.registerExtension({name:"Comfdex.CinematicGlowEditor",async beforeRegisterNodeDef(nodeType,nodeData){
    if(nodeData.name!=="ComfdexCinematicGlow")return;
    if(nodeType.prototype.__comfdexGlowWrapped)return;
    nodeType.prototype.__comfdexGlowWrapped=true;
    const created=nodeType.prototype.onNodeCreated,removed=nodeType.prototype.onRemoved,configured=nodeType.prototype.onConfigure;
    nodeType.prototype.onNodeCreated=function(){const result=created?.apply(this,arguments);hideNodeWidgets(this);this._comfdexGlowEditor?.dispose();const editor=this._comfdexGlowEditor=new GlowEditor(this);const widget=this.addDOMWidget("cinematic_glow_preview","custom",editor.root,{serialize:false,hideOnZoom:false});widget.computeSize=()=>[390,350];this.setSize([Math.max(this.size[0],420),430]);return result;};
    nodeType.prototype.onConfigure=function(){const result=configured?.apply(this,arguments),editor=this._comfdexGlowEditor;hideNodeWidgets(this);editor?.readWidgets();if(this.properties?._comfdexGlowCacheKey)editor?.load(this.properties._comfdexGlowCacheKey);return result;};
    nodeType.prototype.onRemoved=function(){this._comfdexGlowEditor?.dispose();delete this._comfdexGlowEditor;return removed?.apply(this,arguments);};
}});

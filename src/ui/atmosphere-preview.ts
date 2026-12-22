import { configureTileFilter, uploadPhoto, type PhotoTile } from "./image-tiles";
import type { Frame } from "./photo-viewport";

export const autoDepth="自动 · MoGe 近白远黑", autoLight="自动 · 原片高光", noMask="不使用保护图", noLight="只加景深雾";
export const defaults={amount:20,start:28,power:205,fade:14,contrast:8,protect:0,rim:0,glow:36,mist:48,spill:26,size:100,floor:35,shift:0,tint:"#FFF1DB",reverse:false,depth_file:autoDepth,alpha_file:noMask,light_file:autoLight};
export type AtmosphereParams=typeof defaults;
export type Maps={depth:HTMLImageElement; alpha?:HTMLImageElement; light?:HTMLImageElement};
export function transferParams(p:AtmosphereParams){
  return [Math.round(p.start*2.55),Math.round(p.protect*2.4),100/Math.round(10000/p.power)];
}
export function fractionalBox(sigma:number,scale:number){
  const variance=Math.max(0,sigma*sigma-(1-scale*scale)/6)/2;
  const k=Math.floor((Math.sqrt(1+12*variance)-1)/2);
  return [k,(2*k+1)*(variance-k*(k+1)/3)/(2*((k+1)**2-variance))];
}
const vertex=`#version 300 es
out vec2 uv;
void main(){uv=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(uv*2.-1.,0.,1.);}`;
const common=`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;out vec4 color;
uniform sampler2D src;
float mid(vec3 c){return (min(c.x,min(c.y,c.z))+max(c.x,max(c.y,c.z)))*.5;}
`;
const shaders={
 emit:`uniform float threshold,automatic,hue;
 void main(){
  vec3 rgb=texture(src,uv).rgb;
  vec3 e=clamp((rgb-threshold)/(1.-threshold),0.,1.);
  if(automatic>.5)e*=smoothstep(.62,.94,dot(rgb,vec3(.299,.587,.114)));
  if(hue!=0.){
    float hi=max(e.r,max(e.g,e.b)),lo=min(e.r,min(e.g,e.b)),d=hi-lo;
    float h=(hi==e.r?(e.g-e.b)/max(d,1e-7):hi==e.g?2.+(e.b-e.r)/max(d,1e-7):4.+(e.r-e.g)/max(d,1e-7));
    e=lo+d*clamp(abs(mod(vec3(h+hue/60.)+vec3(0.,4.,2.),6.)-3.)-1.,0.,1.);
  }
  color=vec4(e,1);
 }`,
 down:`uniform vec2 texel;
 void main(){
  vec3 s=texture(src,uv+vec2(-.5,-.5)*texel).rgb
        +texture(src,uv+vec2(.5,-.5)*texel).rgb
        +texture(src,uv+vec2(-.5,.5)*texel).rgb
        +texture(src,uv+vec2(.5,.5)*texel).rgb;
  color=vec4(s*.25,1);
 }`,
 blur:`uniform float sigma;uniform vec2 axis;
 void main(){
  float s=max(sigma,.35),inv=.5/(s*s),norm=1.;
  vec3 acc=texture(src,uv).rgb;
  for(int i=1;i<=7;i++){
    float fi=float(i);
    if(fi>s*3.2+.5)break;
    float w=exp(-fi*fi*inv);
    vec2 off=axis*fi;
    acc+=w*(texture(src,uv+off).rgb+texture(src,uv-off).rgb);
    norm+=2.*w;
  }
  color=vec4(acc/norm,1);
 }`,
 erode1d:`uniform float rim,reverseZ,firstPass;uniform vec2 axis;
 void main(){
  float z=1.;
  int r=int(rim+.5);
  for(int i=-8;i<=8;i++){
    if(abs(i)>r)continue;
    float d=texture(src,uv+axis*float(i)).r;
    if(firstPass>.5)d=reverseZ>.5?d:1.-d;
    z=min(z,d);
  }
  color=vec4(z,z,z,1);
 }`,
 gaussian:`uniform float sigma;uniform vec2 axis;
 void main(){
  float s=max(sigma,.35),inv=.5/(s*s),norm=1.;
  float acc=texture(src,uv).r;
  for(int i=1;i<=12;i++){
    float fi=float(i);
    if(fi>s*3.+.5)break;
    float w=exp(-fi*fi*inv);
    vec2 off=axis*fi;
    acc+=w*(texture(src,uv+off).r+texture(src,uv-off).r);
    norm+=2.*w;
  }
  color=vec4(acc/norm);
 }`,
 final:`uniform sampler2D depthMap,maskMap,soft,spill,mist,glow;
 uniform vec4 rect,tile;
 uniform vec3 curve,tint,bands;
 uniform float amount,fade,edge,reverseZ,rim,masked,wipe;
 void main(){
  vec2 p=(vec2(gl_FragCoord.x,gl_FragCoord.y)-rect.xy)/rect.zw;
  vec2 local=(p-tile.xy)/tile.zw;
  vec3 base=texture(src,local).rgb;
  if(gl_FragCoord.x<wipe){color=vec4(base,1);return;}
  float d=texture(depthMap,p).r;
  if(reverseZ<.5)d=1.-d;
  if(rim>0.)d=min(d,texture(soft,p).r);
  float dist=clamp((d*255.-curve.x)/(255.-curve.x),0.,1.);
  float gate=curve.y==0.?1.:clamp((d*255.-curve.y)/min(58.,255.-curve.y),0.,1.);
  float fog=gate*(1.-exp(-.8*pow(dist,curve.z)))/(1.-exp(-.8));
  float m=mid(base);
  vec3 toned=mix(base,vec3(m),fade)*(1.-2.*edge)+edge;
  vec3 air=mix(toned,tint,amount);
  float protect=clamp((243.-m*255.)/123.,0.,1.);
  float allow=masked>.5?clamp((250.-mid(texture(maskMap,local).rgb)*255.)/247.,0.,1.):1.;
  vec3 haze=texture(spill,p).rgb*bands.x;
  vec3 v=mix(base,air,fog);
  v+=(1.-air)*protect*fog*(haze+(1.-haze)*texture(mist,p).rgb*bands.y);
  v+=(1.-v)*protect*texture(glow,p).rgb*bands.z;
  color=vec4(mix(base,v,allow),1);
 }`
};
type Uniforms=Record<string,number|number[]|WebGLTexture>;
type TexSlot={tex:WebGLTexture;w:number;h:number};
export class AtmosphereWebGLRenderer{
  private programs=new Map<string,WebGLProgram>();
  private locations=new Map<WebGLProgram,Map<string,WebGLUniformLocation|null>>();
  private textures=new Map<string,TexSlot>();
  private fbo:WebGLFramebuffer;
  private tiles:PhotoTile[];
  private masks:PhotoTile[]=[];
  private params=defaults;
  private maps?:Maps;
  private bandKey="";
  private rimKey="";
  private w:number;private h:number;
  constructor(private gl:WebGL2RenderingContext,private original:HTMLImageElement){
    if(!gl.texStorage2D||!(gl.getExtension("EXT_color_buffer_float")||gl.getExtension("EXT_color_buffer_half_float")))throw Error("自然光雾需要 WebGL2 浮点帧缓冲。");
    this.fbo=gl.createFramebuffer()!;
    const w=original.naturalWidth,h=original.naturalHeight,s=Math.min(1,1024/Math.max(w,h),Math.sqrt(1e6/(w*h)));
    this.w=Math.max(1,Math.round(w*s));this.h=Math.max(1,Math.round(h*s));
    this.tiles=uploadPhoto(gl,original);
  }
  private getLoc(prog:WebGLProgram,key:string){
    let map=this.locations.get(prog);
    if(!map){map=new Map();this.locations.set(prog,map);}
    if(map.has(key))return map.get(key)!;
    const loc=this.gl.getUniformLocation(prog,key);
    map.set(key,loc);
    return loc;
  }
  private slot(name:string,w=this.w,h=this.h,image?:HTMLImageElement,bounded=false){
    const g=this.gl;
    let s=this.textures.get(name);
    if(s&&!image&&s.w===w&&s.h===h)return s;
    const tex=s?.tex??g.createTexture()!;
    s={tex,w,h};
    this.textures.set(name,s);
    g.bindTexture(g.TEXTURE_2D,tex);
    if(image){
      let source:TexImageSource=image;
      let temp:HTMLCanvasElement|undefined;
      if(bounded&&(image.naturalWidth!==w||image.naturalHeight!==h)){
        temp=document.createElement("canvas");temp.width=w;temp.height=h;
        const ctx=temp.getContext("2d")!;ctx.imageSmoothingQuality="high";ctx.drawImage(image,0,0,w,h);source=temp;
      }
      g.texImage2D(g.TEXTURE_2D,0,g.RGBA,g.RGBA,g.UNSIGNED_BYTE,source);
      if(temp){temp.width=temp.height=1;}
    }else g.texImage2D(g.TEXTURE_2D,0,g.RGBA16F,w,h,0,g.RGBA,g.HALF_FLOAT,null);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.LINEAR);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.LINEAR);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE);
    if(g.getError()!==g.NO_ERROR)throw Error("无法分配光雾纹理。");
    return s;
  }
  private tex(name:string){
    const s=this.textures.get(name);
    if(!s)throw Error("缺少光雾纹理："+name);
    return s.tex;
  }
  private pass(name:keyof typeof shaders,target:TexSlot|null,values:Uniforms){
    const g=this.gl;
    let prog=this.programs.get(name);
    if(!prog){
      prog=g.createProgram()!;
      for(const [kind,code] of [[g.VERTEX_SHADER,vertex],[g.FRAGMENT_SHADER,common+shaders[name]]] as const){
        const sh=g.createShader(kind)!;
        g.shaderSource(sh,code);g.compileShader(sh);g.attachShader(prog,sh);g.deleteShader(sh);
        if(!g.getShaderParameter(sh,g.COMPILE_STATUS))throw Error(g.getShaderInfoLog(sh)??name);
      }
      g.linkProgram(prog);
      if(!g.getProgramParameter(prog,g.LINK_STATUS))throw Error(g.getProgramInfoLog(prog)??name);
      this.programs.set(name,prog);
    }
    g.useProgram(prog);
    if(target){
      g.bindFramebuffer(g.FRAMEBUFFER,this.fbo);
      g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,target.tex,0);
      g.viewport(0,0,target.w,target.h);
    }
    let unit=0;
    for(const [key,value] of Object.entries(values)){
      const loc=this.getLoc(prog,key);
      if(loc===null)continue;
      if(typeof value==="number")g.uniform1f(loc,value);
      else if(Array.isArray(value)){
        if(value.length===2)g.uniform2fv(loc,value);
        if(value.length===3)g.uniform3fv(loc,value);
        if(value.length===4)g.uniform4fv(loc,value);
      }else{
        g.activeTexture(g.TEXTURE0+unit);g.bindTexture(g.TEXTURE_2D,value);g.uniform1i(loc,unit++);
      }
    }
    g.drawArrays(g.TRIANGLES,0,3);
  }
  configure(params:AtmosphereParams,maps:Maps){
    this.params=params;
    if(this.maps?.depth!==maps.depth){
      const max=this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE);
      const bounded=Math.max(maps.depth.naturalWidth,maps.depth.naturalHeight)>max;
      this.slot("depthMap",bounded?this.w:maps.depth.naturalWidth,bounded?this.h:maps.depth.naturalHeight,maps.depth,bounded);
      this.rimKey="";
    }
    if(!this.maps||this.maps.light!==maps.light){
      this.slot("light",this.w,this.h,maps.light??this.original,true);this.bandKey="";
    }
    if(this.maps?.alpha!==maps.alpha){
      for(const t of this.masks)this.gl.deleteTexture(t.texture);
      this.masks=maps.alpha?uploadPhoto(this.gl,maps.alpha):[];
    }
    this.maps=maps;
  }
  private rebuild(){
    const p=this.params,width=this.original.naturalWidth,height=this.original.naturalHeight;
    const rimKey=[p.rim,p.reverse].join();
    if(p.rim&&this.rimKey!==rimKey){
      const depthTex=this.tex("depthMap");
      const tmp=this.slot("rimTmp",this.w,this.h),soft=this.slot("soft",this.w,this.h);
      this.pass("erode1d",tmp,{src:depthTex,reverseZ:+p.reverse,firstPass:1,rim:p.rim,axis:[1/width,0]});
      this.pass("erode1d",soft,{src:tmp.tex,reverseZ:+p.reverse,firstPass:0,rim:p.rim,axis:[0,1/height]});
      const sig=Math.max(.5,p.rim*.75*this.w/width);
      this.pass("gaussian",tmp,{src:soft.tex,axis:[1/this.w,0],sigma:sig});
      this.pass("gaussian",soft,{src:tmp.tex,axis:[0,1/this.h],sigma:sig});
      this.rimKey=rimKey;
    }
    const bandKey=[p.light_file,p.floor,p.shift,p.size,p.spill>0,p.mist>0,p.glow>0].join();
    if(p.light_file===noLight||(!p.spill&&!p.mist&&!p.glow)||bandKey===this.bandKey)return;
    const emit=this.slot("emission",this.w,this.h);
    this.pass("emit",emit,{src:this.tex("light"),automatic:+(p.light_file===autoLight),threshold:p.floor/255,hue:p.shift});
    // Build a compact bilinear downsample pyramid so wide blurs run on tiny FBOs (<1ms total).
    const levels:TexSlot[]=[emit];
    let cur=emit;
    for(let lvl=1;lvl<=6&&Math.max(cur.w,cur.h)>16;lvl++){
      const nw=Math.max(1,Math.ceil(cur.w/2)),nh=Math.max(1,Math.ceil(cur.h/2));
      const next=this.slot("pyr"+lvl,nw,nh);
      this.pass("down",next,{src:cur.tex,texel:[1/cur.w,1/cur.h]});
      levels.push(next);
      cur=next;
    }
    const scale=this.w/width;
    for(const [key,factor,enabled] of [["glow",.005,p.glow>0],["mist",.022,p.mist>0],["spill",.065,p.spill>0]] as const){
      if(!enabled)continue;
      const radius=Math.min(950,Math.max(1,Math.round(width*factor*p.size/100)));
      let sigma=radius*scale;
      let idx=0;
      while(sigma>2.1&&idx+1<levels.length){sigma/=2;idx++;}
      const base=levels[idx];
      const tmp=this.slot(key+"Tmp",base.w,base.h);
      const out=this.slot(key,base.w,base.h);
      this.pass("blur",tmp,{src:base.tex,axis:[1/base.w,0],sigma});
      this.pass("blur",out,{src:tmp.tex,axis:[0,1/base.h],sigma});
    }
    this.bandKey=bandKey;
  }
  draw({x,y,w,h,wipe}:Frame){
    const g=this.gl,p=this.params,W=g.drawingBufferWidth,H=g.drawingBufferHeight;
    this.rebuild();
    const z=w/this.original.naturalWidth;
    configureTileFilter(g,this.tiles,z);configureTileFilter(g,this.masks,z);
    g.bindFramebuffer(g.FRAMEBUFFER,null);g.viewport(0,0,W,H);
    g.clearColor(.045,.045,.045,1);g.clear(g.COLOR_BUFFER_BIT);g.enable(g.SCISSOR_TEST);
    const lit=p.light_file!==noLight;
    const depthMap=this.tex("depthMap");
    const tintHex=/^#[\da-f]{6}$/i.test(p.tint)?p.tint:defaults.tint;
    const values={rect:[x,H-y,w,-h],wipe,depthMap,soft:p.rim?this.tex("soft"):depthMap,
      spill:lit&&p.spill>0?this.tex("spill"):depthMap,
      mist:lit&&p.mist>0?this.tex("mist"):depthMap,
      glow:lit&&p.glow>0?this.tex("glow"):depthMap,
      bands:lit?[p.spill/100,p.mist/100,p.glow/100]:[0,0,0],
      curve:transferParams(p),reverseZ:+p.reverse,rim:p.rim,masked:+!!this.masks.length,
      amount:p.amount/100,fade:p.fade/100,edge:Math.round(p.contrast*1.27)/255,
      tint:[1,3,5].map(i=>parseInt(tintHex.slice(i,i+2),16)/255)};
    this.tiles.forEach((t,i)=>{
      const l=Math.round(x+t.x*z),r=Math.round(x+(t.x+t.w)*z),a=Math.round(y+t.y*z),b=Math.round(y+(t.y+t.h)*z);
      if(l>=W||r<=0||a>=H||b<=0)return;
      g.scissor(l,H-b,r-l,b-a);
      this.pass("final",null,{...values,src:t.texture,maskMap:this.masks[i]?.texture??t.texture,tile:[...t.origin,...t.extent]});
    });
    g.disable(g.SCISSOR_TEST);
  }
  dispose(){
    for(const t of [...this.masks,...this.tiles])this.gl.deleteTexture(t.texture);
    for(const s of this.textures.values())this.gl.deleteTexture(s.tex);
    for(const p of this.programs.values())this.gl.deleteProgram(p);
    this.gl.deleteFramebuffer(this.fbo);
  }
}

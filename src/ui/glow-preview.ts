import {configureTileFilter,pixelOrigin,uploadPhoto,type PhotoTile} from "./image-tiles";
import { unzlibSync } from "fflate";
import { decodeBase64 } from "../core/base64";
import type { GlowPreviewPasses } from "../host/glow-preview";
import {
  DEFAULT_GLOW_CONFIG,
  GLOW_PARAMETERS,
  GLOW_PRESETS,
  GLOW_VIEW_LABELS,
  GLOW_VIEW_MODES,
  LENS_MODELS,
  applyGlowConfigToGraph,
  buildGlowSubmitGraph,
  clampGlowConfig,
  glowConfigFromNode,
  initialGlowState,
  readGlowGraph,
  type GlowConfig,
  type GlowGraphInfo,
  type GlowNumericKey,
  type GlowPresetId,
  type GlowStudioState,
  type GlowViewMode,
  type LensModel,
} from "../core/glow-config";

export {
  DEFAULT_GLOW_CONFIG,
  GLOW_PARAMETERS,
  GLOW_PRESETS,
  GLOW_VIEW_LABELS,
  GLOW_VIEW_MODES,
  LENS_MODELS,
  applyGlowConfigToGraph,
  buildGlowSubmitGraph,
  clampGlowConfig,
  glowConfigFromNode,
  initialGlowState,
  readGlowGraph,
  type GlowConfig,
  type GlowGraphInfo,
  type GlowNumericKey,
  type GlowPresetId,
  type GlowStudioState,
  type GlowViewMode,
  type LensModel,
};

export interface DecodedPass {
  width: number;
  height: number;
  channels: number;
  bitDepth: number;
  data: Float32Array;
}

export interface DecodedGlowPasses {
  original?:HTMLImageElement;
  rgb: DecodedPass;
  depth: DecodedPass;
  normal: DecodedPass;
  sourceWidth: number;
  sourceHeight: number;
  warnings: string[];
  lights?: number[][];
  focal?: number[];
}

export function decodePng16Bytes(bytes: Uint8Array): DecodedPass {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !sig.every((v, i) => bytes[i] === v))
    throw new Error("无效的 PNG 预览通道数据。");
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let channels = 0;
  let ended = false;
  const chunks: Uint8Array[] = [];
  for (let p = 8; p + 12 <= bytes.length; ) {
    const size = view.getUint32(p);
    const end = p + size + 12;
    if (end > bytes.length) throw new Error("PNG 预览通道数据不完整。");
    const type = String.fromCharCode(
      bytes[p + 4],
      bytes[p + 5],
      bytes[p + 6],
      bytes[p + 7],
    );
    if (type === "IHDR") {
      width = view.getUint32(p + 8);
      height = view.getUint32(p + 12);
      bitDepth = bytes[p + 16];
      const colorType = bytes[p + 17];
      channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[
        colorType
      ];
      if (!width || !height || !channels || ![8, 16].includes(bitDepth))
        throw new Error("不支持的 PNG 预览位深或色彩类型。");
    } else if (type === "IDAT") {
      chunks.push(bytes.subarray(p + 8, p + 8 + size));
    } else if (type === "IEND") {
      ended = true;
      break;
    }
    p = end;
  }
  if (!ended || !width || !chunks.length)
    throw new Error("PNG 预览通道缺少图像块。");
  const total = chunks.reduce((sum, item) => sum + item.length, 0);
  const packed = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    packed.set(chunk, cursor);
    cursor += chunk.length;
  }
  const inflated = unzlibSync(packed);
  const bpp = channels * (bitDepth / 8);
  const stride = width * bpp;
  if (inflated.length !== height * (stride + 1))
    throw new Error("PNG 扫描行长度异常。");
  const raw = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart];
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const i = outStart + x;
      const a = x >= bpp ? raw[i - bpp] : 0;
      const b = y > 0 ? raw[i - stride] : 0;
      const c = y > 0 && x >= bpp ? raw[i - stride - bpp] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) pred = paeth(a, b, c);
      raw[i] = (inflated[rowStart + 1 + x] + pred) & 255;
    }
  }
  const data = new Float32Array(width * height * channels);
  if (bitDepth === 16) {
    for (let i = 0; i < data.length; i++) {
      data[i] = (raw[2 * i] * 256 + raw[2 * i + 1]) / 65535;
    }
  } else {
    for (let i = 0; i < data.length; i++) {
      data[i] = raw[i] / 255;
    }
  }
  return { width, height, channels, bitDepth, data };
}

export function decodePng16DataUrl(dataUrl: string): DecodedPass {
  const comma = dataUrl.indexOf(",");
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return decodePng16Bytes(decodeBase64(base64, 64 * 1024 * 1024));
}

export function decodeGlowPasses(passes: GlowPreviewPasses): DecodedGlowPasses {
  return {
    rgb: decodePng16DataUrl(passes.rgb),
    depth: decodePng16DataUrl(passes.depth),
    normal: decodePng16DataUrl(passes.normal),
    sourceWidth: passes.width || 0,
    sourceHeight: passes.height || 0,
    lights: passes.lights,
    focal: passes.focal,
    warnings: passes.warnings ?? [],
  };
}

export function thresholdPosition(v: number) {
  return v <= 0.05
    ? Math.sqrt(v / 0.05) * 500
    : 500 + (500 * (v - 0.05)) / 1.95;
}
export function thresholdAt(t: number) {
  const v = t <= 500 ? 0.05 * (t / 500) ** 2 : 0.05 + (1.95 * (t - 500)) / 500;
  return Math.round(v * 1e6) / 1e6;
}

export function resolveGlowLights(
  d: DecodedGlowPasses,
  c: GlowConfig,
): number[][] {
  const { width: w, height: h } = d.depth;
  if (c.source_mode === "highlights") return [];
  const manual = c.pins
    .filter((p) => p[2] > 0)
    .map(([u, v]) => {
      const i =
        Math.min(h - 1, Math.floor(v * h)) * w +
        Math.min(w - 1, Math.floor(u * w));
      const l = [0, 1, 2]
        .map((k) => d.rgb.data[i * d.rgb.channels + k])
        .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
      const peak = Math.max(...l);
      return [
        u,
        v,
        d.depth.data[i * d.depth.channels],
        1,
        ...l.map((x) => (peak > 0.01 ? 0.12 + (0.88 * x) / peak : 1)),
        3,
      ];
    });
  return (manual.length ? manual : (d.lights ?? []))
    .filter(
      ([u, v]) =>
        !c.pins.some(
          ([x, y, s]) =>
            s < 0 &&
            Math.hypot((x - u) * w, (y - v) * h) < 0.05 * Math.max(w, h),
        ),
    )
    .map(([u, v, z, p, r, g, b, y]) => {
      const t = Math.min(1, Math.max(0, (y - c.threshold + 0.17) / 0.21));
      return [u, v, z, p * t * t * (3 - 2 * t), r, g, b];
    })
    .filter((row) => row[3] > 0)
    .slice(0, 8);
}

const VERT = `#version 300 es
out vec2 uv;
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);uv=p;gl_Position=vec4(p*2.-1.,0,1);}`;
const COMMON = `precision highp float;
precision highp sampler2D;
precision highp sampler2DArray;
in vec2 uv;out vec4 outColor;
uniform sampler2D rgb,depth,normal;
uniform float exposure,threshold,radius,falloff,spatial_depth,halation;
uniform vec3 tint;uniform vec2 size;
const vec3 LUMA=vec3(.2126,.7152,.0722);
vec3 linearize(vec3 x){return mix(pow((x+.055)/1.055,vec3(2.4)),x/12.92,lessThanEqual(x,vec3(.04045)));}
vec3 encode(vec3 x){return mix(1.055*pow(max(x,vec3(0)),vec3(1./2.4))-.055,x*12.92,lessThanEqual(x,vec3(.0031308)));}
float basis(float u,float k){return .5+.5*cos(3.14159265*clamp(5.*u-k,-1.,1.));}
vec4 emitLight(vec3 c){
 float y=dot(c,LUMA), e=y-threshold, knee=clamp(e+.08,0.,.16);
 float power=max(e,knee*knee/.32), start=max(.65,threshold);
 return vec4(c*power/max(y,1.e-6),power*smoothstep(start,start+.3,y));
}
float blockerLoss(float gap){
 float start=.045-.035*spatial_depth;
 return spatial_depth*(2.-spatial_depth)*smoothstep(start,start+.21-.155*spatial_depth,gap);
}
vec2 gradient(sampler2D field,vec2 p){
 vec2 d=1./size;
 return .5*vec2(dot(texture(field,p+vec2(d.x,0)).rgb-texture(field,p-vec2(d.x,0)).rgb,LUMA),
                 dot(texture(field,p-vec2(0,d.y)).rgb-texture(field,p+vec2(0,d.y)).rgb,LUMA));
}
`;
const SHADERS: Record<string, string> = {
  v2Extract: `uniform float highOnly;uniform vec3 pins[8]; uniform vec4 lamps[8];
void main(){
 vec3 base=linearize(texture(rgb,uv).rgb);
 float y=dot(base,LUMA),k=max(.00001,min(.08,.32*threshold)),x=y-threshold;
 float v=clamp(x+k,0.,2.*k),power=max(x,v*v/(4.*k));
 vec4 e=vec4(base*(min(power,y)/max(y,1.e-8)),0.);
 if(highOnly>.5){outColor=e;return;}
 float boost=0.;
 for(int i=0;i<8;i++){
   vec2 d=(uv-lamps[i].xy)*size/max(size.x,size.y);
   boost=max(boost,lamps[i].w*exp(-dot(d,d)/.0008));
 }
 e*=.68+3.6*boost;
 for(int i=0;i<8;i++)if(pins[i].z<0.)
   e*=smoothstep(.024,.05,length((uv-pins[i].xy)*size)/max(size.x,size.y));
 outColor=e;
}`,
  v2Moment: `uniform sampler2D source;uniform float layer,dispersion;uniform vec3 axialOffsets;
void main(){
 vec3 e=texture(source,uv).rgb;
 float z=texture(depth,uv).r;
 float defocus=clamp(exp2((z-.5)*3.)-1.,-.68,.68);
 vec3 d=vec3(defocus)+axialOffsets;
 vec3 soft=e*clamp(d*d,0.,1.)*dispersion;
 e=layer<.5?e:(layer<1.5?soft:e-soft);
 outColor=vec4(e,dot(e,LUMA)*z);
}`,
  v2AxialBlur: `uniform sampler2D source;uniform vec2 axis;uniform float sigma;
void main(){
 vec4 sum=vec4(0);float norm=0.;
 for(int i=-10;i<=10;i++){float w=exp(-.5*float(i*i)/(sigma*sigma));sum+=texture(source,uv+axis*float(i))*w;norm+=w;}
 outColor=sum/norm;
}`,
  v2Add: `uniform sampler2D sharp,soft;
void main(){outColor=texture(sharp,uv)+texture(soft,uv);}`,
  v2Highlights: `uniform sampler2D broad;uniform vec2 sceneSize;uniform float volumePass;
void main(){
 vec4 e=texture(broad,uv);
 float y=dot(e.rgb,LUMA),z=texture(depth,uv).r;
 vec3 n=texture(normal,uv).rgb*2.-1.;n/=max(length(n),1.e-6);
 float dz=(e.a-y*z)/(y+1.e-7),sigma=max(sceneSize.x,sceneSize.y)*96./2048.;
 vec2 dp=1./sceneSize;
 vec2 g=.5*vec2(dot(texture(broad,uv+vec2(dp.x,0)).rgb-texture(broad,uv-vec2(dp.x,0)).rgb,LUMA),
   dot(texture(broad,uv-vec2(0,dp.y)).rgb-texture(broad,uv+vec2(0,dp.y)).rgb,LUMA));
 vec2 xy=g*sigma/(y+1.e-6);
 vec3 d=vec3(xy,dz+.08);
 float incidence=clamp(dot(n,d)/max(length(d),1.e-5)+.18,0.,1.);
 vec2 travel=xy/max(1.,length(xy)/2.5)*vec2(1.,-1.)*sigma/sceneSize;
 // Nine radiance-weighted paths over the emitter's apparent extent.
 vec2 center=uv+travel;
 float iz=exp2(3.*z),tau=1.45*(1.45-1.1*z);
 float total=0.,lost=0.,air=0.;
 for(int i=0;i<9;i++){
   vec2 off=vec2(i%3-1,i/3-1);
   vec2 pos=clamp(center+.72*sigma*off/sceneSize,0.,1.);
   vec4 emitter=textureLod(broad,pos,0.);
   float energy=dot(emitter.rgb,LUMA);
   float weight=energy*(2.-abs(off.x))*(2.-abs(off.y));
   float li=exp2(3.*clamp(emitter.a/(energy+1.e-7),0.,1.)),horizon=0.;
   if(spatial_depth>0.){
     for(int k=1;k<=10;k++){
       float t=float(k)/11.;
       float sampleZ=exp2(3.*textureLod(depth,mix(uv,pos,t),0.).r);
       horizon=max(horizon,(.93*sampleZ-li*t)/(1.-t));
     }
   }
   float visible=min(1.,iz/max(horizon,1.e-6));
   total+=weight;
   lost+=weight*blockerLoss((horizon/iz-1.)*.65);
   air+=weight*(1.-exp(-tau*mix(1.,visible,spatial_depth)));
 }
 float occ=lost/max(total,1.e-8);
 float fog=air/max(total,1.e-8)*4.15;
 outColor=vec4(e.rgb*(volumePass<.5?(1.-occ)*incidence*4.:fog),volumePass<.5?occ:z);
}`,
  v2Scene: `uniform vec4 lamps[8];uniform vec3 colors[8];uniform vec2 focal;
uniform float volumePass;
vec3 ray(vec2 p){return vec3((p-.5)/vec2(focal.x,-focal.y),-1.);}
float visibility(float horizons[5],float iz){
 float loss=0.;
 for(int j=0;j<5;j++)loss+=blockerLoss((horizons[j]/iz-1.)*.65);
 return 1.-.2*loss;
}
void main(){
 vec3 view=ray(uv),n=texture(normal,uv).rgb*2.-1.;
 n/=max(length(n),1.e-6);
 float iz=exp2(3.*texture(depth,uv).r);
 vec3 sum=vec3(0);float blocked=0.,mass=0.;
 for(int i=0;i<8;i++){
  vec4 l=lamps[i];if(l.w<=0.)continue;
  float li=exp2(3.*l.z),horizon[5];
  vec3 src=ray(l.xy),color=colors[i]*l.w;
  for(int m=0;m<5;m++){
   vec2 off=m==0?vec2(0):m==1?vec2(1,0):m==2?vec2(-1,0):m==3?vec2(0,1):vec2(0,-1);
   vec2 target=l.xy+off*.014*max(size.x,size.y)/size;
   horizon[m]=0.;
   for(int k=1;k<=16;k++){
    float t=float(k)/17.;
    float z=exp2(3.*textureLod(depth,mix(uv,target,t),0.).r);
    horizon[m]=max(horizon[m],(z*.93-li*t)/(1.-t));
   }
  }
  vec3 d=src-view*(li/iz);
  float vis=visibility(horizon,iz),d2=dot(d,d),weight=l.w/(1.+d2*12.);
  mass+=weight;blocked+=weight*(1.-vis);
  if(volumePass<.5){
   float incidence=clamp((dot(n,d)/max(1.e-8,length(d))+.22)/1.22,0.,1.);
   sum+=color*vis*incidence/pow(1.+d2*16.,1.4);
  }else{
   float reach=min(li/iz,1.75),stepSize=(atan((reach-1.)/.16)+atan(6.25))/8.;
   for(int j=0;j<8;j++){
    float q=tan(stepSize*(float(j)+.5)-atan(6.25));
    float s=1.+.16*q,ds=.16*(1.+q*q)*stepSize;
    d=src-view*s;d2=dot(d,d);
    float mu=clamp(dot(d,normalize(view))/max(length(d),1.e-8),-1.,1.);
    float phase=.84/pow(1.16-.8*mu,1.5);
    sum+=color*visibility(horizon,li/max(s,1.e-6))*ds*exp(-.48*(s+sqrt(d2)))*phase/pow(1.+d2*72.,1.65);
   }
  }
 }
 outColor=vec4(sum,volumePass<.5?blocked/max(mass,1.e-6):texture(depth,uv).r);
}`,
  v2Final: `uniform sampler2D lens,fringe,surfaceMap,fogMap;
uniform vec2 tileOrigin,tileExtent;
uniform vec3 magnification;uniform float cubic,horizontal;
uniform int mode;uniform float original,wipe,split,surface,volume,dispersion;
uniform vec2 viewport,pan;uniform float zoom;
void main(){
 vec2 screen=vec2(uv.x,1.-uv.y),p=(screen*viewport-viewport*.5-pan)/(size*zoom)+.5;
 if(any(lessThan(p,vec2(0)))||any(greaterThan(p,vec2(1)))){outColor=vec4(vec3(.045),1);return;}
 vec3 base=texture(rgb,(p-tileOrigin)/tileExtent).rgb,light=linearize(base),t=linearize(tint);
 vec2 xy=p-.5;
 float r2=4.*dot(xy*size,xy*size)/dot(size,size);
 xy=horizontal>.5?vec2(.39+.17*xy.x,.065*xy.y):xy+vec2(.135,.055);
 vec2 shift=xy*(1.+cubic*r2)*dispersion;
 vec4 lit=texture(surfaceMap,p),air=texture(fogMap,p),moment=texture(lens,p);
 // Use the local light depth, never the projected surface shadow, for
 // the broad veil. Retain a small independent in-camera scatter term.
 float power=dot(moment.rgb,LUMA);
 float gap=(power*air.a-moment.a)/(power+1.e-6);
 float separation=1.-exp(-5.*max(0.,gap));
 float dark=.14/(.14+dot(light,LUMA));
 float transmission=exp(-spatial_depth*(2.-spatial_depth)*dark*dark*(2.1+2.3*separation));
 float veil=.035+.965*transmission;
 vec3 optics=moment.rgb;
 if(dispersion>0.){
   vec2 red=shift*magnification.x,blue=shift*magnification.z;
   vec3 bands=vec3(texture(lens,p+red).r,moment.g,texture(lens,p+blue).b);
   vec3 core=texture(fringe,p).rgb;
   float amber=texture(fringe,p+.26*red).g,cyan=texture(fringe,p+.26*blue).g;
   float green=magnification.x>0.?.19*amber+.10*cyan:.26*amber+.34*cyan;
   vec3 spectrum=vec3(texture(fringe,p+.52*red).r,green,texture(fringe,p+.52*blue).b);
   optics=mix(optics,bands,.88*sqrt(dispersion))+.74*sqrt(dispersion)*max(spectrum-core,vec3(0));
 }
 optics*=t;
 vec3 bounce=lit.rgb*(light+.035)*(.85*surface),mist=air.rgb*(.105*volume*transmission);
 optics*=veil;
 vec3 delta=(optics+(bounce+mist)*t)*exposure,room=max(vec3(1.e-6),1.-light);
 vec3 col=encode(light+room*(1.-exp(-delta/room)));
 if(mode==1){
  vec3 baseRoom=max(vec3(1.e-4),1.-base);
  vec3 exact=clamp((col-base)/baseRoom,0.,1.);
  vec3 asym=encode(clamp(1.-exp(-max(delta,vec3(0.))),0.,1.));
  vec3 sBlend=smoothstep(vec3(0.),vec3(.004),1.-base);
  col=mix(asym,exact,sBlend)*step(vec3(1.e-7),delta);
 }
 if(mode==2)col=vec3((1.-lit.a)*veil);
 if(mode==3)col=encode(bounce*t*exposure);
 if(mode==4)col=encode(mist*t*exposure);
 if(original>.5||(split>.5&&uv.x<wipe))col=base;
 if(split>.5&&abs(uv.x-wipe)<1.2/viewport.x)col=vec3(.95,.72,.35);
 outColor=vec4(col,1);
}`,
  linear: `void main(){outColor=vec4(linearize(texture(rgb,uv).rgb),texture(depth,uv).r);}`,
  moments: `uniform sampler2D source;
void main(){vec4 v=texture(source,uv);outColor=vec4(v.rgb*v.a,dot(v.rgb,v.rgb));}`,
  box: `uniform sampler2D source;uniform vec2 axis;uniform float reach;
void main(){vec4 sum=vec4(0);for(int i=-12;i<=12;i++){if(abs(float(i))<=reach)sum+=texture(source,uv+axis*float(i));}outColor=sum/(2.*reach+1.);}`,
  fit: `uniform sampler2D meanField,crossField;
void main(){
 vec4 m=texture(meanField,uv), v=texture(crossField,uv);
 vec3 a=(v.rgb-m.rgb*m.a)/(max(0.,v.a-dot(m.rgb,m.rgb))+.0005);
 outColor=vec4(a,m.a-dot(a,m.rgb));
}`,
  extrema: `uniform sampler2D source;uniform vec2 axis;
void main(){
 vec2 b=vec2(0,1);
 for(int i=-12;i<=12;i++){
   vec4 s=texture(source,uv+axis*float(i));
   vec2 t=axis.x>0.?s.aa:s.rg;
   b=vec2(max(b.x,t.x),min(b.y,t.y));
 }
 outColor=vec4(b,0,1);
}`,
  stable: `uniform sampler2D source,limits;uniform float side;
void main(){
 vec4 v=texture(source,uv);vec2 z=texture(limits,uv).rg;
 float d=side>0.?z.x-v.a:v.a-z.y;
 float w=1.-smoothstep(0.,.012+.15*(z.x-z.y),d);
 outColor=vec4(v.rgb,1.)*w*w;
}`,
  unmix: `uniform sampler2D source,coeff,limits,nearAvg,farAvg;
void main(){
 vec3 c=texture(source,uv).rgb;
 vec4 a=texture(coeff,uv), n=texture(nearAvg,uv), f=texture(farAvg,uv);
 float guided=clamp(dot(a,vec4(c,1)),0.,1.);
 vec2 z=texture(limits,uv).rg;
 float spread=z.x-z.y;
 float band=smoothstep(.035,.11,spread)*smoothstep(0.,.055,min(n.a,f.a));
 vec3 ln=n.rgb/max(n.a,1.e-7), diff=f.rgb/max(f.a,1.e-7)-ln;
 float energy=dot(diff,diff);
 float rad=clamp(dot(c-ln,diff)/(energy+1.e-8),0.,1.);
 float t=clamp((z.x-guided)/max(spread,1.e-5),0.,1.);
 outColor=vec4(mix(vec2(guided),z,band),mix(t,rad,energy/(energy+.0004)),band);
}`,
  endpoint: `uniform sampler2D source,avgField,geometry;
void main(){
 vec4 v=texture(avgField,uv);
 outColor=vec4(mix(texture(source,uv).rgb,v.rgb/max(v.a,1.e-7),texture(geometry,uv).a),1.);
}`,
  extract: `uniform sampler2D source,nearLight,farLight,geometry;uniform float layer,film;
void main(){
 vec4 g=texture(geometry,uv);
 vec4 obs=emitLight(texture(source,uv).rgb);
 vec4 front=mix(obs,emitLight(texture(nearLight,uv).rgb),spatial_depth);
 vec4 back=mix(obs,emitLight(texture(farLight,uv).rgb),spatial_depth);
 if(film<.5){front.a=dot(front.rgb,LUMA)*g.r;back.a=dot(back.rgb,LUMA)*g.g;}
 outColor=(1.-g.b)*basis(g.r,layer)*front+g.b*basis(g.g,layer)*back;
}`,
  ahead: `uniform sampler2D geometry,field;uniform float layer;
vec2 blocker(float u){
 vec4 v=texture(field,uv);
 float center=(v.a+1.e-6*layer*.2)/(dot(v.rgb,LUMA)+1.e-6);
 float j=1.-exp2(-3.*max(0.,u-center));
 return smoothstep(.075,.225,j)*vec2(1.-j*j,j*j);
}
void main(){vec3 v=texture(geometry,uv).rgb;outColor=vec4(mix(blocker(v.r),blocker(v.g),v.b),0,1);}`,
  aperture: `uniform sampler2D source;uniform vec2 axis;uniform float sigma;
void main(){
 vec2 sum=vec2(0),norm=vec2(0);
 for(int i=-10;i<=10;i++){
   if(abs(float(i))>ceil(3.*sigma))continue;
   vec2 w=exp(-.5*float(i*i)/vec2(.3025,sigma*sigma));
   if(abs(i)>2)w.x=0.;
   sum+=texture(source,uv+axis*float(i)).rg*w;norm+=w;
 }
 vec2 v=sum/norm;
 outColor=vec4(v,0,1);
}`,
  down: `uniform sampler2D source;
void main(){
 ivec2 p=2*ivec2(gl_FragCoord.xy),dims=textureSize(source,0);
 vec4 sum=vec4(0);float count=0.;
 for(int j=0;j<2;j++)for(int i=0;i<2;i++){
   ivec2 q=p+ivec2(i,j);
   if(all(lessThan(q,dims))){sum+=texelFetch(source,q,0);count++;}
 }
 outColor=sum/count;
}`,
  blur: `uniform sampler2D source;uniform vec2 axis;uniform float sigma;
void main(){
 vec4 sum=vec4(0);float norm=0.;
 for(int i=-6;i<=6;i++){float w=exp(-.5*float(i*i)/(sigma*sigma));sum+=texture(source,uv+axis*float(i))*w;norm+=w;}
 outColor=sum/norm;
}`,
  combine: `uniform sampler2D b0,b1,b2,b3,b4,b5,b6;uniform vec4 w0;uniform vec3 w1;
void main(){
 vec4 core=texture(b3,uv);
 vec4 sum=texture(b0,uv)*w0.x+texture(b1,uv)*w0.y+texture(b2,uv)*w0.z+
 core*w0.w+texture(b4,uv)*w1.x+texture(b5,uv)*w1.y+texture(b6,uv)*w1.z;
 outColor=sum;
}`,
  visibility: `uniform sampler2D field,geometry,coc; uniform float layer;
void main(){
 vec4 v=texture(field,uv);vec3 surface=texture(geometry,uv).rgb;
 float power=dot(v.rgb,LUMA);
 float dz=(v.a+1.e-6*layer*.2)/(power+1.e-6)-mix(surface.r,surface.g,surface.b);
 outColor=vec4(texture(coc,uv).rg,power*sign(dz)*(1.-exp2(-3.*abs(dz))),1.);
}`,
  spectral: `uniform sampler2D field,peak;
void main(){outColor=vec4(texture(field,uv).rgb,texture(peak,uv).a);}`,
  integrate: `uniform sampler2DArray layers,blockers;uniform float blocked;
void main(){
 vec4 sum=vec4(0);
 for(int i=5;i>=0;i--){
   vec3 q=vec3(uv,i);vec3 b=texture(blockers,q).rgb;
   if(blocked>1.5){sum.r+=b.b;continue;}
   sum+=texture(layers,q)*mix(1.,min(1.,b.x+b.y),blocked);
 }
 outColor=sum;
}`,
  final: `uniform sampler2D source,meanField,total,hidden,axial;uniform vec2 tileOrigin,tileExtent;
uniform int mode;uniform float original,wipe,split;uniform vec2 viewport,pan;uniform float zoom;
vec3 flux(vec4 s){return s.rgb*linearize(tint)+s.a*halation*vec3(1,.24,.055);}
void main(){
 vec2 screen=vec2(uv.x,1.-uv.y),p=(screen*viewport-viewport*.5-pan)/(size*zoom)+.5;
 if(any(lessThan(p,vec2(0)))||any(greaterThan(p,vec2(1)))){outColor=vec4(vec3(.045),1);return;}
 vec3 base=texture(rgb,(p-tileOrigin)/tileExtent).rgb, light=linearize(base);
 vec2 g=gradient(total,p),detail=gradient(source,p)-gradient(meanField,p);
 vec3 n=texture(normal,p).rgb*2.-1.-vec3(.65*detail,0);
 n/=max(length(n),1.e-8);
 vec3 d=vec3(g*radius*max(size.x,size.y)/2048.,texture(axial,p).r);d/=max(length(d),1.e-5);
 float rim=max(dot(n,d),0.)*pow(1.-clamp(n.z,0.,1.),3.);
 vec3 allFlux=flux(texture(total,p)),occluded=flux(texture(hidden,p));
 vec3 delta=exposure*max(vec3(0),allFlux-spatial_depth*(.94-.52*rim)*occluded);
 vec3 room=max(vec3(1.e-6),1.-light);
 vec3 col=encode(light+room*(1.-exp(-delta/room)));
 if(mode==1)col=encode(delta);
 if(mode==2)col=vec3(1.-spatial_depth*dot(occluded,LUMA)/max(dot(allFlux,LUMA),1.e-8));
 if(original>.5||(split>.5&&uv.x<wipe))col=base;
 if(split>.5&&abs(uv.x-wipe)<1.2/viewport.x)col=vec3(.95,.72,.35);
 outColor=vec4(col,1);
}`,
};
function octavePlan(radius: number, falloff: number, longEdge: number) {
  const entries = Array.from({ length: 7 }, (_, i) => ({
    sigma: Math.max(0.55, ((radius * longEdge) / 2048) * 2 ** (i - 6)),
    weight: 2 ** ((1 - 1 / falloff) * i * 0.65),
  }));
  const sum = entries.reduce((s, e) => s + e.weight, 0);
  return entries.map((e) => ({ ...e, weight: e.weight / sum }));
}

interface TextureHandle {
  texture: WebGLTexture;
  w: number;
  h: number;
  array: boolean;
}

export interface ViewportRenderState {
  mode: GlowViewMode;
  original: boolean;
  split: boolean;
  wipe: number;
  pan: [number, number];
  zoom: number;
}

const GLOBAL_REBUILD_FIELDS: readonly (keyof GlowConfig)[] = [
  "threshold",
  "radius",
  "falloff",
  "spatial_depth",
  "lens_model",
  "dispersion",
];

export class GlowWebGLRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  floatColor: boolean;
  readonly floatLinear: boolean;
  private programs: Record<string, WebGLProgram> = {};
  private locations = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();
  private textures = new Set<WebGLTexture>();
  private targets: TextureHandle[] = [];
  private inputs: Record<string, TextureHandle> = {};
  private fields: Record<string, TextureHandle> = {};
  private fbo: WebGLFramebuffer;
  private vao: WebGLVertexArrayObject;
  private config: GlowConfig = { ...DEFAULT_GLOW_CONFIG };
  private dirty = true;
  w = 0;
  h = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("当前预览窗口不支持 WebGL2。");
    this.gl = gl;
    this.floatColor = Boolean(
      gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float"),
    );
    this.floatLinear = Boolean(gl.getExtension("OES_texture_float_linear"));
    gl.getExtension("OES_texture_half_float_linear");
    this.fbo = gl.createFramebuffer()!;
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    for (const [name, body] of Object.entries(SHADERS)) {
      this.programs[name] = this.compileProgram(
        VERT,
        `#version 300 es\n${COMMON}\n${body}`,
      );
    }
    const probe = this.createTarget(2, 2);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error("WebGL2 浮点帧缓冲不可用");
    }
    gl.deleteTexture(probe.texture);
    this.textures.delete(probe.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private compileProgram(vs: string, fs: string): WebGLProgram {
    const g = this.gl;
    const compile = (kind: number, src: string) => {
      const shader = g.createShader(kind)!;
      g.shaderSource(shader, src);
      g.compileShader(shader);
      if (!g.getShaderParameter(shader, g.COMPILE_STATUS)) {
        const info = g.getShaderInfoLog(shader) || "Shader compile error";
        g.deleteShader(shader);
        throw new Error(info);
      }
      return shader;
    };
    const v = compile(g.VERTEX_SHADER, vs);
    const f = compile(g.FRAGMENT_SHADER, fs);
    const program = g.createProgram()!;
    g.attachShader(program, v);
    g.attachShader(program, f);
    g.linkProgram(program);
    g.deleteShader(v);
    g.deleteShader(f);
    if (!g.getProgramParameter(program, g.LINK_STATUS)) {
      throw new Error(g.getProgramInfoLog(program) || "Program link error");
    }
    return program;
  }

  private createTexture(
    w: number,
    h: number,
    data: Float32Array | null = null,
    array = false,
    input = false,
  ): TextureHandle {
    const g = this.gl;
    const texture = g.createTexture()!;
    const kind = array ? g.TEXTURE_2D_ARRAY : g.TEXTURE_2D;
    this.textures.add(texture);
    g.bindTexture(kind, texture);
    if (!this.floatColor) throw new Error("此设备不支持浮点 WebGL2 预览");
    const internal =
      !array && this.floatLinear && (input || (this.config.version !== 2 && !this.fields.geometry))
        ? g.RGBA32F
        : g.RGBA16F;
    const format = g.FLOAT,
      upload = data;
    if (array) {
      g.texImage3D(kind, 0, internal, w, h, 6, 0, g.RGBA, format, null);
    } else {
      g.texImage2D(kind, 0, internal, w, h, 0, g.RGBA, format, upload);
    }
    g.texParameteri(kind, g.TEXTURE_MIN_FILTER, g.LINEAR);
    g.texParameteri(kind, g.TEXTURE_MAG_FILTER, g.LINEAR);
    g.texParameteri(kind, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
    g.texParameteri(kind, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
    return { texture, w, h, array };
  }

  private createTarget(w: number, h: number): TextureHandle {
    const t = this.createTexture(w, h);
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.fbo);
    this.gl.framebufferTexture2D(
      this.gl.FRAMEBUFFER,
      this.gl.COLOR_ATTACHMENT0,
      this.gl.TEXTURE_2D,
      t.texture,
      0,
    );
    return t;
  }

  private work(w = this.w, h = this.h): TextureHandle {
    const t = this.createTarget(w, h);
    this.targets.push(t);
    return t;
  }

  private discard(t: TextureHandle) {
    this.gl.deleteTexture(t.texture);
    this.textures.delete(t.texture);
    const idx = this.targets.indexOf(t);
    if (idx >= 0) this.targets.splice(idx, 1);
  }

  private releaseTargets() {
    for (const t of this.targets) {
      this.gl.deleteTexture(t.texture);
      this.textures.delete(t.texture);
    }
    this.targets = [];
    this.fields = {};
  }

  private getLoc(p: WebGLProgram, key: string): WebGLUniformLocation | null {
    let map = this.locations.get(p);
    if (!map) {
      map = new Map();
      this.locations.set(p, map);
    }
    if (map.has(key)) return map.get(key)!;
    const loc = this.gl.getUniformLocation(p, key);
    map.set(key, loc);
    return loc;
  }

  private draw(
    name: string,
    target: TextureHandle | null,
    textures: Record<string, TextureHandle> = {},
    values: Record<string, number | number[]> = {},
  ) {
    const g = this.gl;
    const p = this.programs[name];
    g.useProgram(p);
    g.bindVertexArray(this.vao);
    g.bindFramebuffer(g.FRAMEBUFFER, target ? this.fbo : null);
    if (target) {
      g.framebufferTexture2D(
        g.FRAMEBUFFER,
        g.COLOR_ATTACHMENT0,
        g.TEXTURE_2D,
        target.texture,
        0,
      );
    }
    g.viewport(
      0,
      0,
      target?.w ?? this.canvas.width,
      target?.h ?? this.canvas.height,
    );
    const tint = [1, 3, 5].map(
      (i) => parseInt(this.config.glow_tint.slice(i, i + 2), 16) / 255,
    );
    const model = LENS_MODELS[this.config.lens_model] ?? LENS_MODELS.photo;
    const uniforms: Record<string, number | number[] | string | number[][]> = {
      ...this.config,
      axialOffsets: model[1],
      magnification: model[2],
      cubic: model[3],
      horizontal:this.config.lens_model==="cine"?1:0,
      size: [this.w, this.h],
      tint,
      ...values,
    };
    for (const [key, value] of Object.entries(uniforms)) {
      const loc = this.getLoc(p, key);
      if (loc === null) continue;
      if (Array.isArray(value)) {
        if (key === "pins") continue;
        const vec = value as number[];
        if (value.length === 2) g.uniform2fv(loc, vec);
        else if (value.length === 3) g.uniform3fv(loc, vec);
        else if (value.length === 4) g.uniform4fv(loc, vec);
      } else if (key === "mode" && typeof value === "number") {
        g.uniform1i(loc, value);
      } else if (typeof value === "number") {
        g.uniform1f(loc, value);
      }
    }
    let unit = 0;
    for (const [key, handle] of Object.entries({
      ...this.inputs,
      ...textures,
    })) {
      const loc = this.getLoc(p, key);
      if (loc === null || !handle) continue;
      g.activeTexture(g.TEXTURE0 + unit);
      g.bindTexture(
        handle.array ? g.TEXTURE_2D_ARRAY : g.TEXTURE_2D,
        handle.texture,
      );
      g.uniform1i(loc, unit++);
    }
    g.drawArrays(g.TRIANGLES, 0, 3);
  }

  private originals: PhotoTile[]=[];
  load(decoded: DecodedGlowPasses) {
    for(const t of this.originals)this.gl.deleteTexture(t.texture);
    this.originals=decoded.original?uploadPhoto(this.gl,decoded.original):[];
    this.decoded = decoded;
    this.sceneKey = this.lensKey = this.extractKey = "";
    this.releaseTargets();
    for (const handle of Object.values(this.inputs)) {
      this.gl.deleteTexture(handle.texture);
      this.textures.delete(handle.texture);
    }
    this.inputs = {};
    this.w = decoded.rgb.width;
    this.h = decoded.rgb.height;
    const map: Record<string, DecodedPass> = {
      rgb: decoded.rgb,
      depth: decoded.depth,
      normal: decoded.normal,
    };
    for (const [key, pass] of Object.entries(map)) {
      const rgba = new Float32Array(pass.width * pass.height * 4);
      for (let i = 0; i < pass.width * pass.height; i++) {
        const a = i * pass.channels;
        const b = i * 4;
        rgba[b] = pass.data[a];
        rgba[b + 1] = pass.channels <= 2 ? pass.data[a] : pass.data[a + 1];
        rgba[b + 2] = pass.channels <= 2 ? pass.data[a] : pass.data[a + 2];
        rgba[b + 3] =
          pass.channels === 2
            ? pass.data[a + 1]
            : pass.channels === 4
              ? pass.data[a + 3]
              : 1;
      }
      this.inputs[key] = this.createTexture(this.w, this.h, rgba, false, true);
    }
    this.dirty = true;
  }

  configure(config: GlowConfig) {
    if (this.config.version !== config.version) {
      this.releaseTargets();
      this.sceneKey = this.lensKey = this.extractKey = "";
      this.dirty = true;
    }
    if (
      this.config.version !== config.version ||
      this.config.source_mode !== config.source_mode ||
      JSON.stringify(this.config.pins) !== JSON.stringify(config.pins) ||
      GLOBAL_REBUILD_FIELDS.some((key) => this.config[key] !== config[key])
    ) {
      this.dirty = true;
    }
    this.config = { ...config };
  }

  private pass(
    name: string,
    textures: Record<string, TextureHandle>,
    values: Record<string, number | number[]> = {},
    w = this.w,
    h = this.h,
  ) {
    const target = this.work(w, h);
    this.draw(name, target, textures, values);
    return target;
  }

  private separable(
    name: string,
    source: TextureHandle,
    params: Record<string, number> = {},
  ) {
    const { w, h } = source;
    const tmp = this.pass(
      name,
      { source },
      { ...params, axis: [1 / w, 0] },
      w,
      h,
    );
    const result = this.pass(
      name,
      { source: tmp },
      { ...params, axis: [0, 1 / h] },
      w,
      h,
    );
    this.discard(tmp);
    return result;
  }

  private stack() {
    const t = this.createTexture(this.w, this.h, null, true);
    this.targets.push(t);
    return t;
  }

  private storeLayer(stack: TextureHandle, slot: number, field: TextureHandle) {
    const g = this.gl;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
    g.framebufferTexture2D(
      g.FRAMEBUFFER,
      g.COLOR_ATTACHMENT0,
      g.TEXTURE_2D,
      field.texture,
      0,
    );
    g.bindTexture(g.TEXTURE_2D_ARRAY, stack.texture);
    g.copyTexSubImage3D(
      g.TEXTURE_2D_ARRAY,
      0,
      0,
      0,
      slot,
      0,
      0,
      this.w,
      this.h,
    );
    this.discard(field);
  }

  // Cache all geometry-dependent work across slider edits.
  private prepare() {
    const source = this.pass("linear", {});
    const meanField = this.separable("box", source, { reach: 2 });
    const moments = this.pass("moments", { source });
    const crossField = this.separable("box", moments, { reach: 2 });
    this.discard(moments);
    const fit = this.pass("fit", { meanField, crossField });
    this.discard(crossField);
    const coeff = this.separable("box", fit, { reach: 2 });
    this.discard(fit);
    const limits = this.separable("extrema", source);
    const endpoint = (side: number) => {
      const stable = this.pass("stable", { source, limits }, { side });
      const avg = this.separable("box", stable, { reach: 12 });
      this.discard(stable);
      return avg;
    };
    const nearAvg = endpoint(1),
      farAvg = endpoint(-1);
    const geometry = this.pass("unmix", {
      source,
      coeff,
      limits,
      nearAvg,
      farAvg,
    });
    this.discard(limits);
    this.discard(coeff);
    const nearLight = this.pass("endpoint", {
      source,
      geometry,
      avgField: nearAvg,
    });
    const farLight = this.pass("endpoint", {
      source,
      geometry,
      avgField: farAvg,
    });
    this.discard(nearAvg);
    this.discard(farAvg);
    this.fields = {
      source,
      meanField,
      nearLight,
      farLight,
      geometry,
    };
  }

  private decoded?: DecodedGlowPasses;
  private sceneKey = "";
  private lensKey = "";
  private extractKey = "";
  private blurSigma(source: TextureHandle, sigma: number): TextureHandle {
    let cur = source;
    let ownsCur = false;
    let scale = 1;
    while (sigma / scale > 2 && Math.max(cur.w, cur.h) > 1) {
      const next = this.pass(
        "down",
        { source: cur },
        {},
        Math.ceil(cur.w / 2),
        Math.ceil(cur.h / 2),
      );
      if (ownsCur) this.discard(cur);
      cur = next;
      ownsCur = true;
      scale *= 2;
    }
    const out = this.separable("blur", cur, { sigma: sigma / scale });
    if (ownsCur) this.discard(cur);
    return out;
  }
  private rebuildScene() {
    const { w, h, config: c } = this;
    const high = c.source_mode === "highlights";
    const pins = high ? [] : c.pins;
    const extractKey = JSON.stringify([high, c.threshold, pins]);
    const key = JSON.stringify([high, c.threshold, c.spatial_depth, pins]);
    const lensKey = JSON.stringify([
      high,
      c.threshold,
      c.radius,
      c.falloff,
      c.lens_model,
      c.dispersion,
      pins,
    ]);
    const values: Record<string, number | number[]> = {};
    for (let i = 0; i < 8; i++)
      values["pins[" + i + "]"] = pins[i] ?? [0, 0, 0];
    const d = this.decoded!;
    const lights = resolveGlowLights(d, c);
    values.focal = d.focal ?? [Math.max(w, h) / w, Math.max(w, h) / h];
    for (let i = 0; i < 8; i++) {
      values["lamps[" + i + "]"] = lights[i]?.slice(0, 4) ?? [0, 0, 0, 0];
      values["colors[" + i + "]"] = lights[i]?.slice(4, 7) ?? [0, 0, 0];
    }
    if (this.extractKey !== extractKey) {
      for (const name of ["extracted", "broad"])
        if (this.fields[name]) this.discard(this.fields[name]);
      const extracted = this.pass(
        "v2Extract",
        {},
        { ...values, highOnly: high ? 1 : 0 },
      );
      this.fields.extracted = extracted;
      if (high) {
        const m = this.pass("v2Moment", { source: extracted }, { layer: 0 });
        this.fields.broad = this.blurSigma(m, (96 * Math.max(w, h)) / 2048);
        this.discard(m);
      } else delete this.fields.broad;
      this.extractKey = extractKey;
    }
    const lensChanged = this.lensKey !== lensKey;
    if (lensChanged) {
      for (const name of ["lens", "fringe"])
        if (this.fields[name]) this.discard(this.fields[name]);
      const extracted = this.fields.extracted;
      const plan = octavePlan(c.radius, c.falloff, Math.max(w, h));
      let level: TextureHandle;
      if (c.dispersion > 0) {
        const spread = this.pass(
          "v2Moment",
          { source: extracted },
          { layer: 1 },
        );
        const soft = this.blurSigma(
          spread,
          Math.max(0.65, (3.6 * Math.max(w, h)) / 2048),
        );
        this.discard(spread);
        const sharp = this.pass(
          "v2Moment",
          { source: extracted },
          { layer: 2 },
        );
        level = this.pass("v2Add", { sharp, soft });
        this.discard(soft);
        this.discard(sharp);
      } else level = this.pass("v2Moment", { source: extracted }, { layer: 0 });
      if (c.dispersion > 0)
        this.fields.fringe = this.blurSigma(
          level,
          Math.max(0.75, (6 * Math.max(w, h)) / 2048),
        );
      else delete this.fields.fringe;
      const blurred: Record<string, TextureHandle> = {};
      let scale = 1;
      for (const [i, { sigma }] of plan.entries()) {
        while (sigma / scale > 2 && Math.max(level.w, level.h) > 1) {
          const next = this.pass(
            "down",
            { source: level },
            {},
            Math.ceil(level.w / 2),
            Math.ceil(level.h / 2),
          );
          this.discard(level);
          level = next;
          scale *= 2;
        }
        blurred["b" + i] = this.separable("blur", level, {
          sigma: sigma / scale,
        });
      }
      this.discard(level);
      const weights = plan.map((v) => v.weight);
      this.fields.lens = this.pass("combine", blurred, {
        w0: weights.slice(0, 4),
        w1: weights.slice(4),
      });
      for (const b of Object.values(blurred)) this.discard(b);
      this.lensKey = lensKey;
    }
    if (this.sceneKey !== key) {
      const scale = Math.min(
        1,
        768 / Math.max(w, h),
        Math.sqrt(42e4 / (w * h)),
      );
      for (const [i, name] of ["surfaceMap", "fogMap"].entries()) {
        if (this.fields[name]) this.discard(this.fields[name]);
        const map = this.pass(
          high ? "v2Highlights" : "v2Scene",
          high ? { broad: this.fields.broad } : {},
          {
            ...values,
            volumePass: i,
            sceneSize: [
              Math.max(1, Math.round(w * scale)),
              Math.max(1, Math.round(h * scale)),
            ],
          },
          Math.max(1, Math.round(w * scale)),
          Math.max(1, Math.round(h * scale)),
        );
        this.fields[name] = this.separable("blur", map, { sigma: 1.25 });
        this.discard(map);
      }
      this.sceneKey = key;
    }
    this.dirty = false;
  }
  private rebuild() {
    if (this.config.version === 2) {
      this.rebuildScene();
      return;
    }
    if (!this.fields.geometry) this.prepare();
    const { source, nearLight, farLight, geometry } = this.fields;
    const blockers = this.stack();
    const layers = this.stack();
    const plan = octavePlan(
      this.config.radius,
      this.config.falloff,
      Math.max(this.w, this.h),
    );
    const weights = plan.map((v) => v.weight);
    for (let layer = 0; layer < 6; layer++) {
      let level = this.pass(
        "extract",
        { source, nearLight, farLight, geometry },
        { layer, film: 0 },
      );
      const blurred: Record<string, TextureHandle> = {};
      let scale = 1;
      for (const [i, { sigma }] of plan.entries()) {
        while (sigma / scale > 2 && Math.max(level.w, level.h) > 1) {
          const next = this.pass(
            "down",
            { source: level },
            {},
            Math.ceil(level.w / 2),
            Math.ceil(level.h / 2),
          );
          this.discard(level);
          level = next;
          scale *= 2;
        }
        blurred["b" + i] = this.separable("blur", level, {
          sigma: sigma / scale,
        });
      }
      this.discard(level);
      const field = this.pass("combine", blurred, {
        w0: weights.slice(0, 4),
        w1: weights.slice(4),
      });
      const ahead = this.pass("ahead", { geometry, field }, { layer });
      const coc = Math.hypot(
        0.55,
        Math.max(1.25, Math.max(this.w, this.h) * 0.0016),
      );
      const aperture = this.separable("aperture", ahead, { sigma: coc });
      this.storeLayer(
        blockers,
        layer,
        this.pass("visibility", { field, geometry, coc: aperture }, { layer }),
      );
      this.discard(aperture);
      this.discard(ahead);
      let film = this.pass(
        "extract",
        { source, nearLight, farLight, geometry },
        { layer, film: 1 },
      );
      let sigma = plan[3].sigma;
      while (sigma > 2 && Math.max(film.w, film.h) > 1) {
        const next = this.pass(
          "down",
          { source: film },
          {},
          Math.ceil(film.w / 2),
          Math.ceil(film.h / 2),
        );
        this.discard(film);
        film = next;
        sigma /= 2;
      }
      const peak = this.separable("blur", film, { sigma });
      this.discard(film);
      this.storeLayer(layers, layer, this.pass("spectral", { field, peak }));
      this.discard(field);
      this.discard(peak);
      for (const b of Object.values(blurred)) this.discard(b);
    }
    for (const [blocked, key] of ["total", "hidden", "axial"].entries()) {
      if (this.fields[key]) this.discard(this.fields[key]);
      this.fields[key] = this.pass(
        "integrate",
        { layers, blockers },
        { blocked },
      );
    }
    this.discard(layers);
    this.discard(blockers);
    this.dirty = false;
  }

  render(view: ViewportRenderState) {
    if (!this.w || !this.h) return;
    if (this.dirty) this.rebuild();
    const photo=this.decoded?.original;
    const width=photo?.naturalWidth??this.w,height=photo?.naturalHeight??this.h;
    const pan=view.pan.map((v,i)=>{
      const delta=((i?this.canvas.height:this.canvas.width)-(i?height:width)*view.zoom)/2;
      return pixelOrigin(delta+v,view.zoom)-delta;
    });
    const draw=(tile?:PhotoTile)=>this.draw(
      this.config.version === 2 ? "v2Final" : "final",
      null,
      tile?{...this.fields,rgb:{texture:tile.texture,w:tile.w,h:tile.h,array:false}}:this.fields,
      {
        tileOrigin:tile?.origin??[0,0],tileExtent:tile?.extent??[1,1],
        size:[width,height],
        mode: GLOW_VIEW_MODES.indexOf(view.mode),
        original: view.original ? 1 : 0,
        wipe: view.wipe,
        split: view.split ? 1 : 0,
        viewport: [this.canvas.width, this.canvas.height],
        pan,
        zoom: view.zoom,
      },
    );
    if(!photo)return draw();
    const g=this.gl,W=this.canvas.width,H=this.canvas.height;
    g.bindFramebuffer(g.FRAMEBUFFER,null);
    g.clearColor(.045,.045,.045,1);
    g.clear(g.COLOR_BUFFER_BIT);
    configureTileFilter(g,this.originals,view.zoom);
    g.enable(g.SCISSOR_TEST);
    const x=(v:number)=>Math.round(W/2+pan[0]+(v-width/2)*view.zoom);
    const y=(v:number)=>Math.round(H/2+pan[1]+(v-height/2)*view.zoom);
    for(const tile of this.originals){
      const left=x(tile.x),right=x(tile.x+tile.w),top=y(tile.y),bottom=y(tile.y+tile.h);
      if(right<=0||bottom<=0||left>=W||top>=H)continue;
      g.scissor(left,H-bottom,right-left,bottom-top);
      draw(tile);
    }
    g.disable(g.SCISSOR_TEST);
  }

  dispose() {
    this.releaseTargets();
    for(const t of this.originals)this.gl.deleteTexture(t.texture);
    for (const texture of this.textures) this.gl.deleteTexture(texture);
    this.textures.clear();
    for (const program of Object.values(this.programs))
      this.gl.deleteProgram(program);
    this.gl.deleteFramebuffer(this.fbo);
    this.gl.deleteVertexArray(this.vao);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

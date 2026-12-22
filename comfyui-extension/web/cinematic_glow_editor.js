import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// No browser image decoder participates in the high precision path.
export async function decodePng16(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer),
    view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((v, i) => bytes[i] === v))
    throw new Error("Invalid PNG signature");
  let width,
    height,
    bitDepth,
    channels,
    ended = false;
  const chunks = [];
  for (let p = 8; p + 12 <= bytes.length; ) {
    const size = view.getUint32(p),
      end = p + size + 12;
    if (end > bytes.length) throw new Error("Truncated PNG chunk");
    const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
    if (type === "IHDR") {
      if (size !== 13 || width) throw new Error("Invalid IHDR");
      width = view.getUint32(p + 8);
      height = view.getUint32(p + 12);
      bitDepth = bytes[p + 16];
      channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[bytes[p + 17]];
      if (
        !width ||
        !height ||
        width * height > 100000000 ||
        !channels ||
        ![8, 16].includes(bitDepth) ||
        bytes[p + 18] ||
        bytes[p + 19] ||
        bytes[p + 20]
      )
        throw new Error(
          "Unsupported PNG format (noninterlaced 8/16 bit required)",
        );
    } else if (type === "IDAT")
      chunks.push(bytes.subarray(p + 8, p + 8 + size));
    else if (type === "IEND") {
      ended = true;
      break;
    }
    p = end;
  }
  if (!ended || !width || !chunks.length) throw new Error("Incomplete PNG");
  const packed = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let cursor = 0;
  for (const chunk of chunks) {
    packed.set(chunk, cursor);
    cursor += chunk.length;
  }
  let inflated;
  if (typeof DecompressionStream !== "undefined") {
    inflated = new Uint8Array(
      await new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(packed);
            controller.close();
          },
        }).pipeThrough(new DecompressionStream("deflate")),
      ).arrayBuffer(),
    );
  } else if (typeof process !== "undefined" && process.versions?.node) {
    const { inflateSync } = await import("node:zlib");
    inflated = inflateSync(packed);
  } else throw new Error("This browser needs DecompressionStream");
  const bpp = channels * (bitDepth / 8),
    stride = width * bpp;
  if (inflated.length !== height * (stride + 1))
    throw new Error("Invalid PNG scanline length");
  const raw = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c,
      pa = Math.abs(p - a),
      pb = Math.abs(p - b),
      pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    if (filter > 4) throw new Error("Invalid PNG filter");
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x,
        a = x >= bpp ? raw[i - bpp] : 0,
        b = y ? raw[i - stride] : 0,
        c = y && x >= bpp ? raw[i - stride - bpp] : 0;
      const prediction = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];
      raw[i] = (inflated[y * (stride + 1) + 1 + x] + prediction) & 255;
    }
  }
  const data = new Float32Array(width * height * channels);
  for (let i = 0; i < data.length; i++)
    data[i] =
      bitDepth === 16
        ? (raw[2 * i] * 256 + raw[2 * i + 1]) / 65535
        : raw[i] / 255;
  return { width, height, channels, bitDepth, data };
}

// Shared renderer transpiled from Comfdex src/ui/glow-preview.ts.
export const PARAMETERS = {
  exposure: [0.85, 0, 2.5],
  threshold: [0.62, 0, 2],
  radius: [160, 10, 800],
  falloff: [1, 0.25, 2.5],
  spatial_depth: [0.85, 0, 1],
  halation: [0.18, 0, 1],
};
export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  exposure: 0.85,
  threshold: 0.62,
  radius: 160,
  falloff: 1,
  spatial_depth: 0.85,
  halation: 0.18,
  glow_tint: "#ffffff",
});
export const PRESETS = {
  cinematic: {},
  pro_mist: {
    exposure: 0.45,
    threshold: 0.72,
    radius: 72,
    falloff: 0.68,
    spatial_depth: 0.92,
    halation: 0.04,
  },
  film_halation: {
    exposure: 0.66,
    threshold: 0.58,
    radius: 110,
    falloff: 0.85,
    spatial_depth: 0.78,
    halation: 0.88,
    glow_tint: "#fff1dc",
  },
  atmospheric: {
    exposure: 1.2,
    threshold: 0.48,
    radius: 420,
    falloff: 1.85,
    spatial_depth: 0.8,
    halation: 0.12,
    glow_tint: "#fff1dc",
  },
};
export const VIEW_MODES = [
  "final",
  "glow_only",
  "transmission",
  "surface_only",
  "volume_only",
];
export const VIEW_LABELS = {
  final: "成片",
  glow_only: "纯光晕",
  transmission: "光路可见度",
  surface_only: "表面受光",
  volume_only: "空气散射",
};
// BEGIN SHARED GLOW
export function uploadPhoto(gl, photo) {
  const width = "naturalWidth" in photo ? photo.naturalWidth : photo.width;
  const height = "naturalHeight" in photo ? photo.naturalHeight : photo.height;
  const edge = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE)) - 2;
  if (edge < 1) throw Error("\u663E\u5361\u7EB9\u7406\u4E0D\u53EF\u7528\u3002");
  const tiles = [];
  const staging = document.createElement("canvas");
  const ctx = staging.getContext("2d");
  const webgl2 = "texStorage2D" in gl;
  try {
    for (let y = 0; y < height; y += edge)
      for (let x = 0; x < width; x += edge) {
        const w = Math.min(width - x, edge),
          h = Math.min(height - y, edge);
        const left = Math.max(0, x - 1),
          top = Math.max(0, y - 1);
        const tw = Math.min(width, x + w + 1) - left,
          th = Math.min(height, y + h + 1) - top;
        const texture = gl.createTexture();
        if (!texture)
          throw Error("\u65E0\u6CD5\u521B\u5EFA\u56FE\u50CF\u7EB9\u7406\u3002");
        tiles.push({
          texture,
          x,
          y,
          w,
          h,
          origin: [left / width, top / height],
          extent: [tw / width, th / height],
        });
        gl.bindTexture(gl.TEXTURE_2D, texture);
        let source = photo;
        if (tw !== width || th !== height) {
          if (!ctx) throw Error("\u65E0\u6CD5\u8BFB\u53D6\u56FE\u5757\u3002");
          staging.width = tw;
          staging.height = th;
          if ("naturalWidth" in photo)
            ctx.drawImage(photo, left, top, tw, th, 0, 0, tw, th);
          else ctx.putImageData(photo, -left, -top, left, top, tw, th);
          source = staging;
        }
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          source,
        );
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        if (webgl2) gl.generateMipmap(gl.TEXTURE_2D);
        if (gl.getError() !== gl.NO_ERROR)
          throw Error(
            "\u663E\u5B58\u4E0D\u8DB3\uFF0C\u65E0\u6CD5\u4E0A\u4F20\u539F\u56FE\u3002",
          );
      }
    return tiles;
  } catch (error) {
    for (const t of tiles) gl.deleteTexture(t.texture);
    throw error;
  } finally {
    staging.width = staging.height = 1;
  }
}
const filters = /* @__PURE__ */ new WeakMap();
export function configureTileFilter(gl, tiles, scale) {
  const mag = scale >= 0.999 ? gl.NEAREST : gl.LINEAR;
  const min =
    scale < 0.5 && "texStorage2D" in gl ? gl.LINEAR_MIPMAP_LINEAR : mag;
  for (const { texture } of tiles) {
    if (filters.get(texture) === min) continue;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag);
    filters.set(texture, min);
  }
}
export function pixelOrigin(x, scale) {
  return Math.abs(scale - 1) < 1e-3 ? Math.round(x) : x;
}
export function resolveGlowLights(d, c) {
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
export const VERT = `#version 300 es
out vec2 uv;
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);uv=p;gl_Position=vec4(p*2.-1.,0,1);}`;
export const COMMON = `precision highp float;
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
export const SHADERS = {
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
export function octavePlan(radius, falloff, longEdge) {
  const entries = Array.from({ length: 7 }, (_, i) => ({
    sigma: Math.max(0.55, ((radius * longEdge) / 2048) * 2 ** (i - 6)),
    weight: 2 ** ((1 - 1 / falloff) * i * 0.65),
  }));
  const sum = entries.reduce((s, e) => s + e.weight, 0);
  return entries.map((e) => ({ ...e, weight: e.weight / sum }));
}
const GLOBAL_REBUILD_FIELDS = [
  "threshold",
  "radius",
  "falloff",
  "spatial_depth",
  "lens_model",
  "dispersion",
];
export class GlowRenderer {
  canvas;
  gl;
  floatColor;
  floatLinear;
  programs = {};
  locations = /* @__PURE__ */ new Map();
  textures = /* @__PURE__ */ new Set();
  targets = [];
  inputs = {};
  fields = {};
  fbo;
  vao;
  config = { ...DEFAULT_CONFIG };
  dirty = true;
  w = 0;
  h = 0;
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
    });
    if (!gl)
      throw new Error(
        "\u5F53\u524D\u9884\u89C8\u7A97\u53E3\u4E0D\u652F\u6301 WebGL2\u3002",
      );
    this.gl = gl;
    this.floatColor = Boolean(
      gl.getExtension("EXT_color_buffer_float") ||
        gl.getExtension("EXT_color_buffer_half_float"),
    );
    this.floatLinear = Boolean(gl.getExtension("OES_texture_float_linear"));
    gl.getExtension("OES_texture_half_float_linear");
    this.fbo = gl.createFramebuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    for (const [name, body] of Object.entries(SHADERS)) {
      this.programs[name] = this.compileProgram(
        VERT,
        `#version 300 es
${COMMON}
${body}`,
      );
    }
    const probe = this.createTarget(2, 2);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(
        "WebGL2 \u6D6E\u70B9\u5E27\u7F13\u51B2\u4E0D\u53EF\u7528",
      );
    }
    gl.deleteTexture(probe.texture);
    this.textures.delete(probe.texture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  compileProgram(vs, fs) {
    const g = this.gl;
    const compile = (kind, src) => {
      const shader = g.createShader(kind);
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
    const program = g.createProgram();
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
  createTexture(w, h, data = null, array = false, input = false) {
    const g = this.gl;
    const texture = g.createTexture();
    const kind = array ? g.TEXTURE_2D_ARRAY : g.TEXTURE_2D;
    this.textures.add(texture);
    g.bindTexture(kind, texture);
    if (!this.floatColor)
      throw new Error(
        "\u6B64\u8BBE\u5907\u4E0D\u652F\u6301\u6D6E\u70B9 WebGL2 \u9884\u89C8",
      );
    const internal =
      !array &&
      this.floatLinear &&
      (input || (this.config.version !== 2 && !this.fields.geometry))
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
  createTarget(w, h) {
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
  work(w = this.w, h = this.h) {
    const t = this.createTarget(w, h);
    this.targets.push(t);
    return t;
  }
  discard(t) {
    this.gl.deleteTexture(t.texture);
    this.textures.delete(t.texture);
    const idx = this.targets.indexOf(t);
    if (idx >= 0) this.targets.splice(idx, 1);
  }
  releaseTargets() {
    for (const t of this.targets) {
      this.gl.deleteTexture(t.texture);
      this.textures.delete(t.texture);
    }
    this.targets = [];
    this.fields = {};
  }
  getLoc(p, key) {
    let map = this.locations.get(p);
    if (!map) {
      map = /* @__PURE__ */ new Map();
      this.locations.set(p, map);
    }
    if (map.has(key)) return map.get(key);
    const loc = this.gl.getUniformLocation(p, key);
    map.set(key, loc);
    return loc;
  }
  draw(name, target, textures = {}, values = {}) {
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
    const uniforms = {
      ...this.config,
      axialOffsets: model[1],
      magnification: model[2],
      cubic: model[3],
      horizontal: this.config.lens_model === "cine" ? 1 : 0,
      size: [this.w, this.h],
      tint,
      ...values,
    };
    for (const [key, value] of Object.entries(uniforms)) {
      const loc = this.getLoc(p, key);
      if (loc === null) continue;
      if (Array.isArray(value)) {
        if (key === "pins") continue;
        const vec = value;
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
  originals = [];
  load(decoded) {
    for (const t of this.originals) this.gl.deleteTexture(t.texture);
    this.originals = decoded.original
      ? uploadPhoto(this.gl, decoded.original)
      : [];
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
    const map = {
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
  configure(config) {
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
  pass(name, textures, values = {}, w = this.w, h = this.h) {
    const target = this.work(w, h);
    this.draw(name, target, textures, values);
    return target;
  }
  separable(name, source, params = {}) {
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
  stack() {
    const t = this.createTexture(this.w, this.h, null, true);
    this.targets.push(t);
    return t;
  }
  storeLayer(stack, slot, field) {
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
  prepare() {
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
    const endpoint = (side) => {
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
  decoded;
  sceneKey = "";
  lensKey = "";
  extractKey = "";
  blurSigma(source, sigma) {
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
  rebuildScene() {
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
    const values = {};
    for (let i = 0; i < 8; i++)
      values["pins[" + i + "]"] = pins[i] ?? [0, 0, 0];
    const d = this.decoded;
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
      let level;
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
      const blurred = {};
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
  rebuild() {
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
      const blurred = {};
      let scale = 1;
      for (const [i, { sigma: sigma2 }] of plan.entries()) {
        while (sigma2 / scale > 2 && Math.max(level.w, level.h) > 1) {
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
          sigma: sigma2 / scale,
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
        Math.max(1.25, Math.max(this.w, this.h) * 16e-4),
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
  render(view) {
    if (!this.w || !this.h) return;
    if (this.dirty) this.rebuild();
    const photo = this.decoded?.original;
    const width = photo?.naturalWidth ?? this.w,
      height = photo?.naturalHeight ?? this.h;
    const pan = view.pan.map((v, i) => {
      const delta =
        ((i ? this.canvas.height : this.canvas.width) -
          (i ? height : width) * view.zoom) /
        2;
      return pixelOrigin(delta + v, view.zoom) - delta;
    });
    const draw = (tile) =>
      this.draw(
        this.config.version === 2 ? "v2Final" : "final",
        null,
        tile
          ? {
              ...this.fields,
              rgb: {
                texture: tile.texture,
                w: tile.w,
                h: tile.h,
                array: false,
              },
            }
          : this.fields,
        {
          tileOrigin: tile?.origin ?? [0, 0],
          tileExtent: tile?.extent ?? [1, 1],
          size: [width, height],
          mode: VIEW_MODES.indexOf(view.mode),
          original: view.original ? 1 : 0,
          wipe: view.wipe,
          split: view.split ? 1 : 0,
          viewport: [this.canvas.width, this.canvas.height],
          pan,
          zoom: view.zoom,
        },
      );
    if (!photo) return draw();
    const g = this.gl,
      W = this.canvas.width,
      H = this.canvas.height;
    g.bindFramebuffer(g.FRAMEBUFFER, null);
    g.clearColor(0.045, 0.045, 0.045, 1);
    g.clear(g.COLOR_BUFFER_BIT);
    configureTileFilter(g, this.originals, view.zoom);
    g.enable(g.SCISSOR_TEST);
    const x = (v) => Math.round(W / 2 + pan[0] + (v - width / 2) * view.zoom);
    const y = (v) => Math.round(H / 2 + pan[1] + (v - height / 2) * view.zoom);
    for (const tile of this.originals) {
      const left = x(tile.x),
        right = x(tile.x + tile.w),
        top = y(tile.y),
        bottom = y(tile.y + tile.h);
      if (right <= 0 || bottom <= 0 || left >= W || top >= H) continue;
      g.scissor(left, H - bottom, right - left, bottom - top);
      draw(tile);
    }
    g.disable(g.SCISSOR_TEST);
  }
  dispose() {
    this.releaseTargets();
    for (const t of this.originals) this.gl.deleteTexture(t.texture);
    for (const texture of this.textures) this.gl.deleteTexture(texture);
    this.textures.clear();
    for (const program of Object.values(this.programs))
      this.gl.deleteProgram(program);
    this.gl.deleteFramebuffer(this.fbo);
    this.gl.deleteVertexArray(this.vao);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
// END SHARED GLOW
const SCENE_BOUNDS = {
  ...PARAMETERS,
  surface: [0.7, 0, 1],
  volume: [0.58, 0, 1],
  dispersion: [0.48, 0, 1],
};
export const PANEL_FIELDS = [...Object.keys(PARAMETERS), "glow_tint"];
export function mergeConfig(
  json = "",
  source = "interactive_json",
  preset = "cinematic",
  sliders = {},
  clamp = false,
) {
  if (
    !["interactive_json", "panel_sliders"].includes(source) ||
    !Object.hasOwn(PRESETS, preset)
  )
    throw new Error("Unknown config source/preset");
  const values =
    source === "interactive_json"
      ? typeof json === "string"
        ? json.trim()
          ? JSON.parse(json)
          : {}
        : json
      : sliders;
  if (!values || Array.isArray(values) || typeof values !== "object")
    throw new Error("glow_config must be a JSON object");
  const scene = values.version === 2;
  if (
    scene &&
    values.source_mode !== undefined &&
    !["highlights", "lamps"].includes(values.source_mode)
  )
    throw new Error("Invalid glow source");
  if (
    scene &&
    values.lens_model !== undefined &&
    !Object.hasOwn(LENS_MODELS, values.lens_model)
  )
    throw new Error("Invalid lens model");
  const defaults = scene ? SCENE_CONFIG : DEFAULT_CONFIG;
  if (
    scene &&
    (!Array.isArray(values.pins) ||
      values.pins.length > 8 ||
      values.pins.some(
        (p) =>
          !Array.isArray(p) ||
          p.length !== 3 ||
          !p.slice(0, 2).every((x) => Number.isFinite(x) && x >= 0 && x <= 1) ||
          ![1, -1].includes(p[2]),
      ) ||
      !["surface", "volume", "dispersion"].every((k) => k in values))
  )
    throw new Error("Invalid V2 config");
  for (const key of Object.keys(values))
    if (!Object.hasOwn(defaults, key))
      throw new Error(`Unknown glow_config field: ${key}`);
  const c = {
    ...defaults,
    ...(scene ? SCENE_PRESETS : PRESETS)[preset],
    ...values,
  };
  if (scene) c.halation = 0;
  if ((!scene && c.version !== 1) || !/^#[0-9a-fA-F]{6}$/.test(c.glow_tint))
    throw new Error("Invalid version or glow_tint");
  for (const [key, [, lo, hi]] of Object.entries(
    scene ? SCENE_BOUNDS : PARAMETERS,
  )) {
    if (typeof c[key] !== "number" || !Number.isFinite(c[key]))
      throw new Error(`${key} must be finite`);
    if (clamp) c[key] = Math.min(hi, Math.max(lo, c[key]));
    else if (c[key] < lo || c[key] > hi) throw new Error(`${key} out of range`);
  }
  return c;
}
const LABELS = {
  surface: "场景光",
  lens_model: "镜头类型",
  volume: "空气散射",
  dispersion: "色散强度",
  exposure: "辉光强度",
  threshold: "高光阈值",
  radius: "镜头扩散",
  falloff: "衰减柔度",
  spatial_depth: "光路遮挡",
  halation: "胶片红晕",
  glow_tint: "辉光色调",
};
// Reserve half the travel for low-key material. Store the actual linear
// threshold in JSON, independent of slider position.
function controlValue(key, v) {
  if (key !== "threshold") return v;
  return v <= 0.05
    ? Math.sqrt(v / 0.05) * 500
    : 500 + (500 * (v - 0.05)) / 1.95;
}
function thresholdFromSlider(t) {
  const v = t <= 500 ? 0.05 * (t / 500) ** 2 : 0.05 + (1.95 * (t - 500)) / 500;
  return Math.round(v * 1e6) / 1e6;
}
const HELP = {
  lens_model: "现代摄影偏紫绿焦外，现代电影校正更强，复古电影边缘分色更明显。",
  exposure: "整体光效强度。设为 0 可无损返回原图。",
  threshold: "暗调从 0.01 起试，极暗可用 0.001。",
  radius: "仅调整镜头柔光的覆盖范围，单位为长边 2048 像素时的参考值。",
  surface: "联动表面受光与空气散射。0 仅保留镜头光晕。",
  spatial_depth: "阻挡前景和光路上的溢光。最大时仍保留少量镜头柔光。",
  dispersion:
    "仅对光晕分色，保留亮部白芯。摄影镜头径向分色，电影镜头横向分色，复古镜头反向分色。设为 0 关闭。",
};
const TINT_SWATCHES = [
  ["#ffffff", "自然白"],
  ["#fff1dc", "暖白"],
  ["#ffd8a6", "暖金"],
  ["#cde4ff", "冷蓝"],
  ["#ffd4e5", "柔粉"],
];
const LENS_FIELDS = [
  "source_mode",
  "exposure",
  "threshold",
  "radius",
  "surface",
  "spatial_depth",
  "lens_model",
  "dispersion",
  "glow_tint",
];
const HIDDEN_WIDGETS = new Set([
  ...LENS_FIELDS,
  "config_source",
  "preset",
  "glow_config",
  "tile_size",
  ...PANEL_FIELDS,
]);

function element(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function hideNodeWidgets(node) {
  for (const w of node.widgets ?? []) {
    if (!HIDDEN_WIDGETS.has(w.name)) continue;
    w.hidden = true;
    w.computedHeight = 0;
    w.computeSize = () => [0, -4];
    if (w.inputEl) w.inputEl.style.display = "none";
    if (w.labelEl) w.labelEl.style.display = "none";
  }
}
function styles() {
  if (document.getElementById("comfdex-glow-style")) return;
  const s = element("style");
  s.id = "comfdex-glow-style";
  s.textContent = `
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
.cg-status{padding:6px 10px 4px;color:#9fa7b8;font-size:11.5px;white-space:pre-wrap;background:#181920;border-top:1px solid #292b35}
.cg-node-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:4px 10px 8px;background:#181920}
.cg-bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:9px 12px}
.cg-overlay{position:fixed;inset:0;z-index:100000;display:grid;place-items:center;background:rgba(0,0,0,.76);backdrop-filter:blur(8px)}
.cg-modal{width:92vw;height:90vh;display:flex;flex-direction:column;border:1px solid #3c3e49;box-shadow:0 24px 90px rgba(0,0,0,.72)}
.cg-head{background:#181921;border-bottom:1px solid #2b2d37;padding:8px 14px}
.cg-body{display:flex;flex:1;min-height:0}
.cg-viewport{flex:1;display:flex;flex-direction:column;min-width:0;position:relative}
.cg-modal .cg-stage{min-height:0}
.cg-sidebar{width:340px;display:flex;flex-direction:column;border-left:1px solid #2d2f3a;background:#171820}
.cg-scroll{flex:1;overflow:auto;padding:12px 14px}
.cg-presets{display:grid;grid-template-columns:1fr 1fr;gap:7px;margin-bottom:14px}
.cg-pcard{display:flex;flex-direction:column;align-items:center;text-align:center;padding:8px 9px!important;border-radius:8px!important;background:#20222b!important;border:1px solid #343746!important}
.cg-pcard b{font-size:12px;color:#f2f3f7;font-weight:600}
.cg-pcard:before{content:"";height:3px;border-radius:4px;width:34px;margin-bottom:4px;background:linear-gradient(90deg,transparent,#ffe3b4,transparent)}
.cg-pcard:nth-child(2):before{filter:grayscale(1)}
.cg-pcard:nth-child(3):before{background:linear-gradient(90deg,transparent,#ff8260,transparent)}
.cg-pcard:nth-child(4):before{background:linear-gradient(90deg,transparent,#addaff,transparent)}
.cg-pcard.active{background:rgba(229,174,100,.14)!important;border-color:#e5ae64!important}
.cg-pcard.active b{color:#ffe4b8}
.cg-field{display:grid;grid-template-columns:1fr 66px;gap:4px 8px;margin:11px 0}
.cg-field select,.cg-field small{grid-column:1/-1}.cg-field small{color:#acb2c0;font-size:11px}.cg-field select{width:100%}
.cg-field label{grid-column:1;grid-row:1;font-weight:600;color:#e8e9ef;font-size:12px}
.cg-swatches{grid-column:1/-1;display:flex;gap:7px;align-items:center;margin:2px 0 3px}
.cg-swatch{width:22px;height:22px;border-radius:999px!important;padding:0!important;border:2px solid rgba(255,255,255,.22)!important;flex:none}
.cg-swatch.active{border-color:#e5ae64!important;transform:scale(1.12)}
.cg input{min-width:0;accent-color:#e5ae64;color:#e6e7ec;background:#22242d;border:1px solid #3c3f4d;border-radius:5px;padding:3px 5px;width:100%;font-size:11.5px}
.cg input[type=range]{padding:0;border:none;background:transparent}
.cg input[type=color]{height:28px;padding:2px}
.cg-field output{grid-column:2;grid-row:1;justify-self:end;font-variant-numeric:tabular-nums;color:#bec4ce}
.cg-field input[type=range]{grid-column:1/-1}
.cg-swatches input[type=color]{width:34px;margin-left:auto}
.cg-toolbar{gap:4px;flex-wrap:wrap;justify-content:center;padding:7px;background:#171820}
.cg-toolbar button{padding:4px 8px}
.cg-side-foot{padding:10px 14px;border-top:1px solid #2b2d37;background:#14151c;display:flex;flex-direction:column;gap:6px}
.cg-primary{background:linear-gradient(135deg,#8d6133,#684626)!important;border-color:#d8a35c!important;color:#fff0d4!important;font-weight:600;padding:7px 12px!important}
.cg-primary:hover{filter:brightness(1.08)}
.cg-version{color:#8f97a8;font-size:11px}
@media(max-width:780px){.cg-sidebar{width:260px}}`;
  document.head.append(s);
}

export class GlowEditor {
  constructor(node) {
    styles();
    this.node = node;
    this.abort = new AbortController();
    this.bindings = [];
    this.state = {
      mode: "final",
      original: false,
      wipe: 0.5,
      split: false,
      pan: [0, 0],
      zoom: 1,
    };
    this.root = element("div", "cg cg-inline");
    this.stage = element("div", "cg-stage");
    this.canvas = element("canvas");

    this.popBtn = this.button("全屏预览", () => this.open(), "cg-pill-pop");
    this.stage.append(this.canvas, this.popBtn);
    this.status = element(
      "div",
      "cg-status",
      "按原图尺寸无损 16-bit 输出 · 等待首次运行",
    );
    this.foot = element("div", "cg-node-foot");
    this.foot.append(
      this.button("按原图出图", () => this.queue(), "cg-primary"),
    );
    this.root.append(this.stage, this.status, this.foot);
    try {
      this.renderer = new GlowRenderer(this.canvas);
    } catch (e) {
      this.status.textContent = `预览不可用：${e.message}`;
    }
    this.resize = new ResizeObserver(() => this.resizeCanvas());
    this.resize.observe(this.stage);
    this.listen(
      this.stage,
      "wheel",
      (e) => {
        e.preventDefault();
        const r = this.stage.getBoundingClientRect();
        this.zoomAt(
          this.state.zoom * Math.exp(-e.deltaY * 0.001),
          e.clientX - r.left,
          e.clientY - r.top,
        );
      },
      { passive: false },
    );
    this.listen(this.stage, "pointerdown", (e) => {
      if (e.target === this.canvas) this.pointerDown(e);
    });
    this.listen(this.stage, "pointermove", (e) => this.pointerMove(e));
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
      this.listen(this.stage, name, () => {
        this.drag = null;
      });
    this.listen(window, "keydown", (e) => {
      if (!this.overlay) return;
      const input = /INPUT|TEXTAREA|SELECT/.test(e.target.tagName);
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      } else if (!input && (e.key === "\\" || e.code === "Space")) {
        e.preventDefault();
        if (e.code === "Space") this.space = true;
        else {
          this.previousOriginal ??= this.state.original;
          this.state.original = true;
        }
        this.schedule();
      }
    });
    this.listen(window, "keyup", (e) => {
      if (e.code === "Space") this.space = false;
      if (e.key === "\\") {
        this.state.original = this.previousOriginal ?? this.state.original;
        this.previousOriginal = null;
        this.schedule();
      }
    });
    this.listen(window, "blur", () => {
      this.space = false;
      this.state.original = this.previousOriginal ?? this.state.original;
      this.previousOriginal = null;
      this.drag = null;
      this.schedule();
    });
    this.event = (e) => {
      if (String(e.detail.node) === String(node.id))
        this.load(e.detail.cache_key, e.detail.meta);
    };
    api.addEventListener("comfdex-glow-passes", this.event);
    for (const w of node.widgets ?? [])
      if (HIDDEN_WIDGETS.has(w.name)) {
        const desc = Object.getOwnPropertyDescriptor(w, "value");
        if (desc?.configurable === false) continue;
        let value = w.value;
        Object.defineProperty(w, "value", {
          configurable: true,
          enumerable: true,
          get: () => (desc?.get ? desc.get.call(w) : value),
          set: (v) => {
            if (desc?.set) desc.set.call(w, v);
            else value = v;
            if (!this.syncing) this.readWidgets();
          },
        });
        this.bindings.push(() => {
          const v = w.value;
          if (desc) Object.defineProperty(w, "value", desc);
          else {
            delete w.value;
            w.value = v;
          }
        });
      }
    this.readWidgets();
    queueMicrotask(() => {
      if (!this.disposed && node.properties?._comfdexGlowCacheKey)
        this.load(node.properties._comfdexGlowCacheKey);
    });
  }
  listen(target, name, fn, options = {}) {
    target.addEventListener(name, fn, {
      ...options,
      signal:
        this.overlay?.contains(target) || this.buildingOverlay
          ? this.modalAbort.signal
          : this.abort.signal,
    });
  }
  button(text, fn, cls = "") {
    const b = element("button", cls, text);
    b.type = "button";
    this.listen(b, "click", fn);
    return b;
  }
  widget(name) {
    return this.node.widgets?.find((w) => w.name === name);
  }
  readWidgets() {
    try {
      const direct = !!this.widget("lens_model");
      const sliders = Object.fromEntries(
        PANEL_FIELDS.filter((k) => this.widget(k)).map((k) => [
          k,
          this.widget(k).value,
        ]),
      );
      this.activePreset = this.widget("preset")?.value ?? "cinematic";
      if (direct) {
        const fields = Object.fromEntries(
          LENS_FIELDS.map((k) => [k, this.widget(k)?.value]),
        );
        const model = Object.keys(LENS_MODELS).find(
          (k) => LENS_MODELS[k][0] === fields.lens_model,
        );
        this.config = mergeConfig({
          ...SCENE_CONFIG,
          ...fields,
          source_mode:
            fields.source_mode === "识别灯光" ? "lamps" : "highlights",
          lens_model: model ?? "photo",
          volume: fields.surface * (0.58 / 0.7),
        });
      } else
        this.config = mergeConfig(
          this.widget("glow_config")?.value ?? "",
          this.widget("config_source")?.value ?? "interactive_json",
          this.activePreset,
          sliders,
        );
      this.updateControls();
      if (this.renderer) {
        this.renderer.configure(this.config);
        this.schedule();
      }
    } catch (e) {
      this.status.textContent = `参数提示：${e.message}`;
    }
  }
  edit(patch, preset) {
    if (
      this.config.version === 2 &&
      patch.surface !== undefined &&
      patch.volume === undefined
    )
      patch = { ...patch, volume: patch.surface * (0.58 / 0.7) };
    try {
      this.config = mergeConfig(
        { ...this.config, ...patch },
        "interactive_json",
        preset ?? "cinematic",
        {},
        true,
      );
    } catch (e) {
      this.status.textContent = e.message;
      return;
    }
    if (preset) this.activePreset = preset;
    this.syncing = true;
    try {
      if (preset && this.widget("preset")) this.widget("preset").value = preset;
      const direct = !!this.widget("lens_model");
      const changes = direct
        ? {
            ...Object.fromEntries(LENS_FIELDS.map((k) => [k, this.config[k]])),
            source_mode:
              this.config.source_mode === "lamps" ? "识别灯光" : "原图高光",
            lens_model: LENS_MODELS[this.config.lens_model][0],
          }
        : {
            glow_config: JSON.stringify(this.config),
            config_source: "interactive_json",
            ...Object.fromEntries(PANEL_FIELDS.map((k) => [k, this.config[k]])),
          };
      for (const [k, v] of Object.entries(changes)) {
        const w = this.widget(k);
        if (w) {
          w.value = v;
          w.callback?.(v);
        }
      }
    } finally {
      this.syncing = false;
    }
    this.node.graph?.setDirtyCanvas(true, true);
    this.updateControls();
    if (this.renderer) {
      this.renderer.configure(this.config);
      this.schedule();
    }
  }
  updateControls() {
    for (const [key, el] of Object.entries(this.readouts ?? {})) {
      const v = this.config[key];
      el.textContent =
        key === "threshold"
          ? v.toFixed(v < 0.001 ? 6 : v < 0.1 ? 4 : 3)
          : ["spatial_depth", "surface", "dispersion", "halation"].includes(key)
            ? Math.round(v * 100) + "%"
            : key === "radius"
              ? Math.round(v) + " px"
              : v.toFixed(2);
    }
    for (const [key, els] of Object.entries(this.controls ?? {}))
      for (const el of els) el.value = controlValue(key, this.config[key]);
    for (const [key, btn] of Object.entries(this.presetButtons ?? {}))
      btn.classList.toggle(
        "active",
        key ===
          (this.config.version === 2
            ? this.config.source_mode
            : this.activePreset),
      );
    for (const [hex, btn] of Object.entries(this.swatchButtons ?? {}))
      btn.classList.toggle(
        "active",
        hex.toLowerCase() === String(this.config.glow_tint).toLowerCase(),
      );
  }
  async load(key, eventMeta) {
    if (!/^[0-9a-f]{64}$/.test(key) || this.disposed) return;
    this.fetchAbort?.abort();
    const controller = new AbortController();
    this.fetchAbort = controller;
    this.status.textContent = "正在载入 16-bit 预览画布…";
    const get = async (path) => {
      const r = await api.fetchApi(path, { signal: controller.signal });
      if (!r.ok)
        throw new Error(
          r.status === 404
            ? "预览缓存已过期，请点一次运行重新准备"
            : `HTTP ${r.status}`,
        );
      return r;
    };
    try {
      const meta = await (
        await get(`/comfdex/glow/passes/${key}/meta.json`)
      ).json();
      if (
        ![2, 3].includes(meta.cache_version) ||
        meta.radii_units !== "pixels_at_2048_long_edge" ||
        meta.pass_bit_depth !== 16
      )
        throw new Error("预览数据版本不匹配，请重新运行");
      const entries = await Promise.all(
        ["rgb", "depth", "normal"].map(async (name) => [
          name,
          await decodePng16(
            await (
              await get(`/comfdex/glow/passes/${key}/${name}`)
            ).arrayBuffer(),
          ),
        ]),
      );
      if (controller.signal.aborted || this.disposed) return;
      const passes = {
        ...Object.fromEntries(entries),
        lights: meta.lights,
        focal: meta.focal,
      };
      // Direct native-window workflows can reuse the unscaled input PNG.
      // Only accept a file in the server input collection, never a local path.
      const slot =
        this.node.inputs?.findIndex((input) => input.name === "image") ?? -1;
      const loader = slot < 0 ? null : this.node.getInputNode?.(slot);
      const field = (name) =>
        loader?.widgets?.find((w) => w.name === name)?.value;
      const filename = field("image");
      if (
        this.config.version === 2 &&
        ["LoadImage", "ComfdexLoadImage16"].includes(loader?.type) &&
        !field("file_path") &&
        typeof filename === "string" &&
        filename &&
        !/[\\/:]/.test(filename)
      ) {
        try {
          const file = await get(
            "/view?type=input&filename=" + encodeURIComponent(filename),
          );
          const url = URL.createObjectURL(await file.blob());
          try {
            const photo = new Image();
            photo.src = url;
            await photo.decode();
            if (
              photo.naturalWidth === meta.width &&
              photo.naturalHeight === meta.height
            )
              passes.original = photo;
          } finally {
            URL.revokeObjectURL(url);
          }
        } catch (error) {
          if (error.name === "AbortError") return;
        }
      }
      if (controller.signal.aborted || this.disposed) return;
      this.photoWidth = passes.original?.naturalWidth ?? passes.rgb.width;
      this.photoHeight = passes.original?.naturalHeight ?? passes.rgb.height;
      this.node.properties ??= {};
      this.node.properties._comfdexGlowCacheKey = key;
      if (this.renderer) await this.renderer.load(passes);
      this.fit();
      this.status.textContent = `预览 ${this.photoWidth}×${this.photoHeight} · 原图 ${meta.width}×${meta.height} · 16-bit · ${eventMeta?.cache_hit === false ? "分析完成" : "命中缓存"}${meta.warnings.length ? "\n提示：" + meta.warnings.join("；") : ""}`;
    } catch (e) {
      if (e.name !== "AbortError" && !this.disposed)
        this.status.textContent = e.message;
    }
  }
  resizeCanvas() {
    const d = window.devicePixelRatio || 1,
      r = this.stage.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(r.width * d));
    this.canvas.height = Math.max(1, Math.round(r.height * d));
    this.dpr = d;
    if (!this.overlay) this.fit();
    else this.schedule();
  }
  fit() {
    if (!this.renderer?.w) return;
    this.state.zoom = Math.min(
      8,
      this.canvas.width / (this.photoWidth ?? this.renderer.w),
      this.canvas.height / (this.photoHeight ?? this.renderer.h),
    );
    this.state.pan = [0, 0];
    this.schedule();
  }
  zoomAt(
    zoom,
    x = this.stage.clientWidth / 2,
    y = this.stage.clientHeight / 2,
  ) {
    const next = Math.max(0.03, Math.min(8, zoom)),
      old = this.state.zoom,
      d = this.dpr || 1,
      px = x * d - this.canvas.width / 2,
      py = y * d - this.canvas.height / 2;
    this.state.pan = [
      px - ((px - this.state.pan[0]) * next) / old,
      py - ((py - this.state.pan[1]) * next) / old,
    ];
    this.state.zoom = next;
    this.schedule();
  }
  point(e) {
    const r = this.stage.getBoundingClientRect(),
      d = this.dpr || 1;
    return { x: (e.clientX - r.left) * d, y: (e.clientY - r.top) * d };
  }
  pointerDown(e) {
    if (e.button !== 0 && e.button !== 1) return;
    const p = this.point(e);
    this.stage.setPointerCapture(e.pointerId);
    const wipe =
      this.state.split &&
      !this.space &&
      e.button === 0 &&
      (!this.overlay ||
        Math.abs(p.x / this.canvas.width - this.state.wipe) < 0.035);
    this.drag = { ...p, pan: [...this.state.pan], wipe };
    if (wipe) {
      this.state.wipe = p.x / this.canvas.width;
      this.schedule();
    }
  }
  pointerMove(e) {
    const p = this.point(e);
    if (!this.drag) return;
    if (this.drag.wipe)
      this.state.wipe = Math.max(0, Math.min(1, p.x / this.canvas.width));
    else
      this.state.pan = [
        this.drag.pan[0] + p.x - this.drag.x,
        this.drag.pan[1] + p.y - this.drag.y,
      ];
    this.schedule();
  }
  schedule() {
    if (this.raf || this.disposed) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = null;
      try {
        this.renderer?.render(this.state);
      } catch (e) {
        this.status.textContent = `预览提示：${e.message}`;
      }
    });
  }
  async queue() {
    try {
      await app.queuePrompt(0, 1);
    } catch (e) {
      this.status.textContent = `出图失败：${e.message}`;
    }
  }
  makeField(key) {
    const row = element("div", "cg-field"),
      id = `cg-${this.node.id}-${key}`,
      label = element("label", "", LABELS[key]);
    label.htmlFor = id;
    if (HELP[key]) row.title = HELP[key];
    row.append(label);
    if (key === "lens_model") {
      const select = element("select");
      select.id = id;
      select.setAttribute("aria-label", LABELS[key]);
      for (const [value, [name]] of Object.entries(LENS_MODELS)) {
        const option = element("option", "", name);
        option.value = value;
        select.append(option);
      }
      this.controls[key] = [select];
      select.value = this.config[key];
      this.listen(select, "change", () =>
        this.edit({ lens_model: select.value }),
      );
      row.append(select);
      return row;
    }

    if (key === "glow_tint") {
      const bar = element("div", "cg-swatches");
      for (const [hex, name] of TINT_SWATCHES) {
        const sw = this.button(
          "",
          () => this.edit({ glow_tint: hex }),
          "cg-swatch",
        );
        sw.style.background = hex;
        sw.setAttribute("title", name);
        sw.setAttribute("aria-label", name);
        this.swatchButtons[hex] = sw;
        bar.append(sw);
      }
      row.append(bar);
    }
    this.controls[key] = [];
    const types = key === "glow_tint" ? ["color"] : ["range"];
    for (const type of types) {
      const input = element("input");
      input.type = type;
      input.setAttribute("aria-label", LABELS[key]);
      if (type === types[0]) input.id = id;
      if (key !== "glow_tint") {
        input.min = SCENE_BOUNDS[key][1];
        input.max = SCENE_BOUNDS[key][2];
        input.step = key === "radius" ? 1 : 0.01;
      }
      if (key === "threshold") {
        input.min = 0;
        input.max = 1000;
        input.step = 1;
      }
      input.value = controlValue(key, this.config[key]);
      this.listen(input, "input", () => {
        const value = key === "glow_tint" ? input.value : Number(input.value);
        if (key === "glow_tint" && !/^#[0-9a-fA-F]{6}$/.test(value)) return;
        if (
          key !== "glow_tint" &&
          (input.value === "" || !Number.isFinite(value))
        )
          return;
        this.edit({
          [key]: key === "threshold" ? thresholdFromSlider(value) : value,
        });
      });
      if (type === "color") row.querySelector(".cg-swatches").append(input);
      else {
        row.append(input);
        this.readouts[key] = element("output");
        row.append(this.readouts[key]);
      }
      this.controls[key].push(input);
    }
    if (key === "surface" || key === "threshold")
      row.append(element("small", "", HELP[key]));
    return row;
  }
  open() {
    if (this.overlay) return;
    this.modalAbort = new AbortController();
    this.buildingOverlay = true;
    this.savedFocus = document.activeElement;
    this.overlay = element("div", "cg-overlay");
    const modal = element("div", "cg cg-modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "影视辉光全屏调光");
    modal.tabIndex = -1;
    this.popBtn.style.display = "none";
    const head = element("div", "cg-bar cg-head");
    head.append(
      element("strong", "", "影视辉光"),
      element("span", "cg-version", "16-bit"),
    );
    const close = this.button("完成", () => this.close());
    close.style.marginLeft = "auto";
    head.append(close);
    const body = element("div", "cg-body"),
      viewport = element("div", "cg-viewport");
    const bar = element("div", "cg-bar cg-toolbar");
    const buttons = ["原图", "对比", "效果"].map((name, i) =>
      this.button(name, () => setView(i)),
    );
    const setView = (i) => {
      this.state.original = i === 0;
      this.state.split = i === 1;
      buttons.forEach((b, j) => b.classList.toggle("active", i === j));
      this.schedule();
    };
    const modes = element("select");
    modes.setAttribute("aria-label", "检查视图");
    for (const m of this.config.version === 2
      ? VIEW_MODES
      : VIEW_MODES.slice(0, 3)) {
      const opt = element("option", "", VIEW_LABELS[m]);
      opt.value = m;
      modes.append(opt);
    }
    modes.value = this.state.mode;
    this.listen(modes, "change", () => {
      this.state.mode = modes.value;
      setView(2);
    });
    bar.append(
      ...buttons,
      this.button("适应", () => this.fit()),
      this.button("100%", () => this.zoomAt(1)),
      modes,
      this.button("重置", () => {
        this.edit(
          { ...(this.config.version === 2 ? SCENE_CONFIG : DEFAULT_CONFIG) },
          "cinematic",
        );
        this.state.mode = modes.value = "final";
        this.state.wipe = 0.5;
        setView(2);
        this.fit();
      }),
    );
    setView(this.state.split ? 1 : 2);
    viewport.append(bar, this.stage, this.status);
    this.readouts = {};
    const sidebar = element("aside", "cg-sidebar"),
      scroll = element("div", "cg-scroll");
    this.controls = {};
    this.presetButtons = {};
    this.swatchButtons = {};

    if (this.config.version === 2) {
      const modes = element("div", "cg-presets");
      for (const [key, label] of [
        ["highlights", "原图高光"],
        ["lamps", "识别灯光"],
      ]) {
        const button = this.button(
          label,
          () => this.edit({ source_mode: key }),
          "cg-pcard",
        );
        this.presetButtons[key] = button;
        modes.append(button);
      }
      scroll.append(modes);
    }
    for (const key of this.config.version === 2
      ? [
          "exposure",
          "threshold",
          "radius",
          "surface",
          "spatial_depth",
          "lens_model",
          "dispersion",
          "glow_tint",
        ]
      : PANEL_FIELDS)
      scroll.append(this.makeField(key));
    const sfoot = element("div", "cg-side-foot");
    sfoot.append(
      this.button("按原图输出 16-bit", () => this.queue(), "cg-primary"),
    );
    sidebar.append(scroll, sfoot);
    body.append(viewport, sidebar);
    modal.append(head, body);
    this.overlay.append(modal);
    document.body.append(this.overlay);
    this.updateControls();
    this.listen(this.overlay, "pointerdown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.listen(modal, "keydown", (e) => {
      if (e.key !== "Tab") return;
      const all = [
        ...modal.querySelectorAll("button,input,select,summary"),
      ].filter((x) => x.getClientRects().length);
      const first = all[0],
        last = all.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
    this.buildingOverlay = false;
    close.focus();
    requestAnimationFrame(() => {
      if (this.overlay) {
        this.resizeCanvas();
        this.fit();
      }
    });
  }
  close() {
    if (!this.overlay) return;
    this.popBtn.style.display = "";
    this.root.insertBefore(this.stage, this.foot);
    this.root.insertBefore(this.status, this.foot);
    this.modalAbort.abort();
    this.overlay.remove();
    this.overlay = null;
    this.readouts = {};
    this.controls = {};
    this.presetButtons = {};
    this.swatchButtons = {};
    this.space = false;
    this.previousOriginal = null;
    this.state.original = false;
    this.state.mode = "final";
    this.savedFocus?.focus?.();
    this.resizeCanvas();
  }
  dispose() {
    this.disposed = true;
    this.fetchAbort?.abort();
    if (this.raf) cancelAnimationFrame(this.raf);
    this.close();
    this.abort.abort();
    this.resize.disconnect();
    api.removeEventListener("comfdex-glow-passes", this.event);
    for (const restore of this.bindings) restore();
    this.renderer?.dispose();
    this.root.remove();
  }
}

app.registerExtension({
  name: "Comfdex.CinematicGlowEditor",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (!["ComfdexCinematicGlow", "CinematicLensGlow"].includes(nodeData.name))
      return;
    if (nodeType.prototype.__comfdexGlowWrapped) return;
    nodeType.prototype.__comfdexGlowWrapped = true;
    const created = nodeType.prototype.onNodeCreated,
      removed = nodeType.prototype.onRemoved,
      configured = nodeType.prototype.onConfigure;
    nodeType.prototype.onNodeCreated = function () {
      const result = created?.apply(this, arguments);
      hideNodeWidgets(this);
      this._comfdexGlowEditor?.dispose();
      const editor = (this._comfdexGlowEditor = new GlowEditor(this));
      const widget = this.addDOMWidget(
        "cinematic_glow_preview",
        "custom",
        editor.root,
        { serialize: false, hideOnZoom: false },
      );
      widget.computeSize = () => [390, 350];
      this.setSize([Math.max(this.size[0], 420), 430]);
      return result;
    };
    nodeType.prototype.onConfigure = function () {
      const result = configured?.apply(this, arguments),
        editor = this._comfdexGlowEditor;
      hideNodeWidgets(this);
      editor?.readWidgets();
      if (this.properties?._comfdexGlowCacheKey)
        editor?.load(this.properties._comfdexGlowCacheKey);
      return result;
    };
    nodeType.prototype.onRemoved = function () {
      this._comfdexGlowEditor?.dispose();
      delete this._comfdexGlowEditor;
      return removed?.apply(this, arguments);
    };
  },
});

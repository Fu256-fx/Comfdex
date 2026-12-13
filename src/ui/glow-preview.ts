import { unzlibSync } from "fflate";
import { decodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import {
  bindCapturedInput,
  selectWorkflowProfile,
} from "../core/workflow-document";
import type { ApiWorkflow, CapturedInput, WorkflowDocument } from "../types";
import type { GlowPreviewPasses } from "../host/glow-preview";

export type GlowPresetId =
  | "cinematic"
  | "subtle_pro_mist"
  | "optical_bloom"
  | "film_halation";

export type GlowViewMode =
  | "final"
  | "glow_only"
  | "occlusion"
  | "normal_response"
  | "depth"
  | "matte";

export type GlowNumericKey =
  | "threshold"
  | "knee"
  | "highlight_gain"
  | "chroma_preserve"
  | "temperature_shift"
  | "radius"
  | "falloff_exponent"
  | "strength"
  | "occlusion_strength"
  | "occlusion_feather"
  | "depth_focus"
  | "depth_range"
  | "halation_strength"
  | "halation_radius"
  | "halation_warmth"
  | "normal_influence"
  | "micro_normal_strength"
  | "rim_strength"
  | "rim_power"
  | "light_wrap_strength"
  | "light_wrap_radius"
  | "pro_mist_strength"
  | "highlight_rolloff";

export interface GlowConfig {
  version: 1;
  threshold: number;
  knee: number;
  highlight_gain: number;
  chroma_preserve: number;
  temperature_shift: number;
  radius: number;
  falloff_exponent: number;
  strength: number;
  occlusion_strength: number;
  occlusion_feather: number;
  depth_focus: number;
  depth_range: number;
  halation_strength: number;
  halation_radius: number;
  halation_warmth: number;
  normal_influence: number;
  micro_normal_strength: number;
  rim_strength: number;
  rim_power: number;
  light_wrap_strength: number;
  light_wrap_radius: number;
  pro_mist_strength: number;
  highlight_rolloff: number;
  glow_tint: string;
}

export interface GlowStudioState {
  preset: GlowPresetId;
  config: GlowConfig;
  sam3Matte: boolean;
}

export interface GlowGraphInfo {
  graph: ApiWorkflow;
  input: string;
  prepare: string;
  glow: string;
  output: string;
  aiSwitch?: string;
  panelSwitch?: string;
  sam3Switch?: string;
}

export interface DecodedPass {
  width: number;
  height: number;
  channels: number;
  bitDepth: number;
  data: Float32Array;
}

export interface DecodedGlowPasses {
  rgb: DecodedPass;
  depth: DecodedPass;
  normal: DecodedPass;
  matte: DecodedPass;
  matteActive: boolean;
  sourceWidth: number;
  sourceHeight: number;
  warnings: string[];
}

export const GLOW_PARAMETERS: Record<
  GlowNumericKey,
  readonly [number, number, number]
> = {
  threshold: [0.52, 0.0, 8.0],
  knee: [0.3, 0.001, 2.0],
  highlight_gain: [1.35, 0.0, 8.0],
  chroma_preserve: [0.85, 0.0, 1.0],
  temperature_shift: [0.12, -1.0, 1.0],
  radius: [180.0, 1.0, 4096.0],
  falloff_exponent: [2.0, 1.0, 3.5],
  strength: [0.85, 0.0, 4.0],
  occlusion_strength: [1.0, 0.0, 1.0],
  occlusion_feather: [0.06, 0.001, 0.5],
  depth_focus: [0.35, 0.0, 1.0],
  depth_range: [1.0, 0.01, 2.0],
  halation_strength: [0.12, 0.0, 2.0],
  halation_radius: [35.0, 1.0, 1024.0],
  halation_warmth: [0.8, 0.0, 1.0],
  normal_influence: [0.45, 0.0, 1.0],
  micro_normal_strength: [0.3, 0.0, 2.0],
  rim_strength: [0.32, 0.0, 2.0],
  rim_power: [3.0, 1.0, 12.0],
  light_wrap_strength: [0.28, 0.0, 2.0],
  light_wrap_radius: [12.0, 1.0, 128.0],
  pro_mist_strength: [0.055, 0.0, 0.5],
  highlight_rolloff: [0.8, 0.0, 1.0],
};

export const DEFAULT_GLOW_CONFIG: Readonly<GlowConfig> = Object.freeze({
  version: 1,
  threshold: 0.52,
  knee: 0.3,
  highlight_gain: 1.35,
  chroma_preserve: 0.85,
  temperature_shift: 0.12,
  radius: 180.0,
  falloff_exponent: 2.0,
  strength: 0.85,
  occlusion_strength: 1.0,
  occlusion_feather: 0.06,
  depth_focus: 0.35,
  depth_range: 1.0,
  halation_strength: 0.12,
  halation_radius: 35.0,
  halation_warmth: 0.8,
  normal_influence: 0.45,
  micro_normal_strength: 0.3,
  rim_strength: 0.32,
  rim_power: 3.0,
  light_wrap_strength: 0.28,
  light_wrap_radius: 12.0,
  pro_mist_strength: 0.055,
  highlight_rolloff: 0.8,
  glow_tint: "#fff2de",
});

export const GLOW_PRESETS: Record<GlowPresetId, Partial<GlowConfig>> = {
  cinematic: {},
  subtle_pro_mist: {
    strength: 0.3,
    halation_strength: 0.04,
    pro_mist_strength: 0.025,
  },
  optical_bloom: {
    radius: 260.0,
    strength: 0.9,
    halation_strength: 0.0,
  },
  film_halation: {
    strength: 0.3,
    halation_strength: 0.45,
    halation_warmth: 1.0,
  },
};

export const GLOW_VIEW_MODES: readonly GlowViewMode[] = [
  "final",
  "glow_only",
  "occlusion",
  "normal_response",
  "depth",
  "matte",
];

export const GLOW_VIEW_LABELS: Record<GlowViewMode, string> = {
  final: "最终成片",
  glow_only: "只看光晕层",
  occlusion: "检查前景遮挡",
  normal_response: "检查立体受光",
  depth: "查看景深层次",
  matte: "查看发丝遮罩",
};

export function clampGlowConfig(
  input: Partial<GlowConfig>,
  preset: GlowPresetId = "cinematic",
): GlowConfig {
  const merged: GlowConfig = {
    ...DEFAULT_GLOW_CONFIG,
    ...GLOW_PRESETS[preset],
    ...input,
    version: 1,
  };
  if (!/^#[0-9a-fA-F]{6}$/.test(merged.glow_tint)) {
    merged.glow_tint = DEFAULT_GLOW_CONFIG.glow_tint;
  }
  for (const key of Object.keys(GLOW_PARAMETERS) as GlowNumericKey[]) {
    const [def, lo, hi] = GLOW_PARAMETERS[key];
    const value = Number(merged[key]);
    merged[key] = Number.isFinite(value)
      ? Math.max(lo, Math.min(hi, value))
      : def;
  }
  return merged;
}

export function initialGlowState(): GlowStudioState {
  return {
    preset: "cinematic",
    config: { ...DEFAULT_GLOW_CONFIG },
    sam3Matte: false,
  };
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
    matte: decodePng16DataUrl(passes.matte),
    matteActive: Boolean(passes.matteActive),
    sourceWidth: passes.width || 0,
    sourceHeight: passes.height || 0,
    warnings: passes.warnings ?? [],
  };
}

export function readGlowGraph(document: WorkflowDocument): GlowGraphInfo {
  const profile = document.descriptor.profiles?.[0];
  const graph = selectWorkflowProfile(document.workflow, profile);
  const entries = Object.entries(graph);
  const input = entries.find(([, node]) =>
    ["ComfdexLoadImage16", "LoadImage"].includes(node.class_type),
  )?.[0];
  const prepare = entries.find(
    ([, node]) => node.class_type === "ComfdexGlowPrepare",
  )?.[0];
  const glow = entries.find(
    ([, node]) => node.class_type === "ComfdexCinematicGlow",
  )?.[0];
  const output = entries.find(([, node]) =>
    ["ComfdexSaveImage16", "SaveImage"].includes(node.class_type),
  )?.[0];
  if (!input || !prepare || !glow || !output)
    throw new AppError(
      "GLOW_WORKFLOW",
      "当前工作流缺少影视辉光节点（ComfdexGlowPrepare / ComfdexCinematicGlow），请重新选择 Comfdex_影视辉光。",
    );
  const glowInputs = graph[glow].inputs;
  const prepInputs = graph[prepare].inputs;
  const panelSwitch = Array.isArray(glowInputs.use_panel_sliders)
    ? String(glowInputs.use_panel_sliders[0])
    : undefined;
  const sam3Switch = Array.isArray(prepInputs.enable_sam3_matte)
    ? String(prepInputs.enable_sam3_matte[0])
    : undefined;
  return {
    graph,
    input,
    prepare,
    glow,
    output,
    panelSwitch,
    sam3Switch,
  };
}

export function buildGlowSubmitGraph(
  info: GlowGraphInfo,
  capture: CapturedInput,
  state: GlowStudioState,
): ApiWorkflow {
  const bound = bindCapturedInput(info.graph, info.input, "image", capture);
  if (info.panelSwitch && bound[info.panelSwitch]?.class_type === "PrimitiveBoolean") {
    bound[info.panelSwitch] = {
      ...bound[info.panelSwitch],
      inputs: { ...bound[info.panelSwitch].inputs, value: false },
    };
  }
  if (info.sam3Switch && bound[info.sam3Switch]?.class_type === "PrimitiveBoolean") {
    bound[info.sam3Switch] = {
      ...bound[info.sam3Switch],
      inputs: { ...bound[info.sam3Switch].inputs, value: state.sam3Matte },
    };
  }
  const prep = bound[info.prepare];
  bound[info.prepare] = {
    ...prep,
    inputs: {
      ...prep.inputs,
      matte_mode: state.sam3Matte ? "sam3_foreground" : "auto_none",
      pymatting_refine: true,
    },
  };
  const cfg = clampGlowConfig(state.config, state.preset);
  const glowNode = bound[info.glow];
  bound[info.glow] = {
    ...glowNode,
    inputs: {
      ...glowNode.inputs,
      config_source: "interactive_json",
      preset: state.preset,
      glow_config: JSON.stringify(cfg),
      threshold: cfg.threshold,
      radius: cfg.radius,
      strength: cfg.strength,
      occlusion_strength: cfg.occlusion_strength,
      normal_influence: cfg.normal_influence,
      rim_strength: cfg.rim_strength,
      light_wrap_strength: cfg.light_wrap_strength,
      pro_mist_strength: cfg.pro_mist_strength,
      highlight_rolloff: cfg.highlight_rolloff,
      glow_tint: cfg.glow_tint,
    },
  };
  const outNode = bound[info.output];
  if (outNode.class_type === "ComfdexSaveImage16") {
    bound[info.output] = {
      ...outNode,
      inputs: {
        ...outNode.inputs,
        output_format: "png16",
        direct_output_path: "",
      },
    };
  }
  return bound;
}

const VERT = `#version 300 es
out vec2 uv;
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);uv=p;gl_Position=vec4(p*2.-1.,0,1);}`;

const COMMON = `precision highp float;
precision highp sampler2DArray;
in vec2 uv;out vec4 outColor;
uniform sampler2D rgb,depth,normal,matte;
${Object.keys(GLOW_PARAMETERS)
  .map((k) => `uniform float ${k};`)
  .join("\n")}
uniform vec3 tint;uniform vec2 size;uniform float matteActive;
const vec3 LUMA=vec3(.2126,.7152,.0722);
float ss(float x){x=clamp(x,0.,1.);return x*x*(3.-2.*x);}
vec3 linearize(vec3 x){return mix(pow(max((x+.055)/1.055,vec3(0)),vec3(2.4)),x/12.92,lessThanEqual(x,vec3(.04045)));}
vec3 encode(vec3 x){return mix(1.055*pow(max(x,vec3(0)),vec3(1./2.4))-.055,x*12.92,lessThanEqual(x,vec3(.0031308)));}
vec3 emission(vec2 p){vec3 c=linearize(texture(rgb,p).rgb);float l=dot(c,LUMA),e=l-threshold;float s=pow(clamp(e+knee,0.,2.*knee),2.)/(4.*knee);return max(max(e,s),0.)*highlight_gain*mix(vec3(1),c/max(l,1e-6),chroma_preserve)*linearize(tint);}
float basis(float d,float center){float sum=0.;for(int i=0;i<5;i++)sum+=.5+.5*cos(3.141592653589793*min(1.,abs(d-float(i)*.25)*4.));return (.5+.5*cos(3.141592653589793*min(1.,abs(d-center)*4.)))/max(sum,1e-8);}
vec2 scharr(sampler2D t,vec2 p,int kind){vec2 g=vec2(0);for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec4 v=texture(t,p+vec2(x,y)/size);float a=kind==1?dot(v.rgb,LUMA):v.r;g.x+=a*float(x)*(y==0?10.:3.);g.y+=a*float(y)*(x==0?10.:3.);}return g/32.;}
`;

const SHADERS: Record<string, string> = {
  extract: `uniform float center,hot;
void main(){float d=texture(depth,uv).r,w=basis(d,center),support=1.-ss((d-center-occlusion_feather)/occlusion_feather);vec3 e=emission(uv)*w;if(hot>.5)e*=ss((dot(linearize(texture(rgb,uv).rgb),LUMA)-threshold*1.15)/max(.1,knee));else e*=support;outColor=vec4(e,hot>.5?1.:support);}`,
  copy: `uniform sampler2D source;void main(){outColor=texture(source,uv);}`,
  downsample: `uniform sampler2D source;uniform vec2 targetSize;
void main(){vec2 d=.25/targetSize;outColor=(texture(source,uv+vec2(-d.x,-d.y))+texture(source,uv+vec2(d.x,-d.y))+texture(source,uv+vec2(-d.x,d.y))+texture(source,uv+d))*.25;}`,
  blur: `uniform sampler2D source;uniform vec2 axis;uniform float sigma;
void main(){vec4 s=vec4(0);float w=0.;for(int i=-10;i<=10;i++){float k=exp(-float(i*i)/(2.*sigma*sigma));s+=texture(source,uv+axis*float(i))*k;w+=k;}outColor=s/w;}`,
  accumulate: `uniform sampler2D source,previous;uniform float weight,focus,hot;
void main(){vec4 b=texture(source,uv);vec3 v=hot>.5?b.rgb*vec3(1,1.-.65*halation_warmth,1.-.9*halation_warmth):b.rgb/max(b.a,.08)*ss(b.a/.08)*focus;outColor=vec4(texture(previous,uv).rgb+v*weight,1);}`,
  sum: `uniform sampler2DArray layers;void main(){vec3 s=vec3(0);for(int i=0;i<5;i++)s+=texture(layers,vec3(uv,i)).rgb;outColor=vec4(s,1);}`,
  direction: `uniform sampler2D source;void main(){vec2 g=scharr(source,uv,1),d=scharr(depth,uv,0);outColor=vec4(normalize(vec3(g.x+.05*d.x,-g.y-.05*d.y,max(length(g)*.35,.001)))*.5+.5,1);}`,
  edge: `void main(){float d=texture(depth,uv).r,a=texture(matte,uv).r;vec2 g=matteActive>.5?scharr(matte,uv,0):scharr(depth,uv,0);outColor=vec4(min(1.,length(g)*4.),d,a,1);}`,
  final: `uniform sampler2DArray layers,halos;uniform sampler2D direction,edges,wrapped,veil,micro;
uniform int mode;uniform float original,wipe,split;uniform vec2 viewport,pan;uniform float zoom;
void main(){vec2 screen=vec2(uv.x,1.-uv.y);vec2 p=(screen*viewport-viewport*.5-pan)/(size*zoom)+.5;
if(any(lessThan(p,vec2(0)))||any(greaterThan(p,vec2(1)))){outColor=vec4(vec3(.045),1);return;}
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
if(split>.5&&abs(uv.x-wipe)<1.2/viewport.x)c=vec3(.95,.72,.35);
outColor=vec4(c,1);}`,
};

function octavePlan(radius: number, exponent: number, longEdge: number) {
  const entries = Array.from({ length: 7 }, (_, i) => ({
    sigma: Math.max(0.45, ((radius * longEdge) / 2048) * 2 ** (i - 6)),
    weight: 2 ** (-(exponent - 1.15) * i * 0.18),
  }));
  const sum = entries.reduce((acc, item) => acc + item.weight, 0);
  return entries.map((item) => ({ ...item, weight: item.weight / sum }));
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
  "knee",
  "highlight_gain",
  "chroma_preserve",
  "glow_tint",
  "radius",
  "falloff_exponent",
  "occlusion_feather",
  "depth_focus",
  "depth_range",
  "halation_radius",
  "halation_warmth",
  "light_wrap_radius",
];

export class GlowWebGLRenderer {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  floatColor: boolean;
  readonly floatLinear: boolean;
  private programs: Record<string, WebGLProgram> = {};
  private textures = new Set<WebGLTexture>();
  private targets: TextureHandle[] = [];
  private inputs: Record<string, TextureHandle> = {};
  private fields: Record<string, TextureHandle> = {};
  private fbo: WebGLFramebuffer;
  private vao: WebGLVertexArrayObject;
  private config: GlowConfig = { ...DEFAULT_GLOW_CONFIG };
  private matteActive = false;
  private dirty = true;
  w = 0;
  h = 0;
  private depthData: Float32Array | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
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
      this.floatColor = false;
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
    const internal = this.floatColor
      ? input && this.floatLinear
        ? g.RGBA32F
        : g.RGBA16F
      : g.RGBA8;
    const format = this.floatColor ? g.FLOAT : g.UNSIGNED_BYTE;
    const upload =
      data && !this.floatColor
        ? Uint8Array.from(data, (x) =>
            Math.round(Math.min(1, Math.max(0, x)) * 255),
          )
        : data;
    if (array) {
      g.texImage3D(kind, 0, internal, w, h, 5, 0, g.RGBA, format, null);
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

  private clear(target: TextureHandle) {
    const g = this.gl;
    g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
    g.framebufferTexture2D(
      g.FRAMEBUFFER,
      g.COLOR_ATTACHMENT0,
      g.TEXTURE_2D,
      target.texture,
      0,
    );
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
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
    g.viewport(0, 0, target?.w ?? this.canvas.width, target?.h ?? this.canvas.height);
    const tint = [1, 3, 5].map(
      (i) => parseInt(this.config.glow_tint.slice(i, i + 2), 16) / 255,
    );
    const uniforms: Record<string, number | number[] | string> = {
      ...this.config,
      size: [this.w, this.h],
      tint,
      matteActive: this.matteActive ? 1 : 0,
      ...values,
    };
    for (const [key, value] of Object.entries(uniforms)) {
      const loc = g.getUniformLocation(p, key);
      if (loc === null) continue;
      if (Array.isArray(value)) {
        if (value.length === 2) g.uniform2fv(loc, value);
        else if (value.length === 3) g.uniform3fv(loc, value);
        else if (value.length === 4) g.uniform4fv(loc, value);
      } else if (key === "mode" && typeof value === "number") {
        g.uniform1i(loc, value);
      } else if (typeof value === "number") {
        g.uniform1f(loc, value);
      }
    }
    let unit = 0;
    for (const [key, handle] of Object.entries({ ...this.inputs, ...textures })) {
      const loc = g.getUniformLocation(p, key);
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

  private blur(source: TextureHandle, sigma: number): TextureHandle {
    const factor = Math.max(1, sigma / 2);
    const w = Math.max(1, Math.round(source.w / factor));
    const h = Math.max(1, Math.round(source.h / factor));
    const a = this.work(w, h);
    const b = this.work(w, h);
    const s = Math.max(
      0.3,
      (sigma * Math.max(w, h)) / Math.max(source.w, source.h),
    );
    let reduced = source;
    while (reduced.w > w * 2 || reduced.h > h * 2) {
      const next = this.work(
        Math.max(w, Math.ceil(reduced.w / 2)),
        Math.max(h, Math.ceil(reduced.h / 2)),
      );
      this.draw("downsample", next, { source: reduced }, { targetSize: [next.w, next.h] });
      if (reduced !== source) this.discard(reduced);
      reduced = next;
    }
    this.draw(
      reduced.w === w && reduced.h === h ? "copy" : "downsample",
      a,
      { source: reduced },
      { targetSize: [w, h] },
    );
    if (reduced !== source) this.discard(reduced);
    this.draw("blur", b, { source: a }, { axis: [1 / w, 0], sigma: s });
    this.draw("blur", a, { source: b }, { axis: [0, 1 / h], sigma: s });
    this.discard(b);
    return a;
  }

  load(decoded: DecodedGlowPasses) {
    this.releaseTargets();
    for (const handle of Object.values(this.inputs)) {
      this.gl.deleteTexture(handle.texture);
      this.textures.delete(handle.texture);
    }
    this.inputs = {};
    this.w = decoded.rgb.width;
    this.h = decoded.rgb.height;
    this.matteActive = decoded.matteActive;
    this.depthData = decoded.depth.data;
    const map: Record<string, DecodedPass> = {
      rgb: decoded.rgb,
      depth: decoded.depth,
      normal: decoded.normal,
      matte: decoded.matte,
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
    if (
      GLOBAL_REBUILD_FIELDS.some((key) => this.config[key] !== config[key])
    ) {
      this.dirty = true;
    }
    this.config = { ...config };
  }

  sampleDepth(
    canvasX: number,
    canvasY: number,
    zoom: number,
    pan: [number, number],
  ): number | null {
    if (!this.depthData || !this.w || !this.h) return null;
    const x = (canvasX - this.canvas.width / 2 - pan[0]) / zoom + this.w / 2;
    const y = (canvasY - this.canvas.height / 2 - pan[1]) / zoom + this.h / 2;
    if (x < 0 || x >= this.w || y < 0 || y >= this.h) return null;
    return this.depthData[Math.floor(y) * this.w + Math.floor(x)];
  }

  private rebuild() {
    this.releaseTargets();
    const g = this.gl;
    const c = this.config;
    const layers = this.createTexture(this.w, this.h, null, true);
    const halos = this.createTexture(this.w, this.h, null, true);
    this.targets.push(layers, halos);
    this.fields = { layers, halos };
    const longEdge = Math.max(this.w, this.h);
    for (let k = 0; k < 5; k++) {
      for (let hot = 0; hot < 2; hot++) {
        const src = this.work();
        this.draw("extract", src, {}, { center: k * 0.25, hot });
        let a = this.work();
        let b = this.work();
        this.clear(a);
        const plan = hot
          ? [{ sigma: (c.halation_radius * longEdge) / 2048, weight: 1 }]
          : octavePlan(c.radius, c.falloff_exponent, longEdge);
        const focus = Math.exp(-0.5 * ((k * 0.25 - c.depth_focus) / c.depth_range) ** 2);
        for (const { sigma, weight } of plan) {
          const blurred = this.blur(src, sigma);
          this.draw(
            "accumulate",
            b,
            { source: blurred, previous: a },
            { weight, focus, hot },
          );
          [a, b] = [b, a];
          this.discard(blurred);
        }
        g.bindFramebuffer(g.FRAMEBUFFER, this.fbo);
        g.framebufferTexture2D(
          g.FRAMEBUFFER,
          g.COLOR_ATTACHMENT0,
          g.TEXTURE_2D,
          a.texture,
          0,
        );
        g.bindTexture(g.TEXTURE_2D_ARRAY, (hot ? halos : layers).texture);
        g.copyTexSubImage3D(g.TEXTURE_2D_ARRAY, 0, 0, 0, k, 0, 0, this.w, this.h);
        this.discard(src);
        this.discard(a);
        this.discard(b);
      }
    }
    const sum = this.work();
    this.draw("sum", sum, { layers });
    let avg = sum;
    while (avg.w > 1 || avg.h > 1) {
      const next = this.work(
        Math.max(1, Math.floor(avg.w / 2)),
        Math.max(1, Math.floor(avg.h / 2)),
      );
      this.draw("downsample", next, { source: avg }, { targetSize: [next.w, next.h] });
      if (avg !== sum) this.discard(avg);
      avg = next;
    }
    this.fields.veil = avg;
    const mid = this.blur(sum, Math.max(0.5, (c.radius * longEdge) / 2048 / 8));
    this.fields.direction = this.work();
    this.draw("direction", this.fields.direction, { source: mid });
    this.discard(mid);
    if (sum !== avg) this.discard(sum);
    this.fields.edges = this.work();
    this.draw("edge", this.fields.edges);
    this.fields.wrapped = this.blur(
      this.fields.edges,
      Math.min(30, Math.max(0.5, (c.light_wrap_radius * longEdge) / 2048)),
    );
    this.fields.micro = this.blur(this.inputs.rgb, 2);
    this.dirty = false;
  }

  render(view: ViewportRenderState) {
    if (!this.w || !this.h) return;
    if (this.dirty) this.rebuild();
    this.draw("final", null, this.fields, {
      mode: GLOW_VIEW_MODES.indexOf(view.mode),
      original: view.original ? 1 : 0,
      wipe: view.wipe,
      split: view.split ? 1 : 0,
      viewport: [this.canvas.width, this.canvas.height],
      pan: view.pan,
      zoom: view.zoom,
    });
  }

  dispose() {
    this.releaseTargets();
    for (const texture of this.textures) this.gl.deleteTexture(texture);
    this.textures.clear();
    for (const program of Object.values(this.programs))
      this.gl.deleteProgram(program);
    this.gl.deleteFramebuffer(this.fbo);
    this.gl.deleteVertexArray(this.vao);
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

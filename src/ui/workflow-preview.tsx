import { useEffect, useMemo, useRef, useState } from "react";
import {StudioShell} from "./studio-shell";
import {defaults,autoDepth,noMask,autoLight,noLight,type Maps,type AtmosphereParams} from "./atmosphere-preview";
import {livePreview} from "../core/live-preview";
import type {WorkflowControl} from "../types";
import { GlowStudio } from "./glow-studio";
import { RelightStudio } from "./relight-studio";
import {StudioControls} from "./studio-controls";
import {readPhoto,useStudioFullscreen} from "./studio-display";

import "./studio-display.css";

import { Icon } from "./icons";
import {
  bindCapturedInput,
  selectWorkflowProfile,
} from "../core/workflow-document";
import { imagePreviewGraph } from "../core/image-preview";
import { inferBindings } from "../core/workflows";
import { readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { requestHost, isPhotoshopHost } from "../services/bridge";
import type {
  ApiWorkflow,
  BasicJob,
  BuiltinStudio,
  BuiltinWorkflowPreviewSpec,
  CapturedInput,
  NodeCatalog,
  WorkflowDocument,
} from "../types";
import "./native-invocation.css";

type PreviewProps = {
  module: BuiltinStudio;
  previewSpec?: BuiltinWorkflowPreviewSpec;
  workflow?: WorkflowDocument;
  serverUrl: string;
  busy: boolean;
  disabled: boolean;
  onJob: (job: BasicJob) => void;
  catalog?: NodeCatalog;
};

// Shared entry for built-in tools, declared previews, and zero-annotation auto-matched third-party workflows.
export function WorkflowPreview(props: PreviewProps) {
  const effectiveSpec = props.previewSpec ?? props.workflow?.descriptor.preview;
  const effectiveWorkflow =
    props.workflow && effectiveSpec && props.workflow.descriptor.preview !== effectiveSpec
      ? {
          ...props.workflow,
          descriptor: { ...props.workflow.descriptor, preview: effectiveSpec },
        }
      : props.workflow;

  if (props.module === "glow") return <GlowStudio {...props} workflow={effectiveWorkflow} />;
  if (props.module === "relight") return <RelightStudio {...props} workflow={effectiveWorkflow} />;
  if ((props.module === "image"||props.module==="atmosphere") && effectiveWorkflow && effectiveSpec)
    return <ImageStudio {...props} workflow={effectiveWorkflow} spec={effectiveSpec} />;
  return null;
}

function controlsFor(workflow:WorkflowDocument,spec:BuiltinWorkflowPreviewSpec,graph:ApiWorkflow):WorkflowControl[]{
  const profile=workflow.descriptor.profiles?.find(p=>p.id===spec.profileId)??workflow.descriptor.profiles?.[0];
  const declaredControls = (
    profile?.controls ??
    workflow.descriptor.controls ??
    []
  ).filter((c) => c.nodeId !== spec.inputNode && graph?.[c.nodeId]);
  const controls = (() => {
    if (declaredControls.length > 0) return declaredControls;
    if (!graph) return [];
    const seen = new Set<string>();
    const list: { nodeId: string; field: string; label: string }[] = [];
    for (const b of inferBindings(graph)) {
      if (
        b.nodeId === spec.inputNode ||
        b.nodeId === spec.outputNode ||
        b.type === "image" ||
        !["string", "number", "boolean"].includes(typeof graph[b.nodeId]?.inputs?.[b.field])
      )
        continue;
      if (["filename_prefix","file_path","direct_output_path","upload"].includes(b.field))continue;
      const key = `${b.nodeId}:${b.field}`;
      seen.add(key);
      list.push({ nodeId: b.nodeId, field: b.field, label: b.label });
    }
    const skipFields = new Set(["filename_prefix", "file_path", "direct_output_path", "upload"]);
    for (const [nodeId, node] of Object.entries(graph)) {
      if (nodeId === spec.inputNode || nodeId === spec.outputNode) continue;
      const nodeTitle = node._meta?.title?.replace(/^[#.]/, "") || node.class_type;
      for (const [field, value] of Object.entries(node.inputs)) {
        const key = `${nodeId}:${field}`;
        if (seen.has(key) || skipFields.has(field)) continue;
        if (!["string", "number", "boolean"].includes(typeof value)) continue;
        seen.add(key);
        list.push({ nodeId, field, label: `${nodeTitle} · ${field}` });

      }
    }
    return list;
  })();

  return spec.module==="atmosphere"?controls.filter(c=>c.nodeId===spec.effectNode):controls;
}

type StudioState={graph:ApiWorkflow;live:boolean;layered:boolean;after?:string;stale:boolean};
type Session={
  title:string;theme?:string;spec:BuiltinWorkflowPreviewSpec;serverUrl:string;
  initial:ApiWorkflow;state:StudioState;controls:WorkflowControl[];catalog?:NodeCatalog;
  capture?:CapturedInput;before?:string;depth?:string;bit16:boolean;hasLayers:boolean;
};
type StudioAction="apply"|"back";
const release=(key?:string)=>{if(key?.startsWith("frame:"))void requestHost("preview.release",{key}).catch(()=>{});};

function ImageStudio({workflow,spec,serverUrl,busy,disabled,onJob,catalog}:PreviewProps&{workflow:WorkflowDocument;spec:BuiltinWorkflowPreviewSpec}){
  const [session,setSession]=useState<Session>();
  const [waiting,setWaiting]=useState(false);
  const [error,setError]=useState("");
  const [full,setFull]=useState(false);
  const [modal,setModal]=useState(false);
  const host=isPhotoshopHost(),uxp=host&&!window.comfdexDesktop;
  const title=spec.title||(spec.module==="atmosphere"?"吻君 · 自然光雾":"通用交互预览工作台");
  const enter=useStudioFullscreen(!!session&&!modal,full,setFull,()=>{if(session)void popout(session);});
  const current=useRef<StudioState>();
  const alive=useRef(true);
  const profile=workflow.descriptor.profiles?.find(p=>p.id===spec.profileId)??workflow.descriptor.profiles?.[0];
  const outputs=workflow.descriptor.outputs;
  const original=useRef<string>();
  function cleanup(){
    release(current.current?.after);release(original.current);
    current.current=undefined;original.current=undefined;
  }
  useEffect(()=>()=>{alive.current=false;cleanup();},[]);
  function close(){cleanup();setFull(false);setSession(undefined);}
  async function apply(s:Session,state:StudioState){
    if(!s.capture||state.stale||waiting)return;
    setWaiting(true);setError("");
    try{
      const layers=state.layered&&s.hasLayers?outputs:undefined;
      const branch=layers?Object.assign({},...layers.map(({nodeId})=>imagePreviewGraph(
        {...selectWorkflowProfile(workflow.workflow,profile),...state.graph},spec.inputNode,nodeId,false
      ))):imagePreviewGraph(state.graph,spec.inputNode,spec.outputNode,false);
      const bound=bindCapturedInput(branch,spec.inputNode,"image",s.capture);
      const job=await requestHost<BasicJob>("job.start",{
        requestId:createUuid(),toolId:"workflow",url:serverUrl,path:title,profileId:"",values:[],
        workflowText:JSON.stringify(bound),workflowPrimaryInputNode:spec.inputNode,
        workflowOutputNode:layers?.[0]?.nodeId??spec.outputNode,workflowInputNodes:[],
        workflowOutputLayers:layers,workflowOutputGroup:layers?workflow.descriptor.outputGroup??title:undefined,
        fullReference:true,losslessWorkflow:true,preserve16Bit:s.bit16,workflowPreserveColor:true,workflowPreserveAlpha:true,
      });
      close();onJob(job);
    }catch(e){setError(readableError(e));}
    finally{setWaiting(false);}
  }
  async function popout(s:Session){
    if(!uxp){await enter();return;}
    setModal(true);
    try{
      const response=await requestHost<{supported:boolean;action:StudioAction;state:StudioState}>("studio.fullscreen",
        {...s,state:current.current??s.state},3600000);
      if(response.supported){
        current.current=response.state;
        setSession({...s,state:response.state});
        if(response.action==="apply")await apply(s,response.state);
      }else await enter();
    }catch(e){setError(readableError(e));}
    finally{setModal(false);}
  }
  async function open(){
    setWaiting(true);setError("");
    try{
      const initial=imagePreviewGraph(selectWorkflowProfile(workflow.workflow,profile),spec.inputNode,spec.outputNode,false);
      const controls=controlsFor(workflow,spec,initial);
      const bit16=initial[spec.outputNode].class_type==="ComfdexSaveImage16";
      const atm=spec.module==="atmosphere";
      const prepare=Object.values(initial).find(n=>n.class_type==="ComfdexGlowPrepare");
      const data=host?await requestHost<Pick<Session,"before"|"capture"|"depth">>(atm?"atmosphere.prepare":"workflow.capture",
        {url:serverUrl,preserve16Bit:initial[spec.inputNode].class_type==="ComfdexLoadImage16",analysisMp:prepare?.inputs.analysis_mp},210000):{};
      if(!alive.current){release(data.before);return;}
      const state={graph:initial,live:spec.live!==false,layered:false,stale:!atm};
      const s:Session={...data,initial,spec,title,theme:document.documentElement.dataset.theme,serverUrl,state,controls,
        catalog:catalog&&Object.fromEntries(controls.map(c=>initial[c.nodeId].class_type).filter(t=>catalog[t]).map(t=>[t,catalog[t]])),
        bit16,hasLayers:atm&&outputs?.length===4};
      current.current=state;original.current=s.before;
      setSession(s);
      if(uxp)void popout(s);
    }catch(e){setError(readableError(e));}
    finally{setWaiting(false);}
  }
  return <>
    <button type="button" className="primary-button full native-launch-cta" disabled={disabled||busy||waiting||!!session||(host&&!serverUrl)} onClick={()=>void open()}>
      <Icon name="studio" size={16}/>{waiting?"正在准备原片…":"打开"+title}
    </button>
    {!session&&error&&<p role="alert" className="validation-message error">{error}</p>}
    {session&&!modal&&<StudioEditor session={session} full={full} locked={waiting||busy} externalError={error}
      onChange={state=>{current.current=state;}} onClose={close}
      onToggle={()=>{if(full)setFull(false);else void popout(session);}}
      onApply={state=>void apply(session,state)}/>}
  </>;
}

export function StudioFullscreenApp(){
  const [session,setSession]=useState<Session>();
  const [error,setError]=useState("");
  const [locked,setLocked]=useState(false);
  const latest=useRef<StudioState>();
  const syncTimer=useRef<number>();
  useEffect(()=>{
    void requestHost<Session>("studio.fullscreen.init",undefined,15000).then(s=>{
      if(s.theme)document.documentElement.dataset.theme=s.theme;
      latest.current=s.state;setSession(s);
    }).catch(e=>setError(readableError(e)));
    return ()=>{if(syncTimer.current!==undefined)window.clearTimeout(syncTimer.current);};
  },[]);
  function finish(action:StudioAction){
    if(locked)return;
    if(syncTimer.current!==undefined){window.clearTimeout(syncTimer.current);syncTimer.current=undefined;}
    setLocked(true);
    void requestHost("studio.fullscreen.finish",{state:latest.current,action}).catch(e=>{setLocked(false);setError(readableError(e));});
  }
  const back=()=>finish("back");
  useStudioFullscreen(!!session,true,back);
  if(!session)return <p role="status">{error||"正在读取原片…"}</p>;
  return <StudioEditor session={session} full locked={locked} externalError={error}
    onChange={state=>{
      latest.current=state;
      if(syncTimer.current!==undefined)window.clearTimeout(syncTimer.current);
      syncTimer.current=window.setTimeout(()=>{
        syncTimer.current=undefined;
        void requestHost("studio.fullscreen.sync",{state:latest.current}).catch(()=>{});
      },120);
    }} onClose={back} onToggle={back} onApply={()=>finish("apply")}/>;
}

function StudioEditor({session:s,full,locked,externalError,onChange,onClose,onToggle,onApply}:{
  session:Session;full:boolean;locked:boolean;externalError:string;
  onChange:(state:StudioState)=>void;onClose:()=>void;onToggle:()=>void;onApply:(state:StudioState)=>void;
}){
  const {spec,serverUrl,capture}=s;
  const atm=spec.module==="atmosphere";
  const [state,setState]=useState(s.state);
  const [before,setBefore]=useState<HTMLImageElement>();
  const [after,setAfter]=useState<HTMLImageElement>();
  const [depth,setDepth]=useState<HTMLImageElement>();
  const [maps,setMaps]=useState<Maps>();
  const [manual,refresh]=useState(0);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  const [gpuError,fail]=useState("");
  const latest=useRef(state);
  function patch(values:Partial<StudioState>){
    const next={...latest.current,...values};
    latest.current=next;setState(next);onChange(next);
  }
  function update(graph:ApiWorkflow){setError("");patch({graph,stale:!atm});}
  const params=atm?{...defaults,...state.graph[spec.effectNode!].inputs} as AtmosphereParams:defaults;
  useEffect(()=>{
    let active=true;
    if(s.before)void readPhoto(s.before).then(img=>active&&setBefore(img)).catch(e=>setError(readableError(e)));
    if(s.depth)void readPhoto(s.depth).then(img=>active&&setDepth(img)).catch(e=>setError(readableError(e)));
    if(s.state.after)void readPhoto(s.state.after).then(img=>{
      if(active&&s.state.after===latest.current.after)setAfter(img);
    }).catch(()=>{if(active)patch({stale:true});});
    return ()=>{active=false;};
  },[s]);
  useEffect(()=>{
    if(!atm||!before||!depth)return;
    let active=true;
    setPending(true);
    async function aux(name:string,skip:string[]){
      if(skip.includes(name))return;
      const key=await requestHost<string>("atmosphere.aux",{url:serverUrl,name},30000);
      try{
        const img=await readPhoto(key);
        if(img.naturalWidth!==before!.naturalWidth||img.naturalHeight!==before!.naturalHeight)throw Error("辅助图必须和原片同尺寸、同裁切。");
        return img;
      }finally{release(key);}
    }
    void Promise.all([aux(params.depth_file,[autoDepth]),aux(params.alpha_file,[noMask]),aux(params.light_file,[autoLight,noLight])])
      .then(([custom,alpha,light])=>{if(active){setError("");setMaps({depth:custom??depth,alpha,light});}})
      .catch(e=>{if(active){setMaps(undefined);setError(readableError(e));}})
      .finally(()=>{if(active)setPending(false);});
    return ()=>{active=false;};
  },[before,depth,params.depth_file,params.alpha_file,params.light_file]);
  useEffect(()=>{
    if(atm||!capture||!state.stale||(!state.live&&!manual))return;
    setPending(true);
    const cancel=livePreview(async signal=>{
      let key:string|undefined;
      try{
        const data=await requestHost<{src:string}>("workflow.preview",{
          url:serverUrl,capture,workflowText:JSON.stringify(state.graph),input:spec.inputNode,output:spec.outputNode,
        },315000,undefined,signal);
        key=data.src;
        const image=await readPhoto(key);
        if(signal.aborted)return;
        const prev=latest.current.after;
        setAfter(image);patch({after:key,stale:false});key=undefined;
        release(prev);
      }catch(e){if(!signal.aborted)setError(readableError(e));}
      finally{release(key);if(!signal.aborted)setPending(false);}
    },manual?0:220);
    return ()=>{cancel();setPending(false);};
  },[state.graph,state.live,manual,state.stale]);
  const ready=!!before&&!!capture&&!pending&&!state.stale&&!locked&&!gpuError&&(atm?!!maps:!!after);
  const photos=useMemo(()=>before?[after??before,before]:undefined,[before,after]);
  const atmosphere=useMemo(()=>atm&&maps?{params,maps}:undefined,[atm,maps,params]);
  return <StudioShell title={s.title} bit16={s.bit16} full={full} onClose={()=>{if(!locked)onClose();}} onToggle={onToggle}
    photos={photos} atmosphere={atmosphere} defaultMode={atm?"效果":"分屏对比"} pending={pending||!!capture&&!before}
    reset={()=>update(s.initial)} fail={fail}
    toolbar={!atm&&capture&&<button className="studio-live" type="button" aria-pressed={state.live}
      onClick={()=>{refresh(0);patch({live:!state.live});}}>实时预览 {state.live?"开":"关"}</button>}
    apply={capture&&<button type="button" className="primary-button" disabled={!ready} onClick={()=>onApply(state)}>确定并回贴 PS</button>}
    footer={s.hasLayers?<select aria-label="回贴方式" value={state.layered?"layers":"flat"} onChange={e=>patch({layered:e.target.value==="layers"})}>
      <option value="flat">合成 16-bit 回贴</option><option value="layers">分层 16-bit 回贴（4层）</option>
    </select>:!atm&&capture?<button className="secondary-button" type="button" disabled={pending} onClick={()=>{setError("");patch({stale:true});refresh(n=>n+1);}}>
      {pending?"生成中…":after?"重新预览":"生成预览"}</button>:null}>
    {!capture&&<label className="field-note">{atm?"依次选择原片、近白远黑深度图":"依次选择原图、效果图"}，回贴需要 Photoshop。
      <input type="file" multiple accept="image/*" onChange={async e=>{
        const urls=Array.from(e.target.files??[]).slice(0,2).map(f=>URL.createObjectURL(f));
        try{
          const [a,b]=await Promise.all(urls.map(u=>readPhoto(u)));
          if(a){setBefore(a);if(atm)setDepth(b);else setAfter(b);}
        }catch(e){setError(readableError(e));}finally{urls.forEach(u=>URL.revokeObjectURL(u));}
      }}/>
    </label>}
    {state.stale&&after&&<p role="status">当前显示上一次结果。</p>}
    {(error||externalError||gpuError)&&<p role="alert" className="validation-message error">{error||externalError||gpuError}</p>}
    <StudioControls graph={state.graph} controls={s.controls} catalog={s.catalog} serverUrl={serverUrl} onChange={graph=>{refresh(0);update(graph);}}/>
  </StudioShell>;
}

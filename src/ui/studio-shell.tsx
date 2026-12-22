import {useEffect,useRef,useState,type CSSProperties,type ReactNode} from "react";
import {PanelDialog} from "./panel-dialog";
import {Icon} from "./icons";
import {photoViewport} from "./photo-viewport";
import {AtmosphereWebGLRenderer,type AtmosphereParams,type Maps} from "./atmosphere-preview";

type StageProps={
  photos?:HTMLImageElement[]; pending:boolean;
  atmosphere?:{params:AtmosphereParams;maps:Maps};
  defaultMode?:"分屏对比"|"原图"|"效果";
  reset:()=>void;fail:(s:string)=>void;
};
type ShellProps=StageProps & {
  title:string;full:boolean;bit16:boolean;onClose:()=>void;onToggle:()=>void;
  toolbar?:ReactNode;children:ReactNode;footer?:ReactNode;apply?:ReactNode;
};
export function StudioShell({title,full,bit16,onClose,onToggle,toolbar,children,footer,apply,...stage}:ShellProps){
  const photo=stage.photos?.[1]??stage.photos?.[0];
  return <PanelDialog title={title} titleId="workflow-preview" closeLabel="关闭预览"
    className={"relight-dialog preview-page"+(full?" is-fullscreen":"")}
    headerActions={<button type="button" className="secondary-button relight-fs-trigger" onClick={onToggle}>全屏大窗 F</button>}
    onDismiss={full?onToggle:onClose}>
    <div className="studio-heading">
      {full&&<strong>{title}</strong>}
      {bit16&&<span className="studio-bit">16-bit</span>}
      {photo&&<small>原像素 {photo.naturalWidth}×{photo.naturalHeight} · GPU</small>}
      {toolbar}
      {full&&<><button type="button" className="secondary-button" onClick={onToggle}>返回小窗</button>{apply}</>}
    </div>
    <div className="relight-body">
      <PreviewPhoto {...stage}/>
      <div className="studio-sidebar">{children}</div>
      {full&&footer&&<div className="relight-actions">{footer}</div>}
    </div>
    {!full&&(footer||apply)&&<div className="relight-actions">{footer}{apply}</div>}
  </PanelDialog>;
}
function PreviewPhoto({photos,pending,atmosphere,defaultMode,reset,fail:reportError}:StageProps){
  const viewport=useRef<HTMLDivElement>(null);
  const renderer=useRef<ReturnType<typeof photoViewport>>();
  const [zoom,report]=useState(1);
  const [split,setSplit]=useState(50);
  const [mode,setMode]=useState<string>(defaultMode??(atmosphere?"效果":"分屏对比"));
  const [peek,setPeek]=useState(false);
  const [error,setError]=useState("");
  const gpu=useRef<AtmosphereWebGLRenderer>();
  const latest=useRef(atmosphere);
  latest.current=atmosphere;
  const before=photos?.[1]??photos?.[0];
  const canCompare=photos?.length===2;
  const current=!canCompare?"效果":peek?"原图":mode;
  const wipe=current==="原图"?100:current==="效果"?0:split;
  const drag=useRef<{x:number;y:number;id:number}>();
  useEffect(()=>{
    const host=viewport.current;
    if(!host||!photos)return;
    setError("");
    const fail=(e:Event)=>{setError((e as CustomEvent).detail);reportError((e as CustomEvent).detail);};
    host.addEventListener("previewerror",fail);
    renderer.current=photoViewport(host,[...photos],report,atmosphere?gl=>{
      const engine=gpu.current=new AtmosphereWebGLRenderer(gl as WebGL2RenderingContext,before!);
      engine.configure(latest.current!.params,latest.current!.maps);
      return engine;
    }:undefined);
    const down=(e:KeyboardEvent)=>{
      if((e.code==="Space"||e.code==="Backslash")&&!(e.target as Element)?.closest?.('textarea,input:not([type=range]),select,[contenteditable=true]')){
        e.preventDefault();setPeek(true);
      }
    };
    const up=(e:KeyboardEvent)=>{if(e.code==="Space"||e.code==="Backslash")setPeek(false);};
    const blur=()=>setPeek(false);
    window.addEventListener("keydown",down);
    window.addEventListener("keyup",up);
    window.addEventListener("blur",blur);
    return ()=>{
      renderer.current?.dispose();renderer.current=undefined;gpu.current=undefined;
      host.removeEventListener("previewerror",fail);
      window.removeEventListener("keydown",down);
      window.removeEventListener("keyup",up);
      window.removeEventListener("blur",blur);
    };
  },[before,!!atmosphere,canCompare]);
  useEffect(()=>{
    try{
      if(photos&&!atmosphere)renderer.current?.replace(photos[0]);
      if(atmosphere&&gpu.current){
        gpu.current.configure(atmosphere.params,atmosphere.maps);
        renderer.current?.queue();
      }
    }catch(e){reportError(String(e));}
  },[photos?.[0],atmosphere?.params,atmosphere?.maps]);
  useEffect(()=>renderer.current?.wipe(wipe/100),[wipe,before,canCompare]);
  const clamp=(x:number)=>{
    const next=Math.max(0,Math.min(100,x));
    viewport.current?.style.setProperty("--split",next+"%");
    renderer.current?.wipe(next/100);
    setSplit(next);
  };
  return <div className="image-studio-stage">
    <div ref={viewport} className="image-studio-viewport" style={{"--split":split+"%"} as CSSProperties}
      onPointerDown={e=>{
        drag.current={x:e.clientX,y:e.clientY,id:e.pointerId};e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e=>{
        const d=drag.current;if(!d||d.id!==e.pointerId)return;
        renderer.current?.pan(e.clientX-d.x,e.clientY-d.y);d.x=e.clientX;d.y=e.clientY;
      }} onLostPointerCapture={()=>drag.current=undefined}>
      {!photos&&<div className="image-studio-empty"><div><Icon name="studio" size={28}/><p>调整参数后生成原尺寸预览</p></div></div>}
      {photos&&current==="分屏对比"&&<>
        <span className="image-studio-divider"/>
        <button type="button" className="image-studio-handle" aria-label="左右拖动对比原图与结果"
          onPointerDown={e=>{e.stopPropagation();e.currentTarget.setPointerCapture(e.pointerId);}}
          onPointerMove={e=>{
            const r=viewport.current!.getBoundingClientRect();
            if(e.currentTarget.hasPointerCapture(e.pointerId))clamp((e.clientX-r.left)/r.width*100);
          }}
          onKeyDown={e=>{if(e.key==="ArrowLeft")clamp(split-5);if(e.key==="ArrowRight")clamp(split+5);}}>
          <Icon name="split" size={14}/>
        </button>
      </>}
      {error&&<p role="alert">{error}</p>}
    </div>
    {pending&&<div className="image-studio-loading" role="status"><span className="image-studio-loading-pill">正在更新预览…</span></div>}
    {photos&&<div className="image-studio-hud">
      {canCompare && <div className="image-studio-compare-modes">{["分屏对比","原图","效果"].map(m=>
        <button type="button" key={m} aria-pressed={m===current} className={m===current?"is-active":""} onClick={()=>setMode(m)}>{m}</button>)}</div>}
      <div className="relight-zoom">
        <button type="button" onClick={()=>renderer.current?.fit()}>适应</button>
        <button type="button" aria-label="缩小" onClick={()=>renderer.current?.zoom(zoom/1.5)}>−</button>
        <span>{Math.round(zoom*100)}%</span>
        <button type="button" aria-label="放大" onClick={()=>renderer.current?.zoom(zoom*1.5)}>＋</button>
        <button type="button" onClick={()=>renderer.current?.zoom(1)}>1:1</button>
      </div>
      <button type="button" onClick={()=>{reset();renderer.current?.fit();setSplit(50);}}>重置</button>
    </div>}
  </div>;
}

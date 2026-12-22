import {useEffect, useRef} from "react";


export async function readPhoto(key:string,consume=false){
  const parts:BlobPart[]=[];
  let offset=0;
  if(key.startsWith("frame:")){
    const {requestHost}=await import("../services/bridge");
    for(;;){
      const {data,done}=await requestHost<{data:string;done:boolean}>("preview.chunk",{key,offset,consume},30000);
      const s=atob(data),part=new Uint8Array(s.length);
      for(let i=0;i<s.length;i++)part[i]=s.charCodeAt(i);
      parts.push(part);offset+=part.length;
      if(done)break;
    }
  }
  const url=parts.length?URL.createObjectURL(new Blob(parts,{type:"image/png"})):key;
  try{
    const image=new Image();
    image.src=url;
    if(typeof image.decode==="function")await image.decode();
    else if(!image.complete) await new Promise<void>((resolve,reject)=>{image.onload=()=>resolve();image.onerror=reject;});
    if(!image.naturalWidth)throw Error("预览图片解码失败。");
    return image;
  }finally{if(parts.length)URL.revokeObjectURL(url);}
}

// Fullscreen is explicit. Keep the embedded preview page and its controls together.
export function useStudioFullscreen(active:boolean,full:boolean,setFull:(v:boolean)=>void,toggle?:()=>void){
  const owned=useRef<"desktop"|"dom"|undefined>();
  const actions=useRef({toggle,setFull,full});
  actions.current={toggle,setFull,full};
  function exit(){
    const kind=owned.current;
    owned.current=undefined;
    if(kind==="desktop")void window.comfdexDesktopWindow?.setFullscreen(false).catch(()=>{});
    if(kind==="dom" && document.fullscreenElement)void document.exitFullscreen().catch(()=>{});
  }
  async function enter(){
    setFull(true);
    try{
      if(window.comfdexDesktopWindow?.setFullscreen){
        owned.current="desktop";
        await window.comfdexDesktopWindow.setFullscreen(true);
      }else if(document.documentElement.requestFullscreen){
        owned.current="dom";
        await document.documentElement.requestFullscreen();
        if(!owned.current)void document.exitFullscreen().catch(()=>{});
      }
    } catch{owned.current=undefined;} // immersive CSS remains available
  }
  useEffect(()=>{if(!active||!full)exit();},[active,full]);
  useEffect(()=>{
    if(!active)return;
    const change=()=>{if(owned.current==="dom"&&!document.fullscreenElement){
      owned.current=undefined;actions.current.setFull(false);
    }};
    const key=(e:KeyboardEvent)=>{
      const a=actions.current;
      if(e.repeat||e.ctrlKey||e.metaKey||e.altKey)return;
      if(e.key==="Escape"&&a.full){
        e.preventDefault();e.stopImmediatePropagation();a.setFull(false);
      }else if(e.key.toLowerCase()==="f"&&!(e.target as Element)?.closest?.('textarea,select,[contenteditable=true],input:not([type=range]):not([type=checkbox])')){
        e.preventDefault();e.stopImmediatePropagation();
        if(a.full)a.setFull(false);
        else if(a.toggle)a.toggle();
        else void enter();
      }
    };
    document.addEventListener("fullscreenchange",change);
    window.addEventListener("keydown",key,true);
    return ()=>{exit();document.removeEventListener("fullscreenchange",change);window.removeEventListener("keydown",key,true);};
  },[active]);
  return enter;
}

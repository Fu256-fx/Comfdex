// One owner per studio. Cancel on the first edit, before starting the debounce.
export function livePreview(run:(signal:AbortSignal)=>Promise<void>, delay=220){
  const controller=new AbortController();
  const timer=setTimeout(()=>void run(controller.signal),delay);
  return ()=>{clearTimeout(timer);controller.abort();};
}

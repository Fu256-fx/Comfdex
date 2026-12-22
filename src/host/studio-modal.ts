import {AppError} from "../core/errors";
type Kind="studio"|"glow"|"relight";
const routes:Record<Kind,string[]>={
  studio:["workflow.preview","workflow.capture","atmosphere.prepare","atmosphere.aux"],
  glow:["glow.prepare"],relight:[],
};
export function studioModal(){
  let current:{kind:Kind;view:any;dialog:any;payload:any;state:any;action:string;requests:Set<string>}|undefined;
  return {
    close(){current?.dialog.close();},
    async open(kind:Kind,payload:any,cancel:(id:string)=>void){
      if(current)throw new AppError("TASK_BUSY","全屏预览窗口已打开。");
      if(typeof document==="undefined"||!document.body)return {supported:false};
      const dialog:any=document.createElement("dialog");
      if(typeof dialog.uxpShowModal!=="function")return {supported:false};
      dialog.style.cssText="padding:0;margin:0;border:0;width:100%;height:100%;background:#12151b;display:flex;flex-direction:column;overflow:hidden;";
      const view:any=document.createElement("webview");
      view.style.cssText="flex:1;width:100%;height:100%;border:0;";
      const modal=current={kind,view,dialog,payload,state:payload.state,action:"back",requests:new Set<string>()};
      const title=kind==="glow"?"影视辉光":kind==="relight"?"二次打光":payload.title;
      const screen=window.screen;
      try{
        view.setAttribute("src",`plugin:/webview/index.html#${kind}-fullscreen`);
        dialog.appendChild(view);
        document.body.appendChild(dialog);
        await dialog.uxpShowModal({title:`Comfdex · ${title}全屏预览`,resize:"both",
          size:{width:Math.round((screen?.availWidth||1440)*.92),height:Math.round((screen?.availHeight||900)*.90)},
          minSize:{width:760,height:540}});
        return {supported:true,action:modal.action,state:modal.state};
      }finally{
        current=undefined;
        for(const id of modal.requests)cancel(id);
        dialog.remove();
      }
    },
    async message(event:any,forward:(msg:any,send:(data:any)=>void)=>Promise<void>){
      const m=current,msg=event.data;
      if(!m||event.source!==m.view||msg?.channel!=="comfdex:v1"||!/^cd-\d+-\d+$/.test(msg.id))return;
      const send=(data:any)=>{if(current===m)m.view.postMessage(data,"*");};
      if(msg.direction==="cancel"&&m.requests.has(msg.id))return forward(msg,send);
      if(msg.direction!=="request")return;
      const prefix=m.kind+".fullscreen.";
      if(["preview.chunk","preview.release",...routes[m.kind]].includes(msg.op)){
        m.requests.add(msg.id);
        try{await forward(msg,send);}finally{m.requests.delete(msg.id);}
        return;
      }
      if(!["init","sync","finish"].some(op=>msg.op===prefix+op))return;
      if(msg.op!==prefix+"init"&&msg.payload?.state)m.state=msg.payload.state;
      const finish=msg.op===prefix+"finish";
      if(finish)m.action=msg.payload?.action==="apply"?"apply":"back";
      try{send({channel:msg.channel,direction:"response",id:msg.id,ok:true,result:msg.op===prefix+"init"?m.payload:{ok:true}});}
      finally{if(finish)m.dialog.close();}
    }
  };
}

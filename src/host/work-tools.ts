import { AppError, readableError } from "../core/errors";
import { createUuid } from "../core/id";
import type { ChatStopSignal } from "../core/prompt-chat";
import type { AgentHost } from "./agent";
import { getAgentTools, toolLabel, validateTool, WEB_TOOL_NAMES } from "./agent-tools";
import { PreviewHistory } from "./agent-vision";

type Args = Record<string, unknown>;
const examples: Record<string,Args[]> = {
  ps_capture_preview:[{region:{x:80,y:100,width:360,height:240},maxSide:1024}],
  ps_compare_preview:[{previewId:1}],
  ps_sample_colors:[{points:[{x:80,y:100},{x:100,y:110}],radius:3}],
  ps_retouch:[
    {mode:"spotHeal",radius:6,points:[{x:124,y:190}]},
    {mode:"heal",radius:8,source:{x:90,y:120},points:[{x:125,y:120},{x:140,y:122}]},
    {mode:"dodge",radius:28,opacity:12,hardness:5,points:[{x:60,y:90},{x:90,y:92}]},
    {mode:"push",radius:60,points:[{x:110,y:140},{x:113,y:140}]},
  ],
  ps_mask_brush:[{layerId:5,radius:18,value:0,opacity:50,points:[{x:45,y:120},{x:90,y:128}]}],
  ps_transform:[{layerId:5,angle:3,percentX:98,percentY:98,duplicate:true}],
  ps_perspective:[{source:{x:40,y:40,width:120,height:105},corners:[{x:30,y:30},{x:175,y:40},{x:160,y:155},{x:40,y:145}]}],
  ps_frequency_separation:[{radius:5}],
  ps_checkpoint:[{action:"create"},{action:"restore",checkpointId:1}],
  ps_batch_play:[
    {readOnly:true,commands:[{_obj:"get",_target:[{_ref:"property",_property:"layerEffects"},{_ref:"layer",_id:5}]}]},
    {commands:[{_obj:"select",_target:[{_ref:"layer",_id:5}],makeVisible:false},
      {_obj:"median",radius:{_unit:"pixelsUnit",_value:2}}]},
  ],
  ps_match_color:[
    {targetLayerId:5,mode:"precisionCurves",colorStrength:100,toneStrength:100},
    {referenceDocumentId:2,mode:"precisionCurves",colorStrength:90,toneStrength:85},
    {targetLayerId:5,mode:"deepMatch"},
  ],
  ps_list_fonts:[
    {queries:["宋体","SourceHanSerif","SimSun"],groupByFamily:true},
    {query:"黑体",limit:40},
  ],
  ps_camera_raw:[
    {stampVisible:true,name:"电影调色",exposure:0.25,contrast:12,shadows:18,temperature:-6},
    {layerId:4,replaceSmartFilter:true,exposure:0.35,contrast:14,shadows:22,temperature:-12},
  ],
  comfdex_list_capabilities:[
    {},
    {toolId:"white-studio"},
    {workflowPath:"4K精修.json"},
  ],
  comfdex_check_workflow:[
    {toolId:"relight"},
    {toolId:"glow",profileId:"glow-physical-16bit"},
    {toolId:"white-studio"},
    {workflowPath:"一键人像精修.json"},
  ],
  comfdex_run_local_tool:[
    {toolId:"white-studio",params:'{"mode":"全棚修匀","white":65}'},
    {toolId:"atmosphere",layered:true,params:'{"amount":40,"tint":"#FFF1DB"}'},
    {toolId:"outfit",referenceImages:{default:"D:/clothes/dress.png"}},
    {workflowPath:"4K精修.json",fullReference:true},
  ],
  comfdex_run_relight:[
    {lights:[{type:"area",x:0.28,y:0.24,z:0.85,intensity:1.1,color:"#fff1dc"},{type:"point",x:0.78,y:0.35,z:0.7,intensity:0.55,color:"#cfe4ff"}],ambient:0.55,shadowStrength:0.35},
  ],
  comfdex_run_glow:[
    {preset:"film_halation",lens_model:"cine",exposure:0.8,threshold:0.35,radius:160,screenLayer:true},
    {preset:"cinematic",source_mode:"lamps",pins:[[0.5,0.2,1]],glow_tint:"#fff1dc"},
  ],
  comfdex_run_cloud_image:[
    {prompt:"保持人物不变，将背景换为柔和摄影棚",useSelection:true,autoWrite:true},
    {prompt:"参考图2服装为图1人物换装",useSelection:true,referenceImagePaths:["D:/clothes/jacket.jpg"],autoWrite:true},
  ],
  comfdex_local_comfy:[
    {action:"status"},
    {action:"scan"},
    {action:"connect"},
    {action:"start"},
  ],
};

// In-process tools/list and tools/call. The session and its checkpoints are
// owned by one Work turn. Chat and external network clients have no entry point.
export class WorkToolServer {
  private available;
  private checkpoints = new Map<number,{documentId:number;snapshotName:string}>();
  constructor(private host:AgentHost, web:boolean, private signal?:ChatStopSignal) {
    this.available = getAgentTools(web && !!host.web).filter(t =>
      t.name !== "ps_mask_brush" || host.maskBrush !== false);
  }

  listTools() {
    return this.available.map(({name,description,parameters}) => ({
      name, title:toolLabel(name), description, inputSchema:parameters,
    }));
  }

  private describe(args:Args) {
    const tools=this.listTools();
    if(args.toolName){
      const tool=tools.find(t=>t.name===args.toolName);
      if(!tool)throw new AppError("AGENT_TOOL","当前宿主未提供此工具。");
      return {...tool,examples:examples[tool.name]??[],note:"示例中的坐标、路径和图层 ID 需替换为当前文档实际值。"};
    }
    const query=String(args.query??"").trim().toLowerCase();
    return {tools:tools.filter(t=>[t.name,t.title,t.description].join(" ").toLowerCase().includes(query))
      .map(({name,title,description})=>({name,title,description}))};
  }

  private async checkpoint(args:Args, documentId?:number) {
    if(args.action==="create"){
      if(this.checkpoints.size>=4)throw new AppError("PS_SNAPSHOT","本轮已保存 4 个检查点，请复用已有检查点。");
      const snapshotName="Comfdex-Work-"+createUuid();
      const saved=await this.host.photoshop("snapshot_create",{snapshotName},documentId);
      if(!saved)throw new AppError("PS_DOCUMENT","请先打开文档。");
      const checkpointId=this.checkpoints.size+1;
      this.checkpoints.set(checkpointId,{documentId:saved.documentId,snapshotName});
      return {documentId:saved.documentId,checkpointId,message:"已保存检查点 #"+checkpointId};
    }
    const point=this.checkpoints.get(Number(args.checkpointId));
    if(!point || point.documentId!==documentId)
      throw new AppError("PS_SNAPSHOT","检查点已失效或属于另一份文档。");
    const restored=await this.host.photoshop("snapshot_restore",{...point,activeOnly:true},documentId);
    if(!restored?.restored)throw new AppError("PS_SNAPSHOT","未能确认 Photoshop 已还原。");
    return {documentId,restored:true,checkpointId:args.checkpointId,message:"已还原，请重新检查图层和画面。"};
  }

  private stopCheck() {
    if(this.signal?.aborted)throw new AppError("CHAT_STOPPED","已停止回复。");
  }

  async callTool(
    name:string, args:Args, prepare:()=>Promise<number|undefined>, previews:PreviewHistory,
    vision:boolean, consent:boolean, sendImages:(images:string[])=>void,
  ) {
    this.stopCheck();
    if(!this.available.some(t=>t.name===name)){
      if(WEB_TOOL_NAMES.has(name))throw new AppError("WEB_DISABLED","当前未开启联网模式。");
      throw new AppError("AGENT_ARGS","当前宿主不支持该工具。");
    }
    validateTool(name,args);
    if(name==="ps_tool_catalog")return this.describe(args);
    const expected=await prepare();
    this.stopCheck();
    if(WEB_TOOL_NAMES.has(name))return this.host.web!(name,args,this.signal);
    if(name==="ps_checkpoint")return this.checkpoint(args,expected);
    if(name==="ps_compare_preview"){
      const before=previews.get(Number(args.previewId),expected);
      const after=await this.host.photoshop("capture_preview", {
        region:before.area,maxSide:before.maxSide,
        ...(before.layerId!==undefined && {layerId:before.layerId}),
      },before.documentId);
      this.stopCheck();
      const report=previews.compare(before,after,consent);
      if(vision && consent)sendImages([before.dataUrl,after.dataUrl]);
      return {...report,attached:vision && consent};
    }
    if(!name.startsWith("ps_"))return this.host.comfdex(name,args,this.signal,expected);
    if(name==="ps_sample_colors" && !consent)throw new AppError("PS_VISION","未授权读取取色结果。");
    const action=name==="ps_inspect_scene"?"scene_inspect":name.slice(3);
    const callArgs = action === "list_fonts" && args.groupByFamily === undefined
      ? { ...args, groupByFamily: true }
      : args;
    if(!consent || !["retouch","mask_brush","perspective"].includes(action))
      return this.host.photoshop(action,callArgs,expected);

    // Read fresh before/after patches. Never roll back a successful edit
    // merely because a preview isn't available.
    const points=(action==="perspective"?args.corners:args.points) as {x:number;y:number}[];
    const pad=action==="perspective"?16:Math.ceil(Number(args.radius)*1.5)+4;
    const xs=points.map(p=>p.x),ys=points.map(p=>p.y);
    const x=Math.max(0,Math.min(...xs)-pad),y=Math.max(0,Math.min(...ys)-pad);
    const region={x,y,width:Math.max(...xs)-x+pad+1,height:Math.max(...ys)-y+pad+1};
    const capture=()=>this.host.photoshop("capture_preview",{region,maxSide:768},expected);
    const before=await capture();
    this.stopCheck();
    if(expected!==undefined && before.documentId!==expected)throw new AppError("PS_DOCUMENT_CHANGED","活动文档已切换。");
    const edit=await this.host.photoshop(action,args,expected??before.documentId);
    this.stopCheck();
    try {
      const after=await capture();
      const report=previews.compare({...before,previewId:0},after,true);
      if(!("changedPercent" in report))throw new AppError("PS_PREVIEW","未得到比较数据。");
      const {previewId:_,...verification}=report;
      if(vision)sendImages([before.dataUrl,after.dataUrl]);
      return {...edit,verification,attached:vision,
        message:"已执行 · 局部预览变化 "+verification.changedPercent+"%"};
    } catch(error) {
      if(error instanceof AppError && error.code==="PS_DOCUMENT_CHANGED")throw error;
      return {...edit,message:"已执行，请勿重复操作。复查失败 · "+readableError(error)};
    }
  }
}

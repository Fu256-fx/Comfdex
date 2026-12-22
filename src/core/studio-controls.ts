import type {ApiWorkflow,NodeCatalog,WorkflowControl} from "../types";
import {fieldSchema} from "./workflow-document";

export function studioControl(c:WorkflowControl,graph:ApiWorkflow,catalog?:NodeCatalog){
  const node=graph[c.nodeId], value=node.inputs[c.field] as number|string|boolean;
  const [type,spec]=fieldSchema(catalog?.[node.class_type],c.field,node.inputs)??[node._meta?.comfdex_widgets?.[c.field]];
  const meta=(spec??{}) as Partial<WorkflowControl>;
  const options=c.options??(Array.isArray(type)?type.map(String):Array.isArray(meta.options)?meta.options.map(String):undefined);
  const initial=c.default??(typeof meta.default===typeof value?meta.default:value)??value;
  const numeric=typeof value==="number";
  const controlType=c.controlType??(
    numeric && /(^|_)(noise_)?seed($|_)/i.test(c.field)?"seed":
    typeof value==="boolean"?"toggle":
    typeof value==="string"&&/^#[\da-f]{6}$/i.test(value)?"color":
    options?.length && (!numeric||type==="COMBO"||Array.isArray(type))?"select":
    numeric?"slider":"text");
  const integer=type==="INT"||(!type&&Number.isInteger(value)&&Number.isInteger(initial));
  const x=numeric?value:0,d=numeric?Number(initial):0;
  const magnitude=Math.max(Math.abs(x),Math.abs(d));
  const span=Math.max(integer?100:1,10**Math.ceil(Math.log10(magnitude*2||1)));
  const sane=(v?:number)=>typeof v==="number"&&Math.abs(v)<=1e6;
  let min=c.min??(sane(meta.min)?Math.min(x,d,meta.min!):Math.min(x,d)<0?-span:0);
  let max=c.max??(sane(meta.max)?Math.max(x,d,meta.max!):Math.max(span,min+span));
  if(max<=min){if(c.max!==undefined||meta.max===0)min=max-span;else max=min+span;}
  const step=c.step??(meta.step && meta.step>0 && meta.step<=max-min?meta.step:
    integer?1:10**Math.floor(Math.log10((max-min)/100)));
  return {...c,options,controlType,default:initial,min,max,step:integer?Math.max(1,step):step};
}

import type {CSSProperties} from "react";
import {useRef} from "react";
import {studioControl} from "../core/studio-controls";
import type {ApiWorkflow,NodeCatalog,WorkflowControl} from "../types";
import {ImageInputPicker} from "./workflow-controls";
import {bindCapturedInput,updateWorkflowInput} from "../core/workflow-document";

export function StudioControls({graph,controls,catalog,onChange,serverUrl}:{
  graph:ApiWorkflow;controls:WorkflowControl[];catalog?:NodeCatalog;onChange:(graph:ApiWorkflow)=>void;serverUrl:string;
}){
  const source=useRef(graph).current;
  let group:string|undefined;
  return <div className="studio-controls">{controls.map(item=>{
    const c=studioControl(item,source,catalog);
    if(c.when&&graph[c.when.nodeId]?.inputs[c.when.field]!==c.when.value)return null;
    const id=c.nodeId+":"+c.field;
    const value=graph[c.nodeId].inputs[c.field];
    const change=(v:string|boolean|number)=>onChange(updateWorkflowInput(graph,c.nodeId,c.field,v));
    const showGroup=group!==c.group;group=c.group;
    const reset=()=>change(c.default);
    const label=c.label||c.field;
    const readout=typeof value==="number"?Number(value.toPrecision(10))+(c.unit??""):String(value);
    if(c.field==="image"&&["LoadImage","ComfdexLoadImage16"].includes(graph[c.nodeId].class_type))
      return <ImageInputPicker key={id} control={c} options={c.options??[]} value={String(value)} serverUrl={serverUrl}
        onChange={change} onCaptured={input=>onChange(bindCapturedInput(graph,c.nodeId,c.field,input))}/>;
    return <div key={id} className="studio-field">
      {showGroup&&group&&<h3>{group}</h3>}
      <div className="studio-label"><label htmlFor={id}>{label}</label>
        {typeof value==="number"&&<output>{readout}</output>}
        <button type="button" className="studio-reset" title="恢复默认值" aria-label={label+"恢复默认值"} onClick={reset}>↺</button>
      </div>
      {c.controlType==="seed"?<div className="studio-label">
        <input type="text" inputMode="numeric" id={id} value={String(value)} onChange={e=>{
          const v=Number(e.target.value);if(Number.isSafeInteger(v)&&v>=0)change(v);
        }}/>
        <button type="button" onClick={()=>change(Math.floor(Math.random()*2147483648))}>随机</button>
      </div>:c.controlType==="color"?<div className="studio-label">
        <input type="color" id={id} value={String(value)} onChange={e=>change(e.target.value.toUpperCase())}/>
        <input type="text" aria-label={label+" HEX"} key={String(value)} defaultValue={String(value)} maxLength={7}
          onBlur={e=>{if(/^#[\da-f]{6}$/i.test(e.target.value))change(e.target.value.toUpperCase());else e.target.value=String(value);}}
          onKeyDown={e=>{if(e.key==="Enter")e.currentTarget.blur();}}/>
      </div>:c.controlType==="toggle"?<input type="checkbox" role="switch" id={id} checked={!!value} onChange={e=>change(e.target.checked)}/>:
      c.controlType==="select"&&c.options?<select id={id} value={String(value)} onChange={e=>change(typeof value==="number"?Number(e.target.value):e.target.value)}>
        {[...new Set([String(value),...c.options])].map(v=><option key={v}>{v}</option>)}
      </select>:typeof value==="number"?<input id={id} type="range" min={c.min} max={c.max} step={c.step}
        style={{"--slider-progress":(c.max>c.min?Math.max(0,Math.min(100,100*(value-c.min)/(c.max-c.min))):0)+"%"} as CSSProperties}
        value={value} aria-valuetext={readout} onDoubleClick={reset} onChange={e=>change(e.target.valueAsNumber)}/>:
      <textarea id={id} rows={2} value={String(value)} onChange={e=>change(e.target.value)}/>}
      {c.hint&&<p className="field-note">{c.hint}</p>}
    </div>;
  })}</div>;
}

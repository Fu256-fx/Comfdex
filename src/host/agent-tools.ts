import { AppError } from "../core/errors";
import type { ToolDefinition } from "../services/api-center";

interface Field {
  type: "number" | "integer" | "boolean" | "string" | "array" | "object";
  enum?: string[];
  description?: string;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, Field>;
  required?: string[];
  items?: Field;
  minItems?: number;
  maxItems?: number;
}
const str: Field = {type: "string"};
const bool: Field = {type: "boolean"};
const num = (minimum: number, maximum: number, type: "number" | "integer" = "number"): Field =>
  ({type, minimum, maximum});
const choose = (...values: string[]): Field => ({type:"string", enum:values});
const object = (properties: Record<string, Field>, ...required: string[]): Field =>
  ({type:"object", properties, ...(required.length && {required})});
const array = (items: Field, minItems: number, maxItems: number): Field =>
  ({type:"array", items, minItems, maxItems});
const id = num(1, 2147483647, "integer"), percent = num(0,100);
const coordinate = num(-300000,300000), signed = num(-100,100,"integer");
const byte = num(0,255,"integer"), balance = array(signed,3,3);
const target = {layerId:id, layerName:str};
const appearance = {opacity:percent, blendMode:{...str, description:"normal, multiply, screen, overlay, softLight, color, luminosity 等"}, clipToLayer:bool};
const point = object({horizontal:byte, vertical:byte}, "horizontal","vertical");
const curve = object({channel:choose("Cmps","Rd  ","Grn ","Bl  "), points:array(point,2,16)}, "channel","points");
const definitions: Record<string, [string,string,Field]> = {
  ps_inspect_scene: ["检查文档","读取当前文档、选区、活动图层和最多 200 个嵌套图层及文字属性",object({})],
  ps_capture_preview: ["读取预览","默认画布，指定 layerId 看单层，selection=true 看当前选区",object({layerId:id, selection:bool})],
  ps_match_color: ["自动追色","将目标层匹配参考层或隐藏目标后的合成图，生成剪贴调整层",object({
    targetLayerId:id, referenceLayerId:id, colorStrength:percent, toneStrength:percent, atmosphere:percent,
    mode:choose("precisionCurves","actionLayers"),
  })],
  ps_add_adjustment_layer: ["添加调整层","新建可编辑调整层。只传对应 kind 参数，颜色用 #RRGGBB，色彩平衡按青红、洋红绿、黄蓝顺序。",object({
    kind:choose("curves","colorBalance","hueSaturation","brightnessContrast","levels","vibrance","photoFilter","solidColor"),
    targetLayerId:id, name:str, ...appearance, curves:array(curve,1,4),
    shadows:balance, midtones:balance, highlights:balance, preserveLuminosity:bool,
    hue:num(-180,180,"integer"), saturation:signed, lightness:signed, colorize:bool,
    brightness:num(-150,150,"integer"), contrast:num(-50,100,"integer"),
    inputBlack:byte, gamma:num(0.1,9.99), inputWhite:byte, outputBlack:byte, outputWhite:byte,
    vibrance:signed, colorHex:str, density:num(1,100,"integer"),
  },"kind")],
  ps_edit_text_layer: ["编辑文字","按 ID 或唯一名称修改文字，create=true 新建。字号、行距为点，位置为像素基线。font 为 PostScript 名称。",object({
    ...target, create:bool, contents:str, font:str, size:num(0.1,1296), colorHex:str,
    leading:num(0.1,5000), tracking:num(-1000,10000,"integer"),
    justification:choose("left","center","right"), x:coordinate, y:coordinate,
  })],
  ps_manage_layer: ["管理图层","用 action 指定操作。set 可同时设置属性，移动使用像素，缩放使用百分比。align 默认相对画布，重排 above/below 需 targetLayerId。",object({
    ...target, action:choose("select","rename","set","visible","opacity","blendMode","clipToLayer","translate","moveTo","scale","align","reorder","duplicate","createGroup","delete"),
    name:str, ...appearance, visible:bool, dx:coordinate, dy:coordinate, x:coordinate, y:coordinate,
    percentX:num(0.1,10000), percentY:num(0.1,10000),
    align:choose("left","centerX","right","top","centerY","bottom"), referenceLayerId:id,
    reorder:choose("front","back","above","below"), targetLayerId:id,
  },"action")],
  comfdex_list_capabilities: ["读取 Comfdex 能力","列出本地工具、ComfyUI 工作流、预设、云端图片模型。可传 toolId 或 presetId 查询参数。",object({toolId:str,presetId:str})],
  comfdex_run_local_tool: ["本地修图","运行 toolId 或 presetId 并等候回贴。params 为声明参数的名称或 nodeId.field 到值的 JSON 对象字符串。",object({
    toolId:str,presetId:str,profileId:str,prompt:str,params:str,fullReference:bool,
  })],
  comfdex_run_cloud_image: ["云端生图","调用已配置生图模型，useSelection=true 发送 PS 选区或整图，autoWrite=true 回贴新层。",object({
    prompt:str,useSelection:bool,autoWrite:bool,aspectRatio:str,imageSize:str,serviceId:str,modelId:str,
  },"prompt")],
};

export const agentTools: ToolDefinition[] = Object.entries(definitions).map(
  ([name,[,description,parameters]]) => ({name, description, parameters: {...parameters}}));
export function toolLabel(name: string) {
  return Object.prototype.hasOwnProperty.call(definitions,name) ? definitions[name][0] : name;
}

// Provider tool schemas guide generation but cannot enforce the native bridge boundary.
export function validateTool(name: string, args: Record<string, unknown>) {
  const invalid = (key: string): never => { throw new AppError("AGENT_ARGS", "工具参数无效或缺失 · " + key); };
  function check(field: Field, value: any, key: string) {
    if (field.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value)) invalid(key);
      for (const k of field.required ?? []) if (value[k] === undefined) invalid(k);
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(field.properties,k)) invalid(k);
        check(field.properties![k], value[k], k);
      }
    } else if (field.type === "array") {
      if (!Array.isArray(value) || value.length < field.minItems! || value.length > field.maxItems!) invalid(key);
      for (const item of value) check(field.items!,item,key);
    } else if (field.type === "integer" || field.type === "number") {
      if (!Number.isFinite(value) || (field.type === "integer" && !Number.isInteger(value)) ||
          value < field.minimum! || value > field.maximum!) invalid(key);
    } else if (typeof value !== field.type || (field.enum && !field.enum.includes(value)) ||
        (typeof value === "string" && (value.length > 20000 || value.includes("\0")))) invalid(key);
  }
  if (!Object.prototype.hasOwnProperty.call(definitions,name)) invalid(name);
  const objectParams = name === "comfdex_run_local_tool" && args.params &&
    typeof args.params === "object" && !Array.isArray(args.params);
  check(definitions[name][2],objectParams ? {...args,params:JSON.stringify(args.params)} : args,name);
  if (name === "comfdex_run_local_tool" && !!args.toolId === !!args.presetId) invalid("toolId 或 presetId");
  if (args.colorHex !== undefined && !/^#?[0-9a-f]{6}$/i.test(String(args.colorHex))) invalid("colorHex");
  if (name === "ps_manage_layer") {
    const required: Record<string,string[]> = {rename:["name"], translate:["dx","dy"],moveTo:["x","y"],scale:["percentX","percentY"],
      align:["align"],reorder:["reorder"],visible:["visible"],opacity:["opacity"],clipToLayer:["clipToLayer"],blendMode:["blendMode"]};
    for (const k of required[String(args.action)] ?? []) if (args[k] === undefined) invalid(k);
    if (["above","below"].includes(String(args.reorder)) && !args.targetLayerId) invalid("targetLayerId");
    if (args.action !== "createGroup" && !args.layerId && !args.layerName) invalid("layerId");
  }
  if (name === "ps_edit_text_layer" && !args.create && !args.layerId && !args.layerName) invalid("layerId");
  if (args.kind === "curves" && !args.curves) invalid("curves");
  if ((args.kind === "solidColor" || args.kind === "photoFilter") && !args.colorHex) invalid("colorHex");
}

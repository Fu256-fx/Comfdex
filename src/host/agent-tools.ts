import { AppError } from "../core/errors";
import type { ToolDefinition } from "../services/api-center";

interface Field {
  type: "number" | "integer" | "boolean" | "string" | "array" | "object";
  enum?: (string | number)[];
  default?: string | number | boolean;
  pattern?: string;
  additionalProperties?: boolean;
  description?: string;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, Field>;
  required?: string[];
  items?: Field;
  minItems?: number;
  maxItems?: number;
}

const str: Field = { type: "string" };
const bool: Field = { type: "boolean" };
const num = (
  minimum: number,
  maximum: number,
  type: "number" | "integer" = "number",
): Field => ({ type, minimum, maximum });
const choose = (...values: string[]): Field => ({
  type: "string",
  enum: values,
});
const object = (
  properties: Record<string, Field>,
  ...required: string[]
): Field => ({ type: "object", properties, ...(required.length && { required }) });
const array = (items: Field, minItems: number, maxItems: number): Field => ({
  type: "array",
  items,
  minItems,
  maxItems,
});

const id = num(1, 2147483647, "integer");
const percent = num(0, 100);
const coordinate = num(-300000, 300000);
const signed = num(-100, 100, "integer");
const byte = num(0, 255, "integer");
const balance = array(signed, 3, 3);
const target = { layerId: id, layerName: str };
const appearance = {
  opacity: percent,
  blendMode: {
    ...str,
    description:
      "normal, multiply, screen, overlay, softLight, hardLight, linearLight, color, luminosity 等",
  },
  clipToLayer: bool,
};
const point = object(
  { horizontal: byte, vertical: byte },
  "horizontal",
  "vertical",
);
const curve = object(
  {
    channel: choose("Cmps", "Rd  ", "Grn ", "Bl  "),
    points: array(point, 2, 16),
  },
  "channel",
  "points",
);
const hslChannels = object({
  red: signed,
  orange: signed,
  yellow: signed,
  green: signed,
  aqua: signed,
  blue: signed,
  purple: signed,
  magenta: signed,
});

const adjustmentFields: Record<string, Field> = {
  kind: choose(
    "curves",
    "colorBalance",
    "hueSaturation",
    "brightnessContrast",
    "levels",
    "vibrance",
    "photoFilter",
    "solidColor",
  ),
  name: str,
  visible: bool,
  ...appearance,
  curves: array(curve, 1, 4),
  shadows: balance,
  midtones: balance,
  highlights: balance,
  preserveLuminosity: bool,
  hue: num(-180, 180, "integer"),
  saturation: signed,
  lightness: signed,
  colorize: bool,
  brightness: num(-150, 150, "integer"),
  contrast: num(-50, 100, "integer"),
  inputBlack: byte,
  gamma: num(0.1, 9.99),
  inputWhite: byte,
  outputBlack: byte,
  outputWhite: byte,
  vibrance: signed,
  colorHex: str,
  density: num(1, 100, "integer"),
};

const manageLayerFields: Record<string, Field> = {
  ...target,
  action: choose(
    "select",
    "rename",
    "set",
    "visible",
    "opacity",
    "blendMode",
    "clipToLayer",
    "translate",
    "moveTo",
    "scale",
    "align",
    "reorder",
    "duplicate",
    "createGroup",
    "stampVisible",
    "convertToSmartObject",
    "rasterize",
    "delete",
  ),
  name: str,
  ...appearance,
  visible: bool,
  dx: coordinate,
  dy: coordinate,
  x: coordinate,
  y: coordinate,
  percentX: num(0.1, 10000),
  percentY: num(0.1, 10000),
  align: choose("left", "centerX", "right", "top", "centerY", "bottom"),
  referenceLayerId: id,
  reorder: choose("front", "back", "above", "below"),
  targetLayerId: id,
};

const dimension = num(1, 300000, "integer");
const size = { width: dimension, height: dimension };
const position = { x: coordinate, y: coordinate };
const hex: Field = { type: "string", pattern: "^#[a-fA-F0-9]{6}$" };
const documentFields = {
  create: ["width", "height", "resolution", "fill", "colorHex", "depth", "name"],
  resizeCanvas: ["width", "height", "anchor", "colorHex"],
  resizeImage: ["width", "height", "resolution", "resample"],
  crop: ["x", "y", "width", "height", "deletePixels"],
  rotateCanvas: ["angle", "flip"],
  switchDocument: ["documentId", "name"],
  listDocuments: [],
  flatten: [],
};

const localToolArgs = object({
  toolId: str,
  presetId: str,
  workflowPath: str,
  profileId: str,
  prompt: str,
  params: str,
  fullReference: bool,
  layered: bool,
  referenceImages: {
    type: "object",
    additionalProperties: true,
    description:
      "次级参考图映射：键为参数名或 nodeId.field（如 2.image、衣服参考图，或 default 指首个次级图片口），值为本地绝对图片路径、ComfyUI input 文件名，或 ps:document / ps:layer:<layerId>",
  },
});
const pixelPoint = object({x:num(0,300000,"integer"), y:num(0,300000,"integer")}, "x", "y");
const relightLight = object({
  type: choose("point", "area", "directional", "spot"),
  x: num(0, 1),
  y: num(0, 1),
  z: num(0.05, 3),
  targetX: num(0, 1),
  targetY: num(0, 1),
  intensity: num(0, 3),
  color: hex,
  radius: num(0.1, 4),
  spotAngle: num(5, 85),
  spotBlend: num(0, 1),
  areaSize: num(0.1, 2),
  azimuth: num(-180, 180),
  elevation: num(-60, 85),
  skyMix: num(0, 1),
  specular: num(0, 1),
  roughness: num(0.05, 1),
});
const eyeMarker = object(
  { x: num(0, 1), y: num(0, 1), radius: num(0.005, 0.15) },
  "x",
  "y",
  "radius",
);
const catchlightField = object({
  shape: choose("off", "auto", "round", "box"),
  brightness: num(0, 2),
  size: num(0.05, 1),
  softness: num(0, 1),
});
const glowPin = array(num(-1, 1), 3, 3);
const brushFields = {
  points: array(pixelPoint,1,128), radius:num(1,600,"integer"),
  hardness:percent, opacity:num(1,100), separate:bool,
};
const definitions: Record<string, [string, string, Field]> = {
  ps_tool_catalog: [
    "查找可用工具",
    "按关键词查 Photoshop 与 Comfdex 全部工具名及用途。传 toolName 查询参数定义和示例，支持查询 ps_batch_play 的原生命令示例。",
    object({query:str, toolName:str}),
  ],
  ps_checkpoint: [
    "设置与还原修图检查点",
    "create 在当前文档创建本轮检查点，restore 传返回的 checkpointId 回退到此处。仅在确认需要撤销自己本轮操作且文档未被用户修改时还原。不会撤回导出文件和外部任务。",
    object({action:choose("create","restore"),checkpointId:id},"action"),
  ],
  ps_sample_colors: [
    "多点取色",
    "从可见合成图读取原画布像素坐标的 sRGB 色值和透明度，radius 为平均取样半径。支持一次传入最多 32 个跨全图任意位置的坐标（自动分块采样，无需拆成多次单点调用）。",
    object({points:array(pixelPoint,1,32),radius:num(0,64,"integer")},"points"),
  ],
  ps_retouch: [
    "局部精修画笔",
    "采样可见合成图并输出独立修图层，已有选区限制笔触。points 用原画布整数像素坐标，连续绘制或 separate=true 分开点涂。radius 为像素半径，hardness 和 opacity 为百分比。paint 传 colorHex，clone 仿制、heal 纹理修复传首点对应的 source，spotHeal 单点自动找邻近纹理。dodge 减淡、burn 加深。push 只传起点终点，pinch 收缩、bloat 膨胀只传中心点。smooth 柔化、sharpen 锐化和收缩膨胀可传 strength。操作后检查局部。",
    object({...brushFields,mode:choose("paint","dodge","burn","clone","heal","spotHeal","smooth","sharpen","push","pinch","bloat"),
      colorHex:hex,source:pixelPoint,strength:num(1,100),name:str},"mode","points","radius"),
  ],
  ps_mask_brush: [
    "蒙版画笔",
    "仅在指定图层已有的像素蒙版局部绘制。value 0 隐藏、255 显示。原画布整数像素坐标，radius 单位为像素，hardness 与 opacity 为百分比。保留笔触外蒙版和选区。",
    object({...brushFields,layerId:id,value:num(0,255,"integer")},"layerId","value","points","radius"),
  ],
  ps_transform: [
    "图层自由变换",
    "按图层中心变换。angle 为角度，percentX/Y 为百分比，dx/dy 为像素，flipX/Y 为翻转。默认在副本操作，duplicate=false 修改原层。有选区时请先确认并取消。",
    object({layerId:id,duplicate:bool,name:str,angle:num(-360,360),percentX:num(.1,2000),
      percentY:num(.1,2000),dx:coordinate,dy:coordinate,flipX:bool,flipY:bool},"layerId"),
  ],
  ps_perspective: [
    "局部透视变形",
    "将可见合成图或指定 layerId 的 source 矩形区域透视映射到 corners 四个画布像素角点（左上、右上、右下、左下凸四边形），输出到新图层。操作后自动复查目标区域。",
    object({
      source: object({x: num(0, 300000, "integer"), y: num(0, 300000, "integer"), ...size}, "x", "y", "width", "height"),
      corners: array(pixelPoint, 4, 4),
      layerId: id,
      name: str,
    }, "source", "corners"),
  ],
  ps_frequency_separation: [
    "高低频分离",
    "在 RGB 8/16 位无选区文档上盖印可见图，生成低频色调和线性光高频纹理两层。radius 是高斯模糊像素半径，按原图皮肤纹理选取。",
    object({radius:num(.1,150)},"radius"),
  ],
  ps_document: [
    "文档操作",
    "创建 RGB 画布、调整画布或图像、裁剪、旋转、列出或切换文档、拼合。create/resizeCanvas/crop 传像素宽高，crop 另传 x/y。resizeImage 只传一边时等比。旋转传 angle 或 flip，切换传 documentId 或唯一名称。solidColor 使用 colorHex。",
    object({
      action: choose(...Object.keys(documentFields)),
      ...size, ...position,
      resolution: { ...num(1, 2400), description: "像素/英寸，新建默认 72，缩放默认保持" },
      name: str, documentId: id,
      fill: { ...choose("white", "backgroundColor", "transparent", "solidColor"), default: "white" },
      colorHex: hex,
      depth: { ...num(8, 16, "integer"), enum: [8, 16], default: 8 },
      anchor: { ...choose("topLeft", "topCenter", "topRight", "middleLeft", "center", "middleRight",
        "bottomLeft", "bottomCenter", "bottomRight"), default: "center" },
      resample: { ...choose("automatic", "bicubicSharper", "bicubicSmoother", "bilinear", "nearestNeighbor"), default: "automatic" },
      deletePixels: { ...bool, default: true },
      angle: num(-360, 360), flip: choose("horizontal", "vertical"),
    }, "action"),
  ],
  ps_list_fonts: [
    "列出字体",
    "按字体名、字体家族、PostScript 名或设计风格词（如 宋体、黑体、衬线、无衬线、楷体、手写、等宽）检索本机已安装字体，返回 postScriptName 供文字工具使用。支持 queries 一次传多个 OR 关键词，或逗号分隔 query；默认按字族聚合返回以减少重复。",
    object({
      query: str,
      queries: array(str, 1, 16),
      limit: { ...num(1, 200, "integer"), default: 80 },
      groupByFamily: bool,
    }),
  ],
  ps_create_shape: [
    "创建矢量形状",
    "矩形、圆角矩形、椭圆传 x/y/width/height，直线传 x1/y1/x2/y2 和线宽 lineWeight。仅指定 strokeHex 时不填充，默认填充 #CCCCCC。单位像素。",
    object({
      kind: choose("rectangle", "roundedRectangle", "ellipse", "line"),
      ...position, width: num(0.1, 300000), height: num(0.1, 300000),
      radius: num(0, 150000), x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate,
      lineWeight: num(0.5, 200), fillHex: hex, strokeHex: hex,
      strokeWidth: { ...num(0.5, 200), default: 2 }, name: str, ...appearance,
    }, "kind"),
  ],
  ps_place_image: [
    "置入本地图片",
    "用本地绝对路径置入 PNG/JPEG/WebP/PSD/TIFF 智能对象。可传像素位置和尺寸。clipToLayerId 自动移至占位层上方并剪贴，默认使用该层边界。",
    object({
      filePath: str, ...position, ...size, clipToLayerId: id,
      fitMode: { ...choose("cover", "contain", "stretch"), default: "contain" },
      name: str, opacity: percent, blendMode: appearance.blendMode,
    }, "filePath"),
  ],
  ps_export_document: [
    "导出文档",
    "将文档导出为 JPG/PNG/PSD/WebP 到指定绝对路径，默认不覆盖同名文件（设 overwrite=true 可覆盖），quality 控制 JPG/WebP 质量。",
    object({
      format: choose("jpg", "png", "psd", "webp"), outputPath: str,
      quality: { ...num(1, 100, "integer"), default: 92 }, overwrite: { ...bool, default: false },
    }, "format", "outputPath"),
  ],
  ps_batch_play: [
    "执行 Photoshop ActionJSON",
    "按顺序执行 Photoshop ActionJSON 命令（每项含 _obj，支持 _target/枚举/单位/嵌套描述符），用于调用专用工具之外的任意 PS 高级功能；只读查询设 readOnly=true。",
    object({
      commands: array({ ...object({ _obj: str }, "_obj"), additionalProperties: true }, 1, 20),
      readOnly: { ...bool, default: false },
    }, "commands"),
  ],
  ps_inspect_scene: [
    "检查文档",
    "读取当前文档、选区、活动图层和最多 200 个嵌套图层及文字属性",
    object({}),
  ],
  ps_capture_preview: [
    "读取画面与局部细节",
    "默认画布，layerId 看单层。selection=true 取选区外接框，或用 region 指定画布像素矩形，不改变选区。长边默认 2048，maxSide 最高 2048，不放大小图。返回实际范围、预览尺寸和本轮 previewId，可在修改后用于对比。",
    object({
      layerId: id, selection: bool,
      region: object({x: num(0, 300000, "integer"), y: num(0, 300000, "integer"), ...size}, "x", "y", "width", "height"),
      maxSide: num(128, 2048, "integer"),
    }),
  ],
  ps_compare_preview: [
    "对比修图前后",
    "传修改前 ps_capture_preview 返回的 previewId，重新读取同文档、同图层或合成图的同一像素范围。按先前、当前顺序返回两张预览和变化数据，仅限本轮最近 4 次取图。不会切换历史状态。",
    object({previewId: id}, "previewId"),
  ],
  ps_match_color: [
    "自动追色",
    "将目标层匹配参考层、另一已打开的 Photoshop 文档（传 referenceDocumentId，支持不同尺寸/构图的跨文档全局调色参考，无需导出或置入），或隐藏目标后的合成图，生成可编辑剪贴调整层。mode 支持 precisionCurves（精准曲线，默认）、actionLayers（色彩平衡+亮度对比度）、deepMatch（吻君深度匹配，同文档局部蒙版精修，仅 PS 插件版可用）。",
    object({
      targetLayerId: id,
      referenceLayerId: id,
      referenceDocumentId: id,
      colorStrength: percent,
      toneStrength: percent,
      atmosphere: percent,
      mode: choose("precisionCurves", "actionLayers", "deepMatch"),
    }),
  ],
  ps_camera_raw: [
    "Camera Raw 调色",
    "对图层应用 Adobe Camera Raw 滤镜。默认转智能对象施加非破坏性智能滤镜；整图首次调色建议设 stampVisible=true 先盖印可见图层再调色。二次微调同一智能对象层时，请传上次返回的 layerId 并设 replaceSmartFilter=true（不传 stampVisible）以替换原智能滤镜，避免连续盖印多层。一次可同时调基本影调、HSL 8 色、分离色调、锐化降噪、颗粒与暗角。",
    object({
      ...target,
      asSmartFilter: bool,
      stampVisible: bool,
      replaceSmartFilter: bool,
      name: str,
      ...appearance,
      temperature: signed,
      tint: signed,
      exposure: num(-5, 5),
      contrast: signed,
      highlights: signed,
      shadows: signed,
      whites: signed,
      blacks: signed,
      texture: signed,
      clarity: signed,
      dehaze: signed,
      vibrance: signed,
      saturation: signed,
      hslHue: hslChannels,
      hslSaturation: hslChannels,
      hslLuminance: hslChannels,
      shadowHue: num(0, 360, "integer"),
      shadowSaturation: num(0, 100, "integer"),
      highlightHue: num(0, 360, "integer"),
      highlightSaturation: num(0, 100, "integer"),
      colorBalance: signed,
      sharpening: num(0, 150, "integer"),
      luminanceNoiseReduction: num(0, 100, "integer"),
      colorNoiseReduction: num(0, 100, "integer"),
      grainAmount: num(0, 100, "integer"),
      grainSize: num(0, 100, "integer"),
      grainRoughness: num(0, 100, "integer"),
      vignetteAmount: signed,
    }),
  ],
  ps_apply_filter: [
    "应用滤镜",
    "应用常用 Photoshop 原生滤镜（高斯模糊、动感模糊、表面模糊、高反差保留、USM 锐化、添加杂色）。默认转智能对象非破坏性施加；可设 stampVisible=true 先盖印副本（如高反差保留锐化可配合 overlay/softLight）。",
    object(
      {
        kind: choose(
          "gaussianBlur",
          "motionBlur",
          "surfaceBlur",
          "highPass",
          "unsharpMask",
          "addNoise",
        ),
        ...target,
        asSmartFilter: bool,
        stampVisible: bool,
        name: str,
        ...appearance,
        radius: num(0.1, 500),
        angle: num(-360, 360, "integer"),
        distance: num(1, 2000, "integer"),
        threshold: byte,
        amount: num(0.1, 500),
        distribution: choose("gaussian", "uniform"),
        monochromatic: bool,
      },
      "kind",
    ),
  ],
  ps_list_actions: [
    "读取 PS 动作",
    "列出 Photoshop 动作面板中所有动作集与动作名称（可用于发现用户已录制的第三方插件动作，如 Retouch4me、Portraiture、Nik、Neural Filters 等）。",
    object({}),
  ],
  ps_play_action: [
    "执行 PS 动作",
    "运行 Photoshop 动作面板中指定的动作（需先用 ps_list_actions 核对准确的 actionSet 和 actionName）。可选先选中目标图层。",
    object(
      {
        actionSet: str,
        actionName: str,
        ...target,
      },
      "actionSet",
      "actionName",
    ),
  ],
  ps_selection_mask: [
    "选区与蒙版",
    "控制选区与图层蒙版。rectSelection / ellipseSelection 用画布像素 x,y,width,height，polygonSelection 用 points 传 3 到 128 个轮廓点。形状选区可传 combine 替换、合并、减去或取交集。可继续羽化、扩展、收缩、添加蒙版。",
    object(
      {
        action: choose(
          "selectSubject",
          "selectSky",
          "selectAll",
          "deselect",
          "invertSelection",
          "feather",
          "expand",
          "contract",
          "rectSelection",
          "ellipseSelection",
          "polygonSelection",
          "addMask",
          "invertMask",
          "deleteMask",
        ),
        ...target,
        radius: num(0.1, 500),
        pixels: num(1, 500, "integer"),
        points: array(object(position, "x", "y"), 3, 128),
        combine: choose("replace", "add", "subtract", "intersect"),
        mode: choose(
          "revealSelection",
          "hideSelection",
          "revealAll",
          "hideAll",
        ),
        x: coordinate,
        y: coordinate,
        width: num(1, 300000),
        height: num(1, 300000),
      },
      "action",
    ),
  ],
  ps_add_adjustment_layer: [
    "添加调整层",
    "新建可编辑调整层。只传对应 kind 参数，颜色用 #RRGGBB，色彩平衡按青红、洋红绿、黄蓝顺序。",
    object({ ...adjustmentFields, targetLayerId: id }, "kind"),
  ],
  ps_edit_adjustment_layer: [
    "编辑调整层",
    "直接修改已有调整层或纯色填充层的参数、名称、不透明度、混合模式或剪贴状态，避免删掉重建。",
    object({ ...adjustmentFields, ...target }, "kind"),
  ],
  ps_layer_style: [
    "图层样式",
    "为文字或图形图层设置可编辑图层样式：投影 dropShadow、外发光 outerGlow、描边 stroke、渐变叠加 gradientOverlay，或 clearAll=true 清除样式。",
    object({
      ...target,
      clearAll: bool,
      dropShadow: object({
        colorHex: str,
        opacity: percent,
        angle: num(-180, 180, "integer"),
        distance: num(0, 500),
        size: num(0, 250),
        spread: percent,
      }),
      outerGlow: object({
        colorHex: str,
        opacity: percent,
        size: num(0, 250),
        spread: percent,
      }),
      stroke: object({
        colorHex: str,
        size: num(1, 250),
        opacity: percent,
        position: choose("outside", "inside", "center"),
      }),
      gradientOverlay: object({
        startHex: str,
        endHex: str,
        opacity: percent,
        angle: num(-180, 180, "integer"),
        blendMode: str,
      }),
    }),
  ],
  ps_edit_text_layer: [
    "编辑文字",
    "按 ID 或唯一名称修改文字，create=true 新建。字号、行距为点，位置为像素基线。font 为 PostScript 名称。",
    object({
      ...target,
      create: bool,
      contents: str,
      font: str,
      size: num(0.1, 1296),
      colorHex: str,
      leading: num(0.1, 5000),
      tracking: num(-1000, 10000, "integer"),
      justification: choose("left", "center", "right"),
      x: coordinate,
      y: coordinate,
    }),
  ],
  ps_manage_layer: [
    "管理图层",
    "用 action 指定操作。set 可同时设置属性，移动使用像素，缩放使用百分比。支持 stampVisible（盖印可见层）、convertToSmartObject、rasterize。align 默认相对画布，重排 above/below 需 targetLayerId。",
    object(manageLayerFields, "action"),
  ],
  ps_batch_layers: [
    "批量图层操作",
    "一次调用按顺序执行 1–20 条图层管理操作（格式同 ps_manage_layer），共享单次历史记录，显著减少工具调用步数。",
    object(
      {
        operations: array(object(manageLayerFields, "action"), 1, 20),
      },
      "operations",
    ),
  ],
  comfdex_list_capabilities: [
    "读取 Comfdex 能力",
    "列出全部本地工具（含二次打光、影视辉光、自然光雾、一键白棚、一键换衣等）、ComfyUI 服务器工作流、预设、云端图片模型。可传 toolId、presetId 或 workflowPath 查询详细参数、次级参考图口与分支。",
    object({ toolId: str, presetId: str, workflowPath: str }),
  ],
  comfdex_run_local_tool: [
    "本地修图与工作流",
    "运行内置工具（toolId）、已保存预设（presetId）或任意 ComfyUI 服务器工作流（workflowPath）并等候回贴。params 为参数名或 nodeId.field 到值的 JSON 对象字符串；referenceImages 可为一键换衣、多图编辑或自然光雾传入本地绝对图片路径、ComfyUI input 文件名或 ps:document / ps:layer:<id>；自然光雾等支持多输出的工作流可用 layered=true/false 切换分层或合成回贴。",
    localToolArgs,
  ],
  comfdex_check_workflow: [
    "运行前检查",
    "参数同本地修图（支持 toolId 含 relight/glow、presetId 或 workflowPath）。检查服务、当前分支的节点、模型选项、连接与输出，读取当前显存。不会提交任务或读取 PS 图像，不能预测显存峰值。",
    localToolArgs,
  ],
  comfdex_run_relight: [
    "二次打光",
    "对当前 Photoshop 文档运行 Comfdex 二次打光（MoGe-2 3D 几何估计 + 8/16 位无损客户端渲染），输出「Comfdex · 二次打光」图层组（正片叠底阴影层 + 滤色灯光层）。可设 1–6 盏灯（point/area/directional/spot）、环境光、法线/阴影强度、人像眼睛坐标与眼神光，reuseGeometry=true 可在同一文档复用上次几何分析。",
    object({
      lights: array(relightLight, 1, 6),
      ambient: num(0, 1.5),
      normalStrength: num(0, 2),
      depthEdge: num(0, 1),
      shadowStrength: num(0, 1),
      shadowSoftness: num(0, 1),
      eyes: array(eyeMarker, 1, 4),
      catchlight: catchlightField,
      reuseGeometry: bool,
    }),
  ],
  comfdex_run_glow: [
    "影视辉光",
    "对当前 Photoshop 文档运行 Comfdex 影视辉光（MoGe-2 景深遮挡 + 16-bit 镜头色散与体积光）。默认以「滤色」光效层无损回贴（screenLayer=false 输出合成层）。支持预设（cinematic/pro_mist/film_halation/atmospheric）、原图高光或识别灯光（可传 pins [[u,v,1|-1]]）、photo/cine/vintage 镜头模型，及 glow-ai-film 分支。",
    object({
      preset: choose("cinematic", "pro_mist", "film_halation", "atmospheric"),
      profileId: choose("glow-physical-16bit", "glow-ai-film"),
      source_mode: choose("highlights", "lamps"),
      lens_model: choose("photo", "cine", "vintage"),
      exposure: num(0, 2.5),
      threshold: num(0, 2),
      radius: num(10, 800),
      falloff: num(0.25, 2.5),
      spatial_depth: num(0, 1),
      surface: num(0, 1),
      volume: num(0, 1),
      dispersion: num(0, 1),
      glow_tint: hex,
      pins: array(glowPin, 1, 8),
      screenLayer: bool,
    }),
  ],
  comfdex_local_comfy: [
    "本机 ComfyUI 管理",
    "检查 ComfyUI 服务连接与显存（status）、扫描本机秋叶/ComfyUI 整合包（scan）、连接已运行的整合包（connect），或一键启动用户已保存的默认整合包（start）。无打开 PS 文档时也可调用；不会擅自启动用户未选定过的离线整合包。",
    object({ action: choose("status", "scan", "connect", "start"), root: str }, "action"),
  ],
  comfdex_run_cloud_image: [
    "云端生图",
    "调用已配置生图模型。useSelection=true 发送 PS 选区或整图；referenceImagePaths 可附带 1–5 张本地绝对图片路径作为多图参考；autoWrite=true 回贴新层（默认遵循自然校色设置，设 naturalColor=false 可关闭回贴追色）。",
    object(
      {
        prompt: str,
        useSelection: bool,
        autoWrite: bool,
        naturalColor: bool,
        aspectRatio: str,
        imageSize: str,
        serviceId: str,
        modelId: str,
        referenceImagePaths: array(str, 1, 5),
      },
      "prompt",
    ),
  ],
  web_search: [
    "联网搜索",
    "免 Key 检索公开网页资料（参考风格、色卡、角色/IP 考据、摄影调色参数、字体排版或 ComfyUI 节点资料）。",
    object({ query: str, count: num(1, 10, "integer") }, "query"),
  ],
  web_fetch: [
    "读取网页",
    "读取指定公开 HTTP/HTTPS 网页的正文文本，用于深入查阅 web_search 找到的参考页面。",
    object(
      { url: str, maxChars: num(500, 20000, "integer") },
      "url",
    ),
  ],
};

export const WEB_TOOL_NAMES = new Set(["web_search", "web_fetch"]);

export const agentTools: ToolDefinition[] = Object.entries(definitions).map(
  ([name, [, description, parameters]]) => ({
    name,
    description,
    parameters: { ...parameters },
  }),
);

export function getAgentTools(webEnabled: boolean): ToolDefinition[] {
  return webEnabled
    ? agentTools
    : agentTools.filter((t) => !WEB_TOOL_NAMES.has(t.name));
}

export const directActions = new Set(["transform","perspective","sample_colors","retouch","mask_brush","frequency_separation"]);

export function transformCommand(a:Record<string,any>) {
  const percent = (_value:number) => ({_unit:"percentUnit",_value});
  return {
    _obj:"transform", _target:[{_ref:"layer",_enum:"ordinal",_value:"targetEnum"}],
    freeTransformCenterState:{_enum:"quadCenterState",_value:"QCSAverage"},
    angle:{_unit:"angleUnit",_value:a.angle??0},
    width:percent((a.percentX??100)*(a.flipX?-1:1)),height:percent((a.percentY??100)*(a.flipY?-1:1)),
    offset:{_obj:"offset",horizontal:pixels(a.dx??0),vertical:pixels(a.dy??0)},
  };
}

export function frequencyCommand(layerId:number,sixteen:boolean) {
  return {_obj:"applyImageEvent",with:{
    _obj:"calculation",to:[{_ref:"channel",_enum:"channel",_value:"RGB"},{_ref:"layer",_id:layerId}],
    calculation:{_enum:"calculationType",_value:sixteen?"add":"subtract"},
    invert:sixteen,scale:2,offset:sixteen?0:128,
  }};
}

export function toolLabel(name: string) {
  return Object.prototype.hasOwnProperty.call(definitions, name)
    ? definitions[name][0]
    : name;
}

function validateManageOp(args: Record<string, unknown>, invalid: (key: string) => never) {
  const required: Record<string, string[]> = {
    rename: ["name"],
    translate: ["dx", "dy"],
    moveTo: ["x", "y"],
    scale: ["percentX", "percentY"],
    align: ["align"],
    reorder: ["reorder"],
    visible: ["visible"],
    opacity: ["opacity"],
    clipToLayer: ["clipToLayer"],
    blendMode: ["blendMode"],
  };
  for (const k of required[String(args.action)] ?? [])
    if (args[k] === undefined) invalid(k);
  if (["above", "below"].includes(String(args.reorder)) && !args.targetLayerId)
    invalid("targetLayerId");
  if (
    !["createGroup", "stampVisible"].includes(String(args.action)) &&
    !args.layerId &&
    !args.layerName
  )
    invalid("layerId");
}

function checkHex(value: unknown, key: string, invalid: (k: string) => never) {
  if (value !== undefined && !/^#?[0-9a-f]{6}$/i.test(String(value)))
    invalid(key);
}

export const posterActions = new Set([
  "document", "list_fonts", "create_shape", "place_image", "export_document", "batch_play",
]);

// One ActionJSON representation for both batchPlay and the desktop AM bridge.
type Descriptor = Record<string, any>;
const pixels = (_value: number) => ({ _unit: "pixelsUnit", _value });
function color(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  return { _obj: "RGBColor", red: n >> 16, grain: (n >> 8) & 255, blue: n & 255 };
}
function rectangle(a: Descriptor) {
  return {
    _obj: "rectangle", left: pixels(a.x), top: pixels(a.y),
    right: pixels(a.x + a.width), bottom: pixels(a.y + a.height),
  };
}

export function shapeCommand(a: Descriptor): Descriptor {
  const line = a.kind === "line";
  const point = (x: number, y: number) => ({ _obj: "paint", horizontal: pixels(x), vertical: pixels(y) });
  const shape: Descriptor = line
    ? { _obj: "line", start: point(a.x1, a.y1), end: point(a.x2, a.y2),
        width: pixels(a.lineWeight) }
    : { ...rectangle(a), _obj: a.kind === "ellipse" ? "ellipse" : "rectangle" };
  if (a.kind === "roundedRectangle") {
    const corner = pixels(Math.min(a.radius ?? 10, a.width / 2, a.height / 2));
    Object.assign(shape, { unitValueQuadVersion: 1, topLeft: corner, topRight: corner,
      bottomLeft: corner, bottomRight: corner });
  }
  const fill = (hex: string) => ({ _obj: "solidColorLayer", color: color(hex) });
  return {
    _obj: "make", _target: [{ _ref: "contentLayer" }],
    using: {
      _obj: "contentLayer", ...(a.name && { name: a.name }),
      type: fill(a.fillHex ?? a.strokeHex ?? "#CCCCCC"), shape,
      strokeStyle: {
        _obj: "strokeStyle", strokeStyleVersion: 2, strokeEnabled: !!a.strokeHex,
        fillEnabled: !!a.fillHex || !a.strokeHex,
        strokeStyleLineWidth: pixels(a.strokeWidth ?? 2),
        strokeStyleContent: fill(a.strokeHex ?? "#000000"),
      },
    },
  };
}

export function documentCommand(a: Descriptor): Descriptor {
  const dimensions = {
    ...(a.width && { width: pixels(a.width) }), ...(a.height && { height: pixels(a.height) }),
  };
  const resolution = { _unit: "densityUnit", _value: a.resolution ?? 72 };
  switch (a.action) {
    case "create": {
      const solid = a.fill === "solidColor";
      return {
        _obj: "make", _target: [{ _ref: "document" }],
        using: {
          _obj: "document", mode: { _class: "RGBColorMode" }, ...dimensions, resolution,
          depth: a.depth ?? 8, ...(a.name && { name: a.name }),
          fill: { _enum: "fill", _value: solid ? "color" : a.fill ?? "white" },
          ...(solid && { fillColor: color(a.colorHex ?? "#FFFFFF") }),
        },
      };
    }
    case "resizeCanvas": {
      const anchor = a.anchor ?? "center";
      return {
        _obj: "canvasSize", ...dimensions,
        horizontal: { _enum: "horizontalLocation", _value: anchor.endsWith("Left") ? "left" : anchor.endsWith("Right") ? "right" : "center" },
        vertical: { _enum: "verticalLocation", _value: anchor.startsWith("top") ? "top" : anchor.startsWith("bottom") ? "bottom" : "center" },
        ...(a.colorHex && {
          canvasExtensionColorType: { _enum: "canvasExtensionColorType", _value: "color" },
          canvasExtensionColor: color(a.colorHex),
        }),
      };
    }
    case "resizeImage":
      return {
        _obj: "imageSize", ...dimensions, ...(a.resolution && { resolution }),
        constrainProportions: !a.width || !a.height, scaleStyles: true,
        interfaceIconFrameDimmed: { _enum: "interpolationType", _value: !a.resample || a.resample === "automatic" ? "automaticInterpolation" : a.resample },
      };
    case "crop":
      return { _obj: "crop", to: rectangle(a), angle: { _unit: "angleUnit", _value: 0 }, delete: a.deletePixels ?? true };
    case "rotateCanvas": {
      const _target = [{ _ref: "document", _enum: "ordinal", _value: "targetEnum" }];
      return a.flip
        ? { _obj: "flip", _target, axis: { _enum: "orientation", _value: a.flip } }
        : { _obj: "rotate", _target, angle: { _unit: "angleUnit", _value: a.angle } };
    }
    case "flatten": return { _obj: "flattenImage" };
    default: throw new AppError("PS_DOCUMENT", "未知的文档操作。");
  }
}

export type ImageSourceKind =
  | { kind: "ps-document" }
  | { kind: "ps-layer"; layerId: number }
  | { kind: "local-path"; path: string }
  | { kind: "comfy-input"; name: string };

export function classifyImageSource(raw: string): ImageSourceKind {
  const value = raw.trim();
  if (!value || value.length > 2000 || value.includes("\0"))
    throw new AppError("AGENT_ARGS", "参考图来源无效。");
  if (/^ps:document$/i.test(value)) return { kind: "ps-document" };
  const layerMatch = /^ps:layer:([1-9]\d*)$/i.exec(value);
  if (layerMatch) return { kind: "ps-layer", layerId: Number(layerMatch[1]) };
  if (/^ps:/i.test(value))
    throw new AppError("AGENT_ARGS", "Photoshop 参考图请使用 ps:document 或 ps:layer:<图层ID>。");
  if (/^(?:[A-Za-z]:|[\\/])/.test(value)) {
    validateImagePath(value);
    return { kind: "local-path", path: value };
  }
  const normalized = value.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (
    segments.some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        /[\x00-\x1f<>:"|?*]/.test(s),
    ) ||
    !/\.(png|jpe?g|webp|tiff?)$/i.test(segments[segments.length - 1])
  ) {
    throw new AppError(
      "AGENT_ARGS",
      "参考图请使用本地绝对图片路径、ComfyUI input 图片名或 ps:document / ps:layer:<ID>。",
    );
  }
  return { kind: "comfy-input", name: normalized };
}

export function validateImagePath(path: string, format?: string) {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.replace(/^(?:[A-Za-z]:)?\//, "").split("/");
  const extension = /\.([a-z]+)$/i.exec(parts[parts.length - 1])?.[1].toLowerCase();
  if (
    path.startsWith("\\") || !/^(?:[A-Za-z]:)?\/[^/]/.test(normalized) ||
    parts.some(part => !part || /[. ]$|[\x00-\x1f<>:"|?*]|%[a-f0-9]{2}/i.test(part) ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part) ||
      /^(?:windows|system32|syswow64|program files(?: \(x86\))?|programdata|progra~\d+|system volume information|\$recycle\.bin)$/i.test(part)) ||
    /^\/(?:system|bin|sbin|etc|usr|dev|proc|library|applications|volumes\/[^/]+\/system)(?:\/|$)/i.test(normalized) ||
    !extension || !["png", "jpg", "jpeg", "webp", "psd", "tif", "tiff"].includes(extension) ||
    (format && format !== extension && !(format === "jpg" && extension === "jpeg"))
  )
    throw new AppError("AGENT_ARGS", "请使用本地非系统目录下的绝对图片路径，扩展名须匹配格式，不允许相对路径或 ..。");
}

// Block the string IDs and their legacy charID aliases. Paths and arbitrary
// actions can otherwise sidestep the placement/export and history boundaries.
const blockedEvents = new Set([
  "adobescriptautomationscripts", "javascript", "script", "scripts", "runscript",
  "open", "opn", "save", "saveas", "saveacopy", "saveforweb", "export", "expr",
  "exportselectionasfiletypepressed", "exportdocumentasfiletypepressed", "exportas",
  "quickexport", "quit", "close", "cls", "closeall", "revert", "rvrt", "purge", "prge",
  "place", "placeevent", "plc", "placedlayerrelinktofile", "placedlayerreplacecontents",
  "placedlayereditcontents", "placedlayerexportcontents", "play", "playaction", "print",
  "printonecopy", "undo", "redo", "previoushistorystate", "nexthistorystate",
]);
function validateCommands(args: Record<string, unknown>, invalid: (k: string) => never) {
  let count = 0;
  function visit(value: any, depth: number, writing: boolean) {
    if (++count > 50000 || depth > 48) invalid("commands");
    if (typeof value === "string") {
      if (value.includes("\0") || value.length > 20000) invalid("commands");
      return;
    }
    if (typeof value === "boolean" || Number.isFinite(value)) return;
    if (!value || typeof value !== "object") invalid("commands");
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1, writing);
      return;
    }
    for (const key of ["_ref", "_class", "_unit", "_enum", "_property", "_name"]) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key]))
        invalid("commands." + key);
    }
    if (value._unit !== undefined && !Number.isFinite(value._value)) invalid("commands._unit");
    if (value._enum !== undefined && typeof value._value !== "string") invalid("commands._enum");
    if (value._obj !== undefined) {
      const event = value._obj;
      if (typeof event !== "string" || !event.trim() ||
          blockedEvents.has(event.toLowerCase().replace(/[\s_$-]/g, "")))
        invalid("commands._obj");
    }
    if (writing && /^(?:document|\$Dcm |historyState|\$HstS|snapshotClass|\$SnpS|application|\$capp)$/i.test(value._ref ?? value._class)) {
      // A containing document reference may only denote the current document.
      if (value._ref !== "document" || value._enum !== "ordinal" ||
          value._value !== "targetEnum" || Object.keys(value).length !== 3)
        invalid("commands._ref");
    }
    for (const [key, child] of Object.entries(value)) {
      if (/^(?:__proto__|prototype|constructor|hasOwnProperty|_path|_rawData|_script|javaScript|javaScriptMessage|scriptPath|fileReference|\$jsCt|\$jsMs|_command)$/i.test(key) ||
          /[\x00-\x1f]/.test(key)) invalid(key);
      visit(child, depth + 1, writing);
    }
  }
  for (const command of args.commands as Record<string, any>[]) {
    if (command._target !== undefined &&
        (!Array.isArray(command._target) || !command._target.length ||
         !command._target.every((ref: any) => typeof ref?._ref === "string" || typeof ref?._class === "string")))
      invalid("commands._target");
    const query = command._obj === "get" || command._obj === "batchMultiGet";
    if (args.readOnly && !query) invalid("readOnly");
    if (!query && /^(?:document|\$Dcm )$/i.test(command._target?.[0]?._ref) &&
        /^(?:make|select|duplicate|delete|\$Mk  |\$slct|\$Dplc|\$Dlt )$/i.test(command._obj))
      invalid("commands._target");
    visit(command, 0, !query);
  }
}

// Provider tool schemas guide generation but cannot enforce the native bridge boundary.
export function validateTool(name: string, args: Record<string, unknown>) {
  const invalid = (key: string): never => {
    throw new AppError("AGENT_ARGS", "工具参数无效或缺失 · " + key);
  };
  function check(field: Field, value: any, key: string) {
    if (field.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value))
        invalid(key);
      for (const k of field.required ?? [])
        if (value[k] === undefined) invalid(k);
      for (const k of Object.keys(value)) {
        if (field.additionalProperties && k !== "_obj") continue;
        if (!Object.prototype.hasOwnProperty.call(field.properties, k))
          invalid(k);
        check(field.properties![k], value[k], k);
      }
    } else if (field.type === "array") {
      if (
        !Array.isArray(value) ||
        value.length < field.minItems! ||
        value.length > field.maxItems!
      )
        invalid(key);
      for (const item of value) check(field.items!, item, key);
    } else if (field.type === "integer" || field.type === "number") {
      if (
        !Number.isFinite(value) ||
        (field.enum && !field.enum.includes(value)) ||
        (field.type === "integer" && !Number.isInteger(value)) ||
        value < field.minimum! ||
        value > field.maximum!
      )
        invalid(key);
    } else if (
      typeof value !== field.type ||
      (field.enum && !field.enum.includes(value)) ||
      (typeof value === "string" &&
        ((field.pattern && !new RegExp(field.pattern).test(value)) || value.length > 20000 || value.includes("\0")))
    )
      invalid(key);
  }
  if (!Object.prototype.hasOwnProperty.call(definitions, name)) invalid(name);
  const local = name === "comfdex_run_local_tool" || name === "comfdex_check_workflow";
  const objectParams =
    local &&
    args.params &&
    typeof args.params === "object" &&
    !Array.isArray(args.params);
  check(
    definitions[name][2],
    objectParams ? { ...args, params: JSON.stringify(args.params) } : args,
    name,
  );
  if (
    local &&
    [args.toolId, args.presetId, args.workflowPath].filter(Boolean).length !== 1
  )
    invalid("toolId、presetId 或 workflowPath 必须且只能指定一个");
  if (
    name === "comfdex_list_capabilities" &&
    [args.toolId, args.presetId, args.workflowPath].filter(Boolean).length > 1
  )
    invalid("toolId / presetId / workflowPath 最多指定一个");
  if (local && args.referenceImages !== undefined) {
    const refs = args.referenceImages as Record<string, unknown>;
    const entries = Object.entries(refs);
    if (entries.length > 8) invalid("referenceImages");
    for (const [key, val] of entries) {
      if (!key.trim() || key.length > 200 || typeof val !== "string")
        invalid("referenceImages");
      classifyImageSource(val as string);
    }
  }
  if (name === "comfdex_run_glow" && args.pins !== undefined) {
    for (const pin of args.pins as number[][]) {
      const [u, v, sign] = pin;
      if (u < 0 || u > 1 || v < 0 || v > 1 || (sign !== 1 && sign !== -1))
        invalid("pins");
    }
  }
  if (name === "comfdex_run_cloud_image" && args.referenceImagePaths !== undefined) {
    for (const p of args.referenceImagePaths as string[]) validateImagePath(p);
  }
  if (name === "ps_capture_preview" && args.region && args.selection)
    invalid("region 与 selection 只能选一个");
  if (name === "ps_checkpoint" && (args.action==="restore") !== !!args.checkpointId)
    invalid("checkpointId");
  if (name === "ps_transform" && !args.angle && !args.dx && !args.dy && !args.flipX && !args.flipY &&
      (args.percentX??100)===100 && (args.percentY??100)===100) invalid("请指定变换参数");
  if (name === "ps_perspective") {
    const corners = args.corners as { x: number; y: number }[];
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4], c = corners[(i + 2) % 4];
      if ((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) <= 0) invalid("corners");
    }
  }
  if(name==="ps_retouch"){
    const mode=String(args.mode);
    const pts=args.points as {x:number;y:number}[];
    if((mode==="paint") !== !!args.colorHex) invalid("colorHex");
    if(["clone","heal"].includes(mode) !== !!args.source) invalid("source");
    if(["pinch","bloat","spotHeal"].includes(mode) && pts.length!==1) invalid("只传一个中心点");
    if(mode==="push" && (pts.length!==2 || Math.hypot(pts[1].x-pts[0].x,pts[1].y-pts[0].y)>Number(args.radius)
        || (pts[1].x===pts[0].x && pts[1].y===pts[0].y))) invalid("推移需两个不同点，距离不能超过半径");
    if(args.strength!==undefined && !["pinch","bloat","smooth","sharpen"].includes(mode)) invalid("strength");
  }
  checkHex(args.colorHex, "colorHex", invalid);
  if (name === "ps_document") {
    const action = args.action as keyof typeof documentFields;
    const allowed: string[] = documentFields[action];
    for (const key of Object.keys(args))
      if (key !== "action" && !allowed.includes(key)) invalid(key);
    if (["create", "resizeCanvas", "crop"].includes(action) && (!args.width || !args.height))
      invalid("width/height");
    if (action === "crop" && (args.x === undefined || args.y === undefined)) invalid("x/y");
    if (action === "resizeImage" && !args.width && !args.height) invalid("width 或 height");
    if (action === "rotateCanvas" && (args.angle !== undefined) === (args.flip !== undefined)) invalid("angle 或 flip");
    if (action === "switchDocument" && !!args.documentId === !!args.name) invalid("documentId 或 name");
    if (args.name !== undefined && !String(args.name).trim()) invalid("name");
    if (action === "create" && args.colorHex && args.fill !== "solidColor") invalid("fill");
  }
  if (name === "ps_create_shape") {
    const line = ["x1", "y1", "x2", "y2", "lineWeight"];
    const rect = ["x", "y", "width", "height"];
    const isLine = args.kind === "line";
    for (const k of isLine ? line : rect) if (args[k] === undefined) invalid(k);
    for (const k of isLine ? rect : line) if (args[k] !== undefined) invalid(k);
    if (args.kind !== "roundedRectangle" && args.radius !== undefined) invalid("radius");
    if (isLine && args.x1 === args.x2 && args.y1 === args.y2) invalid("x2/y2");
  }
  if (name === "ps_place_image") validateImagePath(String(args.filePath));
  if (name === "ps_export_document") validateImagePath(String(args.outputPath), String(args.format));
  if (name === "ps_batch_play") validateCommands(args, invalid);
  if (name === "ps_manage_layer") validateManageOp(args, invalid);
  if (name === "ps_batch_layers") {
    for (const op of args.operations as Record<string, unknown>[])
      validateManageOp(op, invalid);
  }
  if (
    name === "ps_edit_text_layer" &&
    !args.create &&
    !args.layerId &&
    !args.layerName
  )
    invalid("layerId");
  if (
    name === "ps_edit_adjustment_layer" &&
    !args.layerId &&
    !args.layerName
  )
    invalid("layerId");
  if (args.kind === "curves" && !args.curves) invalid("curves");
  if (
    (args.kind === "solidColor" || args.kind === "photoFilter") &&
    !args.colorHex
  )
    invalid("colorHex");
  if (name === "ps_selection_mask") {
    const a = String(args.action);
    if (args.combine && !["rectSelection", "ellipseSelection", "polygonSelection"].includes(a))
      invalid("combine");
    if (a === "polygonSelection") {
      const points = args.points as {x:number; y:number}[];
      if (!points || !points.some(p => p.x !== points[0].x || p.y !== points[0].y)) invalid("points");
      const first = points[0], next = points.find(p => p.x !== first.x || p.y !== first.y)!;
      if (!points.some(p => (p.x-first.x)*(next.y-first.y) !== (p.y-first.y)*(next.x-first.x))) invalid("points");
    } else if (args.points) invalid("points");
    if (a === "feather" && args.radius === undefined) invalid("radius");
    if ((a === "expand" || a === "contract") && args.pixels === undefined)
      invalid("pixels");
    if (
      (a === "rectSelection" || a === "ellipseSelection") &&
      (args.x === undefined ||
        args.y === undefined ||
        args.width === undefined ||
        args.height === undefined)
    )
      invalid("x/y/width/height");
  }
  if (name === "ps_layer_style") {
    if (!args.layerId && !args.layerName) invalid("layerId");
    const ds = args.dropShadow as Record<string, unknown> | undefined;
    const og = args.outerGlow as Record<string, unknown> | undefined;
    const st = args.stroke as Record<string, unknown> | undefined;
    const gr = args.gradientOverlay as Record<string, unknown> | undefined;
    checkHex(ds?.colorHex, "dropShadow.colorHex", invalid);
    checkHex(og?.colorHex, "outerGlow.colorHex", invalid);
    checkHex(st?.colorHex, "stroke.colorHex", invalid);
    checkHex(gr?.startHex, "gradientOverlay.startHex", invalid);
    checkHex(gr?.endHex, "gradientOverlay.endHex", invalid);
    if (!args.clearAll && !ds && !og && !st && !gr)
      invalid("dropShadow / outerGlow / stroke / gradientOverlay / clearAll");
  }
  if (name === "ps_play_action") {
    if (!String(args.actionSet ?? "").trim()) invalid("actionSet");
    if (!String(args.actionName ?? "").trim()) invalid("actionName");
  }
  if (name === "web_search" && !String(args.query ?? "").trim())
    invalid("query");
  if (name === "web_fetch" && !/^https?:\/\//i.test(String(args.url ?? "").trim()))
    invalid("url");
}

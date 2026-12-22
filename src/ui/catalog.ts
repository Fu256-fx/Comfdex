import type { SectionId, ServerWorkflow } from "../types";
export const sections: {
  id: SectionId;
  label: string;
  icon: string;
}[] = [
  {
    id: "basic",
    label: "基础编辑",
    icon: "layers",
  },
  {
    id: "workflow",
    label: "自定义工作流",
    icon: "workflow",
  },
  {
    id: "prompt",
    label: "AI Agent",
    icon: "chat",
  },
  {
    id: "cloud",
    label: "云端生图",
    icon: "cloud",
  },
];
export interface Tool {
  id: string;
  section: SectionId;
  name: string;
  description: string;
  note: string;
  icon: string;
  workflowNames?: string[];
}
export const tools: Tool[] = [
  {
    id: "cutout",
    section: "basic",
    name: "智能抠图",
    description: "分离主体与背景，保留透明输出。",
    note: "边缘细化 / 透明图层",
    icon: "cutout",
    workflowNames: ["Qwen一键抠图", "Qwen抠图"],
  },
  {
    id: "outpaint",
    section: "basic",
    name: "智能扩图",
    description: "按选区补全画面，保留选区外的原图。",
    note: "选区生成 / 区域外保护",
    icon: "expand",
    workflowNames: ["Qwen一键扩图"],
  },
  {
    id: "remove",
    section: "basic",
    name: "对象移除",
    description: "移除选区内的对象并修补背景。",
    note: "选区输入 / 内容修补",
    icon: "erase",
    workflowNames: ["Qwen一键移除", "QWEN选区物体移除"],
  },
  {
    id: "upscale",
    section: "basic",
    name: "超清增强",
    description: "放大画面并增强细节。",
    note: "800万像素 / 原图校色",
    icon: "upscale",
    workflowNames: ["SeedVR2无感超分_8MP"],
  },
  {
    id: "image-edit",
    section: "basic",
    name: "图像编辑",
    description: "根据选定模型和参考图编辑画面。",
    note: "FLUX3 / Qwen · 单图 / 多图",
    icon: "edit",
    workflowNames: ["Comfdex统一编辑_FLUX3_Qwen"],
  },
  {
    id: "relight",
    section: "basic",
    name: "二次打光",
    description: "拖动光源，实时预览光影并回贴到新图层。",
    note: "高斯泼溅 / 拖灯预览 / 高清缩放",
    icon: "relight",
    workflowNames: ["Comfdex_Qwen2.1二次打光"],
  },
  {
    id: "glow",
    section: "basic",
    name: "影视辉光",
    description: "从原图高光生成辉光，也可选用灯光识别模式，模拟空间受光、空气散射和镜头色散。",
    note: "体积光 / 光路遮挡 / 原图 16-bit",
    icon: "spark",
    workflowNames: ["Comfdex_影视辉光"],
  },
  {
    id: "atmosphere",
    section: "basic",
    name: "吻君 · 自然光雾",
    description: "吻君移植的景深雾与高光扩散。大图预览合成效果，节点模式可分层回贴。",
    note: "吻君 / 景深雾 / 分层滤色",
    icon: "studio",
    workflowNames: ["Comfdex_吻君自然光雾"],
  },
  {
    id: "white-studio",
    section: "basic",
    name: "吻君 · 一键白棚",
    description: "清理白棚和浅灰棚的污渍、褶皱与穿帮，保护人物和道具。",
    note: "全棚修匀 / 地面去污 / 电商白底",
    icon: "studio",
    workflowNames: ["Comfdex_吻君 一键白棚", "Comfdex_吻君一键白棚"],
  },
  {
    id: "outfit",
    section: "basic",
    name: "一键换衣",
    description: "选择服装参考图，再切回人物文档运行。可框选换衣区域。",
    note: "服装参考 / 2MP 或 4MP",
    icon: "outfit",
    workflowNames: ["一键换衣"],
  },
];
export function resolveToolWorkflow(
  tool: Tool,
  files: ServerWorkflow[],
): ServerWorkflow | undefined {
  for (const name of tool.workflowNames ?? []) {
    const matches = files.filter(
      (file) =>
        file.path
          .split("/")
          .pop()
          ?.replace(/\.json$/i, "")
          .toLowerCase() === name.toLowerCase(),
    );
    if (matches.length)
      return matches.find((file) => !file.path.includes("/")) ?? matches[0];
  }
  return undefined;
}
export const promptTemplates = [
  {
    id: "freeze-person",
    name: "冻结人物",
    text: `请结合当前参考图，将下列目标整理成详细、可直接交给图像编辑模型执行的中文提示词。

目标：冻结人物，人物部分保持原样，仅调整我指定的内容。
指定修改内容：【请在这里补充】

必须写入以下约束：
1. 锁定画面中的全部人物，包括身份、五官、表情、发型、发丝、肤质、体型、动作、手指、服装剪裁、颜色、纹理、图案、文字、饰品和道具，不重新设计或重新绘制人物。
2. 保持人物原有位置、大小、轮廓、透视、遮挡关系、受光和清晰度。禁止全局调色、磨皮、美颜、液化或更换服饰，以免改变锁定区域。
3. 只操作指定的对象或区域，其余部分保持原样。保护人物边缘和半透明发丝，不出现侵蚀、漏改、白边或重影。
4. 补全内容的材质、透视、光照、锐度和噪点应与周围画面一致；需要严格像素不变时，以原人物区域覆盖或遮罩合成完成保护。
5. 输出明确的修改范围、步骤、禁止修改项和检查标准。若指定内容尚未补充，只简短询问需要改什么，不自行增加改动。`,
  },
  {
    id: "freeze-background",
    name: "冻结背景",
    text: `请结合当前参考图，将下列目标整理成详细、可直接交给图像编辑模型执行的中文提示词。

目标：冻结背景，背景部分保持原样，仅调整我指定的内容。
指定修改内容：【请在这里补充】

必须写入以下约束：
1. 锁定原背景的构图、物体、建筑、地面、天空、纹理、颜色、光照、阴影、景深和透视，不替换背景、不增删环境元素、不改变镜头和裁切。
2. 只修改明确指定的人物或前景区域；未指明的人物特征、服饰、道具和文字仍保持原样，禁止全局滤镜、全局曝光或全局白平衡调整。
3. 保持人物与原背景的遮挡和位置关系。边缘处理不得改写相邻背景；需要修补人物原位置时，只补全此次修改真正暴露的最小区域。
4. 如需匹配环境，只在被允许的前景区域中调整受光、颜色和清晰度，不通过改变背景来迁就人物。需要严格像素不变时，以原背景覆盖或遮罩合成保护。
5. 输出修改范围、执行顺序、禁止项和背景前后检查标准。若指定内容尚未补充，只询问需要修改的内容。`,
  },
  {
    id: "blend-lighting",
    name: "人物溶图 · 只调光影",
    text: `请根据当前参考图生成一份详细的“人物融入背景”修图提示词，目标是消除贴图感，只匹配光影，不改变人物及服饰设计。

请先分析背景的主光方向、光源高度、软硬程度、色温、明暗对比、环境反射与地面接触关系，再给出人物局部调整步骤。
1. 锁定人物身份、五官、表情、姿势、身体比例、位置和轮廓；锁定服装的款式、剪裁、固有色、纹样、文字、褶皱结构、饰品、道具及材质细节。禁止换装、改造型、重绘纹样、磨皮或添加装饰。
2. 仅调整人物受光、局部曝光、光比、白平衡、环境映色、必要的边缘光与接触阴影，使其符合背景。衣服可以随真实受光改变明暗，但不能改变本来的颜色设计和纹理。
3. 保留背景原样；只在人物脚下或物体接触处的最小必要范围增加自然落影。阴影方向、软硬、透明度与环境一致，不出现悬浮、重复阴影或夸张光晕。
4. 对抠图边缘只处理色污染、白边和不自然的局部过渡，保留细发丝与半透明细节，不侵蚀轮廓。保持原图景深和清晰度关系，不通过强模糊遮掩接缝。
5. 逐项检查光向、色温、落地感和服饰细节。输出可直接执行的完整中文提示词，不虚构图片中未能确认的灯位或场景。`,
  },
  {
    id: "white-studio",
    name: "白色高亮背景棚",
    text: `请结合当前参考图，生成详细的“更换为白色高亮摄影棚背景”图像编辑提示词。

1. 将原背景替换为干净、明亮的白色无缝背景棚，使用平滑的墙地过渡或自然的白色棚拍空间。背景接近纯白，光线均匀柔和，不保留原环境杂物，不添加文字、标志或装饰。
2. 保留人物身份、五官、表情、发型、姿态、体型、服装剪裁、固有色、纹样、文字、饰品和道具，不改变构图、人物大小、位置及镜头透视。
3. 人物采用与白棚一致的柔和受光，仅进行必要的局部曝光和环境反射匹配。人物皮肤、白色衣服和高光仍要保留层次，禁止用整体过曝把人物和服饰细节冲掉。
4. 保留真实发丝和半透明边缘，清除原背景残色与白边，不出现硬切轮廓。脚下或接触面保留轻柔、方向合理的接触阴影，避免人物漂浮；不要生成镜面地板或额外倒影，除非另有要求。
5. 输出具体编辑步骤、人物保护规则、背景要求和验收标准；只更换背景与进行必要光影匹配，不新增与目标无关的改动。`,
  },
];

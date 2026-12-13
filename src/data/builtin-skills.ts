import sources from "./prompt-skills.json";
import { aestheticSkillSources } from "./aesthetic-skills";
import { parsePromptSkill, type PromptSkill } from "../core/prompt-chat";

const labels: Record<string, [string, string]> = {
  "xsq-general": ["通用修图", "把修图想法整理成清楚、可执行的提示词。"],
  "xsq-beauty": ["美颜修饰", "调整人像、肤质与妆容，保留人物特征。"],
  "xsq-meme": ["表情包创作", "构思表情、趣味画面和配文。"],
  "xsq-photographer": ["摄影指导", "设计构图、光线、镜头与画面质感。"],
  "xsq-prompt-optimizer": ["提示词优化", "检查已有提示词，补全细节与约束。"],
  "xsq-restorer": ["图片修复", "移除多余元素，修复破损与模糊，补全缺失内容。"],
  "xsq-scene-designer": ["场景设计", "设计背景、空间、天气与环境氛围。"],
  "xsq-style-master": ["风格转换", "调整画面风格、材质和艺术表现。"],
  "xsq-xiasanqi": ["专业提示词", "生成严谨的编辑指令，支持参数与多图要求。"],
};

export const aestheticSkills: PromptSkill[] = aestheticSkillSources.map((source) => ({
  ...parsePromptSkill(source.raw, source.filename, source.id),
  name: source.name,
  description: source.description,
  category: "aesthetic",
}));

export const promptBuiltinSkills: PromptSkill[] = sources.map((source) => ({
  ...parsePromptSkill(source.raw, source.filename, source.id),
  name: labels[source.id][0],
  description: labels[source.id][1],
  category: "prompt",
}));

export const builtinSkills: PromptSkill[] = [
  ...aestheticSkills,
  ...promptBuiltinSkills,
];

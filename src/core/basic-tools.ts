import type { BasicWorkflowSource } from "../types";
import { AppError } from "./errors";
import { parseWorkflow, parseWorkflowJson } from "./workflows";

export const basicToolIcons = {
  workflow: "工作流",
  spark: "魔法",
  image: "图像",
  camera: "摄影",
  cutout: "主体",
  mask: "蒙版",
  expand: "扩图",
  crop: "裁剪",
  erase: "擦除",
  upscale: "放大",
  edit: "修图",
  relight: "光照",
  outfit: "服装",
  layers: "图层",
  focus: "对焦",
  style: "风格",
  palette: "色盘",
  droplet: "色彩",
  sliders: "参数",
  brush: "画笔",
  wand: "特效",
  landscape: "背景",
  moon: "夜景",
  film: "胶片",
  grid: "网格",
  cloud: "云端",
} as const;

export const BASIC_TOOL_ICON = "workflow";
export const BASIC_TOOL_TITLE_LIMIT = 80;
export const BASIC_TOOL_NOTE_LIMIT = 120;

export function validateBasicToolSource(source: BasicWorkflowSource) {
  const graph = parseWorkflowJson(source.text) as {
    nodes?: unknown;
    links?: unknown;
  } | null;
  if (!Array.isArray(graph?.nodes)) {
    parseWorkflow(source.text);
    return;
  }
  if (!graph.nodes.length || !Array.isArray(graph.links))
    throw new AppError("WORKFLOW_UI_FORMAT", "节点画布格式为空或缺少连线。");
}

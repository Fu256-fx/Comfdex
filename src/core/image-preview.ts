import { AppError } from "./errors";
import { parseWorkflow } from "./workflows";
import type { ApiWorkflow } from "../types";

// Only the selected output's upstream graph is evaluated. Do not run unrelated
// exporters, and never forward a direct file path supplied by an imported file.
export function imagePreviewGraph(
  source: ApiWorkflow,
  input: string,
  output: string,
  preview: boolean,
) {
  const graph = parseWorkflow(JSON.stringify(source));
  if (
    !["LoadImage", "ComfdexLoadImage16"].includes(graph[input]?.class_type) ||
    !["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(graph[output]?.class_type)
  )
    throw new AppError("PREVIEW_NODE", "通用预览需指定图像输入和保存节点。");
  const images = graph[output].inputs.images;
  if (!Array.isArray(images))
    throw new AppError("PREVIEW_MISSING", "输出节点没有连接图像。");
  const selected: ApiWorkflow = {};
  const pending = [String(images[0])];
  while (pending.length) {
    const id = pending.pop()!;
    if (Object.prototype.hasOwnProperty.call(selected, id)) continue;
    const node = graph[id];
    if (
      !node ||
      id === output ||
      ["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(
        node.class_type,
      )
    )
      throw new AppError("PREVIEW_LINK", "所选输出含有不支持的连线。");
    if (node.class_type === "ComfdexLoadImage16") node.inputs.file_path = "";
    selected[id] = node;
    for (const v of Object.values(node.inputs))
      if (
        Array.isArray(v) &&
        v.length === 2 &&
        typeof v[0] === "string" &&
        Number.isInteger(v[1])
      )
        pending.push(v[0]);
  }
  if (!selected[input])
    throw new AppError("PREVIEW_LINK", "主图未连接到所选输出。");
  // PreviewImage writes a lossless, full-size temporary PNG. Avoid both
  // resizing the graph and invoking unrelated output nodes.
  const cls = preview ? "PreviewImage" : graph[output].class_type;
  selected[output] = {
    class_type: cls,
    inputs: {
      images,
      ...(cls === "PreviewImage" ? {} : {filename_prefix:"Comfdex/workflow"}),
      ...(cls === "ComfdexSaveImage16" ? {output_format:"png16",direct_output_path:""} : {}),
    },
  };
  return selected;
}

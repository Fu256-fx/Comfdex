export type SdpppValue = string | number | boolean | null;
export interface SdpppWidget {
  type?: string;
  inputType?: string;
  index: number;
  name?: string;
  outputType: string;
  value: SdpppValue;
  options?: {
    values?: (string | number)[];
    min?: number;
    max?: number;
    step?: number;
    slider?: boolean;
    multiline?: boolean;
    [key: string]: unknown;
  };
  uiWeight?: number;
}
export interface SdpppNode {
  id: string;
  title: string;
  type: string;
  hint?: string;
  widgets: SdpppWidget[];
}
export interface SdpppSnapshot {
  nodes: SdpppNode[];
  errors: string[];
  imageNodes: { id: string; title: string; mask: boolean }[];
  outputs: { id: string; title: string; type: string }[];
  canvasText: string;
}
export const SDPPP_RUNTIME_CHANNEL = "comfdex:sdppp:v1";
export type SdpppScope = "workflow" | "basic";

export function hasComfdexDeclaration(value: any): boolean {
  const descriptor = value?.extra?.comfdex;
  return (
    !!descriptor &&
    typeof descriptor === "object" &&
    ("controls" in descriptor || "profiles" in descriptor || "preview" in descriptor)
  );
}

export function isSdpppCanvas(value: any): boolean {
  if (!Array.isArray(value?.nodes)) return false;
  // An explicit Comfdex declaration owns the workflow's visible controls.
  // Invalid declarations must report an error through that loader as well.
  if (hasComfdexDeclaration(value)) return false;
  return value.nodes.some(
    (node: any) =>
      /^[#.]/.test(node.title ?? "") ||
      /sdppp|sd-ppp/i.test(node.type ?? "") ||
      Object.keys(node.properties ?? {}).some((key) => /sdppp/i.test(key)),
  );
}

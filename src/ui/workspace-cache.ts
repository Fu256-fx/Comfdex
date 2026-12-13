export interface WorkspaceStatus {
  path:string;
  bytes:number;
  count:number;
  chatFiles?:number;
  artifactBytes?:number;
  scripts?:number;
  agent?:number;
  runtime?:number;
}
export interface CacheReceipt extends WorkspaceStatus {
  scriptsRemoved?:number;
  previewsRemoved?:number;
  runtimeRemoved?:number;
  removed?:number;
  chatsRemoved?:number;
  serverRemoved?:number;
  warning?:string;
}
export function confirmCleanup() {
  return window.confirm("清理脚本、预览、工作流临时文件、图片、全部对话和草稿？对话中的回退入口也会移除。保留密钥、设置、预设和 SKILL。");
}
export function cleanupSummary(result:CacheReceipt) {
  const cached = (result.removed ?? 0) + (result.chatsRemoved ?? 0) + (result.serverRemoved ?? 0);
  return `已清理脚本文件 ${result.scriptsRemoved ?? 0} · 预览 ${result.previewsRemoved ?? 0} · 运行文件 ${result.runtimeRemoved ?? 0} · 缓存 ${cached}。${result.warning ?? ""}`;
}

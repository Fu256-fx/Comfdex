import type { LocalComfyPackage } from "../types";

// A new offline install must be selected explicitly before its Python can run.
export function quickPackage(packages: LocalComfyPackage[], savedRoot?: string) {
  if (savedRoot) return packages.find(item => item.root.toLowerCase() === savedRoot.toLowerCase());
  const active = packages.filter(item => item.status === "online" || item.status === "starting");
  return active.length === 1 ? active[0] : undefined;
}

export const packageStatus = {
  online: "已运行",
  starting: "启动中",
  offline: "未启动",
  occupied: "端口占用",
};

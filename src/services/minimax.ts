export type MiniMaxRegion = "cn" | "global";
export function miniMaxRegion(baseUrl: string): MiniMaxRegion | undefined {
  try {
    const url = new URL(baseUrl);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/v1\/?$/.test(url.pathname)
    )
      return undefined;
    if (["api.minimax.cn", "api.minimaxi.com"].includes(url.hostname))
      return "cn";
    if (url.hostname === "api.minimax.io") return "global";
  } catch {
    /* Unsaved addresses are validated by the API center. */
  }
  return undefined;
}
export function miniMaxBaseUrl(region: MiniMaxRegion): string {
  return region === "cn"
    ? "https://api.minimax.cn/v1"
    : "https://api.minimax.io/v1";
}
export function miniMaxAuthHint(baseUrl: string): string {
  const region = miniMaxRegion(baseUrl);
  if (!region) return "";
  return region === "global"
    ? "当前为 MiniMax 国际站。国内站 Key 请切换到国内站；请同时核对 Key 是否有效、订阅 Key 与按量 Key 是否选对。"
    : "当前为 MiniMax 国内站。请使用国内站创建的有效 Key，并核对订阅 Key 与按量 Key 是否选对。";
}

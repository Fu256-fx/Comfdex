import { AppError } from "./errors";
import type { NativeWindowSize, NativeWindowTheme } from "../types";

export const NATIVE_WINDOW_CHANNEL = "comfdex:native-window:v1";

// Allow only literal path segments. Escapes, queries and fragments have no role
// in a studio entry point and can be interpreted differently by intermediaries.
export function isStudioPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 1024 &&
    /^\/(?:extensions|comfdex)\/(?:[a-zA-Z0-9_~.-]+\/)*[a-zA-Z0-9_~.-]+\/?$/.test(path) &&
    !path.split("/").some((part) => part === "." || part.includes(".."));
}

export function isNativeNodeId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_.:-]{1,1000}$/.test(id) &&
    !["__proto__", "constructor", "prototype"].includes(id);
}

export function isWindowSize(size: unknown): size is NativeWindowSize {
  const value = size as NativeWindowSize | undefined;
  return !!value && typeof value === "object" &&
    [value.width, value.height].every((n) => Number.isInteger(n) && n > 0 && n <= 8192);
}

const color = (value: unknown): value is string =>
  typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);

export function nativeWindowTheme(theme?: Partial<NativeWindowTheme>): NativeWindowTheme {
  return {
    background: color(theme?.background) ? theme.background : "#11141b",
    foreground: color(theme?.foreground) ? theme.foreground : "#eef2f8",
    accent: color(theme?.accent) ? theme.accent : "#629cfa",
    dark: theme?.dark !== false,
  };
}

export function nativeWindowOrigin(value: unknown): string {
  const match = typeof value === "string" && /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535)
    throw new AppError("NATIVE_WINDOW_ORIGIN", "原生窗口需要配置带端口的本机 ComfyUI 地址。");
  return `http://${match[1]}:${Number(match[2])}`;
}

export function isNativeWindowUrl(value: string, origin: string, websocket = false): boolean {
  try {
    const url = new URL(value);
    const target = new URL(origin);
    if (url.username || url.password || url.host !== target.host ||
      (url.protocol !== "http:" && !(websocket && url.protocol === "ws:"))) return false;
    // Reject encoded separators, dot segments and double encoding to avoid
    // bypasses when a server or router decodes and normalizes the path again.
    if (/%(?:25|2e|2f|5c)/i.test(url.pathname)) return false;
    return !/\/manager\/reboot(?:\/|$)/i.test(decodeURIComponent(url.pathname));
  } catch {
    return false;
  }
}

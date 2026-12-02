import type { ApiService } from "./api-center";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const LEGACY_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

export function isDeepSeekEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "api.deepseek.com" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ["", "/", "/v1", "/v1/"].includes(url.pathname)
    );
  } catch {
    return false;
  }
}

export function defaultDeepSeekService(): ApiService {
  return {
    id: "deepseek-default",
    name: "DeepSeek",
    baseUrl: DEEPSEEK_BASE_URL,
    protocol: "openai-compatible",
    models: [],
  };
}

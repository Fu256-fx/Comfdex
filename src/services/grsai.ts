import type { ApiModel, ApiService } from "./api-center";

// GRS official model directory and announcements checked 2026-11-08.
export const grsGptModels: ApiModel[] = [
  "gpt-image-2.5",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
  "gpt-image-2.6",
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
].map((id) => ({
  id,
  label: /^gpt-image-2\.6-(sunburst|flare)$/.test(id) ? `${id} · GIF` : id,
  capabilities: ["image-generate"],
}));
export const grsModels: ApiModel[] = [
  "nano-banana-2",
  "nano-banana-pro",
  "nano-banana",
  "nano-banana-fast",
  "nano-banana-2-cl",
  "nano-banana-2-2k-cl",
  "nano-banana-2-4k-cl",
  "nano-banana-2.1",
  "nano-banana-pro-vt",
  "nano-banana-pro-cl",
  "nano-banana-pro-vip",
  "nano-banana-pro-4k-vip",
]
  .map((id): ApiModel => ({ id, label: id, capabilities: ["image-generate"] }))
  .concat(grsGptModels);

export function defaultGrsService(): ApiService {
  return {
    id: "grsai-default",
    name: "GRS 云端生图",
    baseUrl: "https://grsaiapi.com/v1",
    protocol: "grsai",
    models: grsModels.map((model) => ({
      ...model,
      capabilities: [...model.capabilities],
    })),
  };
}

export interface GrsTask {
  id: string;
  status: "running" | "succeeded" | "failed" | "violation";
  progress?: number;
  results?: { url?: string; dataUrl?: string }[];
  error?: unknown;
  failure_reason?: unknown;
}

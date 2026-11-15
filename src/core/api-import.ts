import type { ApiCapability } from "../services/api-center";
import { validateApiService } from "../services/api-center";
import { createUuid } from "./id";
import { AppError } from "./errors";

export function parseApiServiceImport(text: string) {
  if (typeof text !== "string" || text.length > 1024 * 1024)
    throw new AppError("API_IMPORT", "服务配置文件最多 1 MB。");
  let data: any;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new AppError("API_IMPORT", "服务配置需要有效的 JSON 文件。");
  }
  const raw = data?.service ?? data;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.models))
    throw new AppError(
      "API_IMPORT",
      "服务配置需要 name、baseUrl、protocol 和 models 列表。",
    );
  const types: Record<string, ApiCapability[]> = {
    llm: ["chat"],
    chat: ["chat"],
    vision: ["chat", "vision"],
    image: ["image-generate"],
    "image-generate": ["image-generate"],
    "image-edit": ["image-edit"],
  };
  const service = validateApiService({
    id: raw.id ?? createUuid(),
    name: raw.name,
    baseUrl: raw.baseUrl ?? raw.base_url,
    protocol: raw.protocol ?? "openai-compatible",
    preferredModelId: raw.preferredModelId,
    models: raw.models.map((model: any) =>
      typeof model === "string"
        ? { id: model, label: model, capabilities: [] }
        : {
            id: model?.id,
            label: model?.label ?? model?.id,
            capabilities: model?.capabilities ?? types[model?.type] ?? [],
          },
    ),
  });
  const key = data?.key ?? raw.apiKey ?? raw.key;
  if (
    key !== undefined &&
    (typeof key !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(key.trim()))
  )
    throw new AppError("API_CREDENTIAL", "服务配置中的 Key 格式不正确。");
  return { service, ...(key !== undefined ? { key: key.trim() } : {}) };
}

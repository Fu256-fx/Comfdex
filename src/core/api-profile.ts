import type {
  ApiCapability,
  ApiModel,
  ApiService,
} from "../services/api-center";
import { validateApiService } from "../services/api-center";
import { createUuid } from "./id";

export type ModelPurpose = "chat" | "image-generate" | "image-edit";
export function selectedModel(service: ApiService): ApiModel | undefined {
  return (
    service.models.find((model) => model.id === service.preferredModelId) ??
    service.models.find((model) => model.capabilities.includes("chat")) ??
    service.models[0]
  );
}
export function modelPurpose(
  model: ApiModel | undefined,
  service: ApiService,
): ModelPurpose {
  if (model?.capabilities.includes("chat")) return "chat";
  if (
    model?.capabilities.includes("image-edit") &&
    !model.capabilities.includes("image-generate")
  )
    return "image-edit";
  return service.protocol === "grsai" ||
    model?.capabilities.includes("image-generate")
    ? "image-generate"
    : "chat";
}
export function newApiService(): ApiService {
  return {
    id: createUuid(),
    name: "",
    baseUrl: "",
    protocol: "openai-compatible",
    models: [],
  };
}
export function prepareApiProfile(
  service: ApiService,
  modelId: string,
  purpose: ModelPurpose,
  vision: boolean,
): ApiService {
  const id = modelId.trim();
  const previous = service.models.find((model) => model.id === id);
  const capabilities = new Set<ApiCapability>(previous?.capabilities ?? []);
  capabilities.add(purpose);
  if (purpose === "chat") {
    if (vision) capabilities.add("vision");
    else capabilities.delete("vision");
  }
  const models = id
    ? [
        ...service.models.filter((model) => model.id !== id),
        { id, label: previous?.label ?? id, capabilities: [...capabilities] },
      ]
    : service.models;
  return validateApiService({
    ...service,
    name:
      service.name.trim() ||
      (() => {
        try {
          return new URL(service.baseUrl).hostname;
        } catch {
          return "API 服务";
        }
      })(),
    models,
    ...(id ? { preferredModelId: id } : {}),
  });
}

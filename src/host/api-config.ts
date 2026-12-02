import type { StoredState } from "../types";
import { AppError } from "../core/errors";
import {
  validateApiService,
  credentialStorageKey,
} from "../services/api-center";
import { miniMaxRegion } from "../services/minimax";
import {
  decodeStoredCredential,
  readServiceCredential,
  readStoredCredential,
} from "../services/credentials";

export async function configureApi(
  payload: any,
  dependencies: {
    load: () => Promise<StoredState>;
    save: (state: StoredState) => Promise<void>;
    secureStorage: any;
  },
) {
  const service = validateApiService(payload?.service);
  const state = await dependencies.load();
  const previous = state.apiServices.find((item) => item.id === service.id);
  if (!previous && state.apiServices.length >= 31)
    throw new AppError(
      "API_LIMIT",
      "最多保存 31 个服务，请先删除不再使用的服务。",
    );
  const targetKey = credentialStorageKey(service.id, service.baseUrl);
  const oldKey = previous
    ? credentialStorageKey(previous.id, previous.baseUrl)
    : undefined;
  const secure = dependencies.secureStorage;
  async function read(key: string | undefined) {
    if (!key) return undefined;
    try {
      return await readStoredCredential(secure, key);
    } catch {
      return undefined;
    }
  }
  const previousTarget = await read(targetKey);
  const previousSecret =
    oldKey === targetKey ? previousTarget : await read(oldKey);
  let replacement: any;
  if (payload?.key !== undefined) {
    if (
      typeof payload.key !== "string" ||
      !/^[\x21-\x7e]{1,8192}$/.test(payload.key.trim())
    )
      throw new AppError(
        "API_CREDENTIAL",
        "请输入有效的 Key，不包含空格或换行。",
      );
    replacement = payload.key.trim();
  } else if (previous && oldKey !== targetKey) {
    const officialSwitch =
      previous.protocol === "openai-compatible" &&
      service.protocol === "openai-compatible" &&
      miniMaxRegion(previous.baseUrl) &&
      miniMaxRegion(service.baseUrl);
    if (officialSwitch && previousSecret !== undefined)
      replacement = previousSecret;
    else if (previousTarget === undefined)
      throw new AppError(
        "API_CREDENTIAL",
        "地址已更改，请填写这个地址的 Key，再保存或测试。",
      );
  }
  const next: StoredState = {
    ...state,
    config: {
      ...state.config,
      ...(payload?.enableCloud === true ? { localOnly: false } : {}),
    },
    apiServices: previous
      ? state.apiServices.map((item) =>
          item.id === service.id ? service : item,
        )
      : [...state.apiServices, service],
  };
  try {
    if (replacement !== undefined) {
      await secure.setItem(targetKey, replacement);
      if (
        decodeStoredCredential(await secure.getItem(targetKey)) !== replacement
      )
        throw new AppError(
          "API_CREDENTIAL",
          "Key 保存验证失败，请重载插件后重新保存。",
        );
    }
    await dependencies.save(next);
  } catch (failure) {
    // saveState may already have removed a credential belonging to the previous endpoint.
    if (oldKey && previousSecret !== undefined)
      await secure.setItem(oldKey, previousSecret);
    if (replacement !== undefined) {
      if (previousTarget !== undefined)
        await secure.setItem(targetKey, previousTarget);
      else await secure.removeItem(targetKey);
    }
    throw failure;
  }
  return {
    state: next,
    service,
    hasKey:
      replacement !== undefined ||
      (await readServiceCredential(secure, service)) !== undefined,
  };
}

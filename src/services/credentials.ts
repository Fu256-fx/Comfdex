import { AppError } from "../core/errors";
import { credentialStorageKey } from "./api-center";
import type { ApiService } from "./api-center";
import { DEEPSEEK_BASE_URL, LEGACY_DEEPSEEK_BASE_URL } from "./deepseek";

export function decodeStoredCredential(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else {
    let bytes: Uint8Array;
    if (
      value instanceof ArrayBuffer ||
      Object.prototype.toString.call(value) === "[object ArrayBuffer]"
    )
      bytes = new Uint8Array(value as ArrayBuffer);
    else if (ArrayBuffer.isView(value))
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (
      Array.isArray(value) &&
      value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    )
      bytes = new Uint8Array(value);
    else
      throw new AppError(
        "API_CREDENTIAL",
        "保存的 Key 无法读取，请在该服务中重新保存 Key。",
      );
    if (bytes.length > 8192)
      throw new AppError(
        "API_CREDENTIAL",
        "保存的 Key 格式不正确，请重新保存。",
      );
    text = String.fromCharCode(...bytes);
  }
  if (!/^[\x21-\x7e]{1,8192}$/.test(text.trim()))
    throw new AppError(
      "API_CREDENTIAL",
      "该服务尚未保存有效的 Key，请在模型服务中重新填写并保存。",
    );
  return text.trim();
}

export async function readStoredCredential(
  secure: any,
  id: string,
): Promise<string | undefined> {
  try {
    return decodeStoredCredential(await secure.getItem(id));
  } catch {
    return undefined;
  }
}

function serviceCredentialKeys(service: ApiService): string[] {
  const keys = [credentialStorageKey(service.id, service.baseUrl)];
  if (
    service.protocol === "openai-compatible" &&
    service.baseUrl === DEEPSEEK_BASE_URL
  )
    keys.push(credentialStorageKey(service.id, LEGACY_DEEPSEEK_BASE_URL));
  return keys;
}

export async function readServiceCredential(secure: any, service: ApiService) {
  for (const key of serviceCredentialKeys(service)) {
    const credential = await readStoredCredential(secure, key);
    if (credential !== undefined) return credential;
  }
}

export async function removeServiceCredential(secure: any, service: ApiService) {
  for (const key of serviceCredentialKeys(service).reverse()) {
    try {
      await secure.getItem(key);
    } catch {
      continue;
    }
    await secure.removeItem(key);
  }
}

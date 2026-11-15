import { AppError } from "../core/errors";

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

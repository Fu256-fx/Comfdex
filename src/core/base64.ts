const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const codes = Uint8Array.from(alphabet, char => char.charCodeAt(0));
const paddingCode = "=".charCodeAt(0);

export function encodeBase64(bytes: Uint8Array): string {
  // UXP has no Node Buffer. Convert bounded chunks to strings so multi-MB
  // images don't retain millions of tiny concatenated strings until join().
  const chunks: string[] = [];
  const chunk = new Uint8Array(Math.min(8192, Math.ceil(bytes.length / 3) * 4));
  let offset = 0;
  for (let i = 0; i < bytes.length; i += 3) {
    const v =
      (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    chunk[offset++] = codes[v >>> 18];
    chunk[offset++] = codes[(v >>> 12) & 63];
    chunk[offset++] = i + 1 < bytes.length ? codes[(v >>> 6) & 63] : paddingCode;
    chunk[offset++] = i + 2 < bytes.length ? codes[v & 63] : paddingCode;
    if (offset === chunk.length) {
      chunks.push(Reflect.apply(String.fromCharCode, null, chunk));
      offset = 0;
    }
  }
  if (offset) chunks.push(Reflect.apply(String.fromCharCode, null, chunk.subarray(0, offset)));
  return chunks.join("");
}

export function decodeBase64(
  value: string,
  maxBytes = 100 * 1024 * 1024,
): Uint8Array {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(maxBytes / 3) * 4 + 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value) ||
    value.length % 4 === 1
  )
    throw new Error("图片 Base64 格式或大小不正确。");
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (padding && value.length % 4 !== 0)
    throw new Error("图片 Base64 填充格式不正确。");
  const length = Math.floor((value.length * 3) / 4) - padding;
  if (!length || length > maxBytes)
    throw new Error("图片数据为空或超过大小限制。");
  const lookup = new Int16Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i++) lookup[alphabet.charCodeAt(i)] = i;
  const output = new Uint8Array(length);
  let offset = 0;
  for (let i = 0; i < value.length; i += 4) {
    const a = lookup[value.charCodeAt(i)],
      b = lookup[value.charCodeAt(i + 1)];
    const c =
      value[i + 2] && value[i + 2] !== "="
        ? lookup[value.charCodeAt(i + 2)]
        : 0;
    const d =
      value[i + 3] && value[i + 3] !== "="
        ? lookup[value.charCodeAt(i + 3)]
        : 0;
    const bits = (a << 18) | (b << 12) | (c << 6) | d;
    if (offset < length) output[offset++] = (bits >>> 16) & 255;
    if (offset < length) output[offset++] = (bits >>> 8) & 255;
    if (offset < length) output[offset++] = bits & 255;
  }
  return output;
}

import { deflateSync } from "node:zlib";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
const pluginDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../Comfdex",
);
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, bytes) {
  const name = Buffer.from(type),
    out = Buffer.alloc(12 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  name.copy(out, 4);
  bytes.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, bytes])), 8 + bytes.length);
  return out;
}
const manifest = JSON.parse(
  await readFile(path.join(pluginDir, "manifest.json"), "utf8"),
);
const icons = manifest.icons.map((icon) => [icon.path, icon.width]);
for (const entry of manifest.entrypoints) {
  for (const icon of entry.icons ?? []) {
    const { dir, name, ext } = path.parse(icon.path);
    icons.push([icon.path, icon.width]);
    for (const scale of icon.scale ?? [1]) {
      icons.push([
        path.join(dir, `${name}@${scale}x${ext}`),
        Math.round(icon.width * scale),
      ]);
    }
  }
}
for (const [filename, size] of icons) {
  const rowBytes = size * 4 + 1,
    raw = Buffer.alloc(size * rowBytes);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) * 32) / size,
        v = ((y + 0.5) * 32) / size;
      let rgba = [0, 0, 0, 0];
      if (u >= 2 && u < 16 && v >= 2 && v < 30) rgba = [108, 159, 255, 255];
      if (
        u >= 19 &&
        v >= 2 &&
        u <= 30 &&
        v <= 13 &&
        (u - 19) ** 2 + (v - 13) ** 2 <= 121
      )
        rgba = [144, 183, 255, 255];
      if ((u - 24.5) ** 2 + (v - 24.5) ** 2 <= 5.5 ** 2)
        rgba = [230, 187, 90, 255];
      Buffer.from(rgba).copy(raw, y * rowBytes + 1 + x * 4);
    }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  const output = path.join(pluginDir, filename);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(
    output,
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

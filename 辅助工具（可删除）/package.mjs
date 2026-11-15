import { zipSync } from "fflate";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const out = path.join(here, "交付归档");
await mkdir(out, { recursive: true });
async function collect(directory, prefix = "", files = {}) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (
      ["node_modules", ".git", "临时", "交付归档"].includes(entry.name) ||
      entry.name.startsWith(".env") ||
      entry.name.endsWith(".log")
    )
      continue;
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(full, name, files);
    else if (entry.isFile()) files[name] = new Uint8Array(await readFile(full));
  }
  return files;
}
const plugin = await collect(path.join(root, "Comfdex"));
plugin["README.md"] = new Uint8Array(
  await readFile(path.join(root, "README.md")),
);
// Keep local backups, generated evidence, user data and old archives out of source distributions.
const source = {};
for (const directory of [
  "src",
  "Comfdex",
  "comfyui-extension",
  "assets",
  "docs",
  ".github",
])
  await collect(path.join(root, directory), directory, source);
for (const name of [
  "README.md",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  ".gitignore",
  ".gitattributes",
])
  source[name] = new Uint8Array(await readFile(path.join(root, name)));
for (const entry of await readdir(here, { withFileTypes: true })) {
  if (
    entry.isFile() &&
    (entry.name.endsWith(".mjs") ||
      ["package.json", "package-lock.json", "tsconfig.json"].includes(
        entry.name,
      ))
  )
    source[`辅助工具（可删除）/${entry.name}`] = new Uint8Array(
      await readFile(path.join(here, entry.name)),
    );
}
await collect(path.join(here, "测试"), "辅助工具（可删除）/测试", source);
const manifest = JSON.parse(
  Buffer.from(plugin["manifest.json"]).toString("utf8"),
);
const artifacts = [];
for (const [suffix, files] of [
  ["dev", plugin],
  ["source", source],
]) {
  const name = `Comfdex-${manifest.version}-${suffix}.zip`;
  const bytes = zipSync(files, { level: 9 });
  await writeFile(path.join(out, name), bytes);
  artifacts.push({
    filename: name,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    files: Object.keys(files).length,
  });
}
await writeFile(
  path.join(out, "SHA256.json"),
  JSON.stringify(artifacts, null, 2) + "\n",
);
console.log(JSON.stringify(artifacts, null, 2));

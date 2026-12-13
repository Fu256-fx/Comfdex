import { lstat, mkdir, readdir, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../core/errors";

export const runtimeName = "comfdex-desktop-runtime";
export async function workspaceFolder(root: string, name: "scripts" | "agent" | typeof runtimeName) {
  const folder = path.join(root, name);
  await mkdir(folder, { recursive: true });
  if ((await lstat(folder)).isSymbolicLink())
    throw new AppError("CACHE_FOLDER", "工作区子目录不能是链接。");
  return folder;
}

// Only traverse managed subfolders. Never follow junctions or remove the cache root.
export async function workspaceArtifacts(root: string, clear: boolean, legacyTemp?: string) {
  const counts = { scripts: 0, agent: 0, runtime: 0, artifactBytes: 0 };
  async function visit(folder: string, kind: "scripts" | "agent" | "runtime") {
    const info = await lstat(folder).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info?.isDirectory() || info.isSymbolicLink()) return;
    for (const entry of await readdir(folder, {withFileTypes: true})) {
      const file = path.join(folder, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await visit(file, kind);
      else if (entry.isFile()) {
        counts.artifactBytes += (await lstat(file)).size;
        if (clear) await rm(file, {force: true});
        counts[kind]++;
      }
    }
    if (clear) await rmdir(folder).catch(error => {
      if (!["ENOENT","ENOTEMPTY"].includes(error.code)) throw error;
    });
  }
  await visit(path.join(root, "scripts"), "scripts");
  await visit(path.join(root, "agent"), "agent");
  await visit(path.join(root, runtimeName), "runtime");
  if (legacyTemp && path.resolve(legacyTemp) !== path.resolve(root))
    await visit(path.join(legacyTemp, runtimeName), "runtime");
  return counts;
}

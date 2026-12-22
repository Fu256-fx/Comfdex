import { app, dialog, safeStorage } from "electron";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../core/errors";
import { ImageCache } from "../host/image-cache";
import { runtimeName, workspaceFolder } from "./workspace-cache";

const binary = "binary";
export async function atomicWrite(file: string, value: string | Uint8Array) {
  const pending = path.join(path.dirname(file), `.comfdex-${randomUUID()}.tmp`);
  try {
    await writeFile(pending, value);
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true }).catch(() => {});
  }
}

function child(folder: string, name: string) {
  if (!name || name === "." || name === ".." || /[\\/:\u0000]/.test(name))
    throw new AppError("STORAGE_PATH", "文件名称不正确。");
  return path.join(folder, name);
}

class DesktopFile {
  readonly isFile = true;
  readonly isFolder = false;
  constructor(readonly nativePath: string) {}
  get name() {
    return path.basename(this.nativePath);
  }
  async read(options?: { format?: string }) {
    const data = await readFile(this.nativePath);
    return options?.format === binary
      ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
      : data.toString("utf8");
  }
  async write(value: string | ArrayBuffer | Uint8Array) {
    await atomicWrite(
      this.nativePath,
      value instanceof ArrayBuffer ? new Uint8Array(value) : value,
    );
  }
  async getMetadata() {
    const metadata = await stat(this.nativePath);
    return { size: metadata.size, dateModified: metadata.mtime };
  }
  async delete() {
    await rm(this.nativePath, { force: true });
  }
}

class DesktopFolder {
  readonly isFile = false;
  readonly isFolder = true;
  constructor(readonly nativePath: string) {}
  async delete() {
    await rmdir(this.nativePath);
  }
  get name() {
    return path.basename(this.nativePath);
  }
  async getEntries() {
    return (await readdir(this.nativePath, { withFileTypes: true })).flatMap(
      (entry): (DesktopFile | DesktopFolder)[] => {
        const entryPath = child(this.nativePath, entry.name);
        if (entry.isDirectory()) return [new DesktopFolder(entryPath)];
        return entry.isFile() ? [new DesktopFile(entryPath)] : [];
      },
    );
  }
  async getEntry(name: string) {
    const relative = name.split("/").reduce(child, this.nativePath);
    return (await stat(relative)).isDirectory()
      ? new DesktopFolder(relative)
      : new DesktopFile(relative);
  }
  async createFolder(name: string) {
    const directory = child(this.nativePath, name);
    await mkdir(directory, { recursive: true });
    return new DesktopFolder(directory);
  }
  async createFile(name: string, options?: { overwrite?: boolean }) {
    const file = child(this.nativePath, name);
    if (!options?.overwrite) await writeFile(file, "", { flag: "wx" });
    return new DesktopFile(file);
  }
}

export async function openFolder(directory: string) {
  await mkdir(directory, { recursive: true });
  return new DesktopFolder(directory);
}
export async function workspaceCacheRoot(): Promise<string> {
  return (await new ImageCache(storage).folder()).nativePath;
}
export const desktopRuntimeTemp = async () =>
  workspaceFolder(await workspaceCacheRoot(), runtimeName);

async function dataFolder() {
  return openFolder(app.getPath("userData"));
}

async function credentialPath(key: string) {
  const root = await (await dataFolder()).createFolder("credentials");
  return child(
    root.nativePath,
    createHash("sha256").update(key, "utf8").digest("hex"),
  );
}

export const storage = {
  formats: { binary },
  localFileSystem: {
    getDataFolder: dataFolder,
    getTemporaryFolder: async () => openFolder(await desktopRuntimeTemp()),
    getPluginFolder: () => new DesktopFolder(app.isPackaged ? process.resourcesPath : __dirname),
    async getFolder() {
      const selection = await dialog.showOpenDialog({
        properties: ["openDirectory"],
      });
      return selection.canceled
        ? undefined
        : new DesktopFolder(selection.filePaths[0]);
    },
    async getFileForOpening({
      types,
      allowMultiple,
    }: {
      types: string[];
      allowMultiple?: boolean;
    }) {
      const selection = await dialog.showOpenDialog({
        filters: [{ name: "支持的文件", extensions: types }],
        properties: allowMultiple
          ? ["openFile", "multiSelections"]
          : ["openFile"],
      });
      if (selection.canceled) return undefined;
      const files = selection.filePaths.map((file) => new DesktopFile(file));
      return allowMultiple ? files : files[0];
    },
    async createPersistentToken(folder: DesktopFolder) {
      return folder.nativePath;
    },
    async getEntryForPersistentToken(directory: string) {
      if (!path.isAbsolute(directory) || !(await stat(directory)).isDirectory())
        throw new AppError("CACHE_FOLDER", "缓存文件夹无法访问。");
      return new DesktopFolder(directory);
    },
    async getEntryWithUrl(url: string) {
      const target = await realpath(fileURLToPath(url));
      const info = await stat(target);
      return info.isDirectory() ? new DesktopFolder(target) : new DesktopFile(target);
    },
  },
  secureStorage: {
    async getItem(key: string) {
      return safeStorage.decryptString(
        await readFile(await credentialPath(key)),
      );
    },
    async setItem(key: string, value: string) {
      if (!safeStorage.isEncryptionAvailable())
        throw new AppError(
          "API_CREDENTIAL",
          "Windows 凭据加密不可用，无法保存 Key。",
        );
      await atomicWrite(
        await credentialPath(key),
        safeStorage.encryptString(value),
      );
    },
    async removeItem(key: string) {
      await rm(await credentialPath(key), { force: true });
    },
  },
};

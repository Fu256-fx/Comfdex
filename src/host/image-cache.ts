import { AppError } from "../core/errors";
import { CHAT_CACHE_FILE, chatImageName } from "../core/prompt-chat";

const settingsName = "comfdex-image-cache.json";
const folderName = "Comfdex图片缓存";
const imageName =
  /^comfdex-[0-9a-f-]{36}(?:-(?:mask|cloud|result(?:-[1-9]\d*)?))?\.(?:png|jpg|webp|gif)$/i;

export class ImageCache {
  constructor(private storage: any) {}
  async folder() {
    const data = await this.storage.localFileSystem.getDataFolder();
    const settings = (await data.getEntries()).find(
      (entry: any) => entry.name === settingsName,
    );
    if (settings) {
      const { token } = JSON.parse(await settings.read());
      try {
        return await this.storage.localFileSystem.getEntryForPersistentToken(
          token,
        );
      } catch {
        throw new AppError(
          "CACHE_FOLDER",
          "缓存文件夹无法访问，请在设置中重新选择。",
        );
      }
    }
    return (
      (await data.getEntries()).find(
        (entry: any) => entry.name === folderName && entry.isFolder,
      ) ?? (await data.createFolder(folderName))
    );
  }
  async status() {
    const folder = await this.folder();
    const files = (await folder.getEntries()).filter(
      (entry: any) =>
        entry.isFile &&
        (imageName.test(entry.name) ||
          chatImageName.test(entry.name) ||
          entry.name === CHAT_CACHE_FILE),
    );
    let bytes = 0;
    for (const file of files) bytes += (await file.getMetadata()).size;
    return {
      path: folder.nativePath ?? folder.name,
      count: files.filter((file: any) => file.name !== CHAT_CACHE_FILE).length,
      chatFiles: files.filter((file: any) => file.name === CHAT_CACHE_FILE)
        .length,
      bytes,
    };
  }
  async choose() {
    const selected = await this.storage.localFileSystem.getFolder();
    if (!selected) return this.status();
    const folder =
      (await selected.getEntries()).find(
        (entry: any) => entry.name === folderName && entry.isFolder,
      ) ?? (await selected.createFolder(folderName));
    const token =
      await this.storage.localFileSystem.createPersistentToken(folder);
    const data = await this.storage.localFileSystem.getDataFolder();
    const file = await data.createFile(settingsName, { overwrite: true });
    await file.write(JSON.stringify({ token }));
    return this.status();
  }
  async reset() {
    const data = await this.storage.localFileSystem.getDataFolder();
    const settings = (await data.getEntries()).find(
      (entry: any) => entry.name === settingsName,
    );
    if (settings) await settings.delete();
    return this.status();
  }
  async write(bytes: Uint8Array, name: string) {
    if (!imageName.test(name) && !chatImageName.test(name))
      throw new AppError("CACHE_NAME", "缓存图片名称不合法。");
    const folder = await this.folder();
    const file = await folder.createFile(name, { overwrite: true });
    await file.write(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      { format: this.storage.formats.binary },
    );
    return file;
  }
  async read(name: string) {
    if (!imageName.test(name))
      throw new AppError("CACHE_NAME", "缓存图片名称不合法。");
    const file = (await (await this.folder()).getEntries()).find(
      (entry: any) => entry.isFile && entry.name === name,
    );
    if (!file) throw new AppError("CACHE_MISSING", "缓存图片已清理。");
    return { file, bytes: await this.readFile(file) };
  }
  // Use the original UXP file handle even if the user selects a new cache folder.
  async readFile(file: any): Promise<Uint8Array> {
    if ((await file.getMetadata()).size > 100 * 1024 * 1024)
      throw new AppError("OUTPUT_SIZE", "图片超过 100 MB。");
    const bytes = new Uint8Array(
      await file.read({ format: this.storage.formats.binary }),
    );
    if (bytes.length > 100 * 1024 * 1024)
      throw new AppError("OUTPUT_SIZE", "图片超过 100 MB。");
    return bytes;
  }
  async clear(clearArtifacts?: () => Promise<{scripts:number;agent:number;runtime:number}>) {
    const folder = await this.folder();
    const artifacts = await clearArtifacts?.();
    let removed = 0,
      chatsRemoved = 0;
    for (const entry of await folder.getEntries()) {
      if (
        entry.isFile &&
        (imageName.test(entry.name) ||
          chatImageName.test(entry.name) ||
          entry.name === CHAT_CACHE_FILE)
      ) {
        await entry.delete();
        if (entry.name === CHAT_CACHE_FILE) chatsRemoved++;
        else removed++;
      }
    }
    return { removed, chatsRemoved, ...(await this.status()), ...(artifacts && {
      scriptsRemoved:artifacts.scripts, previewsRemoved:artifacts.agent,
      runtimeRemoved:artifacts.runtime, scripts:0, agent:0, runtime:0, artifactBytes:0,
    }) };
  }
}

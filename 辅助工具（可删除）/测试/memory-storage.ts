export function memoryFolder(
  name: string,
  files = new Map<string, any>(),
  parent = "C:\\Comfdex测试缓存",
  remove?: () => void,
) {
  const folders = new Map<string, any>();
  const file = (filename: string) => ({
    name: filename,
    nativePath: `${parent}\\${name}\\${filename}`,
    isFile: true,
    isFolder: false,
    async read() {
      return files.get(filename);
    },
    async write(value: any) {
      files.set(filename, value);
    },
    async delete() {
      files.delete(filename);
    },
    async getMetadata() {
      const value = files.get(filename);
      return {
        size:
          typeof value === "string"
            ? new TextEncoder().encode(value).length
            : (value?.byteLength ?? 0),
      };
    },
  });
  return {
    name,
    isFolder: true,
    isFile: false,
    nativePath: `${parent}\\${name}`,
    async delete() {
      if (files.size || folders.size) throw Error("Folder is not empty");
      remove?.();
    },
    async getEntries() {
      return [...files.keys()].map(file).concat([...folders.values()]);
    },
    async getEntry(relative: string): Promise<any> {
      const [first, ...rest] = relative.split("/");
      if (rest.length) {
        const child = folders.get(first);
        if (!child) throw Error("Missing folder");
        return child.getEntry(rest.join("/"));
      }
      if (folders.has(first)) return folders.get(first);
      if (!files.has(first)) throw Error("Missing file");
      return file(first);
    },
    async createFile(filename: string) {
      return file(filename);
    },
    async createFolder(child: string) {
      if (!folders.has(child))
        folders.set(
          child,
          memoryFolder(child, new Map(), `${parent}\\${name}`, () => folders.delete(child)),
        );
      return folders.get(child);
    },
  };
}

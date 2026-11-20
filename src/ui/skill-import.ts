import { readSkillFiles } from "../core/skill-import";

export function isSkillFile(file: { name: string }): boolean {
  return /\.(md|txt|json|zip)$/i.test(file.name);
}

export function skillsFromFiles(files: File[]) {
  return readSkillFiles(
    files.map((file) => ({
      name: file.name,
      size: file.size,
      readText: () => file.text(),
      readBytes: async () => new Uint8Array(await file.arrayBuffer()),
    })),
  );
}
export async function droppedSkillFiles(
  transfer: DataTransfer,
): Promise<File[]> {
  const output: File[] = [];
  async function walk(entry: any, depth: number) {
    if (depth > 8) throw new Error("SKILL 文件夹层级过深。");
    if (output.length > 100) throw new Error("一次最多导入 100 个文件。");
    if (entry.isFile) {
      if (isSkillFile(entry))
        output.push(
          await new Promise<File>((resolve, reject) =>
            entry.file(resolve, reject),
          ),
        );
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      while (true) {
        const entries: any[] = await new Promise((resolve, reject) =>
          reader.readEntries(resolve, reject),
        );
        if (!entries.length) break;
        // Folders are skill packages: supporting files are not imported as extra templates.
        const skill = entries.find(
          (child) => child.isFile && /^SKILL\.md$/i.test(child.name),
        );
        if (skill) await walk(skill, depth + 1);
        for (const child of entries.filter((child) => child.isDirectory))
          await walk(child, depth + 1);
      }
    }
  }
  const entries = Array.from(transfer.items)
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean);
  if (entries.length) for (const entry of entries) await walk(entry, 0);
  else output.push(...Array.from(transfer.files));
  return output;
}

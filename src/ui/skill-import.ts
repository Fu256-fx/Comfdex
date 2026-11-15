import { unzipSync, strFromU8 } from "fflate";
import { MAX_SKILL_BYTES, parsePromptSkill } from "../core/prompt-chat";
import type { PromptSkill } from "../core/prompt-chat";

export async function skillsFromFiles(files: File[]): Promise<PromptSkill[]> {
  const skills: PromptSkill[] = [];
  let bytes = 0;
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      if (file.size > 4 * 1024 * 1024)
        throw new Error("SKILL 压缩包最多 4 MB。");
      const archive = unzipSync(new Uint8Array(await file.arrayBuffer()), {
        filter: (entry) =>
          /(?:^|\/)SKILL\.md$/i.test(entry.name) &&
          entry.originalSize <= MAX_SKILL_BYTES,
      });
      for (const [name, content] of Object.entries(archive)) {
        bytes += content.length;
        if (skills.length >= 100 || bytes > 4 * 1024 * 1024)
          throw new Error("一次最多导入 100 个 SKILL，总大小最多 4 MB。");
        skills.push(parsePromptSkill(strFromU8(content), name));
      }
    } else if (/\.(md|txt|json)$/i.test(file.name)) {
      if (file.size > MAX_SKILL_BYTES)
        throw new Error(`${file.name} 超过 512 KB。`);
      bytes += file.size;
      if (skills.length >= 100 || bytes > 4 * 1024 * 1024)
        throw new Error("一次最多导入 100 个 SKILL，总大小最多 4 MB。");
      skills.push(parsePromptSkill(await file.text(), file.name));
    }
  }
  if (!skills.length)
    throw new Error(
      "未找到 SKILL。请拖入 SKILL.md、文本、模板 JSON 或包含 SKILL.md 的文件夹 / ZIP。",
    );
  return skills;
}
export async function droppedSkillFiles(
  transfer: DataTransfer,
): Promise<File[]> {
  const output: File[] = [];
  async function walk(entry: any, depth: number) {
    if (depth > 8) throw new Error("SKILL 文件夹层级过深。");
    if (output.length > 100) throw new Error("一次最多导入 100 个文件。");
    if (entry.isFile) {
      if (/\.(md|txt|json|zip)$/i.test(entry.name))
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

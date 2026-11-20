import { strFromU8, unzipSync } from "fflate";
import { MAX_SKILL_BYTES, parsePromptSkill } from "./prompt-chat";
import type { PromptSkill } from "./prompt-chat";

const maxBytes = 4 * 1024 * 1024;
const maxSkills = 100;

export interface SkillImportFile {
  name: string;
  size: number;
  readText: () => Promise<string>;
  readBytes: () => Promise<Uint8Array>;
}

export async function readSkillFiles(
  files: SkillImportFile[],
): Promise<PromptSkill[]> {
  if (files.length > maxSkills) throw new Error("一次最多导入 100 个文件。");
  const skills: PromptSkill[] = [];
  let bytes = 0;
  let count = 0;
  function reserve(size: number) {
    bytes += size;
    count++;
    if (count > maxSkills || bytes > maxBytes)
      throw new Error("一次最多导入 100 个 SKILL，正文总大小最多 4 MB。");
  }
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) {
      if (file.size > maxBytes) throw new Error(`${file.name} 超过 4 MB。`);
      const archive = unzipSync(await file.readBytes(), {
        filter: (entry) => {
          if (!/(?:^|\/)SKILL\.md$/i.test(entry.name)) return false;
          if (entry.originalSize > MAX_SKILL_BYTES)
            throw new Error(`${entry.name} 超过 512 KB。`);
          reserve(entry.originalSize);
          return true;
        },
      });
      for (const [name, content] of Object.entries(archive))
        skills.push(parsePromptSkill(strFromU8(content), name));
    } else if (/\.(md|txt|json)$/i.test(file.name)) {
      if (file.size > MAX_SKILL_BYTES)
        throw new Error(`${file.name} 超过 512 KB。`);
      reserve(file.size);
      skills.push(parsePromptSkill(await file.readText(), file.name));
    }
  }
  if (!skills.length)
    throw new Error(
      "未找到 SKILL。可导入 Markdown、文本、模板 JSON，或含 SKILL.md 的文件夹／ZIP。",
    );
  return skills;
}

export interface FontEntry {
  name: string;
  postScriptName: string;
  family: string;
  style: string;
}

export interface FontFamilyGroup {
  family: string;
  styles: { style: string; postScriptName: string }[];
}

const FONT_STYLE_ALIASES: [string, string[]][] = [
  ["宋体", ["song", "simsun", "nsimsun", "stsong", "ming", "serif", "思源宋", "华文宋", "方正书宋"]],
  ["衬线", ["serif", "song", "ming", "georgia", "times", "garamond", "baskerville", "didot", "bodoni", "playfair"]],
  ["黑体", ["hei", "yahei", "simhei", "pingfang", "dengxian", "sans", "gothic", "思源黑", "微软雅黑", "苹方", "冬青", "方正兰亭"]],
  ["无衬线", ["sans", "hei", "yahei", "pingfang", "helvetica", "arial", "inter", "roboto", "montserrat", "futura", "avenir", "gothic"]],
  ["楷体", ["kai", "kaiti", "stkaiti", "fangzhengkai", "楷"]],
  ["仿宋", ["fangsong", "stfangsong", "仿宋"]],
  ["圆体", ["yuan", "round", "rounded", "幼圆", "圆"]],
  ["手写", ["hand", "script", "brush", "cursive", "xing", "cao", "手写", "行楷", "行书", "毛笔"]],
  ["书法", ["brush", "calligraph", "xing", "cao", "kai", "li", "lishu", "隶书", "行书", "书法"]],
  ["等宽", ["mono", "consolas", "courier", "menlo", "fira", "jetbrains", "code"]],
];

export function expandFontQueries(query?: string, queries?: string[]): string[] {
  const raw: string[] = [];
  if (typeof query === "string" && query.trim()) {
    // Preserve exact single substring queries unless explicit separators are used.
    const parts = /[,，;；|、]/.test(query)
      ? query.split(/[,，;；|、]+/)
      : [query];
    for (const p of parts) {
      const t = p.trim().toLowerCase();
      if (t) raw.push(t);
    }
  }
  if (Array.isArray(queries)) {
    for (const q of queries) {
      if (typeof q !== "string") continue;
      const t = q.trim().toLowerCase();
      if (t) raw.push(t);
    }
  }
  const expanded = new Set<string>();
  for (const term of raw) {
    expanded.add(term);
    for (const [label, aliases] of FONT_STYLE_ALIASES) {
      if (term === label || term.includes(label)) {
        for (const alias of aliases) expanded.add(alias.toLowerCase());
      }
    }
  }
  return [...expanded];
}

export function filterAndFormatFonts(
  all: FontEntry[],
  options: { query?: string; queries?: string[]; limit?: number; groupByFamily?: boolean },
) {
  const terms = expandFontQueries(options.query, options.queries);
  const limit = Math.max(1, Math.min(200, Math.round(options.limit ?? 80)));
  const matchedList: FontEntry[] = [];
  for (const f of all) {
    const haystack = [f.name, f.family, f.postScriptName]
      .map((v) => (v ?? "").toLowerCase());
    if (terms.length && !terms.some((term) => haystack.some((h) => h.includes(term))))
      continue;
    matchedList.push(f);
  }
  if (!options.groupByFamily) {
    return {
      total: all.length,
      matched: matchedList.length,
      fonts: matchedList.slice(0, limit),
    };
  }
  const byFamily = new Map<string, { style: string; postScriptName: string }[]>();
  for (const f of matchedList) {
    const key = f.family || f.name || f.postScriptName;
    let list = byFamily.get(key);
    if (!list) {
      list = [];
      byFamily.set(key, list);
    }
    if (!list.some((s) => s.postScriptName === f.postScriptName)) {
      list.push({ style: f.style || "Regular", postScriptName: f.postScriptName });
    }
  }
  const families: FontFamilyGroup[] = [];
  for (const [family, styles] of byFamily) {
    if (families.length >= limit) break;
    families.push({ family, styles });
  }
  return {
    total: all.length,
    matched: matchedList.length,
    familyCount: byFamily.size,
    families,
  };
}

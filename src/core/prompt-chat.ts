import { AppError } from "./errors";
import { createUuid } from "./id";

export type PromptSkillCategory = "aesthetic" | "prompt";
export interface PromptSkill {
  id: string;
  name: string;
  description: string;
  content: string;
  raw: string;
  category?: PromptSkillCategory;
}
export interface ChatImage {
  name: string;
  label: string;
  width: number;
  height: number;
}
export type ChatSkillSnapshot = Pick<PromptSkill, "id" | "name" | "content">;
export type ChatThinkingLevel = "off" | "low" | "high" | "xhigh";
export const DEFAULT_CHAT_THINKING_LEVEL: ChatThinkingLevel = "high";
export const CHAT_THINKING_LABELS: Record<ChatThinkingLevel, string> = {
  off: "关闭",
  low: "低",
  high: "高",
  xhigh: "最高",
};
export function isChatThinkingLevel(
  value: unknown,
): value is ChatThinkingLevel {
  return (
    value === "off" || value === "low" || value === "high" || value === "xhigh"
  );
}
export type ChatMode = "chat" | "work";
export interface ToolLog {
  name: string;
  label: string;
  ok: boolean;
  summary: string;
}
export interface TurnBaseline {
  documentId: number;
  documentName: string;
  snapshotName: string;
  createdAt: number;
  rolledBack?: boolean;
}
export type ChatProgress =
  | { phase: "tool"; name: string; label: string; status: "running" | "done" | "error"; summary?: string }
  | { phase: "baseline"; baseline: Omit<TurnBaseline, "rolledBack"> }
  | { phase: "thinking" }
  | { phase: "answer"; delta: string };
export interface ChatStopSignal {
  readonly aborted: boolean;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { once: boolean },
  ): void;
  removeEventListener(type: "abort", listener: () => void): void;
}
export const CHAT_REQUEST_TIMEOUT_MS = 630000;
export const MAX_CHAT_IMAGES = 4;
export const CHAT_IMAGE_SIDE = 1536;
export interface ChatMessage {
  mode?: ChatMode;
  toolLogs?: ToolLog[];
  baseline?: TurnBaseline;
  limitReached?: boolean;
  id: string;
  role: "user" | "assistant";
  text: string;
  images: ChatImage[];
  skillRef?: string | null;
  thinkingLevel?: ChatThinkingLevel;
  incomplete?: true;
}
export interface PromptConversation {
  mode?: ChatMode;
  webSearch?: boolean;
  id: string;
  title: string;
  modelKey: string;
  skillId: string;
  draftSkillRef?: string;
  replyMode?: "complete";
  thinkingLevel?: ChatThinkingLevel;
  draft: string;
  images: ChatImage[];
  messages: ChatMessage[];
  updatedAt: number;
}
export interface ChatCacheData {
  schemaVersion: 1;
  cacheId: string;
  activeId: string;
  conversations: PromptConversation[];
  skillSnapshots?: Record<string, ChatSkillSnapshot>;
}
export const chatImageName = /^comfdex-chat-[0-9a-f-]{36}\.png$/i;
export const CHAT_CACHE_FILE = "comfdex-chat-v1.json";
export const MAX_SKILL_BYTES = 512 * 1024;

export function parsePromptSkill(
  raw: string,
  filename = "SKILL.md",
  id = createUuid(),
): PromptSkill {
  raw = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!raw || raw.length > 100000)
    throw new AppError(
      "SKILL_CONTENT",
      "SKILL 内容不能为空，且最多 100,000 字。",
    );
  let content = raw,
    name = "",
    description = "";
  if (/\.json$/i.test(filename)) {
    let value: any;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new AppError("SKILL_JSON", "模板 JSON 格式有误。");
    }
    content = value?.content ?? value?.text ?? value?.prompt;
    if (typeof content !== "string" || !content.trim())
      throw new AppError(
        "SKILL_JSON",
        "模板 JSON 需要包含 content、text 或 prompt 文本。",
      );
    name = typeof value.name === "string" ? value.name : "";
    description =
      typeof value.description === "string" ? value.description : "";
  } else {
    const front = raw.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
    if (front) {
      const field = (key: string) =>
        (front[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1] ?? "")
          .replace(/^["']|["']$/g, "")
          .trim();
      name = field("name");
      description = field("description");
      content = raw.slice(front[0].length).trim();
    }
    name = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || name;
  }
  if (!content.trim()) throw new AppError("SKILL_CONTENT", "SKILL 缺少正文。");
  return {
    id,
    name: (
      name ||
      filename
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.(md|txt|json)$/i, "") ||
      "自定义 SKILL"
    ).slice(0, 80),
    description: description.slice(0, 500),
    content: content.trim(),
    raw,
  };
}

export function restorePromptSkills(value: unknown): PromptSkill[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 100).flatMap((item) => {
    if (
      !item ||
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.content !== "string"
    )
      return [];
    try {
      const skill = parsePromptSkill(
        item.content,
        "SKILL.md",
        item.id.slice(0, 100),
      );
      return [
        {
          ...skill,
          name: item.name.slice(0, 80),
          description: String(item.description ?? "").slice(0, 500),
          raw:
            typeof item.raw === "string" && item.raw.length <= 100000
              ? item.raw
              : item.content,
        },
      ];
    } catch {
      return [];
    }
  });
}
export function newConversation(): PromptConversation {
  return {
    id: createUuid(),
    title: "新对话",
    modelKey: "",
    skillId: "",
    draft: "",
    images: [],
    messages: [],
    updatedAt: Date.now(),
  };
}
export function emptyChatCache(cacheId = createUuid()): ChatCacheData {
  return { schemaVersion: 1, cacheId, activeId: "", conversations: [] };
}
export function validateChatCache(value: unknown): ChatCacheData {
  const data = value as ChatCacheData;
  const fail = () => {
    throw new AppError("CHAT_DATA", "对话缓存格式或大小不正确，原文件未覆盖。");
  };
  const text = (v: unknown, limit: number) =>
    typeof v === "string" && v.length <= limit;
  const images = (v: ChatImage[]) =>
    Array.isArray(v) &&
    v.length <= MAX_CHAT_IMAGES &&
    v.every(
      (i) =>
        i &&
        chatImageName.test(i.name) &&
        text(i.label, 160) &&
        Number.isSafeInteger(i.width) &&
        i.width > 0 &&
        i.width <= 2048 &&
        Number.isSafeInteger(i.height) &&
        i.height > 0 &&
        i.height <= 2048,
    );
  if (
    !data ||
    data.schemaVersion !== 1 ||
    !text(data.cacheId, 100) ||
    !text(data.activeId, 100) ||
    !Array.isArray(data.conversations) ||
    data.conversations.length > 100
  )
    return fail();
  const ids = new Set<string>();
  const mode = (v: unknown) => v === undefined || v === "chat" || v === "work";
  const named = (v: unknown, limit: number) =>
    typeof v === "string" && v.length <= limit && !!v.trim();
  const validBaseline = (b: TurnBaseline) =>
    b && Number.isSafeInteger(b.documentId) && b.documentId > 0 &&
    named(b.documentName, 1024) && named(b.snapshotName, 255) &&
    Number.isSafeInteger(b.createdAt) && b.createdAt >= 0 &&
    (b.rolledBack === undefined || typeof b.rolledBack === "boolean");
  function copyBaseline({documentId, documentName, snapshotName, createdAt, rolledBack}: TurnBaseline) {
    return { documentId, documentName, snapshotName, createdAt,
      ...(rolledBack === undefined ? {} : { rolledBack }) };
  }
  const usedSkills = new Map<string, ChatSkillSnapshot>();
  function rememberSkill(ref: unknown): boolean {
    if (typeof ref !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(ref))
      return false;
    const snapshots = data.skillSnapshots;
    if (!snapshots || !Object.prototype.hasOwnProperty.call(snapshots, ref))
      return false;
    const item = snapshots[ref];
    if (
      !item ||
      !text(item.id, 100) ||
      !text(item.name, 80) ||
      !text(item.content, 100000) ||
      !item.content.trim()
    )
      return false;
    usedSkills.set(ref, {
      id: item.id,
      name: item.name,
      content: item.content,
    });
    return true;
  }
  for (const c of data.conversations) {
    if (
      !c ||
      !mode(c.mode) ||
      (c.webSearch !== undefined && typeof c.webSearch !== "boolean") ||
      !text(c.id, 100) ||
      !c.id ||
      ids.has(c.id) ||
      !text(c.title, 100) ||
      !text(c.modelKey, 400) ||
      !text(c.skillId, 100) ||
      (c.draftSkillRef !== undefined && !rememberSkill(c.draftSkillRef)) ||
      (c.replyMode !== undefined && c.replyMode !== "complete") ||
      (c.thinkingLevel !== undefined &&
        !isChatThinkingLevel(c.thinkingLevel)) ||
      !text(c.draft, 20000) ||
      !Number.isFinite(c.updatedAt) ||
      !images(c.images) ||
      !Array.isArray(c.messages) ||
      c.messages.length > 300
    )
      return fail();
    ids.add(c.id);
    if (
      c.messages.some(
        (m) =>
          !m ||
          !mode(m.mode) ||
          (m.baseline !== undefined && (m.role !== "assistant" || !validBaseline(m.baseline))) ||
          (m.limitReached !== undefined && (m.role !== "assistant" || typeof m.limitReached !== "boolean")) ||
          (m.toolLogs !== undefined && (m.role !== "assistant" ||
            !Array.isArray(m.toolLogs) || m.toolLogs.length > 200 ||
            m.toolLogs.some(t => !t || !named(t.name, 100) || !named(t.label, 200) ||
              typeof t.ok !== "boolean" || !text(t.summary, 2000)))) ||
          !text(m.id, 100) ||
          !["user", "assistant"].includes(m.role) ||
          !text(m.text, 20000) ||
          !images(m.images) ||
          (m.skillRef !== undefined &&
            (m.role !== "user" ||
              (m.skillRef !== null && !rememberSkill(m.skillRef)))) ||
          (m.thinkingLevel !== undefined &&
            (m.role !== "user" || !isChatThinkingLevel(m.thinkingLevel))) ||
          (m.incomplete !== undefined &&
            (m.role !== "assistant" || m.incomplete !== true)),
      )
    )
      return fail();
  }
  // Keep only the chat schema; never accept arbitrary properties from the view.
  const copyImage = (i: ChatImage): ChatImage => ({
    name: i.name,
    label: i.label,
    width: i.width,
    height: i.height,
  });
  const result: ChatCacheData = {
    schemaVersion: 1,
    cacheId: data.cacheId,
    activeId: ids.has(data.activeId)
      ? data.activeId
      : (data.conversations[0]?.id ?? ""),
    ...(usedSkills.size
      ? { skillSnapshots: Object.fromEntries(usedSkills) }
      : {}),
    conversations: data.conversations.map((c) => ({
      ...(c.mode && { mode: c.mode }),
      ...(c.webSearch !== undefined && { webSearch: c.webSearch }),
      id: c.id,
      title: c.title,
      modelKey: c.modelKey,
      skillId: c.skillId,
      ...(c.draftSkillRef === undefined
        ? {}
        : { draftSkillRef: c.draftSkillRef }),
      ...(c.replyMode ? { replyMode: c.replyMode } : {}),
      ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}),
      draft: c.draft,
      images: c.images.map(copyImage),
      updatedAt: c.updatedAt,
      messages: c.messages.map((m) => ({
        ...(m.mode && { mode: m.mode }),
        ...(m.baseline && { baseline: copyBaseline(m.baseline) }),
        ...(m.limitReached ? { limitReached: true } : {}),
        ...(m.toolLogs && { toolLogs: m.toolLogs.map(({name, label, ok, summary}) =>
          ({name, label, ok, summary})) }),
        id: m.id,
        role: m.role,
        text: m.text,
        images: m.images.map(copyImage),
        ...(m.skillRef === undefined ? {} : { skillRef: m.skillRef }),
        ...(m.thinkingLevel ? { thinkingLevel: m.thinkingLevel } : {}),
        ...(m.incomplete ? { incomplete: true } : {}),
      })),
    })),
  };
  if (JSON.stringify(result).length > 8 * 1024 * 1024) return fail();
  return result;
}

export function chatContext(messages: ChatMessage[]): ChatMessage[] {
  // Retain complete recent turns within the API's 40-message / 100k limits.
  const context: ChatMessage[] = [];
  let length = 0,
    imageCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.incomplete) continue;
    if (
      context.length >= 38 ||
      length + message.text.length > 80000 ||
      imageCount + message.images.length > 12
    )
      break;
    context.unshift(message);
    length += message.text.length;
    imageCount += message.images.length;
  }
  while (context[0]?.role === "assistant") context.shift();
  return context;
}

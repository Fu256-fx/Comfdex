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
export type ChatThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh";
export const DEFAULT_CHAT_THINKING_LEVEL: ChatThinkingLevel = "high";
export const CHAT_THINKING_LABELS: Record<ChatThinkingLevel, string> = {
  off: "关闭",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "最高",
};
export function isChatThinkingLevel(
  value: unknown,
): value is ChatThinkingLevel {
  return (
    value === "off" || value === "low" || value === "medium" || value === "high" || value === "xhigh"
  );
}
export type ChatMode = "chat" | "work";
export interface ToolLog {
  name: string;
  label: string;
  ok: boolean;
  summary: string;
  durationMs?: number;
  argsSummary?: string;
}
export interface TurnBaseline {
  documentId: number;
  documentName: string;
  snapshotName: string;
  createdAt: number;
  rolledBack?: boolean;
}
export type ChatProgress =
  | {
      phase: "tool";
      name: string;
      label: string;
      status: "running" | "done" | "error";
      summary?: string;
      durationMs?: number;
      argsSummary?: string;
    }
  | { phase: "baseline"; baseline: Omit<TurnBaseline, "rolledBack"> }
  | { phase: "reconnect"; attempt: number; max: number }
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
export const CHAT_IMAGE_SIDE = 4096;
export const CHAT_IMAGE_BYTES = 18 * 1024 * 1024;
// Leave room for scanlines and compression overhead even for noisy RGBA PNGs.
export const CHAT_IMAGE_PIXELS = 4_500_000;
export function chatImageSize(width: number, height: number) {
  const scale = Math.min(1, CHAT_IMAGE_SIDE / Math.max(width, height),
    Math.sqrt(CHAT_IMAGE_PIXELS / (width * height)));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}
export interface ChatMessage {
  mode?: ChatMode;
  toolLogs?: ToolLog[];
  baseline?: TurnBaseline;
  limitReached?: boolean;
  errorReason?: string;
  errorCode?: string;
  elapsedMs?: number;
  modelKey?: string;
  id: string;
  role: "user" | "assistant";
  text: string;
  images: ChatImage[];
  skillRef?: string | null;
  skillRefs?: string[];
  thinkingLevel?: ChatThinkingLevel;
  incomplete?: true;
}
export interface PromptConversation {
  mode?: ChatMode;
  webSearch?: boolean;
  chatSearch?: boolean;
  id: string;
  title: string;
  modelKey: string;
  skillId: string;
  draftSkillRef?: string;
  skills?: { id: string; ref?: string }[];
  replyMode?: "complete";
  thinkingLevel?: ChatThinkingLevel;
  draft: string;
  images: ChatImage[];
  messages: ChatMessage[];
  updatedAt: number;
}
export function sentSkillRefs(message: ChatMessage) {
  return message.skillRefs ?? (message.skillRef ? [message.skillRef] : []);
}

export function composeSkills(skills: ChatSkillSnapshot[]) {
  if (skills.length < 2) return skills[0]?.content;
  return skills.map(({name, content}, i) => `## SKILL ${i + 1} · ${name}\n${content}`).join("\n\n");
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
        i.width <= CHAT_IMAGE_SIDE &&
        Number.isSafeInteger(i.height) &&
        i.height > 0 &&
        i.height <= CHAT_IMAGE_SIDE && i.width * i.height <= CHAT_IMAGE_PIXELS,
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
      (c.chatSearch !== undefined && typeof c.chatSearch !== "boolean") ||
      (c.webSearch !== undefined && typeof c.webSearch !== "boolean") ||
      !text(c.id, 100) ||
      !c.id ||
      ids.has(c.id) ||
      !text(c.title, 100) ||
      !text(c.modelKey, 400) ||
      !text(c.skillId, 100) ||
      (c.draftSkillRef !== undefined && !rememberSkill(c.draftSkillRef)) ||
      (c.skills !== undefined && (!Array.isArray(c.skills) || c.skills.length > 200 ||
        c.skills.some(item => !item || !named(item.id, 100) ||
          (item.ref !== undefined && (!rememberSkill(item.ref) || usedSkills.get(item.ref)?.id !== item.id))) ||
        new Set(c.skills.map(item => item.id)).size !== c.skills.length)) ||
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
          (m.errorReason !== undefined && (m.role !== "assistant" || !text(m.errorReason, 1000))) ||
          (m.errorCode !== undefined && (m.role !== "assistant" || !text(m.errorCode, 100))) ||
          (m.elapsedMs !== undefined && (m.role !== "assistant" || !Number.isSafeInteger(m.elapsedMs) || m.elapsedMs < 0)) ||
          (m.modelKey !== undefined && (m.role !== "assistant" || !text(m.modelKey, 400))) ||
          (m.toolLogs !== undefined && (m.role !== "assistant" ||
            !Array.isArray(m.toolLogs) || m.toolLogs.length > 200 ||
            m.toolLogs.some(t => !t || !named(t.name, 100) || !named(t.label, 200) ||
              typeof t.ok !== "boolean" || !text(t.summary, 2000) ||
              (t.durationMs !== undefined && (!Number.isSafeInteger(t.durationMs) || t.durationMs < 0)) ||
              (t.argsSummary !== undefined && !text(t.argsSummary, 500))))) ||
          !text(m.id, 100) ||
          !["user", "assistant"].includes(m.role) ||
          !text(m.text, 20000) ||
          !images(m.images) ||
          (m.skillRefs !== undefined && (m.role !== "user" || !Array.isArray(m.skillRefs) ||
            m.skillRefs.length > 200 || !m.skillRefs.every(rememberSkill) ||
            new Set(m.skillRefs).size !== m.skillRefs.length)) ||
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
      ...(c.chatSearch !== undefined && { chatSearch: c.chatSearch }),
      ...(c.webSearch !== undefined && { webSearch: c.webSearch }),
      id: c.id,
      title: c.title,
      modelKey: c.modelKey,
      skillId: c.skillId,
      ...(c.skills && { skills: c.skills.map(({id, ref}) => ref ? {id, ref} : {id}) }),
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
        ...(m.errorReason ? { errorReason: m.errorReason } : {}),
        ...(m.errorCode ? { errorCode: m.errorCode } : {}),
        ...(m.elapsedMs !== undefined ? { elapsedMs: m.elapsedMs } : {}),
        ...(m.modelKey ? { modelKey: m.modelKey } : {}),
        ...(m.toolLogs && { toolLogs: m.toolLogs.map(({name, label, ok, summary, durationMs, argsSummary}) =>
          ({
            name,
            label,
            ok,
            summary,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(argsSummary ? { argsSummary } : {}),
          })) }),
        id: m.id,
        role: m.role,
        text: m.text,
        images: m.images.map(copyImage),
        ...(m.skillRefs && { skillRefs: [...m.skillRefs] }),
        ...(m.skillRef === undefined ? {} : { skillRef: m.skillRef }),
        ...(m.thinkingLevel ? { thinkingLevel: m.thinkingLevel } : {}),
        ...(m.incomplete ? { incomplete: true } : {}),
      })),
    })),
  };
  if (JSON.stringify(result).length > 8 * 1024 * 1024) return fail();
  return result;
}

export function formatWorkTurnMemory(message: ChatMessage): string {
  const baseText = message.baseline?.rolledBack
    ? "[此轮 PS 修改已回退]\n" + message.text
    : message.text;
  if (message.role !== "assistant" || !message.toolLogs?.length) {
    return baseText.slice(0, 20000);
  }
  const shouldAttachLogs = message.incomplete || message.limitReached;
  if (!shouldAttachLogs) return baseText.slice(0, 20000);
  const okSteps = message.toolLogs.filter((t) => t.ok);
  const failSteps = message.toolLogs.filter((t) => !t.ok);
  const tail = message.toolLogs
    .slice(-10)
    .map((t) => `- ${t.label}(${t.name})${t.ok ? "" : "[失败]"}：${t.summary}`)
    .join("\n");
  const status = message.incomplete
    ? `本轮中途中断${message.errorReason ? `（原因：${message.errorReason}）` : ""}`
    : "本轮已达工具调用上限";
  const docHint = message.baseline?.documentName
    ? `文档：${message.baseline.documentName}；`
    : "";
  const header = `[Work 续跑记录 · ${status} · ${docHint}已执行 ${message.toolLogs.length} 步（成功 ${okSteps.length}，失败 ${failSteps.length}）。接续前请先 ps_inspect_scene 核对当前文档图层，勿重复已完成修改。]\n最近步骤：\n${tail}`;
  const combined = baseText.trim() ? `${baseText.trim()}\n\n${header}` : header;
  return combined.slice(0, 20000);
}

export function chatContext(messages: ChatMessage[]): ChatMessage[] {
  // Retain complete recent turns within the API's 40-message / 100k limits.
  // Keep interrupted Work turns that already executed tools so "继续" does not lose progress.
  const context: ChatMessage[] = [];
  let length = 0,
    imageCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.incomplete && !(message.mode === "work" && message.toolLogs?.length)) continue;
    const effectiveLength = message.mode === "work" && message.toolLogs?.length
      ? formatWorkTurnMemory(message).length
      : message.text.length;
    if (
      context.length >= 38 ||
      length + effectiveLength > 80000 ||
      imageCount + message.images.length > 12
    )
      break;
    context.unshift(message);
    length += effectiveLength;
    imageCount += message.images.length;
  }
  while (context[0]?.role === "assistant") context.shift();
  return context;
}

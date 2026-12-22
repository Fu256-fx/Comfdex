import { agyBase, agyChoice, agyTier } from "../core/agy";
import { PanelPage } from "./panel-dialog";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { StoredState } from "../types";
import { cliServiceEngine, cliServiceId } from "../core/cli-config";
import { useCliServices } from "./cli-models";
import { createUuid } from "../core/id";
import { AppError, readableError } from "../core/errors";
import {
  CHAT_REQUEST_TIMEOUT_MS,
  CHAT_THINKING_LABELS,
  DEFAULT_CHAT_THINKING_LEVEL,
  MAX_CHAT_IMAGES,
  chatContext,
  composeSkills,
  formatWorkTurnMemory,
  sentSkillRefs,
  isChatThinkingLevel,
  newConversation,
  parsePromptSkill,
} from "../core/prompt-chat";
import type {
  ChatImage,
  ChatMessage,
  ToolLog,
  TurnBaseline,
  ChatSkillSnapshot,
  PromptConversation,
  PromptSkill,
} from "../core/prompt-chat";
import { builtinSkills } from "../data/builtin-skills";
import { promptChatStore } from "../services/prompt-chat-store";
import { ApiCenter } from "../services/api-center";
import { chatThinkingOptions } from "../services/chat-thinking";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import {
  droppedSkillFiles,
  isSkillFile,
  skillsFromFiles,
} from "./skill-import";
import { chatImagePng, isChatImageFile } from "./chat-image-file";
import { promptTemplates } from "./catalog";
import { Icon } from "./icons";
import { cleanupSummary, cleanupWarning, type CacheReceipt } from "./workspace-cache";

function formatDuration(ms?: number) {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s` : `${Math.round(ms)}ms`;
}

type Step = ToolLog & { running?: boolean };
function ToolSteps({steps}: {steps?: Step[]}) {
  if (!steps?.length) return null;
  return <div className="agent-steps">
    {steps.map((s,i) => <details key={i} className={s.running ? "running" : s.ok ? "done" : "failed"}>
      <summary title={s.name}>
        {s.running ? <Icon name="refresh" size={12} spin /> : <b>{s.ok ? "✓" : "!"}</b>}
        {s.label} <span>{s.running ? "执行中" : s.summary}</span>
      </summary>
      <div>
        {[
          s.name,
          s.durationMs !== undefined ? formatDuration(s.durationMs) : "",
          s.argsSummary || "",
          s.summary || "正在等待结果",
        ].filter(Boolean).join(" · ")}
      </div>
    </details>)}
  </div>;
}

const previews = new Map<string, string>();
window.addEventListener("comfdex-cache-changed", () => previews.clear());
function rememberPreview(name: string, url: string) {
  previews.set(name, url);
  if (previews.size > 8) previews.delete(previews.keys().next().value!);
}
function ChatImageView({ image }: { image: ChatImage }) {
  const [url, setUrl] = useState(previews.get(image.name) ?? "");
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    if (!url && isPhotoshopHost())
      void requestHost<{ dataUrl: string }>(
        "chat.image",
        { name: image.name },
        15000,
      )
        .then((result) => {
          rememberPreview(image.name, result.dataUrl);
          if (alive) setUrl(result.dataUrl);
        })
        .catch(() => {
          if (alive) setError("附图已清理");
        });
    return () => {
      alive = false;
    };
  }, [image.name]);
  return (
    <figure
      className="chat-image"
      title={`${image.label} · ${image.width} × ${image.height}`}
    >
      {url ? (
        <img src={url} alt={image.label} loading="lazy" />
      ) : (
        <span>{error || "读取附图…"}</span>
      )}
      <figcaption>{image.label}</figcaption>
    </figure>
  );
}

function inlineText(text: string): React.ReactNode[] {
  return text
    .split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g)
    .map((part, i) =>
      part.startsWith("**") ? (
        <strong key={i}>{part.slice(2, -2)}</strong>
      ) : part.startsWith("`") ? (
        <code key={i}>{part.slice(1, -1)}</code>
      ) : (
        part
      ),
    );
}
function ChatText({ text }: { text: string }) {
  return (
    <div className="chat-markdown">
      {text.split(/(```[^\n]*\n[\s\S]*?(?:```|$))/g).map((block, i) => {
        if (block.startsWith("```"))
          return (
            <pre key={i}>
              <code>
                {block
                  .replace(/^```[^\n]*\n/, "")
                  .replace(/```$/, "")
                  .trimEnd()}
              </code>
            </pre>
          );
        return block.split("\n").map((line, j) =>
          /^#{1,6}\s/.test(line) ? (
            <p className="chat-text-heading" key={`${i}-${j}`}>
              {inlineText(line.replace(/^#{1,6}\s+/, ""))}
            </p>
          ) : (
            <div className="chat-text-line" key={`${i}-${j}`}>
              {inlineText(line) || "\u00a0"}
            </div>
          ),
        );
      })}
    </div>
  );
}

export function PromptPanel({
  active,
  state,
  saveSkills,
  onSend,
  notify,
  openSettings,
}: {
  active: boolean;
  state: StoredState;
  saveSkills: (
    update: (skills: PromptSkill[]) => PromptSkill[],
  ) => Promise<void>;
  onSend: (target: "workflow" | "cloud", text: string) => void;
  notify: (text: string) => void;
  openSettings: (tab: "services" | "cli" | "network") => void;
}) {
  const [store, setStore] = useState(promptChatStore.get);
  const [acting,setActing] = useState(false);
  const [drawer, setDrawer] = useState<"history" | "skills" | null>(null);
  const [skillTab, setSkillTab] = useState<"all" | "aesthetic" | "prompt" | "custom">("all");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [liveReply, setLiveReply] = useState<{
    id: string;
    text: string;
    thinking: boolean;
    reconnect?: string;
    steps?: Step[];
  }>();
  const followReply = useRef(true);
  const abortReply = useRef<AbortController>();
  const [completeRetry, setCompleteRetry] = useState<{
    id: string;
    message: ChatMessage;
  }>();
  const sendingId = store.pendingId;
  const capturing = store.capturing;
  const [importing, setImporting] = useState(false);
  const importingSkill = useRef(false);
  const [importError, setImportError] = useState("");
  const [dragging, setDragging] = useState<"image" | "files" | null>(null);
  const [editor, setEditor] = useState<{
    id?: string;
    name: string;
    description?: string;
    content: string;
  } | null>(null);
  const [savingSkill, setSavingSkill] = useState(false);
  const [skillError, setSkillError] = useState("");
  const [confirmation,setConfirmation] = useState<"clear" | TurnBaseline>();
  const drawerElement = useRef<HTMLElement>(null);
  const blank = useRef(newConversation());
  const composer = useRef<HTMLTextAreaElement>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement | null>(null);
  const dragCount = useRef(0);
  const data = store.data;
  const conversation =
    data?.conversations.find((c) => c.id === data.activeId) ?? blank.current;
  const allSkills = [...state.promptSkills, ...builtinSkills];
  const skillSnapshots = data?.skillSnapshots;
  const oldRef = conversation.draftSkillRef;
  const oldId = (oldRef && skillSnapshots?.[oldRef]?.id) || conversation.skillId;
  const choices = conversation.skills ?? (oldId ? [{id: oldId, ref: oldRef}] : []);
  const selectedSkills = choices.flatMap(({id, ref}) => {
    const skill = ref ? skillSnapshots?.[ref] : allSkills.find(s => s.id === id);
    return skill ? [{skill, ref}] : [];
  });
  function toggleSkill(id: string) {
    const next = selectedSkills.map(({skill, ref}) => ({id: skill.id, ref}));
    const index = next.findIndex(item => item.id === id);
    if (index >= 0) next.splice(index, 1);
    else next.push({id, ref: undefined});
    patch({ skills: next, skillId: "", draftSkillRef: undefined });
  }
  const cli = state.config.cliBridge;
  const cloudPaused = state.config.localOnly;
  const {entries:localModels,catalogs} = useCliServices(state.config,active,conversation.modelKey);
  const cloudModels = new ApiCenter(state.apiServices.filter(s => s.id !== "cli")).modelsFor("chat");
  const models = [...localModels, ...cloudModels];
  const previousCli = conversation.modelKey?.startsWith("cli:");
  const legacyEngine = cliServiceEngine(conversation.modelKey);
  const preferredEngine = legacyEngine ?? cli?.engine ?? "codex";
  const preferred = localModels.find(item => item.service.id === cliServiceId(preferredEngine));
  // Never silently transfer an existing conversation to another provider.
  const previousAgy = conversation.modelKey?.startsWith("cli:agy:") ? conversation.modelKey.slice(8) : "";
  const selectedKey = previousAgy ? "cli:agy:" + agyBase(previousAgy) : conversation.modelKey;
  const selected = models.find(({ service, model }) =>
    service.id + ":" + model.id === selectedKey)
    ?? (legacyEngine ? preferred : conversation.modelKey ? undefined : cli?.enabled ? preferred : cloudModels[0]);
  const usingCli = !!cliServiceEngine(selected?.service.id);
  const needsCli = usingCli || (!selected && (previousCli || (!conversation.modelKey && !!cli?.enabled)));
  const needsProxy = state.config.networkProxy === "invalid" || (needsCli && !state.config.networkProxy);
  const modelReady = !!selected && (usingCli || !cloudPaused) && !needsProxy;
  const modelKey = selected
    ? `${selected.service.id}:${selected.model.id}`
    : "";
  const isAgy = selected?.service.id === "cli:agy";
  const levels = isAgy ? selected.model.agyLevels : undefined;
  const requested = conversation.thinkingLevel ?? agyTier(previousAgy) ?? DEFAULT_CHAT_THINKING_LEVEL;
  const agy = isAgy ? agyChoice(selected.model,requested) : undefined;
  const thinkingLevel = agy?.level ?? (requested === "medium" && !levels ? DEFAULT_CHAT_THINKING_LEVEL : requested);
  const automatic = isAgy && /^gemini-pro-orchestrator(?:-|$)/.test(selected.model.id) && !levels;
  const cloudService = state.apiServices.find(s => s.id === selected?.service.id);
  const thinking = selected && cloudService
    ? chatThinkingOptions(cloudService, selected.model.id, thinkingLevel) : undefined;
  const context = chatContext(conversation.messages);
  const hasImages =
    conversation.images.length > 0 || context.some((m) => m.images.length > 0);
  const vision = selected?.model.capabilities.includes("vision") ?? false;
  const photoshopHost = isPhotoshopHost();
  const work = photoshopHost && conversation.mode === "work";
  const webEnabled = !cloudPaused && (work ? conversation.webSearch : conversation.chatSearch) === true;
  const lastBaseline = [...conversation.messages].reverse().find(m => m.baseline && !m.baseline.rolledBack)?.baseline;
  const busy = !!sendingId || capturing || acting;
  const canSend =
    !!data &&
    modelReady &&
    photoshopHost &&
    !busy &&
    (!!conversation.draft.trim() || !!conversation.images.length) &&
    (!hasImages || vision);

  useEffect(() => {
    const unsubscribe = promptChatStore.subscribe(() =>
      setStore(promptChatStore.get()),
    );
    void promptChatStore.load();
    return unsubscribe;
  }, []);
  useEffect(() => {
    const messages = messagesEnd.current?.parentElement;
    if (active && messages && conversation.messages.length)
      messages.scrollTop = messages.scrollHeight;
  }, [conversation.id, conversation.messages.length, sendingId, active]);
  useLayoutEffect(() => {
    const messages = messagesEnd.current?.parentElement;
    if (
      active &&
      messages &&
      liveReply?.id === conversation.id &&
      followReply.current
    )
      messages.scrollTop = messages.scrollHeight;
  }, [liveReply, conversation.id, active]);
  useEffect(() => {
    const textarea = composer.current;
    if (textarea && active) {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(150, Math.max(68, textarea.scrollHeight))}px`;
    }
  }, [conversation.draft, conversation.id, active]);
  const editingSkill = editor !== null;
  useEffect(() => {
    if (!active || editingSkill) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector("dialog[open]")
      )
        setDrawer(null);
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [active, editingSkill]);
  useEffect(() => { setConfirmation(undefined); }, [conversation.id,active,work,busy]);
  useLayoutEffect(() => {
    if (active && drawer)
      drawerElement.current
        ?.querySelector(".chat-drawer-heading")
        ?.scrollIntoView({ block: "nearest" });
  }, [active, drawer]);

  function openEditor(draft: NonNullable<typeof editor>) {
    setSkillError("");
    setEditor(draft);
  }
  function closeEditor() {
    setEditor(null);
  }

  function patchConversation(
    id: string,
    change: (c: PromptConversation) => PromptConversation,
    create?: PromptConversation,
    snapshots?: Record<string, ChatSkillSnapshot>,
  ) {
    promptChatStore.update((current) => {
      const exists = current.conversations.some((c) => c.id === id);
      return {
        ...current,
        activeId: current.activeId || id,
        ...(snapshots
          ? {
              skillSnapshots: {
                ...current.skillSnapshots,
                ...snapshots,
              },
            }
          : {}),
        conversations: exists
          ? current.conversations.map((c) => (c.id === id ? change(c) : c))
          : create
            ? [...current.conversations, change(create)]
            : current.conversations,
      };
    });
  }
  function patch(change: Partial<PromptConversation>) {
    patchConversation(
      conversation.id,
      (c) => ({ ...c, ...change, updatedAt: Date.now() }),
      conversation,
    );
  }
  function startConversation() {
    if (!data || data.conversations.length >= 100) {
      setError("最多保存 100 个对话，请先删除部分对话。");
      return;
    }
    const next = newConversation();
    promptChatStore.update((current) => ({
      ...current,
      activeId: next.id,
      conversations: [...current.conversations, next],
    }));
    setDrawer(null);
    setError("");
    composer.current?.focus();
  }
  async function rollback(b:TurnBaseline) {
    if (busy) return;
    setActing(true);
    setError("");
    try {
      const result = await requestHost<{restored:boolean}>("agent.rollback",
        {documentId:b.documentId,snapshotName:b.snapshotName},100000);
      if (!result.restored) throw new Error("未能确认快照已恢复。");
      promptChatStore.update(current => ({...current,conversations:current.conversations.map(c => ({
        ...c,messages:c.messages.map(m => m.baseline?.documentId === b.documentId &&
          m.baseline.createdAt >= b.createdAt ? {...m,baseline:{...m.baseline,rolledBack:true}} : m),
      }))}));
      notify("已回退到此轮开始前。");
      await promptChatStore.flush();
    } catch (e) { setError(readableError(e)); }
    finally { setActing(false); }
  }
  async function clearWorkspace() {
    if (busy) return;
    setActing(true);
    setError("");
    try {
      await promptChatStore.flush();
      const receipt = await requestHost<CacheReceipt>("workspace.cache.clear",undefined,120000);
      setCompleteRetry(undefined);
      window.dispatchEvent(new Event("comfdex-cache-changed"));
      notify(cleanupSummary(receipt));
    } catch (e) { setError(readableError(e)); }
    finally { setActing(false); }
  }
  async function send(overrideDraft?: string) {
    const draftText = overrideDraft ?? conversation.draft;
    const sendingNow =
      !!data &&
      modelReady &&
      photoshopHost &&
      !busy &&
      (!!draftText.trim() || (!overrideDraft && !!conversation.images.length)) &&
      (!hasImages || vision);
    if (!sendingNow || !selected || !data || promptChatStore.get().pendingId)
      return;
    const id = conversation.id;
    const mode = work ? "work" : "chat";
    const complete = !work && conversation.replyMode === "complete";
    const instructions = composeSkills(selectedSkills.map(item => item.skill));
    if (instructions && instructions.length > 100000) {
      setError("所选 SKILL 合计超过 10 万字，请移除部分模板。");
      return;
    }
    const snapshots: Record<string, ChatSkillSnapshot> = {};
    const skillRefs = selectedSkills.map(({skill: {id, name, content}, ref}) => {
      const key = ref ?? Object.entries(skillSnapshots ?? {}).find(([, saved]) =>
        saved.id === id && saved.name === name && saved.content === content)?.[0] ?? createUuid();
      snapshots[key] = {id, name, content};
      return key;
    });
    const user: ChatMessage = {
      id: createUuid(),
      role: "user",
      mode,
      text: draftText.trim() || (work ? "请分析这张图片，先给我修图建议。" : "请根据这张图片帮我整理修图提示词。"),
      images: overrideDraft ? [] : conversation.images,
      skillRefs,
      thinkingLevel: automatic ? undefined : thinkingLevel,
    };
    if (conversation.messages.length >= 298) {
      setError("这个对话已达 300 条消息，请新建对话继续。");
      return;
    }
    const nextMessages = [...conversation.messages, user];
    const answerId = createUuid();
    const controller = new AbortController();
    abortReply.current = controller;
    let text = "";
    let thinking = false;
    let reconnect: string | undefined;
    let frame: number | undefined;
    let completed = false;
    let baseline: TurnBaseline | undefined;
    let limitReached = false;
    let logs: ToolLog[] = [];
    let running: Step | undefined;
    const turnStartedAt = Date.now();
    function storeReply(
      reply: string,
      options: { incomplete?: boolean; errorReason?: string; errorCode?: string } = {},
    ) {
      const elapsedMs = Math.max(0, Date.now() - turnStartedAt);
      patchConversation(id, (c) => ({
        ...c,
        messages: [
          ...c.messages,
          {
            id: answerId,
            role: "assistant",
            mode,
            ...(work && {
              toolLogs: logs,
              baseline,
              elapsedMs,
              ...(modelKey ? { modelKey } : {}),
              ...(limitReached ? { limitReached: true } : {}),
            }),
            text: reply,
            images: [],
            ...(options.errorReason ? { errorReason: options.errorReason.slice(0, 1000) } : {}),
            ...(options.errorCode ? { errorCode: options.errorCode.slice(0, 100) } : {}),
            ...(options.incomplete ? { incomplete: true as const } : {}),
          },
        ],
        updatedAt: Date.now(),
      }));
    }
    promptChatStore.setPending(id);
    followReply.current = true;
    setError("");
    setCompleteRetry(undefined);
    patchConversation(
      id,
      (c) => ({
        ...c,
        messages: nextMessages,
        draft: overrideDraft ? c.draft : "",
        images: overrideDraft ? c.images : [],
        thinkingLevel: agy?.level,
        modelKey,
        updatedAt: Date.now(),
        title:
          conversation.title !== "新对话" || conversation.messages.length
            ? conversation.title
            : user.text.slice(0, 28),
      }),
      conversation,
      snapshots,
    );
    try {
      await promptChatStore.flush();
      const recent = chatContext(nextMessages);
      const result = await requestHost<{ kind: "text"; text: string; baseline?: TurnBaseline; toolLogs?: ToolLog[]; limitReached?: boolean }>(
        work ? "agent.run" : "api.chat",
        {
          id: selected.service.id,
          modelId: agy?.id ?? selected.model.id,
          thinkingLevel: automatic ? undefined : thinkingLevel,
          webEnabled,
          messages: [
            ...(!work || instructions ? [{
              role: "system" as const,
              text:
                instructions ??
                "你是 Comfdex 的图像提示词助手。请结合对话和参考图，帮助用户编写、修改、翻译图像生成与修图提示词。用中文交流，尊重用户想保留的主体、服装、饰品、文字和构图。需要时简短询问缺失信息。",
            }] : []),
            ...recent.map((m) => ({
              role: m.role,
              text: work
                ? formatWorkTurnMemory(m)
                : m.baseline?.rolledBack
                  ? ("[此轮 PS 修改已回退]\n" + m.text).slice(0, 20000)
                  : m.text,
              ...(m.images.length
                ? { images: m.images.map((i) => i.name) }
                : {}),
            })),
          ],
          uploadConsent: true,
          stream: !complete,
          vision,
          autoReconnect: true,
        },
        work ? 3600000 : CHAT_REQUEST_TIMEOUT_MS,
        (progress) => {
          reconnect = progress.phase === "reconnect" ? `正在重连 ${progress.attempt}/${progress.max}` : undefined;
          if (progress.phase === "answer")
            text = (text + progress.delta).slice(0, 20000);
          else if (progress.phase === "baseline") baseline = progress.baseline;
          else if (progress.phase === "tool") {
            const {name,label,status,summary,durationMs,argsSummary} = progress;
            if (status === "running") {
              running = {name,label,running:true,ok:false,summary:"",...(argsSummary ? {argsSummary} : {})};
            } else {
              logs = [...logs,{
                name,label,ok:status === "done",summary:summary ?? "",
                ...(durationMs !== undefined ? {durationMs} : {}),
                ...(argsSummary ? {argsSummary} : {}),
              }];
              running = undefined;
            }
          } else if (progress.phase === "thinking") thinking = true;
          if (frame === undefined)
            frame = requestAnimationFrame(() => {
              frame = undefined;
              setLiveReply({ id, text, thinking, reconnect, steps:running ? [...logs,running] : logs });
            });
        },
        controller.signal,
      );
      baseline = result.baseline ?? baseline;
      logs = result.toolLogs ?? logs;
      limitReached = result.limitReached === true;
      storeReply(result.text);
      completed = true;
      await promptChatStore.flush();
    } catch (failure) {
      const stopped = failure instanceof AppError && failure.code === "CHAT_STOPPED";
      const errorCode = failure instanceof AppError ? failure.code : undefined;
      const errorReason = stopped ? "用户已手动停止" : readableError(failure);
      if (!completed && (text.trim() || baseline || logs.length || running || (work && !stopped))) {
        if (running) {
          logs.push({
            name: running.name,
            label: running.label,
            ok: false,
            summary: stopped ? "已手动停止，请检查结果" : `操作中断（${errorReason}）`,
            ...(running.argsSummary ? { argsSummary: running.argsSummary } : {}),
          });
        }
        const fallbackText = stopped
          ? "已手动停止，请检查执行记录和 PS 文档。"
          : `本轮已中断（${errorReason}），请检查执行记录和 PS 文档。`;
        storeReply(text || fallbackText, { incomplete: true, errorReason, errorCode });
        void promptChatStore.flush().catch(() => {});
      }
      if (stopped) {
        notify(
          text.trim() ? "已停止，保留已有回复。" : "已停止回复。",
        );
      } else if (promptChatStore.get().data?.activeId === id) {
        setError(readableError(failure));
        if (
          !work && !complete &&
          failure instanceof AppError &&
          [
            "API_CHAT_EMPTY_STREAM",
            "API_CHAT_STREAM",
            "API_CHAT_RESPONSE",
          ].includes(failure.code)
        )
          setCompleteRetry({ id, message: user });
      }
    } finally {
      if (frame !== undefined) cancelAnimationFrame(frame);
      setLiveReply(undefined);
      abortReply.current = undefined;
      promptChatStore.setPending("");
    }
  }
  function editMessage(
    message: ChatMessage,
    complete = conversation.replyMode === "complete",
  ) {
    if (busy || !data) return;
    if (data.conversations.length >= 100) {
      setError("最多保存 100 个对话，请先删除部分对话。");
      return;
    }
    const index = conversation.messages.findIndex(
      (item) => item.id === message.id,
    );
    if (index < 0) return;
    const next = {
      ...newConversation(),
      title: `${conversation.title.slice(0, 90)} · 编辑`,
      mode: message.mode ?? conversation.mode,
      modelKey: conversation.modelKey,
      draft: message.text,
      images: message.images,
      messages: conversation.messages.slice(0, index),
      skills: sentSkillRefs(message).flatMap(ref => {
        const item = skillSnapshots?.[ref];
        return item ? [{id: item.id, ref}] : [];
      }),
      replyMode: complete ? "complete" : undefined,
      thinkingLevel: message.thinkingLevel,
    } satisfies PromptConversation;
    promptChatStore.update((current) => ({
      ...current,
      activeId: next.id,
      conversations: [...current.conversations, next],
    }));
    setError("");
    notify(
      complete
        ? "已切换至完整回复模式。"
        : "已复制到新对话。",
    );
    composer.current?.focus();
  }
  async function capture() {
    if (busy || conversation.images.length >= MAX_CHAT_IMAGES) return;
    const id = conversation.id;
    const original = conversation;
    promptChatStore.setCapturing(true);
    setError("");
    try {
      const result = await requestHost<{
        image: ChatImage;
        dataUrl: string;
        noSelection: boolean;
      }>("chat.capture", undefined, 30000);
      rememberPreview(result.image.name, result.dataUrl);
      patchConversation(
        id,
        (c) => ({
          ...c,
          images: [...c.images, result.image].slice(0, MAX_CHAT_IMAGES),
          updatedAt: Date.now(),
        }),
        original,
      );
      await promptChatStore.flush();
      if (result.noSelection) notify("无选区，已加入整幅画布");
      composer.current?.focus();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      promptChatStore.setCapturing(false);
    }
  }
  async function attachImages(files: File[]) {
    if (!data || !isPhotoshopHost()) {
      setError("请在 Photoshop 的 Comfdex 面板中拖入附图。");
      return;
    }
    const current = promptChatStore.get();
    if (current.capturing || current.pendingId) {
      setError("请等当前图片读取或回复结束，再拖入图片。");
      return;
    }
    if (conversation.images.length + files.length > MAX_CHAT_IMAGES) {
      setError(`每条消息最多加入 ${MAX_CHAT_IMAGES} 张附图。`);
      return;
    }
    const id = conversation.id;
    const imageErrors: string[] = [];
    let added = 0;
    promptChatStore.setCapturing(true);
    setError("");
    try {
      for (const file of files) {
        try {
          const dataUrl = await chatImagePng(file);
          const image = await requestHost<ChatImage>(
            "chat.importImage",
            { cacheId: data.cacheId, label: file.name, dataUrl },
            30000,
          );
          if (promptChatStore.get().data?.cacheId !== data.cacheId)
            throw new Error("对话缓存已更改，请重新拖入图片。");
          rememberPreview(image.name, dataUrl);
          patchConversation(
            id,
            (c) => ({
              ...c,
              images: [...c.images, image],
              updatedAt: Date.now(),
            }),
            conversation,
          );
          added++;
        } catch (failure) {
          imageErrors.push(readableError(failure));
        }
      }
      if (added) await promptChatStore.flush();
      if (imageErrors.length) setError(imageErrors.join(" "));
      if (active && promptChatStore.get().data?.activeId === id)
        composer.current?.focus();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      promptChatStore.setCapturing(false);
    }
  }
  async function importSkills(
    read: () => Promise<PromptSkill[]>,
    showDrawer = true,
  ) {
    if (importingSkill.current) return;
    importingSkill.current = true;
    setImporting(true);
    setImportError("");
    if (showDrawer) setDrawer("skills");
    try {
      const skills = await read();
      if (!skills.length) return;
      let added = 0;
      await saveSkills((current) => {
        const seen = new Set(
          [...builtinSkills, ...current].map((item) => item.content),
        );
        const additions = skills.filter((item) => {
          if (seen.has(item.content)) return false;
          seen.add(item.content);
          return true;
        });
        if (current.length + additions.length > 100)
          throw new Error("最多保存 100 个自定义 SKILL，请先删除部分模板。");
        added = additions.length;
        return [...additions, ...current];
      });
      setSearch("");
      notify(added ? `已导入 ${added} 个 SKILL。` : "这些 SKILL 已在库中。");
    } catch (failure) {
      (showDrawer ? setImportError : setError)(readableError(failure));
    } finally {
      importingSkill.current = false;
      setImporting(false);
    }
  }
  function pickSkills(folder = false) {
    if (!isPhotoshopHost()) {
      (folder ? folderInput : fileInput).current?.click();
      return;
    }
    void importSkills(() =>
      requestHost<PromptSkill[]>("skill.pick", { folder }, 300000),
    );
  }
  function fillDraft(text: string, moveIds: string[] = []) {
    const draft = conversation.draft ? `${conversation.draft}\n\n${text}` : text;
    if (draft.length > 20000) {
      const message = "输入框最多 2 万字，长模板可直接勾选使用。";
      if (drawer === "skills") {
        setImportError(message);
        drawerElement.current?.querySelector(".chat-drawer-scroll")?.scrollTo(0, 0);
      } else setError(message);
      return;
    }
    patch({
      draft,
      ...(moveIds.length && {
        skills: choices.filter(({id}) => !moveIds.includes(id)),
        skillId: "", draftSkillRef: undefined,
      }),
    });
    setImportError("");
    setDrawer(null);
    composer.current?.focus();
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify("已复制。");
    } catch {
      notify("剪贴板不可用，请选中文本后手动复制。");
    }
  }
  const aestheticCount = builtinSkills.filter((s) => s.category === "aesthetic").length;
  const promptBuiltinCount = builtinSkills.filter((s) => s.category !== "aesthetic").length;
  const customCount = state.promptSkills.length;
  const library = allSkills.filter((item) => {
    const isCustom = state.promptSkills.some((s) => s.id === item.id);
    if (skillTab === "aesthetic" && item.category !== "aesthetic") return false;
    if (skillTab === "prompt" && (isCustom || item.category === "aesthetic")) return false;
    if (skillTab === "custom" && !isCustom) return false;
    return `${item.name} ${item.description}`
      .toLowerCase()
      .includes(search.toLowerCase());
  });
  const retryMessage =
    completeRetry?.id === conversation.id && error
      ? completeRetry.message
      : undefined;

  return (
    <section
      className={`prompt-chat ${dragging ? "is-dragging" : ""}`}
      aria-label="提示词对话"
      onDragEnter={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          dragCount.current++;
          setDragging(
            Array.from(event.dataTransfer.items).some((item) =>
              isChatImageFile({ name: "", type: item.type }),
            )
              ? "image"
              : "files",
          );
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }
      }}
      onDragLeave={() => {
        dragCount.current = Math.max(0, dragCount.current - 1);
        if (!dragCount.current) setDragging(null);
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragCount.current = 0;
        setDragging(null);
        const transfer = event.dataTransfer;
        if (!transfer.types.includes("Files")) return;
        const items = Array.from(transfer.items);
        const files = transfer.files.length
          ? Array.from(transfer.files)
          : items.flatMap((item) => {
              const file = item.getAsFile();
              return file ? [file] : [];
            });
        const images = files.filter(isChatImageFile);
        const hasSkill =
          files.some(isSkillFile) ||
          items.some((item) => item.webkitGetAsEntry?.()?.isDirectory);
        if (images.length) void attachImages(images);
        if (hasSkill)
          void importSkills(
            async () => skillsFromFiles(await droppedSkillFiles(transfer)),
            !images.length,
          );
        if (!images.length && !hasSkill)
          setError("请拖入图片、SKILL 文件或包含 SKILL.md 的文件夹。");
      }}
    >
      <div className="chat-toolbar">
        <div className="agent-mode" role="group" aria-label="Agent 模式">
          {(["chat","work"] as const).map(mode => <button key={mode}
            aria-pressed={work === (mode === "work")} disabled={!data || (!photoshopHost && mode === "work")}
            onClick={() => patch({mode})}>{mode === "chat" ? "Chat" : "Work"}</button>)}
        </div>
        <button
          className={`icon-button ${drawer === "history" ? "is-active" : ""}`}
          aria-label="对话历史"
          aria-expanded={drawer === "history"}
          onClick={() => setDrawer(drawer === "history" ? null : "history")}
        >
          <Icon name="history" size={18} />
        </button>
        <span className="chat-title" title={conversation.title}>
          {conversation.title}
        </span>
        {photoshopHost && <>
            <button
              type="button"
              className="agent-web-toggle"
              aria-pressed={webEnabled}
              disabled={!data || busy || cloudPaused}
              title={
                cloudPaused
                  ? "在网络设置中启用搜索"
                  : webEnabled
                    ? "关闭联网搜索"
                    : "开启联网搜索"
              }
              onClick={() => patch(work ? { webSearch: !webEnabled } : { chatSearch: !webEnabled })}
            >
              <Icon name="globe" size={13} />
              联网
            </button>
          {work && <button className="agent-rollback" disabled={busy || !lastBaseline}
            title={lastBaseline?.documentName ?? "暂无可回退的修改"}
            onClick={() => lastBaseline && setConfirmation(lastBaseline)}>撤销本轮</button>}
          <button className="icon-button" disabled={busy}
            aria-label="清理脚本与缓存" title="清理脚本与缓存" onClick={() => setConfirmation("clear")}>
            <Icon name="trash" size={16} />
          </button>
        </>}
        <button
          className="icon-button"
          aria-label="新建对话"
          title="新建对话"
          disabled={!data}
          onClick={startConversation}
        >
          <Icon name="plus" size={18} />
        </button>
      </div>
      {confirmation && <section className="inline-confirm" aria-label="确认操作">
        <p role="alert">{confirmation === "clear" ? cleanupWarning :
          "恢复「" + confirmation.documentName + "」到此轮开始前？之后对该文档的修改也会撤销。"}</p>
        <div className="button-row">
          <button className="secondary-button" onClick={() => setConfirmation(undefined)}>取消</button>
          <button className="secondary-button danger-text" disabled={busy} onClick={() => {
            setConfirmation(undefined);
            void (confirmation === "clear" ? clearWorkspace() : rollback(confirmation));
          }}>{confirmation === "clear" ? "确认清理" : "确认回退"}</button>
        </div>
      </section>}
      {!work && webEnabled && (
        <div className="agent-note">搜索使用本条消息的前 120 字</div>
      )}
      {work && !conversation.messages.length && (
        <div className="agent-note">{usingCli ? "Work 允许本机 CLI 通过 MCP 编辑 PS 文档" : "Work 可编辑 PS 文档"}，并向模型发送图层信息{vision && "与预览图"}。</div>
      )}
      <div
        className={`chat-messages ${conversation.messages.length ? "" : "is-empty"}`}
        role="log"
        aria-label="对话消息"
        aria-live="polite"
        onScroll={(event) => {
          const log = event.currentTarget;
          followReply.current =
            log.scrollHeight - log.scrollTop - log.clientHeight < 48;
        }}
      >
        {!data ? (
          <div className="chat-empty">
            <Icon name="chat" size={28} />
            <h2>{store.error ? "对话暂时无法读取" : "正在读取对话…"}</h2>
            {store.error && (
              <button
                className="text-button"
                onClick={() => void promptChatStore.load(true)}
              >
                重新读取
              </button>
            )}
          </div>
        ) : !conversation.messages.length ? (
          <div className="chat-empty">
            <div className="chat-empty-icon">
              <Icon name="spark" size={27} />
            </div>
            <h2>{work ? "想在 Photoshop 里改什么？" : "聊聊你想怎么改。"}</h2>
            <p>{work ? "修改前自动创建快照。" : "写下想法、拖入图片，或加入 PS 选区。"}</p>
            <div className="chat-starters">
              {work ? [
                ["ACR 电影调色","检查画面，用 Camera Raw 智能滤镜做自然电影感调色，保留肤色与高光层次。"],
                ["主体蒙版光影","选择主体建羽化蒙版，用可编辑曲线分离主体与背景光影，压暗杂乱边缘。"],
                ["调用 PS 动作/插件","先查看我 PS 动作面板里有哪些动作或插件流程，告诉我可用的列表。"],
                ["联网考据改海报","检查海报文字层，可联网查参考风格后优化标题层级、对齐与投影，文案改为"],
              ].map(([label,draft]) => <button key={label} onClick={() => fillDraft(draft)}>{label}</button>) : <>
              <button onClick={() => fillDraft("帮我把修图想法整理成提示词：")}>
                整理修图想法
              </button>
              <button
                onClick={() => fillDraft("帮我优化这段提示词，保留原意：")}
              >
                优化提示词
              </button>
              </>}
            </div>
          </div>
        ) : (
          conversation.messages.map((message) => {
            return (
              <article
                className={`chat-message ${message.role}`}
                key={message.id}
              >
                <span className="chat-speaker">
                  {message.role === "user" ? "你" : "Comfdex"}
                  {message.mode === "work" && " · Work"}
                </span>
                {message.thinkingLevel && (
                  <div className="chat-message-skill">
                    思考 · {CHAT_THINKING_LABELS[message.thinkingLevel]}
                  </div>
                )}
                {!!message.images.length && (
                  <div className="chat-images">
                    {message.images.map((image) => (
                      <ChatImageView image={image} key={image.name} />
                    ))}
                  </div>
                )}
                <ToolSteps steps={message.toolLogs} />
                <ChatText text={message.text} />
                {photoshopHost && message.baseline && <div className="agent-baseline">
                  {message.baseline.rolledBack ? <span>已回退</span> :
                    <button className="agent-rollback" disabled={busy}
                      onClick={() => setConfirmation(message.baseline!)}>回退到此轮前</button>}
                  {message.baseline.documentName}
                </div>}
                {work && message.role === "assistant" && (message.limitReached || message.incomplete) && (
                  <div className="agent-continue-bar">
                    <span>
                      {message.limitReached
                        ? "本轮已达工具调用上限"
                        : message.errorReason
                          ? `本轮中断：${message.errorReason}`
                          : "本轮中途中断"}
                    </span>
                    <button
                      type="button"
                      className="agent-continue-btn"
                      disabled={busy || !modelReady}
                      onClick={() => void send("请先核对当前文档图层状态，接续上一步继续完成剩余操作。")}
                    >
                      继续执行
                    </button>
                  </div>
                )}
                {sentSkillRefs(message).map(ref => {
                  const sentSkill = skillSnapshots?.[ref];
                  return sentSkill && (
                    <details className="chat-message-skill" key={ref}>
                      <summary><Icon name="style" size={12} /> SKILL · {sentSkill.name}</summary>
                      <div>{sentSkill.content}</div>
                    </details>
                  );
                })}
                {message.incomplete && !work && (
                  <p className="chat-message-skill">
                    回复中断{message.errorReason ? ` · ${message.errorReason}` : ""}
                  </p>
                )}
                <div className="chat-message-actions">
                  <button
                    className="text-button"
                    aria-label={`复制${message.role === "assistant" ? "回复" : "消息"}`}
                    onClick={() => void copy(message.text)}
                  >
                    <Icon name="copy" size={13} />
                    复制
                  </button>
                  {message.role === "user" ? (
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => editMessage(message)}
                    >
                      <Icon name="edit" size={13} />
                      编辑并重发
                    </button>
                  ) : (
                    <details className="chat-result-menu">
                      <summary>
                        使用回复
                        <Icon name="chevron" size={12} />
                      </summary>
                      <div>
                        <button
                          onClick={() => onSend("workflow", message.text)}
                        >
                          发送至自定义工作流
                        </button>
                        <button onClick={() => onSend("cloud", message.text)}>
                          发送至云端生图
                        </button>
                        <button
                          onClick={(event) => {
                            event.currentTarget
                              .closest("details")
                              ?.removeAttribute("open");
                            openEditor({
                              name: "自定义提示词",
                              content: message.text,
                            });
                          }}
                        >
                          保存为 SKILL
                        </button>
                      </div>
                    </details>
                  )}
                </div>
              </article>
            );
          })
        )}
        {sendingId === conversation.id &&
          (liveReply?.id === conversation.id && (liveReply.text || liveReply.steps?.length) ? (
            <article
              className="chat-message assistant chat-live-reply"
              aria-live="off"
            >
              <span className="chat-speaker">Comfdex</span>
              <ToolSteps steps={liveReply.steps} />
              {!liveReply.text && !liveReply.steps?.some(s => s.running) && <span className="agent-note">{liveReply.reconnect ?? "正在分析结果…"}</span>}
              <ChatText text={liveReply.text} />
            </article>
          ) : (
            <div className="chat-thinking" role="status">
              <span />
              <span />
              <span />
              {liveReply?.reconnect && liveReply.id === conversation.id ? liveReply.reconnect
                : liveReply?.thinking && liveReply.id === conversation.id
                ? "模型正在推理"
                : conversation.replyMode === "complete"
                  ? "等待完整回复"
                  : "等待模型响应"}
            </div>
          ))}
        {conversation.messages.length > context.length && (
          <p className="chat-context-note">
            已带入最近 {context.length} 条上下文
          </p>
        )}
        <div ref={messagesEnd} />
      </div>
      {(error || store.error) && (
        <div className="chat-error" role="alert">
          <span>{error || store.error}</span>
          <button
            className="icon-button"
            aria-label="关闭对话提示"
            onClick={() => setError("")}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
      {retryMessage && !busy && (
        <button
          className="text-button chat-retry-mode"
          onClick={() => editMessage(retryMessage, true)}
        >
          改用完整回复，编辑后重发
        </button>
      )}
      <div className="chat-composer">
        {conversation.replyMode === "complete" && (
          <button
            className="text-button chat-retry-mode"
            aria-label="恢复流式回复"
            title="点击恢复流式回复"
            onClick={() => patch({ replyMode: undefined })}
            disabled={busy}
          >
            完整回复 <Icon name="close" size={12} />
          </button>
        )}
        {!!conversation.images.length && (
          <div className="chat-attachments">
            {conversation.images.map((image) => (
              <div className="chat-attachment" key={image.name}>
                <ChatImageView image={image} />
                <button
                  className="icon-button"
                  aria-label={`移除附图 ${image.label}`}
                  onClick={() =>
                    patch({
                      images: conversation.images.filter(
                        (i) => i.name !== image.name,
                      ),
                    })
                  }
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        {!!selectedSkills.length && (
          <div className="chat-skill-chips">
            {selectedSkills.map(({skill}) => (
              <div className="chat-skill-chip" key={skill.id}>
                <Icon name="style" size={13} />
                <span title={skill.name}>{skill.name}</span>
                <button className="icon-button" aria-label={`移除 SKILL ${skill.name}`}
                  onClick={() => toggleSkill(skill.id)}>
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          ref={composer}
          aria-label="对话输入"
          placeholder={work ? "告诉 Agent 如何修改当前文档…" : "描述你的想法…"}
          value={conversation.draft}
          maxLength={20000}
          disabled={!data}
          onChange={(event) => patch({ draft: event.target.value })}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <div className="chat-composer-tools">
          <button
            className="icon-button"
            aria-label="将 PS 选区加入对话"
            title="加入 PS 选区 · 无选区时读取整幅画布"
            disabled={
              !data ||
              busy ||
              !isPhotoshopHost() ||
              conversation.images.length >= 4
            }
            onClick={() => void capture()}
          >
            <Icon name={capturing ? "refresh" : "focus"} size={18} spin={capturing} />
          </button>
          <button
            className={`chat-skill-button ${drawer === "skills" ? "is-active" : ""}`}
            aria-expanded={drawer === "skills"}
            onClick={() => {
              setSearch("");
              setDrawer(drawer === "skills" ? null : "skills");
            }}
          >
            <Icon name="style" size={16} />
            SKILL
          </button>
          <select
            className="chat-model"
            aria-label="对话模型"
            title={
              selected
                ? `${selected.service.name} / ${selected.model.label}${vision ? " · 支持看图" : ""}`
                : "请在设置中添加 LLM"
            }
            value={modelKey}
            disabled={!data || !!sendingId}
            onChange={(event) => patch({ modelKey: event.target.value })}
          >
            {!selected && <option value="">{needsCli && catalogs[preferredEngine].loading ? "获取模型中…" : "选择模型"}</option>}
            {models.map(({ service, model }) => (
              <option
                key={`${service.id}:${model.id}`}
                value={`${service.id}:${model.id}`}
                disabled={cliServiceEngine(service.id) ? !state.config.networkProxy : cloudPaused}
              >
                {service.name} / {model.label}
                {model.capabilities.includes("vision") ? " · 看图" : ""}
              </option>
            ))}
          </select>
          <label className="chat-thinking-level">
            <span>思考</span>
            <select
              aria-label="思考强度"
              title={
                levels ? "本对话的 AGY 思考强度" : automatic ? "由模型自动决定" : usingCli ? "本条消息的思考强度" : !thinking?.parameters
                  ? "通过提示词设置思考强度"
                  : thinking.approximate
                    ? "使用最接近的档位"
                    : "发送后恢复为高"
              }
              value={automatic ? "auto" : thinkingLevel}
              disabled={!data || !!sendingId || automatic}
              onChange={(event) => {
                const value = event.target.value;
                if (isChatThinkingLevel(value)) patch({ thinkingLevel: value });
              }}
            >
              {automatic ? <option value="auto">自动</option> : Object.entries(CHAT_THINKING_LABELS)
                .filter(([value]) => levels ? levels.some(l => l === value) : value !== "medium")
                .map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {sendingId ? (
            <button
              type="button"
              className="chat-send chat-stop"
              aria-label="停止回复"
              title="停止回复"
              onClick={() => abortReply.current?.abort()}
            >
              <span className="stop-square" /> 停止
            </button>
          ) : (
            <button
              className="chat-send"
              aria-label="发送消息"
              title="发送 · Enter（Shift+Enter 换行）"
              disabled={!canSend}
              onClick={() => void send()}
            >
              <Icon name="send" size={18} />
            </button>
          )}
        </div>
      </div>
      {(!modelReady || (hasImages && !vision)) && (
        <div className="chat-footnote">
          {!modelReady ? (
            <button onClick={() => openSettings(needsProxy ? "network" : needsCli ? "cli"
              : cloudPaused && models.length ? "network" : "services")}>
              {needsProxy ? "配置独立代理" : needsCli ? (cli?.enabled ? "选择 CLI 模型" : "启用本地 CLI")
                : cloudPaused && models.length ? "启用云端 API" : "设置对话模型"}
              <Icon name="arrow" size={11} />
            </button>
          ) : (
            <span className="chat-vision-note">
              请选择支持看图的模型。
            </span>
          )}
        </div>
      )}

      {drawer && (
        <aside
          ref={drawerElement}
          className="chat-drawer"
          aria-label={drawer === "history" ? "对话历史列表" : "SKILL 库"}
        >
          <div className="chat-drawer-heading">
            <h2>{drawer === "history" ? "对话" : "SKILL"}</h2>
            <span>
              {drawer === "history"
                ? (data?.conversations.length ?? 0)
                : selectedSkills.length ? `已选 ${selectedSkills.length}` : "可多选"}
            </span>
            {drawer === "skills" && (
              <div className="chat-skills-done">
                {selectedSkills.length > 1 && <button className="text-button"
                  onClick={() => fillDraft(selectedSkills.map(({skill}) => skill.content).join("\n\n"),
                    selectedSkills.map(({skill}) => skill.id))}>填入所选</button>}
                <button className="text-button"
                  onClick={() => { setDrawer(null); composer.current?.focus(); }}>完成</button>
              </div>
            )}
            <button
              className="icon-button"
              aria-label="关闭侧栏"
              onClick={() => setDrawer(null)}
            >
              <Icon name="close" size={17} />
            </button>
          </div>
          {drawer === "history" ? (
            <>
              <button
                className="secondary-button full"
                onClick={startConversation}
                disabled={!data}
              >
                <Icon name="plus" size={15} />
                新建对话
              </button>
              <div className="chat-drawer-scroll">
                {!data?.conversations.length && (
                  <p className="chat-library-note">还没有保存的对话。</p>
                )}
                {[...(data?.conversations ?? [])]
                  .sort((a, b) => b.updatedAt - a.updatedAt)
                  .map((c) => (
                    <div
                      className={`chat-history-row ${conversation.id === c.id ? "selected" : ""}`}
                      key={c.id}
                    >
                      <button
                        onClick={() => {
                          promptChatStore.update((current) => ({
                            ...current,
                            activeId: c.id,
                          }));
                          setDrawer(null);
                          setError("");
                        }}
                      >
                        <strong>{c.title}</strong>
                        <small>
                          {c.messages.length} 条消息 ·{" "}
                          {new Date(c.updatedAt).toLocaleDateString("zh-CN")}
                        </small>
                      </button>
                      <button
                        className="icon-button"
                        aria-label={`删除对话 ${c.title}`}
                        disabled={c.id === sendingId || capturing}
                        onClick={() => {
                          promptChatStore.update((current) => {
                            const conversations = current.conversations.filter(
                              (item) => item.id !== c.id,
                            );
                            return {
                              ...current,
                              conversations,
                              activeId:
                                current.activeId === c.id
                                  ? (conversations[0]?.id ?? "")
                                  : current.activeId,
                            };
                          });
                          blank.current = newConversation();
                          void promptChatStore
                            .flush()
                            .catch((failure) =>
                              setError(readableError(failure)),
                            );
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  ))}
              </div>
            </>
          ) : (
            <>
              <input
                className="chat-skill-search"
                aria-label="搜索 SKILL"
                placeholder="搜索审美库或用途…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <div
                className="chat-skill-tabs"
                role="tablist"
                aria-label="SKILL 分类"
              >
                {(
                  [
                    ["all", "全部", allSkills.length],
                    ["aesthetic", "审美库", aestheticCount],
                    ["prompt", "提示词", promptBuiltinCount],
                    ["custom", "自定义", customCount],
                  ] as const
                ).map(([id, label, count], idx, arr) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={skillTab === id}
                    tabIndex={skillTab === id ? 0 : -1}
                    onClick={() => setSkillTab(id)}
                    onKeyDown={(event) => {
                      const next =
                        event.key === "ArrowRight"
                          ? (idx + 1) % arr.length
                          : event.key === "ArrowLeft"
                            ? (idx - 1 + arr.length) % arr.length
                            : -1;
                      if (next >= 0) {
                        event.preventDefault();
                        setSkillTab(arr[next][0]);
                        const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                        buttons?.[next]?.focus();
                      }
                    }}
                  >
                    {label}
                    <span>{count}</span>
                  </button>
                ))}
              </div>
              <div className="chat-library-toolbar">
                <button
                  className="secondary-button"
                  onClick={() => openEditor({ name: "", content: "" })}
                >
                  <Icon name="plus" size={14} />
                  自定义
                </button>
                <button
                  className="text-button"
                  disabled={importing}
                  onClick={() => void pickSkills()}
                >
                  <Icon name="upload" size={14} />
                  {importing ? "导入中…" : "导入文件"}
                </button>
                <button
                  className="text-button"
                  disabled={importing}
                  onClick={() => pickSkills(true)}
                >
                  导入文件夹
                </button>
              </div>
              <div className="chat-drawer-scroll">
                {importError && (
                  <p className="chat-error" role="alert">
                    {importError}
                  </p>
                )}
                <p className="chat-library-label">
                  {skillTab === "aesthetic"
                    ? "审美库"
                    : skillTab === "prompt"
                      ? "修图提示词模板"
                      : skillTab === "custom"
                        ? "自定义 SKILL"
                        : "审美库与助手模板"}
                </p>
                {library.map((item) => {
                  const builtin = builtinSkills.some((s) => s.id === item.id);
                  const position = selectedSkills.findIndex(({skill}) => skill.id === item.id);
                  const isAesthetic = item.category === "aesthetic";
                  return (
                    <div
                      className={`chat-skill-card ${position >= 0 ? "selected" : ""} ${isAesthetic ? "is-aesthetic" : ""}`}
                      key={item.id}
                    >
                      <button
                        className="chat-skill-use"
                        disabled={!data}
                        aria-pressed={position >= 0}
                        onClick={() => toggleSkill(item.id)}
                      >
                        <div>
                          <strong>{position >= 0 && <b className="skill-order">{position + 1}</b>}{item.name}</strong>
                          <small className={isAesthetic ? "skill-badge-aesthetic" : undefined}>
                            {isAesthetic ? "审美库" : builtin ? "内置" : "自定义"}
                          </small>
                        </div>
                        <p>{item.description || item.content.slice(0, 80)}</p>
                      </button>
                      <div className="chat-skill-card-actions">
                        <button
                          className="text-button"
                          onClick={() => fillDraft(selectedSkills[position]?.skill.content ?? item.content, [item.id])}
                        >
                          填入输入框
                        </button>
                        {!builtin && (
                          <>
                            <button
                              className="text-button"
                              aria-label={`编辑 SKILL ${item.name}`}
                              onClick={() =>
                                openEditor({
                                  id: item.id,
                                  name: item.name,
                                  description: item.description,
                                  content: item.raw,
                                })
                              }
                            >
                              编辑
                            </button>
                            <button
                              className="icon-button"
                              aria-label={`删除 SKILL ${item.name}`}
                              onClick={() =>
                                void saveSkills((current) =>
                                  current.filter((s) => s.id !== item.id),
                                ).catch((failure) =>
                                  setError(readableError(failure)),
                                )
                              }
                            >
                              <Icon name="trash" size={12} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
                {!library.length && (
                  <p className="chat-library-note">没有找到匹配的 SKILL。</p>
                )}
                {!search && (
                  <>
                    <p className="chat-library-label">快捷填入</p>
                    {promptTemplates.map((item) => (
                      <button
                        className="chat-snippet"
                        key={item.id}
                        onClick={() => fillDraft(item.text)}
                      >
                        {item.name}
                        <Icon name="plus" size={12} />
                      </button>
                    ))}
                    {!!state.favorites.length && (
                      <details className="chat-saved-favorites">
                        <summary>已保存收藏 · {state.favorites.length}</summary>
                        {state.favorites.map((item) => (
                          <button
                            className="chat-saved-favorite"
                            key={item.id}
                            onClick={() => fillDraft(item.text)}
                          >
                            {item.name}
                            <Icon name="plus" size={12} />
                          </button>
                        ))}
                      </details>
                    )}
                  </>
                )}
              </div>
              <p className="chat-library-note">
                支持拖入 SKILL.md、文件夹或 ZIP
              </p>
            </>
          )}
        </aside>
      )}
      {editor && (
        <PanelPage className="chat-editor-dialog" titleId="skill-editor-title"
          onBack={() => { if (!savingSkill) closeEditor(); }}>
          <form
            className="chat-skill-editor"
            onSubmit={async (event) => {
              event.preventDefault();
              if (savingSkill) return;
              setSavingSkill(true);
              setSkillError("");
              try {
                const parsed = parsePromptSkill(
                  editor.content,
                  "SKILL.md",
                  editor.id ?? createUuid(),
                );
                const custom = {
                  ...parsed,
                  name: editor.name.trim() || parsed.name,
                  description: parsed.description || editor.description || "",
                };
                await saveSkills((current) => {
                  if (editor.id)
                    return current.map((s) =>
                      s.id === editor.id ? custom : s,
                    );
                  if (current.length >= 100)
                    throw new Error("最多保存 100 个自定义 SKILL。");
                  return [custom, ...current];
                });
                closeEditor();
                setDrawer("skills");
                notify("SKILL 已保存。");
              } catch (failure) {
                setSkillError(readableError(failure));
              } finally {
                setSavingSkill(false);
              }
            }}
          >
            <div className="chat-drawer-heading">
              <h2 id="skill-editor-title">
                {editor.id ? "编辑 SKILL" : "新建 SKILL"}
              </h2>
              <button
                className="icon-button"
                type="button"
                aria-label="关闭 SKILL 编辑器"
                disabled={savingSkill}
                onClick={closeEditor}
              >
                <Icon name="close" size={17} />
              </button>
            </div>
            <div className="chat-editor-fields">
              <label>
                名称
                <input
                  aria-label="SKILL 名称"
                  maxLength={80}
                  placeholder="例如：自然光人像"
                  value={editor.name}
                  onChange={(event) =>
                    setEditor({ ...editor, name: event.target.value })
                  }
                />
              </label>
              <label className="chat-editor-content">
                模板内容
                <textarea
                  aria-label="SKILL 内容"
                  placeholder="粘贴提示词模板，或完整的 SKILL.md 内容…"
                  value={editor.content}
                  maxLength={100000}
                  onChange={(event) =>
                    setEditor({ ...editor, content: event.target.value })
                  }
                />
              </label>
              {skillError && (
                <p className="chat-error" role="alert">
                  {skillError}
                </p>
              )}
            </div>
            <div className="button-row">
              <button
                className="secondary-button"
                type="button"
                disabled={savingSkill}
                onClick={closeEditor}
              >
                取消
              </button>
              <button
                className="primary-button"
                type="submit"
                disabled={!editor.content.trim() || savingSkill}
              >
                {savingSkill ? "保存中…" : "保存 SKILL"}
              </button>
            </div>
          </form>
        </PanelPage>
      )}
      {dragging && (
        <div className="chat-drop-overlay">
          <Icon name="upload" size={32} />
          <strong>
            {dragging === "image"
              ? "松开以加入对话附图"
              : "松开以添加图片或导入 SKILL"}
          </strong>
        </div>
      )}
      <input
        ref={fileInput}
        hidden
        type="file"
        multiple
        accept=".md,.txt,.json,.zip"
        aria-label="导入 SKILL 文件"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (files.length) void importSkills(() => skillsFromFiles(files));
        }}
      />
      <input
        ref={(input) => {
          folderInput.current = input;
          input?.setAttribute("webkitdirectory", "");
        }}
        hidden
        type="file"
        multiple
        aria-label="导入 SKILL 文件夹"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []).filter((file) =>
            /^SKILL\.md$/i.test(file.name),
          );
          event.target.value = "";
          void importSkills(() => skillsFromFiles(files));
        }}
      />
    </section>
  );
}

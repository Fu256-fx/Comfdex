import React, { useEffect, useRef, useState } from "react";
import type { StoredState } from "../types";
import { createUuid } from "../core/id";
import { readableError } from "../core/errors";
import {
  chatContext,
  newConversation,
  parsePromptSkill,
} from "../core/prompt-chat";
import type {
  ChatImage,
  ChatMessage,
  PromptConversation,
  PromptSkill,
} from "../core/prompt-chat";
import { builtinSkills } from "../data/builtin-skills";
import { promptChatStore } from "../services/prompt-chat-store";
import { ApiCenter } from "../services/api-center";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import { droppedSkillFiles, skillsFromFiles } from "./skill-import";
import { promptTemplates } from "./catalog";
import { Icon } from "./icons";

const previews = new Map<string, string>();
window.addEventListener("comfdex-cache-changed", () => previews.clear());
function rememberPreview(name: string, url: string) {
  previews.set(name, url);
  if (previews.size > 24) previews.delete(previews.keys().next().value!);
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
  state,
  saveSkills,
  onSend,
  notify,
  openSettings,
}: {
  state: StoredState;
  saveSkills: (skills: PromptSkill[]) => Promise<void>;
  onSend: (target: "workflow" | "cloud", text: string) => void;
  notify: (text: string) => void;
  openSettings: () => void;
}) {
  const [store, setStore] = useState(promptChatStore.get);
  const [drawer, setDrawer] = useState<"history" | "skills" | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const sendingId = store.pendingId;
  const capturing = store.capturing;
  const [importing, setImporting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [editor, setEditor] = useState<{
    id?: string;
    name: string;
    content: string;
  } | null>(null);
  const [savingSkill, setSavingSkill] = useState(false);
  const blank = useRef(newConversation());
  const composer = useRef<HTMLTextAreaElement>(null);
  const messagesEnd = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragCount = useRef(0);
  const data = store.data;
  const conversation =
    data?.conversations.find((c) => c.id === data.activeId) ?? blank.current;
  const allSkills = [...builtinSkills, ...state.promptSkills];
  const skill = allSkills.find((s) => s.id === conversation.skillId);
  const models = new ApiCenter(state.apiServices).modelsFor("chat");
  const selected =
    models.find(
      ({ service, model }) =>
        `${service.id}:${model.id}` === conversation.modelKey,
    ) ?? models[0];
  const modelKey = selected
    ? `${selected.service.id}:${selected.model.id}`
    : "";
  const context = chatContext(conversation.messages);
  const hasImages =
    conversation.images.length > 0 || context.some((m) => m.images.length > 0);
  const vision = selected?.model.capabilities.includes("vision") ?? false;
  const busy = !!sendingId || capturing;
  const canSend =
    !!data &&
    !!selected &&
    isPhotoshopHost() &&
    !state.config.localOnly &&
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
    messagesEnd.current?.scrollIntoView({ behavior: "auto", block: "end" });
  }, [conversation.id, conversation.messages.length, sendingId]);
  useEffect(() => {
    const textarea = composer.current;
    if (textarea) {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(150, Math.max(68, textarea.scrollHeight))}px`;
    }
  }, [conversation.draft, conversation.id]);
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setEditor(null);
        setDrawer(null);
      }
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  function patchConversation(
    id: string,
    change: (c: PromptConversation) => PromptConversation,
    create?: PromptConversation,
  ) {
    promptChatStore.update((current) => {
      const exists = current.conversations.some((c) => c.id === id);
      return {
        ...current,
        activeId: current.activeId || id,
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
  async function send() {
    if (!canSend || !selected) return;
    const id = conversation.id;
    const user: ChatMessage = {
      id: createUuid(),
      role: "user",
      text: conversation.draft.trim() || "请根据这张图片帮我整理修图提示词。",
      images: conversation.images,
    };
    if (conversation.messages.length >= 298) {
      setError("这个对话已达 300 条消息，请新建对话继续。");
      return;
    }
    const nextMessages = [...conversation.messages, user];
    const chosenSkill = skill;
    promptChatStore.setPending(id);
    setError("");
    patch({
      messages: nextMessages,
      draft: "",
      images: [],
      modelKey,
      title: conversation.messages.length
        ? conversation.title
        : user.text.slice(0, 28),
    });
    try {
      await promptChatStore.flush();
      const recent = chatContext(nextMessages);
      const result = await requestHost<{ kind: "text"; text: string }>(
        "api.chat",
        {
          id: selected.service.id,
          modelId: selected.model.id,
          messages: [
            {
              role: "system",
              text:
                chosenSkill?.content ??
                "你是 Comfdex 的图像提示词助手。请结合对话和参考图，帮助用户编写、修改、翻译图像生成与修图提示词。用中文交流，尊重用户想保留的主体、服装、饰品、文字和构图。需要时简短询问缺失信息。",
            },
            ...recent.map((m) => ({
              role: m.role,
              text: m.text,
              ...(m.images.length
                ? { images: m.images.map((i) => i.name) }
                : {}),
            })),
          ],
          uploadConsent: true,
        },
        100000,
      );
      patchConversation(id, (c) => ({
        ...c,
        messages: [
          ...c.messages,
          {
            id: createUuid(),
            role: "assistant",
            text: result.text,
            images: [],
          },
        ],
        updatedAt: Date.now(),
      }));
      await promptChatStore.flush();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      promptChatStore.setPending("");
    }
  }
  async function retryLast() {
    if (
      busy ||
      conversation.messages[conversation.messages.length - 1]?.role !== "user"
    )
      return;
    const last = conversation.messages[conversation.messages.length - 1];
    patch({
      draft: last.text,
      images: last.images,
      messages: conversation.messages.slice(0, -1),
    });
    setError("");
    composer.current?.focus();
  }
  async function capture() {
    if (capturing || conversation.images.length >= 4) return;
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
          images: [...c.images, result.image].slice(0, 4),
          updatedAt: Date.now(),
        }),
        original,
      );
      await promptChatStore.flush();
      if (result.noSelection)
        notify("当前没有选区，已加入整幅画布。附图长边最多 1536 像素。");
      composer.current?.focus();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      promptChatStore.setCapturing(false);
    }
  }
  async function importSkills(skills: PromptSkill[]) {
    const additions = skills.filter(
      (s, index) =>
        !allSkills.some((existing) => existing.content === s.content) &&
        !skills
          .slice(0, index)
          .some((existing) => existing.content === s.content),
    );
    if (state.promptSkills.length + additions.length > 100)
      throw new Error("最多保存 100 个自定义 SKILL，请先删除部分模板。");
    await saveSkills([...state.promptSkills, ...additions]);
    setDrawer("skills");
    notify(
      additions.length
        ? `已导入 ${additions.length} 个 SKILL。`
        : "这些 SKILL 已在库中。",
    );
  }
  async function importFiles(files: File[]) {
    setImporting(true);
    setError("");
    try {
      await importSkills(await skillsFromFiles(files));
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      setImporting(false);
    }
  }
  async function pickSkills() {
    if (!isPhotoshopHost()) {
      fileInput.current?.click();
      return;
    }
    setImporting(true);
    setError("");
    try {
      const files = await requestHost<{ name: string; text: string }[]>(
        "skill.pick",
        undefined,
        300000,
      );
      if (files.length)
        await importSkills(
          files.map((file) => parsePromptSkill(file.text, file.name)),
        );
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      setImporting(false);
    }
  }
  function fillDraft(text: string) {
    patch({
      draft: (conversation.draft
        ? `${conversation.draft}\n\n${text}`
        : text
      ).slice(0, 20000),
    });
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
  const library = allSkills.filter((item) =>
    `${item.name} ${item.description}`
      .toLowerCase()
      .includes(search.toLowerCase()),
  );

  return (
    <section
      className={`prompt-chat ${dragging ? "is-dragging" : ""}`}
      aria-label="提示词对话"
      onDragEnter={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          dragCount.current++;
          setDragging(true);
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
        if (!dragCount.current) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        dragCount.current = 0;
        setDragging(false);
        if (event.dataTransfer.types.includes("Files")) {
          const pending = droppedSkillFiles(event.dataTransfer);
          void pending
            .then(importFiles)
            .catch((failure) => setError(readableError(failure)));
        }
      }}
    >
      <div className="chat-toolbar">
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
      <div
        className="chat-messages"
        role="log"
        aria-label="对话消息"
        aria-live="polite"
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
            <h2>聊聊你想怎么改。</h2>
            <p>写下想法，或把 PS 选区加入对话。</p>
            <div className="chat-starters">
              <button onClick={() => fillDraft("帮我把修图想法整理成提示词：")}>
                整理修图想法
              </button>
              <button
                onClick={() => fillDraft("帮我优化这段提示词，保留原意：")}
              >
                优化提示词
              </button>
            </div>
          </div>
        ) : (
          conversation.messages.map((message) => (
            <article
              className={`chat-message ${message.role}`}
              key={message.id}
            >
              <span className="chat-speaker">
                {message.role === "user" ? "你" : "Comfdex"}
              </span>
              {!!message.images.length && (
                <div className="chat-images">
                  {message.images.map((image) => (
                    <ChatImageView image={image} key={image.name} />
                  ))}
                </div>
              )}
              <ChatText text={message.text} />
              <div className="chat-message-actions">
                <button
                  className="text-button"
                  aria-label={`复制${message.role === "assistant" ? "回复" : "消息"}`}
                  onClick={() => void copy(message.text)}
                >
                  <Icon name="copy" size={13} />
                  复制
                </button>
                {message.role === "assistant" && (
                  <details className="chat-result-menu">
                    <summary>
                      使用回复
                      <Icon name="chevron" size={12} />
                    </summary>
                    <div>
                      <button onClick={() => onSend("workflow", message.text)}>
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
                          setEditor({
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
          ))
        )}
        {sendingId === conversation.id && (
          <div className="chat-thinking" role="status">
            <span />
            <span />
            <span />
            正在思考
          </div>
        )}
        {conversation.messages.length > context.length && (
          <p className="chat-context-note">
            本轮使用最近 {context.length} 条消息作为上下文，完整记录保留在本机。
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
      {conversation.messages[conversation.messages.length - 1]?.role ===
        "user" &&
        !busy && (
          <button
            className="text-button chat-retry"
            onClick={() => void retryLast()}
          >
            <Icon name="refresh" size={13} />
            取回上一条，编辑后重发
          </button>
        )}
      <div className="chat-composer">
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
        {skill && (
          <div className="chat-skill-chip">
            <Icon name="style" size={13} />
            <span>{skill.name}</span>
            <button
              className="icon-button"
              aria-label="取消当前 SKILL"
              onClick={() => patch({ skillId: "" })}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        )}
        <textarea
          ref={composer}
          aria-label="对话输入"
          placeholder="描述你的想法…"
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
            <Icon name={capturing ? "refresh" : "focus"} size={18} />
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
            {!models.length && <option value="">选择模型</option>}
            {models.map(({ service, model }) => (
              <option
                key={`${service.id}:${model.id}`}
                value={`${service.id}:${model.id}`}
              >
                {service.name} / {model.label}
                {model.capabilities.includes("vision") ? " · 看图" : ""}
              </option>
            ))}
          </select>
          <button
            className="chat-send"
            aria-label="发送消息"
            title="发送 · Enter（Shift+Enter 换行）"
            disabled={!canSend}
            onClick={() => void send()}
          >
            <Icon name="send" size={18} />
          </button>
        </div>
      </div>
      <div className="chat-footnote">
        {!models.length || state.config.localOnly ? (
          <button onClick={openSettings}>
            {!models.length
              ? "在设置中添加 LLM 模型"
              : "在设置中测试连接以启用对话"}
            <Icon name="arrow" size={11} />
          </button>
        ) : hasImages && !vision ? (
          <span className="chat-vision-note">
            当前对话有附图，请切换到带“看图”能力的模型。
          </span>
        ) : (
          <span>
            发送将把本轮上下文{hasImages ? "及附图" : ""}交给{" "}
            {selected?.service.name ?? "所选服务"}。对话随缓存一起清理。
          </span>
        )}
      </div>

      {drawer && (
        <aside
          className="chat-drawer"
          aria-label={drawer === "history" ? "对话历史列表" : "SKILL 库"}
        >
          <div className="chat-drawer-heading">
            <h2>{drawer === "history" ? "对话" : "SKILL"}</h2>
            <span>
              {drawer === "history"
                ? (data?.conversations.length ?? 0)
                : allSkills.length}
            </span>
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
              <p className="chat-library-note">
                记录和附图存放在设置中的缓存文件夹。
              </p>
            </>
          ) : (
            <>
              <input
                className="chat-skill-search"
                aria-label="搜索 SKILL"
                placeholder="搜索用途…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <div className="chat-library-toolbar">
                <button
                  className="secondary-button"
                  onClick={() => setEditor({ name: "", content: "" })}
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
              </div>
              <div className="chat-drawer-scroll">
                <p className="chat-library-label">助手模板</p>
                {library.map((item) => {
                  const builtin = builtinSkills.some((s) => s.id === item.id);
                  return (
                    <div
                      className={`chat-skill-card ${skill?.id === item.id ? "selected" : ""}`}
                      key={item.id}
                    >
                      <button
                        className="chat-skill-use"
                        disabled={!data}
                        onClick={() => {
                          patch({ skillId: item.id });
                          setDrawer(null);
                          composer.current?.focus();
                        }}
                      >
                        <div>
                          <strong>{item.name}</strong>
                          <small>{builtin ? "内置" : "自定义"}</small>
                        </div>
                        <p>{item.description || item.content.slice(0, 80)}</p>
                      </button>
                      <div className="chat-skill-card-actions">
                        <button
                          className="text-button"
                          onClick={() => fillDraft(item.content)}
                        >
                          填入输入框
                        </button>
                        {!builtin && (
                          <>
                            <button
                              className="text-button"
                              aria-label={`编辑 SKILL ${item.name}`}
                              onClick={() =>
                                setEditor({
                                  id: item.id,
                                  name: item.name,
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
                                void saveSkills(
                                  state.promptSkills.filter(
                                    (s) => s.id !== item.id,
                                  ),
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
                拖入 SKILL.md、文本、文件夹或 ZIP 即可导入。SKILL 不随缓存清理。
              </p>
            </>
          )}
        </aside>
      )}
      {editor && (
        <div
          className="chat-editor-overlay"
          onKeyDown={(event) => {
            if (event.key !== "Tab") return;
            const focusable = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>(
                "button:not([disabled]), input, textarea",
              ),
            );
            const first = focusable[0],
              last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }}
        >
          <form
            className="chat-skill-editor"
            role="dialog"
            aria-modal="true"
            aria-label={editor.id ? "编辑 SKILL" : "新建 SKILL"}
            onSubmit={async (event) => {
              event.preventDefault();
              setSavingSkill(true);
              setError("");
              try {
                const parsed = parsePromptSkill(
                  editor.content,
                  "SKILL.md",
                  editor.id ?? createUuid(),
                );
                const custom = {
                  ...parsed,
                  name: editor.name.trim() || parsed.name,
                };
                if (!editor.id && state.promptSkills.length >= 100)
                  throw new Error("最多保存 100 个自定义 SKILL。");
                await saveSkills(
                  editor.id
                    ? state.promptSkills.map((s) =>
                        s.id === editor.id ? custom : s,
                      )
                    : [...state.promptSkills, custom],
                );
                setEditor(null);
                setDrawer("skills");
                notify("SKILL 已保存。");
              } catch (failure) {
                setError(readableError(failure));
              } finally {
                setSavingSkill(false);
              }
            }}
          >
            <div className="chat-drawer-heading">
              <h2>{editor.id ? "编辑 SKILL" : "新建 SKILL"}</h2>
              <button
                className="icon-button"
                type="button"
                aria-label="关闭 SKILL 编辑器"
                onClick={() => setEditor(null)}
              >
                <Icon name="close" size={17} />
              </button>
            </div>
            <label>
              名称
              <input
                aria-label="SKILL 名称"
                autoFocus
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
            <p className="chat-library-note">
              使用后作为助手指令；也可以从 SKILL 库直接填入输入框。
            </p>
            {error && (
              <p className="chat-error" role="alert">
                {error}
              </p>
            )}
            <div className="button-row">
              <button
                className="secondary-button"
                type="button"
                onClick={() => setEditor(null)}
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
        </div>
      )}
      {dragging && (
        <div className="chat-drop-overlay">
          <Icon name="upload" size={32} />
          <strong>松开以导入 SKILL</strong>
          <span>SKILL.md · 文本 · 文件夹 · ZIP</span>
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
          if (files.length) void importFiles(files);
        }}
      />
    </section>
  );
}

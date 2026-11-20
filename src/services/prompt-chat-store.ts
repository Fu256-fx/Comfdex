import { emptyChatCache, validateChatCache } from "../core/prompt-chat";
import type { ChatCacheData } from "../core/prompt-chat";
import { isPhotoshopHost, requestHost } from "./bridge";
import { readableError } from "../core/errors";

// Shared across panel navigation, including a reply arriving after leaving this section.
let snapshot: ChatCacheData | undefined;
let error = "";
let loading: Promise<void> | undefined;
let writes = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let dirty = false;
let pendingId = "";
let capturing = false;
let generation = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
const previewKey = "comfdex.preview.chat.v1";

export const promptChatStore = {
  get: () => ({ data: snapshot, error, pendingId, capturing }),
  setPending(id: string) {
    pendingId = id;
    emit();
  },
  setCapturing(value: boolean) {
    capturing = value;
    emit();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  async load(force = false): Promise<void> {
    if (!force && (snapshot || loading)) return loading;
    const token = ++generation;
    if (timer) clearTimeout(timer);
    dirty = false;
    if (force) {
      snapshot = undefined;
      emit();
    }
    loading = (async () => {
      try {
        await writes.catch(() => {});
        const value = isPhotoshopHost()
          ? await requestHost<ChatCacheData>("chat.load")
          : (() => {
              const raw = localStorage.getItem(previewKey);
              return raw ? JSON.parse(raw) : emptyChatCache();
            })();
        if (token === generation) {
          snapshot = validateChatCache(value);
          error = "";
        }
      } catch (failure) {
        if (token === generation) error = readableError(failure);
      } finally {
        if (token === generation) {
          loading = undefined;
          emit();
        }
      }
    })();
    return loading;
  },
  update(transform: (data: ChatCacheData) => ChatCacheData) {
    if (!snapshot) return;
    snapshot = transform(snapshot);
    dirty = true;
    emit();
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void this.flush().catch(() => {});
    }, 400);
  },
  async flush() {
    if (timer) clearTimeout(timer);
    if (!snapshot || !dirty) return writes;
    const next = snapshot;
    const token = generation;
    dirty = false;
    const write = writes
      .catch(() => {})
      .then(async () => {
        if (token !== generation) return;
        const checked = validateChatCache(next);
        if (isPhotoshopHost()) await requestHost("chat.save", checked, 15000);
        else localStorage.setItem(previewKey, JSON.stringify(checked));
        if (snapshot === next) snapshot = checked;
      });
    writes = write;
    try {
      await write;
      if (token === generation) error = "";
    } catch (failure) {
      if (token === generation) {
        error = `对话尚未保存：${readableError(failure)}`;
        dirty = true;
      }
      throw failure;
    } finally {
      emit();
    }
  },
};
window.addEventListener("comfdex-cache-changed", () => {
  void promptChatStore.load(true);
});
window.addEventListener("pagehide", () => {
  void promptChatStore.flush().catch(() => {});
});

import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BASIC_TOOL_ICON,
  BASIC_TOOL_NOTE_LIMIT,
  BASIC_TOOL_TITLE_LIMIT,
  basicToolIcons,
  validateBasicToolSource,
} from "../core/basic-tools";
import { analyzeWorkflowInvocation } from "../core/native-invocation";
import { AppError, readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { MAX_WORKFLOW_BYTES } from "../core/workflows";
import {
  isPhotoshopHost,
  readServerWorkflow,
  requestHost,
} from "../services/bridge";
import type {
  BasicWorkflowSource,
  CustomBasicTool,
  ServerWorkflow,
} from "../types";
import { Field } from "./fields";
import { Icon } from "./icons";
import { PanelDialog } from "./panel-dialog";

export function BasicToolActions({
  name,
  onEdit,
  onDelete,
}: {
  name: string;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [below, setBelow] = useState(false);

  useLayoutEffect(() => {
    const button = trigger.current;
    const panel = menu.current;
    if (!open || !button || !panel) return;
    const viewport = button.closest(".main-scroll")?.getBoundingClientRect();
    const top = button.getBoundingClientRect().top;
    setBelow(top - (viewport?.top ?? 0) < panel.offsetHeight + 6);
    panel.querySelector("button")?.focus({ preventScroll: true });
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <div
      className="basic-tool-actions"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        event.stopPropagation();
        close();
      }}
    >
      <button
        type="button"
        ref={trigger}
        className="icon-button basic-tool-more"
        title="编辑或删除功能"
        aria-label={`${name}的更多操作`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="more" size={14} />
      </button>
      <div
        ref={menu}
        id={id}
        className={`basic-tool-menu${below ? " below" : ""}`}
        hidden={!open}
        role="group"
        aria-label={`${name}的功能操作`}
      >
        <button
          type="button"
          className="text-button"
          onClick={() => {
            close();
            onEdit();
          }}
        >
          <Icon name="edit" size={14} />
          编辑功能
        </button>
        <button
          type="button"
          className="text-button danger-text"
          onClick={() => {
            close();
            onDelete();
          }}
        >
          <Icon name="trash" size={14} />
          删除功能
        </button>
      </div>
    </div>
  );
}

export function BasicToolEditor({
  tool,
  serverUrl,
  serverWorkflows,
  onSave,
  onCancel,
}: {
  tool?: CustomBasicTool;
  serverUrl: string;
  serverWorkflows: ServerWorkflow[];
  onSave: (tool: CustomBasicTool) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(tool?.name ?? "");
  const [note, setNote] = useState(tool?.note ?? "");
  const [icon, setIcon] = useState(tool?.icon ?? BASIC_TOOL_ICON);
  const [source, setSource] = useState(tool?.source);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const detectedMatch = useMemo(() => {
    if (!source?.text) return undefined;
    try {
      return analyzeWorkflowInvocation({ rawText: source.text });
    } catch {
      return undefined;
    }
  }, [source?.text]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      setBusy(false);
    }
  }

  function selectSource(selected: BasicWorkflowSource) {
    validateBasicToolSource(selected);
    setSource(selected);
    setName((previous) =>
      previous.trim()
        ? previous
        : (selected.name.split("/").pop() ?? selected.name)
            .replace(/\.json$/i, "")
            .slice(0, BASIC_TOOL_TITLE_LIMIT),
    );
  }

  return (
    <form
      className="form-panel panel-reveal"
      aria-label={tool ? "编辑功能" : "添加功能"}
      onSubmit={(event) => {
        event.preventDefault();
        if (!source || !name.trim() || busy) return;
        void perform(() =>
          onSave({
            id: tool?.id ?? `custom-${createUuid()}`,
            name: name.trim(),
            note: note.trim(),
            icon,
            source,
          }),
        );
      }}
    >
      <div className="panel-heading">
        <h2>{tool ? "编辑功能" : "添加功能"}</h2>
      </div>
      <fieldset className="basic-tool-fields" disabled={busy}>
        <div className="two-fields">
          <Field label="功能标题">
            <input
              value={name}
              maxLength={BASIC_TOOL_TITLE_LIMIT}
              required
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field label="小标题">
            <input
              value={note}
              maxLength={BASIC_TOOL_NOTE_LIMIT}
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
        </div>
        <div className="field" role="group" aria-label="功能图标">
          <span className="field-label">功能图标</span>
          <div className="basic-tool-icons">
            {Object.entries(basicToolIcons).map(([id, label]) => (
              <button
                className="tool-icon basic-tool-icon-choice"
                type="button"
                key={id}
                aria-pressed={id === icon}
                aria-label={label}
                title={label}
                onClick={() => setIcon(id)}
              >
                <Icon name={id} size={19} />
              </button>
            ))}
          </div>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              if (!isPhotoshopHost()) {
                fileInput.current?.click();
                return;
              }
              void perform(async () => {
                const selected = await requestHost<BasicWorkflowSource | null>(
                  "workflow.pick",
                  undefined,
                  300000,
                );
                if (selected) selectSource(selected);
              });
            }}
          >
            <Icon name="upload" size={15} />
            导入本地 JSON
          </button>
          {source && (
            <span className="basic-tool-file small-muted">{source.name}</span>
          )}
        </div>
        {detectedMatch && (
          <div style={{ marginTop: 8 }}>
            <span className="invocation-match-pill">
              <Icon
                name={
                  detectedMatch.mode === "native-window"
                    ? "window"
                    : detectedMatch.mode === "studio"
                      ? "studio"
                      : "nodes"
                }
                size={13}
              />
              <span>{detectedMatch.reason}</span>
            </span>
          </div>
        )}
        <div style={{ display: "none" }}>
          <input
            ref={fileInput}
            className="file-input"
            type="file"
            tabIndex={-1}
            accept=".json,application/json"
            aria-label="导入功能工作流 JSON"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file)
                void perform(async () => {
                  if (file.size > MAX_WORKFLOW_BYTES)
                    throw new AppError(
                      "WORKFLOW_SIZE",
                      "工作流文件不能超过 2 MB。",
                    );
                  selectSource({ name: file.name, text: await file.text() });
                });
            }}
          />
        </div>
        {serverUrl && serverWorkflows.length > 0 && (
          <div className="basic-tool-server">
            <Field label="ComfyUI 已保存的工作流">
              <select
                value={path}
                onChange={(event) => setPath(event.target.value)}
              >
                <option value="">选择工作流</option>
                {serverWorkflows.map((file) => (
                  <option key={file.path}>{file.path}</option>
                ))}
              </select>
            </Field>
            <button
              type="button"
              className="secondary-button"
              disabled={!path}
              onClick={() =>
                void perform(async () =>
                  selectSource({
                    name: path,
                    text: await readServerWorkflow(serverUrl, path),
                  }),
                )
              }
            >
              使用所选工作流
            </button>
          </div>
        )}
      </fieldset>
      {error && (
        <p className="validation-message error" role="alert">
          {error}
        </p>
      )}
      <div className="button-row basic-tool-editor-actions">
        <button
          type="submit"
          className="primary-button"
          disabled={!source || !name.trim() || busy}
        >
          {tool ? "保存修改" : "添加到基础编辑"}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </button>
      </div>
    </form>
  );
}

export function DeleteBasicToolDialog({
  name,
  onConfirm,
  onCancel,
}: {
  name: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirm() {
    setBusy(true);
    setError("");
    try {
      await onConfirm();
    } catch (failure) {
      setError(readableError(failure));
      setBusy(false);
    }
  }

  return (
    <PanelDialog
      className="basic-tool-delete-dialog"
      title="删除自定义功能"
      titleId="basic-tool-delete-title"
      closeLabel="关闭删除确认"
      closeDisabled={busy}
      onDismiss={onCancel}
    >
      <div className="basic-tool-delete-body">
        <p>将从基础编辑中移除「{name}」及此条目保存的工作流副本。</p>
        {error && (
          <p className="validation-message error" role="alert">
            {error}
          </p>
        )}
        <div className="button-row">
          <button
            className="secondary-button"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            className="secondary-button danger-text"
            disabled={busy}
            onClick={() => void confirm()}
          >
            {busy ? "正在删除…" : "确认删除"}
          </button>
        </div>
      </div>
    </PanelDialog>
  );
}

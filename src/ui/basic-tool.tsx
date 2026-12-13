import { useEffect, useRef, useState } from "react";
import { AppError, readableError } from "../core/errors";
import { MAX_WORKFLOW_BYTES } from "../core/workflows";
import { createUuid } from "../core/id";
import {
  bindCapturedInput,
  updateWorkflowInput,
  parseWorkflowDocument,
  declaredWorkflowControls,
  hasMissingOutfitReference,
  prepareBasicWorkflow,
} from "../core/workflow-document";
import {
  isPhotoshopHost,
  readServerWorkflow,
  requestHost,
} from "../services/bridge";
import type {
  HostInfo,
  NodeCatalog,
  ServerWorkflow,
  WorkflowDocument,
  BasicJob,
} from "../types";
import { resolveToolWorkflow } from "./catalog";
import type { Tool } from "./catalog";
import { Icon } from "./icons";
import { WorkflowControls } from "./workflow-controls";
import { Field } from "./fields";
import { readRelightGraph, RelightStudio } from "./relight-studio";
import { readGlowGraph, GlowStudio } from "./glow-studio";

function parseToolWorkflow(text: string, toolId: string, catalog?: NodeCatalog) {
  const document = prepareBasicWorkflow(
    parseWorkflowDocument(text, catalog),
    toolId,
    catalog,
  );
  if (toolId === "relight") readRelightGraph(document);
  if (toolId === "glow") readGlowGraph(document);
  return document;
}

export function BasicToolDetail({
  tool,
  onBack,
  host,
  inspect,
  catalog,
  serverUrl,
  serverWorkflows,
  job,
  onJob,
  binding,
  onBind,
  refreshWorkflows,
  repairGrid = true,
  returnOptions,
}: {
  tool: Tool;
  onBack: () => void;
  host: HostInfo | null;
  inspect: () => Promise<void>;
  catalog?: NodeCatalog;
  serverUrl: string;
  serverWorkflows: ServerWorkflow[];
  job: BasicJob | null;
  onJob: (job: BasicJob) => void;
  binding?: { name: string; text: string };
  onBind: (binding: { name: string; text: string } | null) => Promise<void>;
  refreshWorkflows: () => Promise<void>;
  repairGrid?: boolean;
  returnOptions?: React.ReactNode;
}) {
  const [document, setDocument] = useState<WorkflowDocument>();
  const [profileId, setProfileId] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [fullReference, setFullReference] = useState(false);
  const [starting, setStarting] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const [selectedPath, setSelectedPath] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const startId = useRef("");
  const loadedText = useRef("");
  const request = useRef(0);
  const file = binding ? undefined : resolveToolWorkflow(tool, serverWorkflows);
  const relight = tool.id === "relight";
  const glow = tool.id === "glow";
  const studio = relight || glow;
  const busy = !!job && !["completed", "failed", "cancelled"].includes(job.status);
  const needsReference =
    tool.id === "outfit" && !!document &&
    hasMissingOutfitReference(document.workflow, document.descriptor.controls ?? []);
  useEffect(() => {
    const current = ++request.current;
    setDocument(undefined);
    setError("");
    if ((!file && !binding) || !serverUrl || !catalog) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void (
      binding
        ? Promise.resolve(binding.text)
        : readServerWorkflow(serverUrl, file!.path)
    )
      .then((text) => {
        const parsed = parseToolWorkflow(text, tool.id, catalog);
        if (request.current !== current) return;
        loadedText.current = text;
        setDocument(parsed);
        setProfileId((previous) =>
          parsed.descriptor.profiles?.some((profile) => profile.id === previous)
            ? previous
            : (parsed.descriptor.profiles?.[0]?.id ?? ""),
        );
      })
      .catch((failure) => {
        if (request.current === current) setError(readableError(failure));
      })
      .finally(() => {
        if (request.current === current) setLoading(false);
      });
    return () => {
      request.current++;
    };
  }, [
    file?.path,
    file?.modified,
    binding?.text,
    serverUrl,
    catalog,
    revision,
    tool.id,
  ]);
  async function bindWorkflow(name: string, text: string) {
    parseToolWorkflow(text, tool.id, catalog);
    await onBind({ name, text });
    setRevision((value) => value + 1);
    setChoosing(false);
    setError("");
  }
  async function choose(action: () => Promise<void>) {
    setBindingBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      setBindingBusy(false);
    }
  }
  function change(
    nodeId: string,
    field: string,
    value: string | number | boolean,
  ) {
    setDocument((previous) => {
      if (!previous?.workflow[nodeId]) return previous;
      return {
        ...previous,
        workflow: updateWorkflowInput(previous.workflow, nodeId, field, value),
      };
    });
  }
  return (
    <>
      <button className="back-button" onClick={onBack}>
        <Icon name="back" size={16} />
        返回基础编辑
      </button>
      <div className="detail-heading">
        <div className="tool-icon large">
          <Icon name={tool.icon} size={22} />
        </div>
        <h1>{tool.name}</h1>
        <span className={`pending-badge ${document ? "is-matched" : ""}`}>
          {document ? "已匹配" : loading ? "匹配中" : "待匹配"}
        </span>
      </div>
      <p className="detail-description">{tool.description}</p>
      <div className="bound-workflow-readout">
        <Icon name="folder" size={16} />
        <span>
          {binding?.name.replace(/\.json$/i, "") ??
            file?.path.replace(/\.json$/i, "") ??
            (tool.workflowNames?.length
              ? "连接后自动匹配对应工作流"
              : "超清工作流暂未指定")}
        </span>
        <button
          className="icon-button"
          disabled={bindingBusy}
          aria-label="选择或导入工作流"
          aria-expanded={choosing}
          onClick={() => setChoosing((value) => !value)}
        >
          <Icon name="refresh" size={14} spin={bindingBusy || loading} />
        </button>
      </div>
      {choosing && (
        <div className="form-panel panel-reveal">
          <div className="panel-heading">
            <h2>选择工作流</h2>
            <button
              className="text-button"
              disabled={bindingBusy || !serverUrl}
              onClick={() => void choose(refreshWorkflows)}
            >
              刷新列表
            </button>
          </div>
          <Field label="ComfyUI 已保存的工作流">
            <select
              aria-label="选择基础编辑工作流"
              value={selectedPath}
              disabled={bindingBusy}
              onChange={(event) => setSelectedPath(event.target.value)}
            >
              <option value="">选择工作流</option>
              {serverWorkflows.map((item) => (
                <option key={item.path} value={item.path}>
                  {item.path}
                </option>
              ))}
            </select>
          </Field>
          <div className="button-row">
            <button
              className="secondary-button"
              disabled={!selectedPath || !catalog || bindingBusy}
              onClick={() =>
                void choose(async () =>
                  bindWorkflow(
                    selectedPath,
                    await readServerWorkflow(serverUrl, selectedPath),
                  ),
                )
              }
            >
              使用所选工作流
            </button>
            <button
              className="secondary-button"
              disabled={bindingBusy || !catalog}
              onClick={() => {
                if (!isPhotoshopHost()) {
                  fileInput.current?.click();
                  return;
                }
                void choose(async () => {
                  const picked = await requestHost<{
                    name: string;
                    text: string;
                  } | null>("workflow.pick", undefined, 300000);
                  if (picked) await bindWorkflow(picked.name, picked.text);
                });
              }}
            >
              导入本地 JSON
            </button>
            <button
              className="text-button"
              disabled={bindingBusy}
              onClick={() =>
                void choose(async () => {
                  await onBind(null);
                  setRevision((value) => value + 1);
                  setChoosing(false);
                })
              }
            >
              恢复自动匹配
            </button>
          </div>
          <input
            ref={fileInput}
            className="file-input"
            type="file"
            accept=".json,application/json"
            aria-label="导入基础编辑工作流 JSON"
            onChange={(event) => {
              const picked = event.target.files?.[0];
              event.target.value = "";
              if (picked)
                void choose(async () => {
                  if (picked.size > MAX_WORKFLOW_BYTES)
                    throw new AppError(
                      "WORKFLOW_SIZE",
                      "工作流文件不能超过 2 MB。",
                    );
                  await bindWorkflow(picked.name, await picked.text());
                });
            }}
          />
          <p className="field-note">
            支持 # / SDPPP 声明工作流与 API JSON
          </p>
        </div>
      )}
      {error && (
        <div className="error-banner inline" role="alert">
          {error}
        </div>
      )}
      {document && !studio && (
        <div className="form-panel panel-reveal">
          {["remove", "outpaint"].includes(tool.id) ? (
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label="自动全图参考"
                checked
                disabled
              />
              全图参考（自动 · 仅回写选区）
            </label>
          ) : (
            <label className="checkbox-row">
              <input
                aria-label="全图参考"
                type="checkbox"
                checked={fullReference}
                onChange={(event) => setFullReference(event.target.checked)}
              />
              全图参考
            </label>
          )}
          {job?.toolId === tool.id && job.noSelection && (
            <p className="field-note" style={{ marginTop: 6 }}>
              {["remove", "outpaint"].includes(tool.id)
                ? "当前无选区，请先圈选待处理区域。"
                : "当前无选区，本次使用整幅画布。"}
            </p>
          )}
        </div>
      )}
      {document && !studio && (
        <WorkflowControls
          simple
          workflow={document.workflow}
          descriptor={document.descriptor}
          profileId={profileId}
          onProfileChange={setProfileId}
          catalog={catalog}
          onChange={change}
          serverUrl={serverUrl}
          host={host}
          onInspect={inspect}
          sourceKey={`${binding?.name ?? file?.path}:${file?.modified}:${revision}`}
          onCaptured={(control, input) =>
            setDocument((previous) =>
              previous
                ? {
                    ...previous,
                    workflow: bindCapturedInput(
                      previous.workflow,
                      control.nodeId,
                      control.field,
                      input,
                    ),
                  }
                : previous,
            )
          }
        />
      )}
      {!studio && returnOptions}
      <div className="run-area">
        <div className="inline-status">
          <span className="status-dot" />
          {job?.toolId === tool.id
            ? job.message
            : needsReference
              ? "请先选择服装参考图"
              : document
                ? "就绪"
                : "待匹配工作流"}
        </div>
        {relight ? (
          <RelightStudio
            key={serverUrl}
            workflow={document}
            serverUrl={serverUrl}
            disabled={loading || bindingBusy}
            busy={busy}
            onJob={onJob}
          />
        ) : glow ? (
          <GlowStudio
            key={serverUrl}
            workflow={document}
            serverUrl={serverUrl}
            disabled={loading || bindingBusy}
            busy={busy}
            onJob={onJob}
          />
        ) : (
          <button
            className="primary-button full"
            disabled={
              starting || bindingBusy || loading || !document ||
              needsReference || !isPhotoshopHost()
            }
            onClick={async () => {
              if (starting || !document || (!file && !binding)) return;
              setStarting(true);
              setError("");
              // Retain the token after a bridge timeout so a retry cannot submit the same click twice.
              startId.current ||= createUuid();
              try {
                const controls =
                  document.descriptor.controls ??
                  declaredWorkflowControls(document.workflow);
                onJob(
                  await requestHost<BasicJob>("job.start", {
                    requestId: startId.current,
                    url: serverUrl,
                    path: binding?.name ?? file!.path,
                    workflowText: loadedText.current,
                    toolId: tool.id,
                    profileId,
                    fullReference,
                    repairGrid,
                    values: controls.map((control) => ({
                      nodeId: control.nodeId,
                      field: control.field,
                      value:
                        document.workflow[control.nodeId].inputs[control.field],
                    })),
                  }),
                );
                startId.current = "";
              } catch (failure) {
                if (!(failure instanceof AppError && ["HOST_TIMEOUT", "HOST_BRIDGE"].includes(failure.code)))
                  startId.current = "";
                setError(readableError(failure));
              } finally {
                setStarting(false);
              }
            }}
          >
            <Icon name="spark" size={17} />
            {starting ? "正在启动…" : "运行"}
          </button>
        )}
      </div>
    </>
  );
}

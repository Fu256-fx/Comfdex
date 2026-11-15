import { useEffect, useRef, useState } from "react";
import { AppError, readableError } from "../core/errors";
import { MAX_WORKFLOW_BYTES } from "../core/workflows";
import { createUuid } from "../core/id";
import {
  bindCapturedInput,
  updateWorkflowInput,
  parseWorkflowDocument,
  declaredWorkflowControls,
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
  const request = useRef(0);
  const file = binding ? undefined : resolveToolWorkflow(tool, serverWorkflows);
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
        const parsed = prepareBasicWorkflow(
          parseWorkflowDocument(text, catalog),
          tool.id,
          catalog,
        );
        if (request.current !== current) return;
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
    prepareBasicWorkflow(
      parseWorkflowDocument(text, catalog),
      tool.id,
      catalog,
    );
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
          <Icon name={tool.icon} size={28} />
        </div>
        <div>
          <div className="eyebrow">{tool.english}</div>
          <h1>{tool.name}</h1>
        </div>
        <span className="pending-badge">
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
          <Icon name="refresh" size={14} />
        </button>
      </div>
      {choosing && (
        <div className="form-panel">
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
            选择会保存到当前工具。支持带 # 或 SDPPP 参数声明的工作流与 API
            JSON。 画布按保存时启用的分支导入，切换功能后请在 ComfyUI
            保存并重新读取。
          </p>
        </div>
      )}
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {document && (
        <div className="form-panel">
          <p className="field-note">
            {["remove", "outpaint"].includes(tool.id)
              ? "运行时自动读取全画布与当前选区，生成结果仅包含选区，并以新图层回到原位置。"
              : "点击运行时自动读取当前选区，处理后回到原位置的新图层。当前无选区时使用整幅画布。"}
          </p>
          {job?.toolId === tool.id && job.noSelection && (
            <p className="field-note">
              {["remove", "outpaint"].includes(tool.id)
                ? "当前无选区，请先圈选待处理区域。"
                : "当前无选区，本次使用整幅画布。"}
            </p>
          )}
          {["remove", "outpaint"].includes(tool.id) && (
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label="自动全图参考"
                checked
                disabled
              />
              全图参考（自动）
            </label>
          )}
          {tool.id !== "remove" && tool.id !== "outpaint" && (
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
          {tool.id !== "remove" && tool.id !== "outpaint" && (
            <p className="field-note">
              {fullReference
                ? "使用整图提供上下文，仅回写原选区。"
                : "直接截取当前选区进行处理。"}
            </p>
          )}
          {tool.id === "remove" && (
            <p className="field-note">
              已自动启用全图上下文参考。圈选要移除的内容，后端仅输出选区内容并原位回写。
            </p>
          )}
          {tool.id === "outpaint" && (
            <p className="field-note">
              已自动启用全图上下文参考。圈选待补区域，可包含部分原图；后端仅输出选区内容并原位回写。
            </p>
          )}
        </div>
      )}
      {document && (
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
      {returnOptions}
      <div className="run-area">
        <div className="inline-status">
          <span className="status-dot" />
          {job?.toolId === tool.id
            ? job.message
            : document
              ? "已准备好，运行时读取最新选区"
              : "等待工作流匹配"}
        </div>
        <button
          className="primary-button full"
          disabled={
            starting ||
            bindingBusy ||
            loading ||
            !document ||
            !isPhotoshopHost() ||
            (!!job &&
              !["completed", "failed", "cancelled"].includes(job.status))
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
                  workflowText: binding?.text,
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
              setError(readableError(failure));
            } finally {
              setStarting(false);
            }
          }}
        >
          <Icon name="spark" size={17} />
          {starting ? "正在启动…" : "运行"}
        </button>
      </div>
    </>
  );
}

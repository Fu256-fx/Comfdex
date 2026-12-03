import { useEffect, useMemo, useRef, useState } from "react";
import type {
  SdpppNode,
  SdpppScope,
  SdpppSnapshot,
  SdpppWidget,
} from "../core/sdppp-runtime";
import { normalizeComfyUrl } from "../core/config";
import { parseWorkflow, parseWorkflowJson } from "../core/workflows";
import { bindCapturedInput } from "../core/workflow-document";
import { readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import { getSdpppRuntime, trackSdpppJob } from "../services/sdppp-runtime";
import { ImageInputPicker } from "./workflow-controls";
import { Field } from "./fields";
import type {
  ApiWorkflow,
  CapturedInput,
  BasicJob,
  HostInfo,
  ImageInputOptions,
  WorkflowPreset,
} from "../types";

const supported = new Set([
  "toggle",
  "number",
  "slider",
  "combo",
  "segment",
  "string",
  "text",
  "customtext",
  "video",
  "images",
  "masks",
  "IMAGE_PATH",
  "MASK_PATH",
  "PS_DOCUMENT",
  "PS_LAYER",
]);
function imageOptions(widget: SdpppWidget): ImageInputOptions {
  const options = widget.options ?? {};
  const simple = options["#sdppp_variant"] === "simple";
  const boundary = options["#sdppp_simple_boundary"];
  const mask = options["#sdppp_simple_mask"];
  return {
    kind:
      simple && options["#sdppp_simple_content"] === "curlayer"
        ? "layer"
        : "document",
    range: simple
      ? boundary === "curlayer"
        ? "layer"
        : boundary === "selection"
          ? "selection"
          : "document"
      : "selection",
    mask: simple
      ? mask === "selection"
        ? "selection"
        : mask === "curlayer"
          ? "layer-alpha"
          : "none"
      : "selection",
  };
}

export function SdpppPanel({
  visible,
  text,
  serverUrl,
  name,
  scope = "workflow",
  presetId,
  host,
  job,
  onJob,
  onSave,
  notify,
}: {
  visible: boolean;
  text: string;
  serverUrl: string;
  name: string;
  scope?: SdpppScope;
  presetId: string;
  host?: HostInfo | null;
  job: BasicJob | null;
  onJob: (job: BasicJob) => void;
  onSave?: (preset: WorkflowPreset) => Promise<void>;
  notify: (message: string) => void;
}) {
  const runtime = useMemo(() => getSdpppRuntime(serverUrl, scope), [serverUrl, scope]);
  const alive = useRef(true);
  const loadVersion = useRef(0);
  const [state, setState] = useState<SdpppSnapshot & { revision: number }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadStage, setLoadStage] = useState("正在打开工作流环境…");
  const [output, setOutput] = useState("");
  const [primaryInput, setPrimaryInput] = useState("");
  const [presetName, setPresetName] = useState(name);
  const active = useRef(false);
  const ownedPreset = useRef(presetId);
  const submitted = useRef("");
  const inputOptions = useRef(new Map<string, ImageInputOptions>());
  const url = serverUrl ? normalizeComfyUrl(serverUrl) : "";

  const call = (action: string, payload: unknown = {}, timeout = 60000) =>
    runtime.call(action, payload, timeout);
  useEffect(() => runtime.onError(setError), [runtime]);
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      loadVersion.current++;
    };
  }, [text, url]);
  useEffect(() => {
    if (!state || !visible) return;
    const timer = setInterval(() => {
      if (!active.current)
        void call("snapshot", {}, 4000)
          .then((value) =>
            setState((previous) =>
              JSON.stringify(previous) === JSON.stringify(value)
                ? previous
                : value,
            ),
          )
          .catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [state?.revision, url, visible]);
  async function load(restart = false) {
    const version = ++loadVersion.current;
    setLoading(true);
    setError("");
    setState(undefined);
    try {
      setLoadStage("正在打开工作流环境…");
      await runtime.reload(restart);
      const deadline = Date.now() + 30000;
      while (alive.current && version === loadVersion.current) {
        try {
          if ((await call("hello", {}, 1200)).ready) break;
        } catch {
          /* Frame scripts may still be loading. */
        }
        if (Date.now() > deadline)
          throw new Error(
            "ComfyUI 工作流环境未能初始化，请确认当前 ComfyUI 已加载 sd-ppp 节点，再重新读取。",
          );
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      if (!alive.current || version !== loadVersion.current) return;
      if (isPhotoshopHost() && !window.comfdexDesktop) {
        setLoadStage("正在连接 Photoshop…");
        await call("connect", {}, 10000);
      }
      setLoadStage("正在读取声明参数…");
      const loaded = await call("load", { text }, 45000);
      if (alive.current && version === loadVersion.current) setState(loaded);
    } catch (failure) {
      if (alive.current && version === loadVersion.current)
        setError(readableError(failure));
    } finally {
      if (alive.current && version === loadVersion.current) setLoading(false);
    }
  }
  async function change(node: SdpppNode, widget: SdpppWidget, value: any) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      setState(
        await call("set", {
          revision: state?.revision,
          nodeId: node.id,
          index: widget.index,
          value,
        }),
      );
      return true;
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  const selectedOutput = state?.outputs.some((item) => item.id === output)
    ? output
    : (state?.outputs[0]?.id ?? "");
  const imageInputs = state?.imageNodes.filter((item) => !item.mask) ?? [];
  const selectedInput = imageInputs.some((item) => item.id === primaryInput)
    ? primaryInput
    : (imageInputs[0]?.id ?? "");
  const primaryImage = state?.nodes
    .find((item) => item.id === selectedInput)
    ?.widgets.find((widget) =>
      ["images", "IMAGE_PATH"].includes(widget.outputType),
    );
  const primaryCapture = runtime.captures.get(
    String(primaryImage?.value ?? ""),
  );
  const unsupported =
    state?.nodes.flatMap((node) =>
      node.widgets
        .filter((widget) => !supported.has(widget.outputType))
        .map((widget) => `${node.title}：${widget.outputType}`),
    ) ?? [];
  const blocked = [...(state?.errors ?? []), ...unsupported];
  return (
    <>
      <div className="form-panel" data-sdppp-runtime="true">
        <div className="panel-heading">
          <h2>工作流参数</h2>
          <span className="soft-badge">SDPPP 声明</span>
        </div>
        {loading && <p role="status">{loadStage}</p>}
        {error && (
          <p className="validation-message error" role="alert">
            {error}
          </p>
        )}
        {!loading && !state && (
          <button className="secondary-button" onClick={() => void load(true)}>
            重新读取
          </button>
        )}
        {!!blocked.length && (
          <p className="validation-message error" role="alert">
            {blocked.join("；")}
          </p>
        )}
        <fieldset
          disabled={
            busy ||
            loading ||
            (!!job &&
              !job.accepted &&
              ["validating", "queued"].includes(job.status))
          }
          className="sdppp-controls"
        >
          {state?.nodes.map((node) => (
            <section className="sdppp-node" key={node.id}>
              <h3>{node.title.replace(/^#\s*/, "")}</h3>
              {node.hint && <p className="field-note">{node.hint}</p>}
              <div className="sdppp-widget-row">
                {node.widgets.map((widget) => {
                  const label = widget.name || node.title.replace(/^#\s*/, "");
                  const key = `${node.id}:${widget.index}`;
                  if (
                    ["images", "masks", "IMAGE_PATH", "MASK_PATH"].includes(
                      widget.outputType,
                    )
                  ) {
                    const mask = ["masks", "MASK_PATH"].includes(
                      widget.outputType,
                    );
                    return (
                      <ImageInputPicker
                        key={key}
                        control={{
                          nodeId: node.id,
                          field: "image",
                          label,
                          hint: node.hint,
                          maskChannel: mask
                            ? String(
                                widget.options?.comfdex_mask_channel ?? "alpha",
                              )
                            : undefined,
                        }}
                        value={String(widget.value ?? "")}
                        options={(widget.options?.values ?? []).map(String)}
                        serverUrl={url}
                        host={host}
                        initialOptions={imageOptions(widget)}
                        onOptionsChange={(options) =>
                          inputOptions.current.set(node.id, options)
                        }
                        onChange={(value) => void change(node, widget, value)}
                        onCaptured={async (input) => {
                          if (
                            await change(
                              node,
                              widget,
                              mask ? (input.mask ?? input.image) : input.image,
                            )
                          )
                            runtime.captures.set(input.image, {
                              ...input,
                              previewDataUrl: undefined,
                            });
                        }}
                      />
                    );
                  }
                  const values = widget.options?.values;
                  return (
                    <div
                      key={key}
                      style={{
                        flex: `${widget.uiWeight ?? 12} 1 calc(${((widget.uiWeight ?? 12) / 12) * 100}% - 12px)`,
                      }}
                    >
                      <Field label={label}>
                        {widget.outputType === "toggle" ? (
                          <input
                            aria-label={label}
                            type="checkbox"
                            checked={Boolean(widget.value)}
                            onChange={(event) =>
                              void change(node, widget, event.target.checked)
                            }
                          />
                        ) : values ? (
                          <select
                            aria-label={label}
                            value={String(widget.value ?? "")}
                            onChange={(event) =>
                              void change(
                                node,
                                widget,
                                values.find(
                                  (value) =>
                                    String(value) === event.target.value,
                                ) ?? event.target.value,
                              )
                            }
                          >
                            {!values.some(
                              (value) => value === widget.value,
                            ) && (
                              <option value={String(widget.value ?? "")}>
                                {String(widget.value ?? "")}
                              </option>
                            )}
                            {values.map((value, index) => (
                              <option key={index} value={String(value)}>
                                {String(value)}
                              </option>
                            ))}
                          </select>
                        ) : ["text", "customtext"].includes(
                            widget.outputType,
                          ) || widget.options?.multiline ? (
                          <textarea
                            aria-label={label}
                            rows={3}
                            defaultValue={String(widget.value ?? "")}
                            onBlur={(event) => {
                              if (event.target.value !== widget.value)
                                void change(node, widget, event.target.value);
                            }}
                          />
                        ) : (
                          <input
                            aria-label={label}
                            type={
                              typeof widget.value === "number"
                                ? "number"
                                : "text"
                            }
                            min={widget.options?.min}
                            max={widget.options?.max}
                            step={widget.options?.step ?? "any"}
                            defaultValue={String(widget.value ?? "")}
                            key={`${key}:${widget.value}`}
                            onBlur={(event) => {
                              const value =
                                typeof widget.value === "number"
                                  ? Number(event.target.value)
                                  : event.target.value;
                              if (value !== widget.value)
                                void change(node, widget, value);
                            }}
                          />
                        )}
                      </Field>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </fieldset>
        {!!state && !state.nodes.length && <p>当前启用的分支没有声明参数。</p>}
      </div>
      {!!state && (
        <div className="form-panel">
          {!!imageInputs.length && (
            <Field label="主图尺寸与回传对齐入口">
              <select
                aria-label="回传对齐入口"
                value={selectedInput}
                onChange={(event) => setPrimaryInput(event.target.value)}
              >
                {imageInputs.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
              {primaryCapture && (
                <p className="field-note">
                  本次输入与最终输出：{primaryCapture.bounds.width} ×{" "}
                  {primaryCapture.bounds.height} 像素
                </p>
              )}
            </Field>
          )}
          <Field label="回传输出">
            <select
              aria-label="SDPPP 回传输出"
              value={selectedOutput}
              onChange={(event) => setOutput(event.target.value)}
            >
              {!state.outputs.length && (
                <option value="">当前分支没有图片输出</option>
              )}
              {state.outputs.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </Field>
          <button
            className="primary-button full"
            disabled={
              busy ||
              loading ||
              !!blocked.length ||
              !isPhotoshopHost() ||
              (!!job &&
                !["completed", "failed", "cancelled"].includes(job.status))
            }
            onClick={async () => {
              if (active.current) return;
              active.current = true;
              setBusy(true);
              setError("");
              try {
                // Refresh only the primary Photoshop input. Reference images
                // retain their selected files or explicitly captured content.
                const options =
                  inputOptions.current.get(selectedInput) ??
                  (primaryImage ? imageOptions(primaryImage) : undefined);
                if (primaryImage && options && options.kind !== "file") {
                  const input = await requestHost<CapturedInput>(
                    "ps.capture",
                    { url, options },
                    45000,
                  );
                  const refreshed = await call("set", {
                    revision: state?.revision,
                    nodeId: selectedInput,
                    index: primaryImage.index,
                    value: input.image,
                  });
                  setState(refreshed);
                  runtime.captures.set(input.image, {
                    ...input,
                    previewDataUrl: undefined,
                  });
                }
                const prepared = await call("prepare");
                let graph: ApiWorkflow = parseWorkflow(
                  JSON.stringify(prepared.prompt),
                );
                for (const [id, node] of Object.entries(graph)) {
                  const input = runtime.captures.get(String(node.inputs.image));
                  if (node.class_type === "LoadImage" && input)
                    graph = bindCapturedInput(graph, id, "image", input);
                }
                submitted.current ||= createUuid();
                runtime.pendingRequest = submitted.current;
                const started = await requestHost<BasicJob>("job.start", {
                  requestId: submitted.current,
                  toolId: "workflow",
                  url,
                  path: "",
                  workflowText: JSON.stringify(graph),
                  workflowCanvasText: prepared.workflowCanvasText,
                  profileId: "",
                  values: [],
                  fullReference: false,
                  workflowInputNodes: [],
                  workflowOutputNode: selectedOutput || undefined,
                  workflowPrimaryInputNode: selectedInput || undefined,
                  losslessWorkflow: true,
                });
                trackSdpppJob(runtime, started.id);
                onJob(started);
                submitted.current = "";
              } catch (failure) {
                if (
                  !runtime.pendingRequest ||
                  !["HOST_TIMEOUT", "HOST_BRIDGE"].includes(
                    String((failure as any)?.code),
                  )
                ) {
                  runtime.pendingRequest = "";
                  await call("rejected").catch(() => {});
                }
                setError(readableError(failure));
              } finally {
                active.current = false;
                setBusy(false);
              }
            }}
          >
            {busy ? "正在处理…" : "运行工作流"}
          </button>
          <p className="field-note">输出尺寸与回传位置跟随主图入口</p>
          {onSave && <>
          <Field label="预设名称">
            <input
              aria-label="SDPPP 预设名称"
              value={presetName}
              onChange={(event) => setPresetName(event.target.value)}
            />
          </Field>
          <button
            className="secondary-button full"
            disabled={busy || !presetName.trim()}
            onClick={async () => {
              if (active.current) return;
              active.current = true;
              setBusy(true);
              try {
                const current: SdpppSnapshot = await call("snapshot");
                parseWorkflowJson(current.canvasText);
                const id = ownedPreset.current || createUuid();
                await onSave({
                  schemaVersion: 1,
                  id,
                  name: presetName.trim(),
                  workflow: {},
                  bindings: [],
                  outputs: current.outputs.map((item) => item.id),
                  createdAt: new Date().toISOString(),
                  descriptor: { sdppp: true },
                  canvasText: current.canvasText,
                });
                ownedPreset.current = id;
                notify("已保存原始画布及当前参数。");
              } catch (failure) {
                setError(readableError(failure));
              } finally {
                active.current = false;
                setBusy(false);
              }
            }}
          >
            保存本地预设
          </button>
          </>}
        </div>
      )}
    </>
  );
}

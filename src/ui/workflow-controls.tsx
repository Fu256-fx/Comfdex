import { useEffect, useRef, useState } from "react";
import { catalogNumber, NumericStepper } from "./numeric-stepper";
import { defaultImageInput } from "../core/image-input";
import { readableError } from "../core/errors";
import { comboOptions } from "../core/workflows";
import {
  declaredWorkflowControls,
  selectWorkflowProfile,
} from "../core/workflow-document";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import type {
  ApiWorkflow,
  CapturedInput,
  HostInfo,
  ImageInputOptions,
  NodeCatalog,
  WorkflowControl,
  WorkflowDescriptor,
} from "../types";
import { Field } from "./fields";
import { Icon } from "./icons";

export function ImageInputPicker({
  control,
  value,
  options,
  serverUrl,
  host,
  onInspect,
  onChange,
  onCaptured,
  compact = false,
  initialOptions,
  onOptionsChange,
}: {
  control: WorkflowControl;
  value: string;
  options: string[];
  serverUrl: string;
  host?: HostInfo | null;
  onInspect?: () => Promise<void>;
  onChange: (value: string) => void;
  onCaptured: (result: CapturedInput) => void;
  compact?: boolean;
  initialOptions?: ImageInputOptions;
  onOptionsChange?: (options: ImageInputOptions) => void;
}) {
  const [input, setInput] = useState<ImageInputOptions>(
    () => initialOptions ?? defaultImageInput(),
  );
  useEffect(() => {
    onOptionsChange?.(input);
  }, [input]);
  const [panel, setPanel] = useState<"range" | "mask" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [capture, setCapture] = useState<CapturedInput>();
  const [preview, setPreview] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true;
    if (capture?.image === value && capture.previewDataUrl) {
      setPreview(capture.previewDataUrl);
      return;
    }
    setPreview("");
    if (value && serverUrl && isPhotoshopHost())
      void requestHost<{ dataUrl: string }>(
        "comfy.image.preview",
        { url: serverUrl, name: value },
        15000,
      )
        .then((result) => {
          if (current) setPreview(result.dataUrl);
        })
        .catch(() => {});
    return () => {
      current = false;
    };
  }, [value, serverUrl, capture]);
  const document = capture?.document ?? host?.document;
  const sourceLabels = {
    selection: "当前选区",
    document: "当前画布",
    layer: "选中图层",
    file: "服务器图片",
  };
  const rangeLabels = {
    auto: "",
    selection: "当前选区范围",
    document: "整个画布范围",
    layer: "选中图层边界",
  };
  useEffect(() => {
    const clear = () => {
      if (/(?:^|\/)comfdex-[0-9a-f-]{36}/i.test(value)) {
        setCapture(undefined);
        setPreview("");
        onChange("");
      }
    };
    window.addEventListener("comfdex-cache-changed", clear);
    return () => window.removeEventListener("comfdex-cache-changed", clear);
  }, [value, onChange]);
  async function captureImage(options: ImageInputOptions) {
    setBusy(true);
    setError("");
    try {
      const result = await requestHost<CapturedInput>(
        "ps.capture",
        {
          url: serverUrl,
          options,
          ...(control.maskChannel ? { maskChannel: control.maskChannel } : {}),
        },
        45000,
      );
      if (!alive.current) return;
      setCapture(result);
      setPreview(result.previewDataUrl ?? "");
      onCaptured(result);
    } catch (failure) {
      if (alive.current) setError(readableError(failure));
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  if (compact)
    return (
      <Field label={control.label} note={control.hint}>
        <select
          aria-label={control.label}
          value={value}
          onChange={(event) => {
            setCapture(undefined);
            onChange(event.target.value);
          }}
        >
          {!options.includes(value) && (
            <option value={value}>{value || "选择参考图"}</option>
          )}
          {options.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
        <button
          className="secondary-button full"
          disabled={busy || !isPhotoshopHost() || !serverUrl}
          onClick={() => void captureImage(defaultImageInput())}
        >
          {busy ? "正在读取…" : `将当前选区用作${control.label}`}
        </button>
        {preview && (
          <div className="image-reference-preview panel-reveal">
            <img src={preview} alt={`${control.label}预览`} />
            <button
              className="text-button"
              onClick={() => {
                setCapture(undefined);
                setPreview("");
                onChange("");
              }}
            >
              清除参考图
            </button>
          </div>
        )}
        {capture && (
          <p className="field-note">
            已读取 {capture.bounds.width} × {capture.bounds.height}
            {capture.noSelection ? "，当前无选区，使用整幅画布" : ""}
          </p>
        )}
        {error && (
          <p className="validation-message error" role="alert">
            {error}
          </p>
        )}
      </Field>
    );
  return (
    <div className="image-input-picker" data-image-node={control.nodeId}>
      <div className="panel-heading">
        <h3>{control.label}</h3>
        {onInspect && (
          <button
            className="icon-button"
            aria-label={`刷新文档 · ${control.label}`}
            onClick={() => {
              setCapture(undefined);
              void onInspect();
            }}
          >
            <Icon name="refresh" size={14} />
          </button>
        )}
      </div>
      <Field label="输入来源">
        <select
          aria-label={`输入来源 · ${control.label}`}
          value={input.kind}
          onChange={(event) => {
            setInput({
              ...input,
              kind: event.target.value as ImageInputOptions["kind"],
            });
            setError("");
          }}
        >
          {Object.entries(sourceLabels).map(([kind, label]) => (
            <option key={kind} value={kind}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <div className="image-option-toolbar">
        <button
          className={`image-option-button ${panel === "range" ? "active" : ""}`}
          disabled={input.kind === "file"}
          aria-label={`限制图像范围 · ${control.label}`}
          aria-expanded={panel === "range"}
          onClick={() => setPanel(panel === "range" ? null : "range")}
        >
          <Icon name="crop" size={20} />
          <span>限制图像范围</span>
        </button>
        <button
          className={`image-option-button ${panel === "mask" ? "active" : ""}`}
          disabled={input.kind === "file"}
          aria-label={`选取图像遮罩 · ${control.label}`}
          aria-expanded={panel === "mask"}
          onClick={() => setPanel(panel === "mask" ? null : "mask")}
        >
          <Icon name="mask" size={20} />
          <span>选取图像遮罩</span>
        </button>
      </div>
      {input.kind !== "file" && panel === "range" && (
        <Field label="图像范围">
          <select
            aria-label={`图像范围 · ${control.label}`}
            value={input.range}
            onChange={(event) =>
              setInput({
                ...input,
                range: event.target.value as ImageInputOptions["range"],
              })
            }
          >
            <option value="auto">跟随输入来源</option>
            <option value="selection">当前选区范围</option>
            <option value="document">整个画布范围</option>
            <option value="layer">选中图层边界</option>
          </select>
        </Field>
      )}
      {input.kind !== "file" && panel === "mask" && (
        <Field label="图像遮罩">
          <select
            aria-label={`图像遮罩 · ${control.label}`}
            value={input.mask}
            onChange={(event) =>
              setInput({
                ...input,
                mask: event.target.value as ImageInputOptions["mask"],
              })
            }
          >
            <option value="selection">当前选区遮罩</option>
            <option value="layer-mask">当前图层蒙版</option>
            <option value="layer-alpha">当前图层透明度</option>
            <option value="none">不附加遮罩</option>
          </select>
        </Field>
      )}
      {input.kind === "file" ? (
        <Field label="服务器图片">
          <select
            aria-label={`服务器图片 · ${control.label}`}
            value={value}
            onChange={(event) => {
              setCapture(undefined);
              onChange(event.target.value);
            }}
          >
            {!options.includes(value) && (
              <option value={value}>{value || "选择已有图片"}</option>
            )}
            {options.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </Field>
      ) : (
        <button
          className="secondary-button full"
          disabled={busy || !isPhotoshopHost() || !serverUrl}
          onClick={() => void captureImage(input)}
        >
          <Icon name="upload" size={15} />
          {busy
            ? "正在读取图片与遮罩…"
            : `读取${sourceLabels[input.kind]}${rangeLabels[input.range] ? `（${rangeLabels[input.range]}）` : ""}`}
        </button>
      )}
      {document &&
        !document.selection &&
        (input.kind === "selection" || input.range === "selection") && (
          <p className="field-note">当前无选区，将使用整幅画布。</p>
        )}
      {control.hint && <p className="field-note">{control.hint}</p>}
      {preview && (
        <div className="image-reference-preview panel-reveal">
          <img src={preview} alt={`${control.label}预览`} />
        </div>
      )}
      {capture && (
        <p className="validation-message" role="status">
          已绑定 {capture.bounds.width} × {capture.bounds.height} 图片
          {capture.mask ? "及遮罩" : ""}。
          {capture.noSelection ? "当前无选区，已按设置回退。" : ""}
        </p>
      )}
      {value && (
        <p className="image-filename" title={value}>
          {value}
        </p>
      )}
      {error && (
        <p className="validation-message error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function WorkflowControls({
  workflow,
  descriptor,
  catalog,
  profileId,
  onProfileChange,
  onChange,
  onCaptured,
  serverUrl = "",
  host,
  onInspect,
  sourceKey = "workflow",
  simple = false,
}: {
  workflow: ApiWorkflow;
  descriptor: WorkflowDescriptor;
  catalog?: NodeCatalog;
  profileId: string;
  onProfileChange: (id: string) => void;
  onChange: (
    nodeId: string,
    field: string,
    value: string | number | boolean,
  ) => void;
  onCaptured: (control: WorkflowControl, input: CapturedInput) => void;
  serverUrl?: string;
  host?: HostInfo | null;
  onInspect?: () => Promise<void>;
  sourceKey?: string;
  simple?: boolean;
}) {
  const profile =
    descriptor.profiles?.find((item) => item.id === profileId) ??
    descriptor.profiles?.[0];
  const active = selectWorkflowProfile(workflow, profile);
  const selectors = new Set(
    profile?.selectors.map(
      (selector) => `${selector.nodeId}:${selector.field}`,
    ),
  );
  const controls = (
    profile
      ? [
          ...(descriptor.controls ?? []).filter(
            (control) =>
              !descriptor.profiles?.some((item) =>
                item.controls.some(
                  (candidate) =>
                    candidate.nodeId === control.nodeId &&
                    candidate.field === control.field,
                ),
              ),
          ),
          ...profile.controls,
        ]
      : (descriptor.controls ?? declaredWorkflowControls(workflow))
  ).filter(
    (control) =>
      active[control.nodeId] &&
      !selectors.has(`${control.nodeId}:${control.field}`) &&
      (!control.when ||
        (profile?.selectors.find(
          (selector) =>
            selector.nodeId === control.when!.nodeId &&
            selector.field === control.when!.field,
        )?.value ??
          workflow[control.when.nodeId]?.inputs[control.when.field]) ===
          control.when.value),
  );
  const primaryImage = controls.find(
    (control) =>
      ["LoadImage", "ComfdexLoadImage16"].includes(
        active[control.nodeId]?.class_type,
      ) && control.field === "image",
  );
  return (
    <div
      className="form-panel profile-controls panel-reveal"
      data-profile={profile?.id ?? "declared"}
    >
      <div className="panel-heading">
        <h2>{profile ? "模型与编辑参数" : "工作流参数"}</h2>
        <span className="soft-badge">
          {descriptor.declaration === "comfdex" ? "Comfdex 声明" : "已声明节点"}
        </span>
      </div>
      {profile && (
        <div className="two-fields">
          <Field label="主模型">
            <select
              aria-label="主模型"
              value={profile.model}
              onChange={(event) => {
                const candidates = descriptor.profiles!.filter(
                  (item) => item.model === event.target.value,
                );
                onProfileChange(
                  (
                    candidates.find((item) => item.mode === profile.mode) ??
                    candidates[0]
                  ).id,
                );
              }}
            >
              {[...new Set(descriptor.profiles!.map((item) => item.model))].map(
                (model) => (
                  <option key={model}>{model}</option>
                ),
              )}
            </select>
          </Field>
          <Field label="编辑模式">
            <select
              aria-label="编辑模式"
              value={profile.mode}
              onChange={(event) =>
                onProfileChange(
                  descriptor.profiles!.find(
                    (item) =>
                      item.model === profile.model &&
                      item.mode === event.target.value,
                  )!.id,
                )
              }
            >
              {descriptor
                .profiles!.filter((item) => item.model === profile.model)
                .map((item) => (
                  <option key={item.id}>{item.mode}</option>
                ))}
            </select>
          </Field>
        </div>
      )}
      {!controls.length && (
        <p className="small-muted">
          在 ComfyUI 给节点标题加 # 即可显示在此处
        </p>
      )}
      {controls.map((control) => {
        const node = workflow[control.nodeId];
        const value = node.inputs[control.field];
        const schema =
          catalog?.[node.class_type]?.input?.required?.[control.field] ??
          catalog?.[node.class_type]?.input?.optional?.[control.field];
        const options = control.options ?? comboOptions(schema);
        if (simple && control === primaryImage) return null;
        if (
          ["LoadImage", "ComfdexLoadImage16"].includes(node.class_type) &&
          control.field === "image"
        )
          return (
            <ImageInputPicker
              compact={simple}
              key={`${sourceKey}:${control.nodeId}:${control.field}`}
              control={control}
              value={String(value)}
              options={options ?? []}
              serverUrl={serverUrl}
              host={host}
              onInspect={onInspect}
              onChange={(value) =>
                onChange(control.nodeId, control.field, value)
              }
              onCaptured={(result) => onCaptured(control, result)}
            />
          );
        return (
          <Field
            key={`${control.nodeId}:${control.field}`}
            label={control.label}
            note={control.hint}
          >
            {typeof value === "boolean" ? (
              <span className="checkbox-row">
                <input
                  aria-label={control.label}
                  type="checkbox"
                  checked={value}
                  onChange={(event) =>
                    onChange(
                      control.nodeId,
                      control.field,
                      event.target.checked,
                    )
                  }
                />
                {value ? "已开启" : "已关闭"}
              </span>
            ) : options?.length ? (
              <select
                aria-label={control.label}
                value={String(value)}
                onChange={(event) =>
                  onChange(
                    control.nodeId,
                    control.field,
                    typeof value === "number"
                      ? Number(event.target.value)
                      : event.target.value,
                  )
                }
              >
                {!options.includes(String(value)) && (
                  <option value={String(value)}>{String(value)}</option>
                )}
                {options.map((option) => (
                  <option key={option} value={option}>
                    {simple &&
                    option.startsWith("原图尺寸输出") &&
                    node.class_type === "LMCutoutPreset" &&
                    control.field === "mode"
                      ? "原图尺寸输出"
                      : option}
                  </option>
                ))}
              </select>
            ) : typeof value === "string" &&
              node.class_type.includes("String") ? (
              <textarea
                aria-label={control.label}
                rows={3}
                value={value}
                onChange={(event) =>
                  onChange(control.nodeId, control.field, event.target.value)
                }
              />
            ) : typeof value === "number" ? (
              <NumericStepper
                label={control.label}
                value={value}
                {...catalogNumber(schema)}
                onChange={(next) => onChange(control.nodeId, control.field, next)}
              />
            ) : (
              <input
                aria-label={control.label}
                type="text"
                value={String(value ?? "")}
                onChange={(event) =>
                  onChange(control.nodeId, control.field, event.target.value)
                }
              />
            )}
          </Field>
        );
      })}
    </div>
  );
}

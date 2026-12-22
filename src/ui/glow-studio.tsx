import {useStudioFullscreen,readPhoto} from "./studio-display";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  PointerEvent as ReactPointerEvent,
  WheelEvent as ReactWheelEvent,
} from "react";
import { readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import type { BasicJob, CapturedInput, WorkflowDocument } from "../types";
import type { GlowPreviewPasses } from "../host/glow-preview";
import {
  buildGlowSubmitGraph,
  clampGlowConfig,
  decodeGlowPasses,
  DEFAULT_GLOW_CONFIG,
  GLOW_PARAMETERS,
  GLOW_PRESETS,
  LENS_MODELS,
  glowConfigFromNode,
  thresholdAt,
  thresholdPosition,
  GLOW_VIEW_LABELS,
  GLOW_VIEW_MODES,
  GlowWebGLRenderer,
  initialGlowState,
  readGlowGraph,
  resolveGlowLights,
} from "./glow-preview";
import type {
  DecodedGlowPasses,
  GlowConfig,
  GlowGraphInfo,
  GlowNumericKey,
  LensModel,
  GlowPresetId,
  GlowStudioState,
  GlowViewMode,
  ViewportRenderState,
} from "./glow-preview";
import { Icon } from "./icons";
import { PanelDialog } from "./panel-dialog";
import "./relight-studio.css";
import "./glow-studio.css";

export { readGlowGraph };

interface PreparedGlow {
  capture: CapturedInput;
  preview: GlowPreviewPasses;
  decoded: DecodedGlowPasses;
  graph: GlowGraphInfo;
}

const TINT_SWATCHES = [
  { hex: "#ffffff", name: "自然白" },
  { hex: "#fff1dc", name: "暖白" },
  { hex: "#ffd8a6", name: "暖金" },
  { hex: "#cde4ff", name: "冷蓝" },
  { hex: "#ffd4e5", name: "柔粉" },
];
type StudioKey = GlowNumericKey | "surface" | "volume" | "dispersion";
interface SliderSpec {
  key: StudioKey;
  label: string;
  step: number;
  decimals: number;
  unit: string;
}
const CORE_SLIDERS: readonly SliderSpec[] = [
  { key: "exposure", label: "辉光强度", step: 0.01, decimals: 2, unit: "" },
  { key: "threshold", label: "高光阈值", step: 0.01, decimals: 2, unit: "" },
  { key: "radius", label: "镜头扩散", step: 1, decimals: 0, unit: " px" },
  { key: "surface", label: "场景光", step: 0.01, decimals: 2, unit: "%" },
  {
    key: "spatial_depth",
    label: "光路遮挡",
    step: 0.01,
    decimals: 2,
    unit: "%",
  },
];
const DISPERSION: SliderSpec = {
  key: "dispersion",
  label: "色散强度",
  step: 0.01,
  decimals: 2,
  unit: "%",
};
const LENS_HINTS = {
  photo: "径向暖琥珀与冷青蓝分离",
  cine: "横向棱镜分色，保留白芯",
  vintage: "复古反向色边，边缘色散更强",
};
function GlowSlider({
  spec,
  value,
  disabled,
  onChange,
}: {
  spec: SliderSpec;
  value: number;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  const id = useId();
  const [, paramMin, paramMax] = GLOW_PARAMETERS[
    spec.key as GlowNumericKey
  ] ?? [0, 0, 1];
  const isThreshold = spec.key === "threshold";
  const [draft, setDraft] = useState<string>();
  const shown =
    spec.unit === "%" ? Math.round(value * 100) : value.toFixed(spec.decimals);
  return (
    <div
      className="glow-slider-row"
      title={
        isThreshold
          ? "暗调可试 0.01 或 0.001，点击右侧数值可输入"
          : spec.key === "surface"
            ? "联动表面受光与空气散射"
            : undefined
      }
    >
      <div className="glow-slider-head">
        <label htmlFor={id}>{spec.label}</label>
        {isThreshold ? (
          <input
            className="glow-threshold-value"
            type="text"
            inputMode="decimal"
            aria-label="高光阈值数值"
            value={draft ?? String(value)}
            disabled={disabled}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (draft?.trim() && Number.isFinite(Number(draft)))
                onChange(Math.min(paramMax, Math.max(0, Number(draft))));
              setDraft(undefined);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setDraft(undefined);
              }
            }}
          />
        ) : (
          <span className="glow-slider-val">
            {shown}
            {spec.unit}
          </span>
        )}
      </div>
      <input
        id={id}
        type="range"
        style={{"--slider-progress": (isThreshold?thresholdPosition(value)/10:100*(value-paramMin)/(paramMax-paramMin))+"%"} as React.CSSProperties}
        onDoubleClick={()=>onChange((DEFAULT_GLOW_CONFIG as GlowConfig)[spec.key])}
        min={paramMin}
        max={isThreshold ? 1000 : paramMax}
        step={isThreshold ? 1 : spec.step}
        value={
          isThreshold
            ? thresholdPosition(value)
            : Math.max(paramMin, Math.min(paramMax, value))
        }
        aria-valuetext={isThreshold ? String(value) : shown + spec.unit}
        disabled={disabled}
        onChange={(event) => {
          const num = Number(event.target.value);
          onChange(isThreshold ? thresholdAt(num) : num);
        }}
      />
    </div>
  );
}

function GlowWorkspace({
  decoded,
  state,
  onChange,
  disabled,
  fullscreen,
  highBitDepth,
  starting,
  onExitFullscreen,
  onApply,
}: {
  decoded: DecodedGlowPasses;
  state: GlowStudioState;
  onChange: (next: GlowStudioState) => void;
  disabled: boolean;
  fullscreen: boolean;
  highBitDepth: boolean;
  starting: boolean;
  onExitFullscreen: () => void;
  onApply: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<GlowWebGLRenderer | null>(null);
  const rafRef = useRef<number | null>(null);
  const dragRef = useRef<{
    x: number;
    y: number;
    pan: [number, number];
    wipe: boolean;
  } | null>(null);
  const priorOriginal = useRef<boolean | null>(null);
  const spaceRef = useRef(false);

  const [renderError, setRenderError] = useState("");
  const [tool, setTool] = useState<-1 | 0 | 1>(0);
  const [showLights, setShowLights] = useState(false);
  const pins = state.config.pins;
  const lamps = useMemo(
    () => resolveGlowLights(decoded, state.config),
    [decoded, state.config],
  );
  const [dragging, setDragging] = useState(false);
  const [view, setView] = useState<ViewportRenderState>({
    mode: "final",
    original: false,
    split: false,
    wipe: 0.5,
    pan: [0, 0],
    zoom: 1,
  });
  const viewRef = useRef(view);
  viewRef.current = view;

  function scheduleRender() {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      const renderer = rendererRef.current;
      if (!renderer) return;
      try {
        renderer.render(viewRef.current);
      } catch (failure) {
        setRenderError(readableError(failure));
      }
    });
  }

  const [generation,recreate]=useState(0);
  function fitCanvas() {
    const canvas = canvasRef.current;
    const renderer = rendererRef.current;
    if (!canvas || !renderer || !renderer.w || !renderer.h) return;
    const zoom = Math.min(
      8,
      canvas.width / (decoded.original?.naturalWidth??renderer.w),
      canvas.height / (decoded.original?.naturalHeight??renderer.h),
    );
    const next: ViewportRenderState = {
      ...viewRef.current,
      zoom,
      pan: [0, 0],
    };
    viewRef.current = next;
    setView(next);
    scheduleRender();
  }

  function zoomAt(
    nextZoom: number,
    clientOffsetX?: number,
    clientOffsetY?: number,
  ) {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const clamped = Math.max(0.03, Math.min(8, nextZoom));
    const dpr = (window.devicePixelRatio || 1);
    const ox = clientOffsetX ?? stage.clientWidth / 2;
    const oy = clientOffsetY ?? stage.clientHeight / 2;
    const px = ox * dpr - canvas.width / 2;
    const py = oy * dpr - canvas.height / 2;
    const cur = viewRef.current;
    const ratio = clamped / Math.max(0.03, cur.zoom);
    const next: ViewportRenderState = {
      ...cur,
      zoom: clamped,
      pan: [px - (px - cur.pan[0]) * ratio, py - (py - cur.pan[1]) * ratio],
    };
    viewRef.current = next;
    setView(next);
    scheduleRender();
  }

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const lost=(event:Event)=>{event.preventDefault();rendererRef.current=null;setRenderError("正在恢复显卡预览…");};
    const restore=()=>recreate(x=>x+1);
    canvas.addEventListener("webglcontextrestored",restore);
    canvas.addEventListener("webglcontextlost", lost);
    try {
      const renderer = new GlowWebGLRenderer(canvas);
      rendererRef.current = renderer;
      setRenderError("");
    } catch (failure) {
      setRenderError(readableError(failure));
    }
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored",restore);
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, [fullscreen,generation]);

  useEffect(() => {
    const renderer = rendererRef.current;
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!renderer || !stage || !canvas) return;
    try{
      renderer.load(decoded);
      renderer.configure(state.config);
    }catch(failure){
      setRenderError(readableError(failure));
      return;
    }
    const dpr = (window.devicePixelRatio || 1);
    const rect = stage.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    fitCanvas();
  }, [decoded, fullscreen,generation]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.configure(state.config);
    scheduleRender();
  }, [state.config]);

  useEffect(() => {
    scheduleRender();
  }, [view]);

  useEffect(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const updateSize = () => {
      const dpr = (window.devicePixelRatio || 1);
      const rect = stage.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));
      fitCanvas();
    };
    const ro = new ResizeObserver(updateSize);
    ro.observe(stage);
    updateSize();
    return () => ro.disconnect();
  }, [fullscreen,generation]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName ?? "";
      if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
      if (event.key === "\\") {
        event.preventDefault();
        priorOriginal.current ??= viewRef.current.original;
        setView((prev) => ({ ...prev, original: true }));
      } else if (event.code === "Space") {
        event.preventDefault();
        spaceRef.current = true;
      } else if ((event.key === "Escape" || event.key.toLowerCase()==="f") && fullscreen && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        onExitFullscreen();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "\\") {
        restoreOriginal();
      } else if (event.code === "Space") {
        spaceRef.current = false;
      }
    };
    function restoreOriginal() {
      const original = priorOriginal.current;
      priorOriginal.current = null;
      if (original !== null) setView((prev) => ({ ...prev, original }));
    }
    const onBlur = () => {
      spaceRef.current = false;
      restoreOriginal();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [fullscreen, onExitFullscreen]);

  function patchConfig(patch: Partial<GlowConfig>, preset?: GlowPresetId) {
    const nextPreset = preset ?? state.preset;
    if (patch.surface !== undefined)
      patch = { ...patch, volume: patch.surface * (0.58 / 0.7) };
    onChange({
      ...state,
      preset: nextPreset,
      config: clampGlowConfig({ ...state.config, ...patch }, nextPreset),
    });
  }

  function applyPreset(preset: GlowPresetId, reset = false) {
    onChange({
      ...state,
      preset,
      config: clampGlowConfig(
        {
          ...DEFAULT_GLOW_CONFIG,
          ...GLOW_PRESETS[preset],
          pins: reset ? [] : pins,
        },
        preset,
      ),
    });
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 && event.button !== 1) return;
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const rect = stage.getBoundingClientRect();
    const dpr = (window.devicePixelRatio || 1);
    const x = (event.clientX - rect.left) * dpr;
    const y = (event.clientY - rect.top) * dpr;
    if (
      state.config.source_mode === "lamps" &&
      tool &&
      event.button === 0 &&
      !spaceRef.current
    ) {
      const v = viewRef.current;
      const u =
        0.5 + (x - canvas.width / 2 - v.pan[0]) / ((decoded.original?.naturalWidth??decoded.rgb.width) * v.zoom);
      const t =
        0.5 +
        (y - canvas.height / 2 - v.pan[1]) / ((decoded.original?.naturalHeight??decoded.rgb.height) * v.zoom);
      if (
        u >= 0 &&
        u <= 1 &&
        t >= 0 &&
        t <= 1 &&
        !disabled &&
        pins.length < 8
      ) {
        patchConfig({ pins: [...pins, [u, t, tool]] });
        if (pins.length === 7) setTool(0);
      }
      return;
    }
    stage.setPointerCapture(event.pointerId);
    const wipe =
      viewRef.current.split &&
      !spaceRef.current &&
      event.button === 0 &&
      (!fullscreen ||
        Math.abs(x / canvas.width - viewRef.current.wipe) < 0.045);
    dragRef.current = { x, y, pan: [...viewRef.current.pan], wipe };
    setDragging(true);
    if (wipe) {
      setView((prev) => ({
        ...prev,
        wipe: Math.max(0, Math.min(1, x / canvas.width)),
      }));
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const rect = stage.getBoundingClientRect();
    const dpr = (window.devicePixelRatio || 1);
    const x = (event.clientX - rect.left) * dpr;
    const y = (event.clientY - rect.top) * dpr;
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.wipe) {
      setView((prev) => ({
        ...prev,
        wipe: Math.max(0, Math.min(1, x / canvas.width)),
      }));
    } else {
      setView((prev) => ({
        ...prev,
        pan: [drag.pan[0] + x - drag.x, drag.pan[1] + y - drag.y],
      }));
    }
  }

  function endDrag() {
    dragRef.current = null;
    setDragging(false);
  }

  function handleWheel(event: ReactWheelEvent<HTMLDivElement>) {
    event.preventDefault();
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    zoomAt(
      viewRef.current.zoom * Math.exp(-event.deltaY * 0.0012),
      event.clientX - rect.left,
      event.clientY - rect.top,
    );
  }

  const sizeLabel = useMemo(() => {
    return decoded.original ? `原像素 ${decoded.original.naturalWidth}×${decoded.original.naturalHeight} · GPU` :
      `分析图 ${decoded.rgb.width}×${decoded.rgb.height} · GPU`;
  }, [decoded]);

  const stageEl = (
    <div className={fullscreen ? "glow-viewer" : "glow-viewer is-inline"}>
      <div
        ref={stageRef}
        style={tool ? { cursor: "crosshair" } : undefined}
        className={`glow-stage-wrap${fullscreen ? "" : " glow-inline-stage"}${dragging ? " is-dragging" : ""}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onWheel={handleWheel}
      >
        <canvas ref={canvasRef} aria-label="影视辉光实时画布" />
        {state.config.source_mode === "lamps" &&
          (showLights || tool !== 0) &&
          !view.original &&
          [
            ...lamps.map(([u, v]) => [u, v, 1]),
            ...pins.filter((p) => p[2] < 0),
          ].map(([u, v, sign], i) => {
            const dpr = (window.devicePixelRatio || 1);
            return (
              <span
                key={i}
                className={"glow-marker" + (sign < 0 ? " is-minus" : "")}
                style={{
                  left:
                    "calc(50% + " +
                    ((u - 0.5) * (decoded.original?.naturalWidth??decoded.rgb.width) * view.zoom + view.pan[0]) /
                      dpr +
                    "px)",
                  top:
                    "calc(50% + " +
                    ((v - 0.5) * (decoded.original?.naturalHeight??decoded.rgb.height) * view.zoom + view.pan[1]) /
                      dpr +
                    "px)",
                }}
              >
                {sign < 0 ? "−" : i + 1}
              </span>
            );
          })}
      </div>
      <div
        className="glow-float"
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        {["原图", "对比", "效果"].map((label, i) => (
          <button
            key={label}
            type="button"
            className={
              (view.original ? 0 : view.split ? 1 : 2) === i
                ? "is-active"
                : undefined
            }
            aria-pressed={(view.original ? 0 : view.split ? 1 : 2) === i}
            onClick={() =>
              setView((v) => ({ ...v, original: i === 0, split: i === 1 }))
            }
          >
            {label}
          </button>
        ))}
        <button type="button" onClick={fitCanvas}>
          适应
        </button>
        <button type="button" onClick={() => zoomAt(1)}>
          1:1
        </button>
        <button
          type="button"
          onClick={() => zoomAt(view.zoom / 1.4)}
          aria-label="缩小"
        >
          −
        </button>
        <span title="预览像素比例">{Math.round(view.zoom * 100)}%</span>
        <button
          type="button"
          onClick={() => zoomAt(view.zoom * 1.4)}
          aria-label="放大"
        >
          ＋
        </button>
        {fullscreen && (
          <select
            aria-label="检查视图"
            value={view.mode}
            onChange={(e) =>
              setView((v) => ({
                ...v,
                original: false,
                split: false,
                mode: e.target.value as GlowViewMode,
              }))
            }
          >
            {GLOW_VIEW_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {GLOW_VIEW_LABELS[mode]}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            applyPreset("cinematic", true);
            setTool(0);
            setShowLights(false);
            fitCanvas();
            setView((v) => ({
              ...v,
              original: false,
              split: false,
              mode: "final",
              wipe: 0.5,
            }));
          }}
        >
          重置
        </button>
      </div>
    </div>
  );

  const controlsEl = (
    <div className="glow-scroll">
      {renderError && (
        <p className="validation-message error" role="alert">
          {renderError}
        </p>
      )}
      <div className="glow-modes" role="group" aria-label="发光来源">
        {(["highlights", "lamps"] as const).map((mode) => (
          <button
            type="button"
            key={mode}
            aria-pressed={state.config.source_mode === mode}
            disabled={disabled}
            onClick={() => {
              setTool(0);
              setShowLights(false);
              patchConfig({ source_mode: mode });
            }}
          >
            {mode === "highlights" ? "原图高光" : "识别灯光"}
          </button>
        ))}
      </div>
      {state.config.source_mode === "lamps" && (
        <>
          <div className="glow-lights">
            <button
              type="button"
              aria-pressed={showLights}
              onClick={() => {
                setShowLights(!showLights);
                setTool(0);
              }}
              title="显示或隐藏光源位置"
            >
              {pins.some((p) => p[2] > 0) ? "手动" : "自动"} · {lamps.length} 灯
            </button>
            {([1, -1] as const).map((sign) => (
              <button
                key={sign}
                type="button"
                disabled={disabled || pins.length >= 8}
                aria-pressed={tool === sign}
                onClick={() => {
                  setTool(tool === sign ? 0 : sign);
                  setView((v) => ({ ...v, original: false, split: false }));
                }}
              >
                {sign > 0 ? "＋ 指定" : "− 排除"}
              </button>
            ))}
            <button
              type="button"
              disabled={disabled || !pins.length}
              onClick={() => patchConfig({ pins: pins.slice(0, -1) })}
            >
              撤销
            </button>
          </div>
          {(tool !== 0 || pins.length > 0 || !lamps.length) && (
            <div className="glow-hint">
              <span>
                {pins.length >= 8
                  ? "已达 8 个标记"
                  : tool === 1
                    ? "点选发光处，仅指定的灯参与空间照明和散射"
                    : tool === -1
                      ? "点选要排除的光源，局部辉光也会减弱"
                      : lamps.length
                        ? "点击灯数查看位置"
                        : "未选中光源，可降低阈值或手动指定"}
              </span>
              {pins.length > 0 && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    patchConfig({ pins: [] });
                    setTool(0);
                  }}
                >
                  恢复自动
                </button>
              )}
            </div>
          )}
        </>
      )}
      <div className="glow-core-sliders">
        {CORE_SLIDERS.map((spec) => (
          <GlowSlider
            key={spec.key}
            spec={spec}
            value={state.config[spec.key]}
            disabled={disabled}
            onChange={(next) => patchConfig({ [spec.key]: next })}
          />
        ))}
      </div>
      <div className="glow-lens-select" role="group" aria-label="镜头类型">
        <div className="glow-slider-head">
          <strong>镜头类型</strong>
          <span className="glow-slider-val">
            {LENS_HINTS[state.config.lens_model]}
          </span>
        </div>
        <div className="glow-lens-bank">
          {(Object.keys(LENS_MODELS) as LensModel[]).map((model) => (
            <button
              type="button"
              key={model}
              disabled={disabled}
              title={LENS_HINTS[model]}
              aria-label={LENS_MODELS[model][0]}
              aria-pressed={state.config.lens_model === model}
              onClick={() => patchConfig({ lens_model: model })}
            >
              {LENS_MODELS[model][0].replace("镜头", "")}
            </button>
          ))}
        </div>
      </div>
      <GlowSlider
        spec={DISPERSION}
        value={state.config.dispersion}
        disabled={disabled}
        onChange={(dispersion) => patchConfig({ dispersion })}
      />
      <div className="glow-slider-row">
        <div className="glow-slider-head">
          <label>辉光色调</label>
          <span className="glow-slider-val">{state.config.glow_tint}</span>
        </div>
        <div className="glow-swatches">
          {TINT_SWATCHES.map((sw) => (
            <button
              key={sw.hex}
              type="button"
              disabled={disabled}
              title={sw.name}
              aria-label={sw.name}
              className={`glow-swatch${
                state.config.glow_tint.toLowerCase() === sw.hex.toLowerCase()
                  ? " is-active"
                  : ""
              }`}
              style={{ background: sw.hex }}
              onClick={() => patchConfig({ glow_tint: sw.hex })}
            />
          ))}
          <input
            type="color"
            className="glow-color-input"
            aria-label="自定义辉光色调"
            value={state.config.glow_tint}
            disabled={disabled}
            onChange={(event) => patchConfig({ glow_tint: event.target.value })}
          />
        </div>
      </div>
      {decoded.warnings.length > 0 && (
        <div className="glow-warning-note">
          提示：{decoded.warnings.join("；")}
        </div>
      )}
    </div>
  );

  if (fullscreen) {
    return (
      <div className="glow-fs-shell">
        <header className="glow-fs-header">
          <div className="glow-fs-title">
            <Icon name="spark" size={16} />
            <span>影视辉光 · 全屏实时预览</span>
            {highBitDepth && (
              <span
                className="relight-bit-badge"
                title="端到端 16-bit 无损通道处理"
              >
                16-bit
              </span>
            )}
            <span className="glow-fs-sub">{sizeLabel}</span>
          </div>
          <div className="glow-fs-head-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={starting}
              onClick={onExitFullscreen}
            >
              <Icon name="minimize" size={14} />
              返回小窗
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={disabled || starting}
              onClick={onApply}
            >
              {starting ? "正在提交…" : "确定并回贴"}
            </button>
          </div>
        </header>
        <div className="glow-fs-body">
          {stageEl}
          <aside className="glow-sidebar">{controlsEl}</aside>
        </div>
      </div>
    );
  }

  return (
    <>
      {stageEl}
      <div className="relight-body glow-panel-controls">{controlsEl}</div>
    </>
  );
}

export function GlowFullscreenApp() {
  const [decoded, setDecoded] = useState<DecodedGlowPasses>();
  const [state, setState] = useState<GlowStudioState>(initialGlowState);
  const [highBitDepth, setHighBitDepth] = useState(false);
  const [error, setError] = useState("");
  const [finishing, setFinishing] = useState(false);

  useEffect(() => {
    let active = true;
    void requestHost<{
      preview: GlowPreviewPasses;
      state: GlowStudioState;
      bitDepth?: 8 | 16 | 32;
      theme?: string;
    }>("glow.fullscreen.init", undefined, 15_000)
      .then(async (payload) => {
        if (!active || !payload?.preview)
          throw new Error("未收到影视辉光预览数据。");
        if (payload.theme)
          document.documentElement.dataset.theme = payload.theme;
        setHighBitDepth((payload.bitDepth ?? 8) > 8);
        if (payload.state?.config) {
          setState({
            preset: payload.state.preset ?? "cinematic",
            config: clampGlowConfig(payload.state.config, payload.state.preset),
          });
        }
        const passes=decodeGlowPasses(payload.preview);
        if(payload.preview.original)passes.original=await readPhoto(payload.preview.original);
        if(active)setDecoded(passes);
      })
      .catch((failure) => {
        if (active) setError(readableError(failure));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!decoded || finishing) return;
    const timer = window.setTimeout(() => {
      void requestHost("glow.fullscreen.sync", { state }, 5_000).catch(
        () => {},
      );
    }, 80);
    return () => window.clearTimeout(timer);
  }, [decoded, state, finishing]);

  async function finish(action: "back" | "apply") {
    if (finishing) return;
    setFinishing(true);
    try {
      await requestHost("glow.fullscreen.finish", { action, state }, 10_000);
    } catch (failure) {
      setError(readableError(failure));
      setFinishing(false);
    }
  }

  return (
    <div
      className="glow-fullscreen-root"
      role="dialog"
      aria-label="影视辉光全屏预览"
    >
      {!decoded && !error && (
        <p className="glow-fs-status" role="status">
          正在打开影视辉光全屏预览…
        </p>
      )}
      {error && (
        <p className="validation-message error glow-fs-status" role="alert">
          {error}
        </p>
      )}
      {decoded && (
        <GlowWorkspace
          decoded={decoded}
          state={state}
          onChange={setState}
          disabled={finishing}
          fullscreen
          highBitDepth={highBitDepth}
          starting={finishing}
          onExitFullscreen={() => void finish("back")}
          onApply={() => void finish("apply")}
        />
      )}
    </div>
  );
}

export function GlowStudio({
  workflow,
  serverUrl,
  disabled,
  busy,
  onJob,
}: {
  workflow?: WorkflowDocument;
  serverUrl: string;
  disabled: boolean;
  busy: boolean;
  onJob: (job: BasicJob) => void;
}) {
  const [open, setOpen] = useState(false);
  const [prepared, setPrepared] = useState<PreparedGlow>();
  const [state, setState] = useState<GlowStudioState>(initialGlowState);
  const [inPanelFullscreen, setInPanelFullscreen] = useState(false);
  const [nativeFullscreenOpen, setNativeFullscreenOpen] = useState(false);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const request = useRef<AbortController>();
  const submitId = useRef("");
  const submitting = useRef(false);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(()=>{
    const key=prepared?.preview.original;
    return ()=>{if(key?.startsWith("frame:"))void requestHost("preview.release",{key}).catch(()=>{});};
  },[prepared?.preview.original]);

  function close() {
    if (submitting.current || nativeFullscreenOpen) return;
    request.current?.abort();
    request.current = undefined;
    setInPanelFullscreen(false);
    setOpen(false);
    setPrepared(undefined);
  }

  async function prepare() {
    if (!workflow || request.current) return;
    const pending = new AbortController();
    request.current = pending;
    submitId.current = createUuid();
    setError("");
    setState(initialGlowState());
    setInPanelFullscreen(false);
    setOpen(true);
    try {
      const graph = readGlowGraph(workflow);
      setState({
        preset: "cinematic",
        config: glowConfigFromNode(graph.graph[graph.glow]),
      });
      if (pending.signal.aborted) return;
      const result = await requestHost<{
        capture: CapturedInput;
        preview: GlowPreviewPasses;
      }>(
        "glow.prepare",
        { url: serverUrl, analysisMp: 4, maxEdge: 1280 },
        195_000,
        undefined,
        pending.signal,
      );
      if (pending.signal.aborted) return;
      if (result.preview.sceneVersion !== 2)
        throw new Error(
          "当前服务仍在使用旧版辉光节点。请更新 comfdex_workflows 并重启 ComfyUI。",
        );
      const decoded = decodeGlowPasses(result.preview);
      if(result.preview.original)decoded.original=await readPhoto(result.preview.original);
      if(pending.signal.aborted)return;
      setPrepared({
        capture: result.capture,
        preview: result.preview,
        decoded,
        graph,
      });
    } catch (failure) {
      if (!pending.signal.aborted) setError(readableError(failure));
    } finally {
      if (request.current === pending) request.current = undefined;
    }
  }

  useEffect(()=>{
    if(prepared && isPhotoshopHost() && !window.comfdexDesktop) void openFullscreen();
  },[prepared]);
  const enterFullscreen=useStudioFullscreen(open&&!nativeFullscreenOpen,inPanelFullscreen,setInPanelFullscreen,openFullscreen);
  async function openFullscreen() {
    if (!prepared || starting || nativeFullscreenOpen) return;
    if (inPanelFullscreen) {
      setInPanelFullscreen(false);
      return;
    }
    if (isPhotoshopHost() && !window.comfdexDesktop) {
      setNativeFullscreenOpen(true);
      try {
        const result = await requestHost<{
          supported?: boolean;
          action?: "back" | "apply";
          state?: GlowStudioState;
        }>(
          "glow.fullscreen",
          {
            preview: prepared.preview,
            state,
            bitDepth: prepared.capture.bitDepth,
            theme: document.documentElement.dataset.theme ?? "ps-blue",
          },
          3_600_000,
        );
        if (result?.supported) {
          const nextState: GlowStudioState = result.state?.config
            ? {
                preset: result.state.preset ?? "cinematic",
                config: clampGlowConfig(
                  result.state.config,
                  result.state.preset,
                ),
              }
            : state;
          setState(nextState);
          setNativeFullscreenOpen(false);
          if (result.action === "apply") {
            await submit(nextState);
          }
          return;
        }
      } catch {
        // Fall through to in-panel fullscreen when host modal is unavailable.
      } finally {
        setNativeFullscreenOpen(false);
      }
    }
    await enterFullscreen();
  }

  async function submit(overrideState?: GlowStudioState) {
    if (!prepared || submitting.current) return;
    const current = overrideState ?? state;
    submitting.current = true;
    setStarting(true);
    setError("");
    try {
      const bound = buildGlowSubmitGraph(
        prepared.graph,
        prepared.capture,
        current,
      );
      const job = await requestHost<BasicJob>("job.start", {
        requestId: submitId.current,
        toolId: "glow",
        url: serverUrl,
        path: "",
        profileId: "",
        values: [],
        fullReference: true,
        losslessWorkflow: true,
        preserve16Bit: (prepared.capture.bitDepth ?? 8) > 8,
        workflowPreserveColor: true,
        workflowPreserveAlpha: true,
        workflowText: JSON.stringify(bound),
        workflowPrimaryInputNode: prepared.graph.input,
        workflowOutputNode: prepared.graph.output,
        workflowOutputLayers: [
          {
            nodeId: prepared.graph.output,
            name: "Comfdex · 影视辉光（滤色）",
            blendMode: "screen",
            extractMode: "screen-diff",
          },
        ],
        workflowInputNodes: [],
      });
      onJob(job);
      submitting.current = false;
      close();
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      submitting.current = false;
      setStarting(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="primary-button full"
        disabled={
          disabled || busy || !workflow || !serverUrl || !isPhotoshopHost()
        }
        onClick={() => void prepare()}
      >
        打开辉光实时预览
      </button>
      {open && (
        <PanelDialog
          className={`relight-dialog${inPanelFullscreen ? " is-fullscreen" : ""}`}
          title="影视辉光 · 实时预览"
          titleId="glow-title"
          closeLabel="关闭影视辉光"
          closeDisabled={starting || nativeFullscreenOpen}
          headerActions={
            prepared && !inPanelFullscreen ? (
              <>
                {(prepared.capture.bitDepth ?? 8) > 8 && (
                  <span
                    className="relight-bit-badge"
                    title="端到端 16-bit 无损通道处理"
                  >
                    16-bit
                  </span>
                )}
                <button
                  type="button"
                  className="secondary-button relight-fs-trigger"
                  disabled={starting || nativeFullscreenOpen}
                  aria-label="全屏预览"
                  title="打开全屏大窗实时预览"
                  onClick={() => void openFullscreen()}
                >
                  <Icon name="maximize" size={14} />
                  全屏
                </button>
              </>
            ) : undefined
          }
          onDismiss={
            inPanelFullscreen ? () => setInPanelFullscreen(false) : close
          }
        >
          {!prepared && !error && (
            <div className="relight-body">
              <p role="status">
                正在读取原图并分析景深与法线，准备实时辉光预览…
              </p>
            </div>
          )}
          {prepared && (
            <GlowWorkspace
              decoded={prepared.decoded}
              state={state}
              onChange={setState}
              disabled={starting || nativeFullscreenOpen}
              fullscreen={inPanelFullscreen}
              highBitDepth={(prepared.capture.bitDepth ?? 8) > 8}
              starting={starting}
              onExitFullscreen={() => setInPanelFullscreen(false)}
              onApply={() => void submit()}
            />
          )}
          {error && (
            <div className="relight-error-wrap">
              <p className="validation-message error" role="alert">
                {error}
              </p>
            </div>
          )}
          {!inPanelFullscreen && (
            <div className="relight-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={starting || nativeFullscreenOpen}
                onClick={close}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={!prepared || starting || busy || nativeFullscreenOpen}
                onClick={() => void submit()}
              >
                {starting ? "正在提交…" : "滤色图层回贴"}
              </button>
            </div>
          )}
        </PanelDialog>
      )}
    </>
  );
}

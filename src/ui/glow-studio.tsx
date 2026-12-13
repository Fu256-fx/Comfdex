import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from "react";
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
  GLOW_VIEW_LABELS,
  GLOW_VIEW_MODES,
  GlowWebGLRenderer,
  initialGlowState,
  readGlowGraph,
} from "./glow-preview";
import type {
  DecodedGlowPasses,
  GlowConfig,
  GlowGraphInfo,
  GlowNumericKey,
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

const PRESET_CARDS: ReadonlyArray<{
  id: GlowPresetId;
  title: string;
  desc: string;
}> = [
  {
    id: "cinematic",
    title: "经典电影柔光",
    desc: "高光自然晕开，人物稳挡强光",
  },
  {
    id: "subtle_pro_mist",
    title: "黑柔滤镜感",
    desc: "轻柔亮部，暗部依然扎实通透",
  },
  {
    id: "optical_bloom",
    title: "梦幻光学光晕",
    desc: "光晕宽广顺滑，空气感拉满",
  },
  {
    id: "film_halation",
    title: "复古胶片红晕",
    desc: "强光边缘泛出暖红胶片晕染",
  },
];

const TINT_SWATCHES: ReadonlyArray<{ hex: string; name: string }> = [
  { hex: "#fff2de", name: "电影暖白" },
  { hex: "#ffffff", name: "纯净自然白" },
  { hex: "#ffd9a8", name: "落日暖金" },
  { hex: "#cfe4ff", name: "清冷电影蓝" },
  { hex: "#ffd6e6", name: "梦幻柔粉" },
];

interface SliderSpec {
  key: GlowNumericKey;
  label: string;
  hint: string;
  step: number;
  decimals: number;
  min?: number;
  max?: number;
  unit?: string;
}

const CORE_SLIDERS: readonly SliderSpec[] = [
  {
    key: "strength",
    label: "辉光强弱",
    hint: "越往右，画面高光散发的影视柔光越明显",
    step: 0.02,
    decimals: 2,
    max: 2.5,
  },
  {
    key: "radius",
    label: "光晕扩散范围",
    hint: "控制光晕向外铺开的宽窄，越大越有空气氛围感",
    step: 5,
    decimals: 0,
    min: 10,
    max: 800,
    unit: "px",
  },
  {
    key: "threshold",
    label: "哪些亮处会发光",
    hint: "越往左越多亮处参与发光，越往右只让最亮高光起晕",
    step: 0.02,
    decimals: 2,
    max: 2.0,
  },
  {
    key: "occlusion_strength",
    label: "前景遮挡明显度",
    hint: "越高，近景人物或物体越能明显挡住背后强光，不糊脸",
    step: 0.02,
    decimals: 2,
  },
  {
    key: "light_wrap_strength",
    label: "边缘裹光融边",
    hint: "让背后强光轻轻裹住发丝与轮廓边缘，消除生硬切边与白边",
    step: 0.02,
    decimals: 2,
    max: 1.2,
  },
];

const ADVANCED_GROUPS: ReadonlyArray<{
  title: string;
  sliders: readonly SliderSpec[];
}> = [
  {
    title: "进阶 · 亮部过渡与黑柔氛围",
    sliders: [
      {
        key: "pro_mist_strength",
        label: "整体黑柔空气感",
        hint: "模拟电影黑柔滤镜的轻微全画面柔雾统一感",
        step: 0.005,
        decimals: 3,
      },
      {
        key: "highlight_rolloff",
        label: "高光防死白保护",
        hint: "柔化最亮高光，防止大光比画面过曝死白",
        step: 0.02,
        decimals: 2,
      },
      {
        key: "knee",
        label: "起晕柔和过渡",
        hint: "越大，亮部与暗部之间的起晕过渡越平顺",
        step: 0.02,
        decimals: 2,
        max: 1.2,
      },
      {
        key: "highlight_gain",
        label: "高光爆发感",
        hint: "提升强光核心的能量亮度",
        step: 0.05,
        decimals: 2,
        max: 4.0,
      },
      {
        key: "chroma_preserve",
        label: "保留原图色彩",
        hint: "越高越保留原本灯光颜色，越低越偏向所选辉光色调",
        step: 0.02,
        decimals: 2,
      },
      {
        key: "temperature_shift",
        label: "光晕冷暖倾向",
        hint: "负值偏清冷蓝，正值偏暖金氛围",
        step: 0.02,
        decimals: 2,
      },
      {
        key: "falloff_exponent",
        label: "光晕中心聚散",
        hint: "越低外围光晕越宽广，越高能量越集中在亮核附近",
        step: 0.05,
        decimals: 2,
      },
    ],
  },
  {
    title: "进阶 · 复古胶片红晕",
    sliders: [
      {
        key: "halation_strength",
        label: "胶片红晕强弱",
        hint: "在极亮高光边缘叠出经典电影胶片的暖红光晕",
        step: 0.02,
        decimals: 2,
        max: 1.2,
      },
      {
        key: "halation_radius",
        label: "胶片红晕范围",
        hint: "控制胶片红晕向外扩散的宽窄",
        step: 2,
        decimals: 0,
        max: 240,
        unit: "px",
      },
      {
        key: "halation_warmth",
        label: "红晕暖红程度",
        hint: "越往右红橙胶片感越浓",
        step: 0.02,
        decimals: 2,
      },
    ],
  },
  {
    title: "进阶 · 景深与遮挡细节",
    sliders: [
      {
        key: "occlusion_feather",
        label: "遮挡边缘柔和度",
        hint: "调大让前景遮挡边界更柔和，调小则遮挡更利落",
        step: 0.005,
        decimals: 3,
        max: 0.3,
      },
      {
        key: "depth_focus",
        label: "对焦景深位置",
        hint: "配合画面「点画面选景深」，指定哪一层景深最容易起辉光",
        step: 0.01,
        decimals: 2,
      },
      {
        key: "depth_range",
        label: "起效景深厚度",
        hint: "越大，前后景一起起晕的范围越广",
        step: 0.02,
        decimals: 2,
      },
    ],
  },
  {
    title: "进阶 · 立体受光与发丝微光",
    sliders: [
      {
        key: "normal_influence",
        label: "立体朝向受光",
        hint: "根据物体 3D 朝向自然衰减：迎光面亮、背光面保留暗部立体感",
        step: 0.02,
        decimals: 2,
      },
      {
        key: "micro_normal_strength",
        label: "发丝与皮肤微纹理受光",
        hint: "结合原图高频纹理，让发丝、衣褶和皮肤细节更自然地接光",
        step: 0.02,
        decimals: 2,
        max: 1.2,
      },
      {
        key: "rim_strength",
        label: "逆光轮廓亮边",
        hint: "在逆光边缘勾出细腻发丝与肩线轮廓光",
        step: 0.02,
        decimals: 2,
        max: 1.2,
      },
      {
        key: "rim_power",
        label: "轮廓亮边集中度",
        hint: "越高，轮廓光越细越贴边",
        step: 0.2,
        decimals: 1,
        max: 10,
      },
      {
        key: "light_wrap_radius",
        label: "裹光渗透宽度",
        hint: "控制背景强光向人物暗部边缘渗透的像素宽度",
        step: 1,
        decimals: 0,
        max: 64,
        unit: "px",
      },
    ],
  },
];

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
  const [, paramMin, paramMax] = GLOW_PARAMETERS[spec.key];
  const min = spec.min ?? paramMin;
  const max = spec.max ?? paramMax;
  const shown =
    spec.decimals > 0 ? value.toFixed(spec.decimals) : String(Math.round(value));
  return (
    <div className="glow-slider-row">
      <div className="glow-slider-head">
        <label htmlFor={id}>{spec.label}</label>
        <span className="glow-slider-val">
          {shown}
          {spec.unit ?? ""}
        </span>
      </div>
      <div className="glow-slider-hint">{spec.hint}</div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={spec.step}
        value={Math.max(min, Math.min(max, value))}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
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
  repreparing,
  onToggleSam3,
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
  repreparing: boolean;
  onToggleSam3: (enabled: boolean) => void;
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
  const spaceRef = useRef(false);

  const [renderError, setRenderError] = useState("");
  const [eyedropper, setEyedropper] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [hudText, setHudText] = useState("拖动金色分界线对比 · 滚轮缩放");
  const [view, setView] = useState<ViewportRenderState>({
    mode: "final",
    original: false,
    split: true,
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

  function fitCanvas() {
    const canvas = canvasRef.current;
    const renderer = rendererRef.current;
    if (!canvas || !renderer || !renderer.w || !renderer.h) return;
    const zoom = Math.min(
      canvas.width / renderer.w,
      canvas.height / renderer.h,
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

  function zoomAt(nextZoom: number, clientOffsetX?: number, clientOffsetY?: number) {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const clamped = Math.max(0.4, Math.min(8, nextZoom));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ox = clientOffsetX ?? stage.clientWidth / 2;
    const oy = clientOffsetY ?? stage.clientHeight / 2;
    const px = ox * dpr - canvas.width / 2;
    const py = oy * dpr - canvas.height / 2;
    const cur = viewRef.current;
    const ratio = clamped / Math.max(0.05, cur.zoom);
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
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    const renderer = rendererRef.current;
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!renderer || !stage || !canvas) return;
    renderer.load(decoded);
    renderer.configure(state.config);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = stage.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    fitCanvas();
  }, [decoded]);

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
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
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
  }, [fullscreen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName ?? "";
      if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
      if (event.key === "\\") {
        event.preventDefault();
        setView((prev) => ({ ...prev, original: true }));
      } else if (event.code === "Space") {
        event.preventDefault();
        spaceRef.current = true;
      } else if (event.key === "Escape" && fullscreen) {
        event.preventDefault();
        onExitFullscreen();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "\\") {
        setView((prev) => ({ ...prev, original: false }));
      } else if (event.code === "Space") {
        spaceRef.current = false;
      }
    };
    const onBlur = () => {
      spaceRef.current = false;
      setView((prev) => (prev.original ? { ...prev, original: false } : prev));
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
    onChange({
      ...state,
      preset: nextPreset,
      config: clampGlowConfig({ ...state.config, ...patch }, nextPreset),
    });
  }

  function applyPreset(preset: GlowPresetId) {
    onChange({
      ...state,
      preset,
      config: clampGlowConfig(
        { ...DEFAULT_GLOW_CONFIG, ...GLOW_PRESETS[preset] },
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
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const x = (event.clientX - rect.left) * dpr;
    const y = (event.clientY - rect.top) * dpr;
    stage.setPointerCapture(event.pointerId);
    if (eyedropper) {
      const sample = rendererRef.current?.sampleDepth(
        x,
        y,
        viewRef.current.zoom,
        viewRef.current.pan,
      );
      if (sample !== null && sample !== undefined) {
        patchConfig({ depth_focus: Math.round(sample * 1000) / 1000 });
        setEyedropper(false);
      }
      return;
    }
    const wipe =
      viewRef.current.split &&
      !spaceRef.current &&
      event.button === 0 &&
      (!fullscreen || Math.abs(x / canvas.width - viewRef.current.wipe) < 0.045);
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
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const x = (event.clientX - rect.left) * dpr;
    const y = (event.clientY - rect.top) * dpr;
    const sample = rendererRef.current?.sampleDepth(
      x,
      y,
      viewRef.current.zoom,
      viewRef.current.pan,
    );
    setHudText(
      `缩放 ${Math.round(viewRef.current.zoom * 100)}%${
        sample !== null && sample !== undefined
          ? ` · 景深 ${Math.round(sample * 100)}%`
          : ""
      }${eyedropper ? " · 点击画面设定发光景深层" : ""}`,
    );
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
    if (!decoded.sourceWidth || !decoded.sourceHeight) return "原图尺寸";
    return `原图 ${decoded.sourceWidth}×${decoded.sourceHeight}`;
  }, [decoded.sourceWidth, decoded.sourceHeight]);

  const stageEl = (
    <div
      ref={stageRef}
      className={`glow-stage-wrap${fullscreen ? "" : " glow-inline-stage"}${
        eyedropper ? " is-eyedropper" : ""
      }${dragging ? " is-dragging" : ""}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onWheel={handleWheel}
    >
      <canvas ref={canvasRef} />
      <div
        className="glow-float glow-float-l"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className={view.original ? "is-active" : undefined}
          title="按住查看处理前的原图（快捷键 \）"
          onPointerDown={(e) => {
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            setView((prev) => ({ ...prev, original: true }));
          }}
          onPointerUp={() => setView((prev) => ({ ...prev, original: false }))}
          onPointerCancel={() =>
            setView((prev) => ({ ...prev, original: false }))
          }
        >
          按住看原图
        </button>
        <button
          type="button"
          className={view.split ? "is-active" : undefined}
          onClick={() => setView((prev) => ({ ...prev, split: !prev.split }))}
        >
          左右对比线
        </button>
        {fullscreen && (
          <button
            type="button"
            className={eyedropper ? "is-active" : undefined}
            onClick={() => setEyedropper((v) => !v)}
          >
            点画面选景深
          </button>
        )}
      </div>
      <div
        className="glow-float glow-float-r"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <select
          aria-label="检查视图"
          value={view.mode}
          onChange={(event) =>
            setView((prev) => ({
              ...prev,
              mode: event.target.value as GlowViewMode,
            }))
          }
        >
          {GLOW_VIEW_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {GLOW_VIEW_LABELS[mode]}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={disabled}
          onClick={() => applyPreset("cinematic")}
        >
          重设
        </button>
      </div>
      <div className="glow-hud">{hudText}</div>
      {fullscreen && (
        <div
          className="glow-float-b"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button type="button" onClick={fitCanvas}>
            适应
          </button>
          {[1, 2, 4, 8].map((z) => (
            <button key={z} type="button" onClick={() => zoomAt(z)}>
              {z * 100}%
            </button>
          ))}
        </div>
      )}
    </div>
  );

  const controlsEl = (
    <div className="glow-scroll">
      {renderError && (
        <p className="validation-message error" role="alert">
          {renderError}
        </p>
      )}
      <div className="glow-section-title">一键电影风格</div>
      <div className="glow-presets">
        {PRESET_CARDS.map((card) => (
          <button
            key={card.id}
            type="button"
            disabled={disabled}
            className={`glow-preset-card${
              state.preset === card.id ? " is-active" : ""
            }`}
            onClick={() => applyPreset(card.id)}
          >
            <b>{card.title}</b>
            <span>{card.desc}</span>
          </button>
        ))}
      </div>

      <div className="glow-matte-box">
        <div className="glow-matte-copy">
          <b>复杂发丝精抠遮挡</b>
          <span>
            {repreparing
              ? "正在分析发丝边界，请稍候…"
              : state.sam3Matte
                ? "已开启 SAM3 + 发丝去污，防逆光白边"
                : "遇到复杂逆光发丝时开启，边缘遮挡更细腻"}
          </span>
        </div>
        <input
          type="checkbox"
          aria-label="启用复杂发丝精抠遮挡"
          checked={state.sam3Matte}
          disabled={disabled || repreparing}
          onChange={(event) => onToggleSam3(event.target.checked)}
        />
      </div>

      <div className="glow-section-title">常用调光</div>
      {CORE_SLIDERS.map((spec) => (
        <GlowSlider
          key={spec.key}
          spec={spec}
          value={state.config[spec.key]}
          disabled={disabled}
          onChange={(next) => patchConfig({ [spec.key]: next })}
        />
      ))}

      <div className="glow-slider-row">
        <div className="glow-slider-head">
          <label>辉光色调</label>
          <span className="glow-slider-val">{state.config.glow_tint}</span>
        </div>
        <div className="glow-slider-hint">
          点色球快速切换氛围，也可点右侧色块自由取色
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

      {ADVANCED_GROUPS.map((group) => (
        <details key={group.title} className="glow-advanced">
          <summary>{group.title}</summary>
          {group.sliders.map((spec) => (
            <GlowSlider
              key={spec.key}
              spec={spec}
              value={state.config[spec.key]}
              disabled={disabled}
              onChange={(next) => patchConfig({ [spec.key]: next })}
            />
          ))}
        </details>
      ))}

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
              <span className="relight-bit-badge" title="端到端 16-bit 无损通道处理">
                16-bit
              </span>
            )}
            <span className="glow-fs-sub">{sizeLabel}</span>
          </div>
          <div className="glow-fs-head-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={starting || repreparing}
              onClick={onExitFullscreen}
            >
              <Icon name="minimize" size={14} />
              返回小窗
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={disabled || starting || repreparing}
              onClick={onApply}
            >
              {starting ? "正在提交…" : "确定并回贴新图层"}
            </button>
          </div>
        </header>
        <div className="glow-fs-body">
          {stageEl}
          <aside className="glow-sidebar">
            {controlsEl}
            <div className="glow-fs-footer">
              <button
                type="button"
                className="secondary-button"
                style={{ flex: 1 }}
                disabled={starting || repreparing}
                onClick={onExitFullscreen}
              >
                返回
              </button>
              <button
                type="button"
                className="primary-button"
                style={{ flex: 2 }}
                disabled={disabled || starting || repreparing}
                onClick={onApply}
              >
                {starting ? "正在提交…" : "按原图 16-bit 回贴"}
              </button>
            </div>
          </aside>
        </div>
      </div>
    );
  }

  return (
    <>
      {stageEl}
      <div className="relight-body">{controlsEl}</div>
    </>
  );
}

export function GlowFullscreenApp() {
  const [decoded, setDecoded] = useState<DecodedGlowPasses>();
  const [preview, setPreview] = useState<GlowPreviewPasses>();
  const [capture, setCapture] = useState<CapturedInput>();
  const [serverUrl, setServerUrl] = useState("");
  const [state, setState] = useState<GlowStudioState>(initialGlowState);
  const [highBitDepth, setHighBitDepth] = useState(false);
  const [error, setError] = useState("");
  const [finishing, setFinishing] = useState(false);
  const [repreparing, setRepreparing] = useState(false);

  useEffect(() => {
    let active = true;
    void requestHost<{
      preview: GlowPreviewPasses;
      capture?: CapturedInput;
      serverUrl?: string;
      state: GlowStudioState;
      bitDepth?: 8 | 16 | 32;
      theme?: string;
    }>("glow.fullscreen.init", undefined, 15_000)
      .then((payload) => {
        if (!active || !payload?.preview)
          throw new Error("未收到影视辉光预览数据。");
        if (payload.theme)
          document.documentElement.dataset.theme = payload.theme;
        setHighBitDepth((payload.bitDepth ?? 8) > 8);
        setPreview(payload.preview);
        setCapture(payload.capture);
        setServerUrl(payload.serverUrl ?? "");
        if (payload.state?.config) {
          setState({
            preset: payload.state.preset ?? "cinematic",
            config: clampGlowConfig(payload.state.config, payload.state.preset),
            sam3Matte: Boolean(payload.state.sam3Matte),
          });
        }
        setDecoded(decodeGlowPasses(payload.preview));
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
      void requestHost(
        "glow.fullscreen.sync",
        { state, preview },
        5_000,
      ).catch(() => {});
    }, 80);
    return () => window.clearTimeout(timer);
  }, [decoded, state, preview, finishing]);

  async function toggleSam3(enabled: boolean) {
    if (!serverUrl || !capture || repreparing || finishing) return;
    setRepreparing(true);
    setError("");
    try {
      const result = await requestHost<{
        capture: CapturedInput;
        preview: GlowPreviewPasses;
      }>(
        "glow.prepare",
        {
          url: serverUrl,
          capture,
          matteMode: enabled ? "sam3_foreground" : "auto_none",
        },
        190_000,
      );
      setPreview(result.preview);
      setDecoded(decodeGlowPasses(result.preview));
      setState((prev) => ({ ...prev, sam3Matte: enabled }));
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      setRepreparing(false);
    }
  }

  async function finish(action: "back" | "apply") {
    if (finishing) return;
    setFinishing(true);
    try {
      await requestHost(
        "glow.fullscreen.finish",
        { action, state, preview },
        10_000,
      );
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
          repreparing={repreparing}
          onToggleSam3={(enabled) => void toggleSam3(enabled)}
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
  const [repreparing, setRepreparing] = useState(false);
  const request = useRef<AbortController>();
  const submitId = useRef("");
  const submitting = useRef(false);

  useEffect(() => () => request.current?.abort(), []);

  function close() {
    if (submitting.current || nativeFullscreenOpen || repreparing) return;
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
      if (pending.signal.aborted) return;
      const result = await requestHost<{
        capture: CapturedInput;
        preview: GlowPreviewPasses;
      }>(
        "glow.prepare",
        { url: serverUrl, matteMode: "auto_none" },
        195_000,
        undefined,
        pending.signal,
      );
      if (pending.signal.aborted) return;
      const decoded = decodeGlowPasses(result.preview);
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

  async function toggleSam3(enabled: boolean) {
    if (!prepared || repreparing || starting || nativeFullscreenOpen) return;
    setRepreparing(true);
    setError("");
    try {
      const result = await requestHost<{
        capture: CapturedInput;
        preview: GlowPreviewPasses;
      }>(
        "glow.prepare",
        {
          url: serverUrl,
          capture: prepared.capture,
          matteMode: enabled ? "sam3_foreground" : "auto_none",
        },
        195_000,
      );
      const decoded = decodeGlowPasses(result.preview);
      setPrepared((prev) =>
        prev ? { ...prev, preview: result.preview, decoded } : prev,
      );
      setState((prev) => ({ ...prev, sam3Matte: enabled }));
    } catch (failure) {
      setError(readableError(failure));
    } finally {
      setRepreparing(false);
    }
  }

  async function openFullscreen() {
    if (!prepared || starting || nativeFullscreenOpen || repreparing) return;
    if (inPanelFullscreen) {
      setInPanelFullscreen(false);
      return;
    }
    if (isPhotoshopHost()) {
      setNativeFullscreenOpen(true);
      try {
        const result = await requestHost<{
          supported?: boolean;
          action?: "back" | "apply";
          state?: GlowStudioState;
          preview?: GlowPreviewPasses;
        }>(
          "glow.fullscreen",
          {
            preview: prepared.preview,
            capture: prepared.capture,
            serverUrl,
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
                sam3Matte: Boolean(result.state.sam3Matte),
              }
            : state;
          setState(nextState);
          if (result.preview && result.preview.cacheKey !== prepared.preview.cacheKey) {
            const decoded = decodeGlowPasses(result.preview);
            setPrepared((prev) =>
              prev ? { ...prev, preview: result.preview!, decoded } : prev,
            );
          }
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
    setInPanelFullscreen(true);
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
        打开辉光预览
      </button>
      {open && (
        <PanelDialog
          className={`relight-dialog${inPanelFullscreen ? " is-fullscreen" : ""}`}
          title="影视辉光"
          titleId="glow-title"
          closeLabel="关闭影视辉光"
          closeDisabled={starting || nativeFullscreenOpen || repreparing}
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
                  disabled={starting || nativeFullscreenOpen || repreparing}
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
              <p role="status">正在读取原图并分析景深与法线，准备实时辉光预览…</p>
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
              repreparing={repreparing}
              onToggleSam3={(enabled) => void toggleSam3(enabled)}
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
                disabled={starting || nativeFullscreenOpen || repreparing}
                onClick={close}
              >
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={
                  !prepared || starting || busy || nativeFullscreenOpen || repreparing
                }
                onClick={() => void submit()}
              >
                {starting ? "正在提交…" : "确定并回贴"}
              </button>
            </div>
          )}
        </PanelDialog>
      )}
    </>
  );
}

import {useStudioFullscreen} from "./studio-display";
import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent } from "react";
import { readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { requestHost, isPhotoshopHost } from "../services/bridge";
import type {
  BasicJob,
  CapturedInput,
  NodeCatalog,
  WorkflowDocument,
} from "../types";
import {
  DEFAULT_CATCHLIGHT,
  directionalAnglesFromPin,
  directionalPinFromAngles,
  loadRelightRenderer,
  readRelightGraph,
} from "./relight-preview";
import type {
  CatchlightConfig,
  CatchlightShape,
  EyeMarker,
  LightType,
  MountedRelightCanvas,
  RelightLight,
  RelightPasses,
  RelightViewMode,
} from "./relight-preview";
import { Icon } from "./icons";
import { PanelDialog } from "./panel-dialog";
import "./relight-studio.css";

export { readRelightGraph };

export interface StudioLight extends RelightLight {
  id: number;
}

export interface RelightStudioState {
  lights: StudioLight[];
  selectedLight: number;
  ambient: number;
  normalStrength: number;
  depthEdge: number;
  shadowStrength: number;
  shadowSoftness: number;
  eyes: [EyeMarker | null, EyeMarker | null];
  catchlight: CatchlightConfig;
}

const LIGHT_TYPE_LABELS: Record<LightType, string> = {
  point: "点光源",
  area: "柔光箱",
  directional: "环境光",
  spot: "束光筒",
};

const ENV_LIGHT_PRESETS = [
  { id: "daylight", label: "日光", azimuth: 35, elevation: 48, color: "#fff6ea", intensity: 1.35 },
  { id: "sunset", label: "落日", azimuth: -68, elevation: 14, color: "#ffb86b", intensity: 1.5 },
  { id: "moonlight", label: "月光", azimuth: 52, elevation: 38, color: "#b3d1ff", intensity: 1.15 },
] as const;

const VIEW_MODES: ReadonlyArray<{ id: RelightViewMode; label: string }> = [
  { id: "final", label: "成片" },
  { id: "light", label: "灯光层" },
  { id: "shadow", label: "阴影层" },
  { id: "original", label: "原图" },
];

const CATCHLIGHT_SHAPES: ReadonlyArray<{ id: CatchlightShape; label: string }> = [
  { id: "auto", label: "随灯型" },
  { id: "round", label: "圆形" },
  { id: "box", label: "方形" },
  { id: "off", label: "关闭" },
];

export interface ColorGel {
  id: string;
  label: string;
  shortLabel: string;
  kelvin: string;
  hex: string;
  group: "daylight" | "cto" | "ctb";
}

export const DAYLIGHT_GEL: ColorGel = {
  id: "daylight",
  label: "5600K 日光白",
  shortLabel: "5600K",
  kelvin: "5600K",
  hex: "#ffffff",
  group: "daylight",
};

export const CTO_GELS: readonly ColorGel[] = [
  {
    id: "cto-1-8",
    label: "1/8 CTO",
    shortLabel: "1/8",
    kelvin: "~5000K",
    hex: "#fff3e2",
    group: "cto",
  },
  {
    id: "cto-1-4",
    label: "1/4 CTO",
    shortLabel: "1/4",
    kelvin: "~4600K",
    hex: "#ffe6c4",
    group: "cto",
  },
  {
    id: "cto-1-2",
    label: "1/2 CTO",
    shortLabel: "1/2",
    kelvin: "~3800K",
    hex: "#ffd096",
    group: "cto",
  },
  {
    id: "cto-3-4",
    label: "3/4 CTO",
    shortLabel: "3/4",
    kelvin: "~3400K",
    hex: "#ffb86b",
    group: "cto",
  },
  {
    id: "cto-full",
    label: "Full CTO",
    shortLabel: "Full",
    kelvin: "~3200K",
    hex: "#ffa448",
    group: "cto",
  },
];

export const CTB_GELS: readonly ColorGel[] = [
  {
    id: "ctb-1-8",
    label: "1/8 CTB",
    shortLabel: "1/8",
    kelvin: "~6200K",
    hex: "#eef5ff",
    group: "ctb",
  },
  {
    id: "ctb-1-4",
    label: "1/4 CTB",
    shortLabel: "1/4",
    kelvin: "~6900K",
    hex: "#d8e8ff",
    group: "ctb",
  },
  {
    id: "ctb-1-2",
    label: "1/2 CTB",
    shortLabel: "1/2",
    kelvin: "~8900K",
    hex: "#b3d1ff",
    group: "ctb",
  },
  {
    id: "ctb-3-4",
    label: "3/4 CTB",
    shortLabel: "3/4",
    kelvin: "~12500K",
    hex: "#8ab7ff",
    group: "ctb",
  },
  {
    id: "ctb-full",
    label: "Full CTB",
    shortLabel: "Full",
    kelvin: "~16000K",
    hex: "#649dff",
    group: "ctb",
  },
];

const ALL_GELS: readonly ColorGel[] = [DAYLIGHT_GEL, ...CTO_GELS, ...CTB_GELS];

function findMatchingGel(hex: string): ColorGel | undefined {
  const norm = (hex || "").trim().toLowerCase();
  return ALL_GELS.find((gel) => gel.hex.toLowerCase() === norm);
}

function normalizeHexInput(raw: string): string | null {
  const clean = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `#${clean.toLowerCase()}`;
  }
  return null;
}

const defaultLight: StudioLight = {
  id: 1,
  type: "area",
  x: 0.32,
  y: 0.28,
  z: 0.9,
  targetX: 0.5,
  targetY: 0.5,
  intensity: 0.95,
  radius: 1.25,
  color: "#fff3e2",
  skyMix: 0.7,
  spotAngle: 28,
  spotBlend: 0.35,
  areaSize: 0.55,
  azimuth: 35,
  elevation: 42,
  specular: 0.1,
  roughness: 0.45,
};
const lightPositions: ReadonlyArray<readonly [number, number]> = [
  [defaultLight.x, defaultLight.y],
  [0.72, 0.32],
  [0.27, 0.72],
  [0.73, 0.72],
  [0.5, 0.18],
  [0.5, 0.82],
];
const lightMoves = new Map<string, readonly [number, number]>([
  ["ArrowLeft", [-0.025, 0]],
  ["ArrowRight", [0.025, 0]],
  ["ArrowUp", [0, -0.025]],
  ["ArrowDown", [0, 0.025]],
]);
const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const defaultAmbient = 0.65;
const defaultNormalStrength = 105;
const defaultDepthEdge = 35;
const defaultShadowStrength = 0;
const defaultShadowSoftness = 65;
const addedLightIntensity = 0.6;

function initialStudioState(): RelightStudioState {
  return {
    lights: [{ ...defaultLight }],
    selectedLight: defaultLight.id,
    ambient: defaultAmbient,
    normalStrength: defaultNormalStrength,
    depthEdge: defaultDepthEdge,
    shadowStrength: defaultShadowStrength,
    shadowSoftness: defaultShadowSoftness,
    eyes: [null, null],
    catchlight: { ...DEFAULT_CATCHLIGHT },
  };
}

function hydrateStudioState(
  raw?: Partial<RelightStudioState>,
): RelightStudioState {
  const base = initialStudioState();
  if (!raw) return base;
  return {
    ...base,
    ...raw,
    lights: raw.lights?.length
      ? raw.lights.map((item) => ({ ...defaultLight, ...item }))
      : base.lights,
    eyes: Array.isArray(raw.eyes)
      ? [raw.eyes[0] ?? null, raw.eyes[1] ?? null]
      : base.eyes,
    catchlight: raw.catchlight
      ? { ...DEFAULT_CATCHLIGHT, ...raw.catchlight }
      : base.catchlight,
  };
}

function formatNumeric(value: number, decimals: number): string {
  return decimals > 0 ? value.toFixed(decimals) : String(Math.round(value));
}

function roundTo(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function ParamSlider({
  label,
  hint,
  value,
  min,
  max,
  step,
  decimals = 0,
  unit = "",
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  decimals?: number;
  unit?: string;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  const rangeId = useId();
  const initial=useRef(value);
  const [draft, setDraft] = useState<string | null>(null);
  const skipBlur = useRef(false);
  const formatted = formatNumeric(value, decimals);

  function commit(raw: string) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) {
      const clamped = Math.max(min, Math.min(max, parsed));
      onChange(roundTo(clamped, decimals));
    }
    setDraft(null);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      skipBlur.current = true;
      commit(draft ?? formatted);
      event.currentTarget.blur();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      skipBlur.current = true;
      setDraft(null);
      event.currentTarget.blur();
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const delta =
        (event.key === "ArrowUp" ? 1 : -1) * step * (event.shiftKey ? 5 : 1);
      const base =
        draft !== null && Number.isFinite(Number(draft.trim()))
          ? Number(draft.trim())
          : value;
      const next = roundTo(
        Math.max(min, Math.min(max, base + delta)),
        decimals,
      );
      onChange(next);
      setDraft(formatNumeric(next, decimals));
    }
  }

  return (
    <div className="relight-param">
      <div className="relight-param-head">
        <label htmlFor={rangeId} title={hint}>
          {label}
        </label>
        <div className="relight-param-num">
          <input
            type="text"
            inputMode="decimal"
            className="relight-param-input"
            aria-label={`${label}数值`}
            title={
              hint
                ? `${hint}（可直接输入 ${min}–${max}${unit}）`
                : `可直接输入 ${min}–${max}${unit}`
            }
            disabled={disabled}
            value={draft ?? formatted}
            onFocus={(event) => {
              skipBlur.current = false;
              setDraft(formatted);
              event.currentTarget.select();
            }}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
              if (skipBlur.current) {
                skipBlur.current = false;
                return;
              }
              if (draft !== null) commit(draft);
            }}
            onKeyDown={handleKeyDown}
          />
          {unit && (
            <span className="relight-param-unit" aria-hidden="true">
              {unit}
            </span>
          )}
        </div>
      </div>
      <input
        id={rangeId}
        type="range"
        style={{"--slider-progress":100*(value-min)/(max-min)+"%"} as React.CSSProperties}
        onDoubleClick={()=>{setDraft(null);onChange(initial.current);}}
        min={min}
        max={max}
        step={step}
        value={Math.max(min, Math.min(max, value))}
        aria-valuetext={`${formatted}${unit}`}
        disabled={disabled}
        onChange={(event) => {
          setDraft(null);
          onChange(roundTo(Number(event.target.value), decimals));
        }}
      />
    </div>
  );
}

function HexColorInput({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  onChange: (hex: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const skipBlur = useRef(false);
  const display = value.toUpperCase();

  function commit(raw: string) {
    const normalized = normalizeHexInput(raw);
    if (normalized) onChange(normalized);
    setDraft(null);
  }

  return (
    <input
      type="text"
      className="relight-hex-input"
      aria-label="灯光色值 HEX"
      title="输入色值，如 #FFD096"
      maxLength={7}
      spellCheck={false}
      autoCapitalize="none"
      autoCorrect="off"
      disabled={disabled}
      value={draft ?? display}
      onFocus={(event) => {
        skipBlur.current = false;
        setDraft(display);
        event.currentTarget.select();
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (skipBlur.current) {
          skipBlur.current = false;
          return;
        }
        if (draft !== null) commit(draft);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          if (event.nativeEvent.isComposing) return;
          event.preventDefault();
          skipBlur.current = true;
          commit(draft ?? display);
          event.currentTarget.blur();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          skipBlur.current = true;
          setDraft(null);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

type LoadedRenderer = Awaited<ReturnType<typeof loadRelightRenderer>>;

type Prepared = {
  capture: CapturedInput;
  preview: RelightPasses;
  graph: ReturnType<typeof readRelightGraph>;
  renderer: LoadedRenderer;
};

function RelightWorkspace({
  renderer,
  state,
  onChange,
  disabled,
  fullscreen,
  highBitDepth,
  starting,
  onExitFullscreen,
  onApply,
}: {
  renderer: LoadedRenderer;
  state: RelightStudioState;
  onChange: (
    updater:
      | RelightStudioState
      | ((previous: RelightStudioState) => RelightStudioState),
  ) => void;
  disabled: boolean;
  fullscreen: boolean;
  highBitDepth?: boolean;
  starting?: boolean;
  onExitFullscreen?: () => void;
  onApply?: () => void;
}) {
  const {
    lights,
    selectedLight,
    ambient,
    normalStrength,
    depthEdge,
    shadowStrength,
    shadowSoftness,
    eyes,
    catchlight,
  } = state;
  const light = lights.find(({ id }) => id === selectedLight) ?? lights[0];
  const matchedGel = findMatchingGel(light.color);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [viewMode, setViewMode] = useState<RelightViewMode>("final");
  const [markingEye, setMarkingEye] = useState<0 | 1 | null>(null);
  const [renderBackend, setRenderBackend] = useState<"webgl2" | "cpu">("webgl2");
  const canvas = useRef<HTMLCanvasElement>(null);
  const mountedCanvas = useRef<MountedRelightCanvas | null>(null);
  const photo = useRef<HTMLDivElement>(null);
  const pan = useRef<{ id: number; x: number; y: number }>();
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const [panMode, setPanMode] = useState(false);
  const [hidePins, setHidePins] = useState(false);
  const activeEyes = eyes.filter((item): item is EyeMarker => item !== null);
  const maxDim = Math.max(1, renderer.width, renderer.height);
  const aspectX = renderer.width / maxDim;
  const aspectY = renderer.height / maxDim;
  const fit = () => setView({ scale: 1, x: 0, y: 0 });
  const constrain = (scale: number, x: number, y: number) => {
    const el = photo.current;
    const limitX = Math.max(0,(renderer.width*pixelScale*scale/(window.devicePixelRatio||1)-(el?.parentElement?.clientWidth??0))/2);
    const limitY = Math.max(0,(renderer.height*pixelScale*scale/(window.devicePixelRatio||1)-(el?.parentElement?.clientHeight??0))/2);
    return {
      scale,
      x: Math.min(limitX, Math.max(-limitX, x)),
      y: Math.min(limitY, Math.max(-limitY, y)),
    };
  };
  const zoom = (scale: number, clientX?: number, clientY?: number) => {
    const rect = photo.current?.getBoundingClientRect();
    if (!rect) return;
    const next = Math.max(Math.min(1,1/pixelScale),Math.min(Math.max(64,4/pixelScale),scale));
    const dx =
      (clientX ?? rect.left + rect.width / 2 - view.x) -
      rect.left -
      rect.width / 2;
    const dy =
      (clientY ?? rect.top + rect.height / 2 - view.y) -
      rect.top -
      rect.height / 2;
    setView(
      constrain(
        next,
        view.x + dx * (1 - next / view.scale),
        view.y + dy * (1 - next / view.scale),
      ),
    );
  };
  useEffect(() => {
    fit();
  }, [renderer, fullscreen]);
  const [generation,setGeneration]=useState(0);
  const [stage,setStage]=useState({width:1,height:1,dpr:1});
  const pixelScale=Math.min(stage.width/renderer.width,stage.height/renderer.height);
  const scale=pixelScale*view.scale;
  const viewport={
    scale,
    x:Math.round((stage.width-renderer.width*scale)/2+view.x*stage.dpr),
    y:Math.round((stage.height-renderer.height*scale)/2+view.y*stage.dpr),
    width:stage.width,height:stage.height,
  };
  useEffect(()=>{
    const el=canvas.current?.parentElement;
    if(!el)return;
    const measure=()=>{
      const dpr=window.devicePixelRatio||1;
      if(el.clientWidth&&el.clientHeight)setStage({width:Math.round(el.clientWidth*dpr),height:Math.round(el.clientHeight*dpr),dpr});
    };
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize",measure);
    return ()=>{observer.disconnect();window.removeEventListener("resize",measure);};
  },[renderer,fullscreen]);
  const zoomBar = (
    <div className="relight-zoom">
      <div className="relight-view-tabs" role="group" aria-label="预览视图">
        {VIEW_MODES.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={viewMode === item.id}
            onClick={() => setViewMode(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <span
        className="relight-gpu-badge"
        title={
          renderBackend === "webgl2"
            ? "WebGL2 GPU 实时渲染"
            : "当前环境已回退至 CPU 渲染"
        }
      >
        {renderBackend === "webgl2" ? "GPU" : "CPU"}
      </span>
      <button type="button" onClick={fit}>
        适应
      </button>
      <button
        type="button"
        aria-label="缩小"
        onClick={() => zoom(view.scale / 1.5)}
      >
        −
      </button>
      <span title={renderer.width + " × " + renderer.height + " 预览"}>
        {Math.round(view.scale * pixelScale * 100)}%
      </span>
      <button
        type="button"
        aria-label="放大"
        onClick={() => zoom(view.scale * 1.5)}
      >
        ＋
      </button>
      <button
        type="button"
        title="预览图实际像素"
        onClick={() => zoom(1 / Math.max(0.001, pixelScale))}
      >
        1:1
      </button>
      <button
        type="button"
        aria-pressed={panMode}
        onClick={() => {
          setPanMode(!panMode);
          if (!panMode) setMarkingEye(null);
        }}
      >
        平移
      </button>
      <button
        type="button"
        aria-pressed={hidePins}
        onClick={() => setHidePins(!hidePins)}
      >
        {hidePins ? "显示灯位" : "隐藏灯位"}
      </button>
    </div>
  );
  const drag = useRef<{
    pointer: number;
    light: number;
    kind: "lamp" | "target" | "directional" | "eye" | "beam";
    radiusOffset?: number;
    eyeSlot?: 0 | 1;
    originX?: number;
    originY?: number;
    offsetX: number;
    offsetY: number;
  }>();

  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const lost=(e:Event)=>{e.preventDefault();mountedCanvas.current=null;};
    const restore=()=>setGeneration(n=>n+1);
    target.addEventListener("webglcontextlost",lost);
    target.addEventListener("webglcontextrestored",restore);
    const mounted = renderer.mount(target);
    mountedCanvas.current = mounted;
    setRenderBackend(mounted.backend);
    return () => {
      target.removeEventListener("webglcontextlost",lost);
      target.removeEventListener("webglcontextrestored",restore);
      mounted.dispose();
      if (mountedCanvas.current === mounted) mountedCanvas.current = null;
    };
  }, [renderer, fullscreen,generation]);

  useEffect(() => {
    const mounted = mountedCanvas.current;
    if (!mounted) return;
    const frame = requestAnimationFrame(() =>
      mounted.render(lights, {
        viewport,
        ambient,
        normalStrength: normalStrength / 100,
        depthEdge: depthEdge / 100,
        shadowStrength: shadowStrength / 100,
        shadowSoftness: shadowSoftness / 100,
        eyes: activeEyes,
        catchlight,
        viewMode,
      }),
    );
    return () => cancelAnimationFrame(frame);
  }, [
    renderer,
    fullscreen,generation,view,stage,pixelScale,sidebarHidden,
    lights,
    ambient,
    normalStrength,
    depthEdge,
    shadowStrength,
    shadowSoftness,
    eyes,
    catchlight,
    viewMode,
  ]);

  useEffect(() => {
    if (markingEye === null) return;
    const onCancelEye = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMarkingEye(null);
      }
    };
    window.addEventListener("keydown", onCancelEye, true);
    return () => window.removeEventListener("keydown", onCancelEye, true);
  }, [markingEye]);

  useEffect(() => {
    if (!fullscreen || !onExitFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== "Escape" && event.key.toLowerCase()!=="f") || disabled || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onExitFullscreen();
    };
    window.addEventListener(
      "keydown",
      onKeyDown as unknown as EventListener,
      false,
    );
    return () =>
      window.removeEventListener(
        "keydown",
        onKeyDown as unknown as EventListener,
        false,
      );
  }, [fullscreen, onExitFullscreen, disabled]);

  function selectLight(id: number) {
    onChange((previous) => ({ ...previous, selectedLight: id }));
  }

  function updateLight(id: number, changes: Partial<RelightLight>) {
    onChange((previous) => ({
      ...previous,
      lights: previous.lights.map((item) =>
        item.id === id ? { ...item, ...changes } : item,
      ),
    }));
  }

  function setLightType(id: number, nextType: LightType) {
    // Pure type switch: preserve every existing coordinate and parameter untouched.
    onChange((previous) => ({
      ...previous,
      lights: previous.lights.map((item) =>
        item.id === id && item.type !== nextType
          ? { ...item, type: nextType }
          : item,
      ),
    }));
  }

  function addLight() {
    onChange((previous) => {
      const slot = lightPositions.findIndex(
        (_, index) => !previous.lights.some(({ id }) => id === index + 1),
      );
      if (slot < 0) return previous;
      const [x, y] = lightPositions[slot];
      const next: StudioLight = {
        ...defaultLight,
        id: slot + 1,
        x,
        y,
        intensity: addedLightIntensity,
        color: DAYLIGHT_GEL.hex,
      };
      return {
        ...previous,
        lights: [...previous.lights, next].sort((a, b) => a.id - b.id),
        selectedLight: next.id,
      };
    });
  }

  function removeLight() {
    onChange((previous) => {
      if (previous.lights.length <= 1) return previous;
      const currentId =
        previous.lights.find(({ id }) => id === previous.selectedLight)?.id ??
        previous.lights[0].id;
      const remaining = previous.lights.filter(({ id }) => id !== currentId);
      return {
        ...previous,
        lights: remaining,
        selectedLight: remaining[0].id,
      };
    });
  }

  function photoPoint(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) / Math.max(1, bounds.width),
      y: (event.clientY - bounds.top) / Math.max(1, bounds.height),
    };
  }

  function updateEye(slot: 0 | 1, marker: EyeMarker | null) {
    onChange((previous) => {
      const next: [EyeMarker | null, EyeMarker | null] = [
        previous.eyes[0],
        previous.eyes[1],
      ];
      next[slot] = marker;
      return { ...previous, eyes: next };
    });
  }

  function updateCatchlight(changes: Partial<CatchlightConfig>) {
    onChange((previous) => ({
      ...previous,
      catchlight: { ...previous.catchlight, ...changes },
    }));
  }

  // Cross-section perpendicular to the cone at its focus. Use the same
  // aspect and depth units as the CPU and GPU spot light evaluators.
  function spotReach(item: StudioLight) {
    return Math.max(
      1,
      Math.hypot(
        (item.x - item.targetX) * renderer.width,
        (item.y - item.targetY) * renderer.height,
        (item.z - renderer.sampleDepth(item.targetX, item.targetY)) * maxDim,
      ),
    );
  }

  function beamRadius(item: StudioLight) {
    return Math.tan((item.spotAngle * Math.PI) / 360) * spotReach(item);
  }

  function focusDistance(item: StudioLight, point: { x: number; y: number }) {
    return Math.hypot(
      (point.x - item.targetX) * renderer.width,
      (point.y - item.targetY) * renderer.height,
    );
  }

  function setBeamAngle(item: StudioLight, angle: number) {
    updateLight(item.id, {
      spotAngle: Math.max(6, Math.min(110, Math.round(angle))),
    });
  }

  function startDragging(event: PointerEvent<HTMLDivElement>) {
    if (disabled || drag.current) return;
    if (
      event.button === 1 ||
      (event.button === 0 &&
        (panMode || (hidePins && markingEye === null) || event.altKey))
    ) {
      pan.current = {
        id: event.pointerId,
        x: event.clientX - view.x,
        y: event.clientY - view.y,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (event.button !== 0) return;
    if (markingEye !== null) {
      const point = photoPoint(event);
      const cx = clamp01(point.x);
      const cy = clamp01(point.y);
      drag.current = {
        pointer: event.pointerId,
        light: light.id,
        kind: "eye",
        eyeSlot: markingEye,
        originX: cx,
        originY: cy,
        offsetX: 0,
        offsetY: 0,
      };
      updateEye(markingEye, { x: cx, y: cy, radius: 0.022 });
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    const beam = (event.target as Element).closest("[data-beam-id]");
    if (beam && light.type === "spot" && !hidePins) {
      drag.current = {
        pointer: event.pointerId,
        light: light.id,
        kind: "beam",
        offsetX: 0,
        offsetY: 0,
        radiusOffset:
          beamRadius(light) - focusDistance(light, photoPoint(event)),
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    const targetPin = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-target-id]",
    );
    if (targetPin) {
      const picked = lights.find(
        ({ id }) => id === Number(targetPin.dataset.targetId),
      );
      if (picked) {
        const point = photoPoint(event);
        drag.current = {
          pointer: event.pointerId,
          light: picked.id,
          kind: "target",
          offsetX: point.x - picked.targetX,
          offsetY: point.y - picked.targetY,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        selectLight(picked.id);
        return;
      }
    }
    const lampPin = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-light-id]",
    );
    const picked = lights.find(
      ({ id }) => id === Number(lampPin?.dataset.lightId),
    );
    const point = photoPoint(event);
    const activeLight = picked ?? light;
    if (activeLight.type === "directional") {
      const pinPos = directionalPinFromAngles(
        activeLight.azimuth ?? 35,
        activeLight.elevation ?? 42,
      );
      drag.current = {
        pointer: event.pointerId,
        light: activeLight.id,
        kind: "directional",
        offsetX: picked ? point.x - pinPos.x : 0,
        offsetY: picked ? point.y - pinPos.y : 0,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      selectLight(activeLight.id);
      if (!picked) moveLight(event);
      return;
    }
    const kind: "lamp" | "target" =
      !picked && activeLight.type === "spot" ? "target" : "lamp";
    drag.current = {
      pointer: event.pointerId,
      light: activeLight.id,
      kind,
      offsetX: picked ? point.x - picked.x : 0,
      offsetY: picked ? point.y - picked.y : 0,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    selectLight(activeLight.id);
    if (!picked) moveLight(event);
  }

  function moveLight(event: PointerEvent<HTMLDivElement>) {
    if (pan.current?.id === event.pointerId) {
      setView(
        constrain(
          view.scale,
          event.clientX - pan.current.x,
          event.clientY - pan.current.y,
        ),
      );
      return;
    }
    const active = drag.current;
    if (disabled || !active || active.pointer !== event.pointerId) return;
    const point = photoPoint(event);
    if (active.kind === "beam") {
      const lamp = lights.find((item) => item.id === active.light);
      if (!lamp) return;
      const radius = focusDistance(lamp, point) + (active.radiusOffset ?? 0);
      setBeamAngle(lamp, (Math.atan2(radius, spotReach(lamp)) * 360) / Math.PI);
      return;
    }
    if (active.kind === "eye" && active.eyeSlot !== undefined) {
      const ox = active.originX ?? point.x;
      const oy = active.originY ?? point.y;
      const r = Math.hypot((point.x - ox) * aspectX, (point.y - oy) * aspectY);
      updateEye(active.eyeSlot, {
        x: ox,
        y: oy,
        radius: Math.max(0.008, Math.min(0.2, r)),
      });
      return;
    }
    const nextX = clamp01(point.x - active.offsetX);
    const nextY = clamp01(point.y - active.offsetY);
    if (active.kind === "directional") {
      const { azimuth, elevation } = directionalAnglesFromPin(nextX, nextY);
      updateLight(active.light, { azimuth, elevation });
    } else if (active.kind === "target") {
      updateLight(active.light, { targetX: nextX, targetY: nextY });
    } else {
      updateLight(active.light, { x: nextX, y: nextY });
    }
  }

  function finishDragging(event: PointerEvent<HTMLDivElement>) {
    if (pan.current?.id === event.pointerId) pan.current = undefined;
    if (drag.current?.pointer === event.pointerId) {
      if (drag.current.kind === "eye") setMarkingEye(null);
      drag.current = undefined;
    }
  }

  useEffect(() => {
    const el = photo.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (
        event.shiftKey &&
        !disabled &&
        light.type === "spot" &&
        !hidePins &&
        !panMode &&
        markingEye === null
      ) {
        setBeamAngle(
          light,
          light.spotAngle - Math.sign(event.deltaY || event.deltaX) * 2,
        );
        return;
      }
      zoom(
        view.scale * Math.exp(-event.deltaY * 0.0018),
        event.clientX,
        event.clientY,
      );
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [fullscreen, light, disabled, hidePins, panMode, markingEye, view, pixelScale]);

  const photoStage = (
    <div className="relight-viewport">
      <canvas ref={canvas} aria-label="实时打光预览" />
    <div ref={photo} className={"relight-photo"+(hidePins && markingEye===null?" no-pins":"")}
      style={{
          left:viewport.x/stage.dpr,top:viewport.y/stage.dpr,
          width:renderer.width*scale/stage.dpr,height:renderer.height*scale/stage.dpr,
          cursor:
            markingEye !== null
              ? "crosshair"
              : panMode || hidePins
                ? "grab"
                : "crosshair",
          "--photo-width":renderer.width+"px",
          "--relight-pin-scale": 1,
          "--relight-aspect": `${renderer.width / Math.max(1, renderer.height)}`,
        } as CSSProperties
      }
      onPointerDown={startDragging}
      onPointerMove={moveLight}
      onPointerUp={finishDragging}
      onLostPointerCapture={finishDragging}
    >
      <svg
        className="relight-overlay"
        viewBox={`0 0 ${renderer.width} ${renderer.height}`}
        aria-hidden="true"
      >
        {lights
          .filter((item) => item.type === "directional")
          .map((item) => {
            const w = renderer.width;
            const h = renderer.height;
            const pos = directionalPinFromAngles(
              item.azimuth ?? 35,
              item.elevation ?? 42,
            );
            const lx = pos.x * w;
            const ly = pos.y * h;
            const cx = w * 0.5;
            const cy = h * 0.5;
            const vx = cx - lx;
            const vy = cy - ly;
            const len = Math.max(1, Math.hypot(vx, vy));
            const ux = vx / len;
            const uy = vy / len;
            const px = -uy;
            const py = ux;
            const active = item.id === light.id;
            const offsets = [-14, 0, 14];
            const rayLen = Math.min(len * 0.72, Math.min(w, h) * 0.24);
            return (
              <g key={`dir-${item.id}`} opacity={active ? 0.92 : 0.42}>
                {offsets.map((off) => {
                  const sx = lx + px * off;
                  const sy = ly + py * off;
                  const ex = sx + ux * rayLen;
                  const ey = sy + uy * rayLen;
                  return (
                    <line
                      key={off}
                      x1={sx}
                      y1={sy}
                      x2={ex}
                      y2={ey}
                      stroke={item.color}
                      strokeWidth={off === 0 ? 1.8 : 1.1}
                      strokeDasharray="5 3"
                    />
                  );
                })}
              </g>
            );
          })}
        {lights
          .filter((item) => item.type === "area")
          .map((item) => {
            const w = renderer.width;
            const h = renderer.height;
            const active = item.id === light.id;
            const s = (item.areaSize ?? 0.55) * Math.min(w, h) * 0.14;
            const lx = item.x * w;
            const ly = item.y * h;
            return (
              <rect
                key={`area-${item.id}`}
                x={lx - s}
                y={ly - s * 0.78}
                width={s * 2}
                height={s * 1.56}
                rx={Math.max(4, s * 0.18)}
                fill={item.color}
                fillOpacity={active ? 0.14 : 0.05}
                stroke={item.color}
                strokeOpacity={active ? 0.65 : 0.28}
                strokeWidth={1.3}
                strokeDasharray="4 3"
              />
            );
          })}
        {lights
          .filter((item) => item.type === "spot")
          .map((item) => {
            const w = renderer.width;
            const h = renderer.height;
            const lx = item.x * w;
            const ly = item.y * h;
            const tx = item.targetX * w;
            const ty = item.targetY * h;
            const vx = tx - lx;
            const vy = ty - ly;
            const len = Math.hypot(vx, vy);
            const active = item.id === light.id;
            const coneR = beamRadius(item);
            const pixel =
              (window.devicePixelRatio || 1) /
              Math.max(0.001, pixelScale * view.scale);
            const handleR = Math.max(coneR, 24 * pixel);
            const canResize =
              active &&
              !disabled &&
              !panMode &&
              !hidePins &&
              markingEye === null;
            const ux = len > 1 ? vx / len : 0;
            const uy = len > 1 ? vy / len : 1;
            const px = -uy;
            const py = ux;
            const p1x = tx + px * coneR;
            const p1y = ty + py * coneR;
            const p2x = tx - px * coneR;
            const p2y = ty - py * coneR;
            return (
              <g key={`cone-${item.id}`} opacity={active ? 1 : 0.4}>
                <polygon
                  points={`${lx},${ly} ${p1x},${p1y} ${p2x},${p2y}`}
                  fill={item.color}
                  fillOpacity={active ? 0.15 : 0.06}
                  stroke={item.color}
                  strokeOpacity={active ? 0.42 : 0.18}
                  strokeWidth={1.25}
                />
                <line
                  x1={lx}
                  y1={ly}
                  x2={tx}
                  y2={ty}
                  stroke={item.color}
                  strokeOpacity={active ? 0.85 : 0.45}
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                />
                <circle
                  cx={tx}
                  cy={ty}
                  r={coneR}
                  fill="none"
                  stroke={item.color}
                  strokeOpacity={active ? 0.95 : 0.2}
                  strokeWidth={1.5 * pixel}
                  strokeDasharray={`${5 * pixel} ${4 * pixel}`}
                />
                {canResize && (
                  <g className="relight-beam" data-beam-id={item.id}>
                    <title>拖动外圈缩放光束 · Shift + 滚轮微调</title>
                    <circle
                      cx={tx}
                      cy={ty}
                      r={coneR}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={16 * pixel}
                      pointerEvents="stroke"
                    />
                    {[
                      [1, 0],
                      [-1, 0],
                      [0, 1],
                      [0, -1],
                    ].map(([dx, dy]) => (
                      <g
                        key={dx + ":" + dy}
                        transform={`translate(${tx + dx * handleR},${ty + dy * handleR})`}
                        style={{ cursor: dx ? "ew-resize" : "ns-resize" }}
                      >
                        <circle
                          r={11 * pixel}
                          fill="transparent"
                          pointerEvents="all"
                        />
                        <circle
                          r={5 * pixel}
                          fill={item.color}
                          stroke="#161922"
                          strokeWidth={2 * pixel}
                          pointerEvents="all"
                        />
                      </g>
                    ))}
                  </g>
                )}
              </g>
            );
          })}
        {eyes.map((eye, idx) => {
          if (!eye) return null;
          const cx = eye.x * renderer.width;
          const cy = eye.y * renderer.height;
          const r = eye.radius * maxDim;
          return (
            <g key={`eye-${idx}`} opacity={0.85}>
              <circle
                cx={cx}
                cy={cy}
                r={r}
                fill="none"
                stroke="#63d7ff"
                strokeWidth={1.4}
                strokeDasharray="3 2"
              />
              <line
                x1={cx - 4}
                y1={cy}
                x2={cx + 4}
                y2={cy}
                stroke="#63d7ff"
                strokeWidth={1.2}
              />
              <line
                x1={cx}
                y1={cy - 4}
                x2={cx}
                y2={cy + 4}
                stroke="#63d7ff"
                strokeWidth={1.2}
              />
            </g>
          );
        })}
      </svg>
      {lights.map((item) => {
        const isSpot = item.type === "spot";
        const isArea = item.type === "area";
        const isDir = item.type === "directional";
        const pinPos = isDir
          ? directionalPinFromAngles(item.azimuth ?? 35, item.elevation ?? 42)
          : { x: item.x, y: item.y };
        const aimAngle = isSpot
          ? Math.atan2(
              (item.targetY - item.y) * renderer.height,
              (item.targetX - item.x) * renderer.width,
            ) *
            (180 / Math.PI)
          : 0;
        return (
          <button
            key={item.id}
            type="button"
            className={`relight-pin${isSpot ? " is-spot" : ""}${isArea ? " is-area" : ""}${isDir ? " is-directional" : ""}`}
            data-light-id={item.id}
            aria-label={`移动光源 ${item.id}（${LIGHT_TYPE_LABELS[item.type]}）`}
            aria-pressed={item.id === light.id}
            title={`拖动${LIGHT_TYPE_LABELS[item.type]} ${item.id}`}
            disabled={disabled}
            style={{
              left: `${100 * pinPos.x}%`,
              top: `${100 * pinPos.y}%`,
              backgroundColor: item.color,
            }}
            onClick={() => selectLight(item.id)}
            onKeyDown={(event) => {
              const movement = lightMoves.get(event.key);
              if (!movement) return;
              event.preventDefault();
              selectLight(item.id);
              if (isDir) {
                const next = directionalAnglesFromPin(
                  clamp01(pinPos.x + movement[0]),
                  clamp01(pinPos.y + movement[1]),
                );
                updateLight(item.id, next);
              } else {
                updateLight(item.id, {
                  x: clamp01(item.x + movement[0]),
                  y: clamp01(item.y + movement[1]),
                });
              }
            }}
          >
            {isSpot && (
              <span
                className="relight-pin-nozzle"
                style={{ transform: `rotate(${aimAngle}deg)` }}
                aria-hidden="true"
              />
            )}
            <span className="relight-pin-label">{item.id}</span>
          </button>
        );
      })}
      {lights
        .filter((item) => item.type === "spot")
        .map((item) => (
          <button
            key={`target-${item.id}`}
            type="button"
            className="relight-target"
            data-target-id={item.id}
            aria-label={`移动光源 ${item.id} 落点`}
            aria-pressed={item.id === light.id}
            title={`拖动束光筒 ${item.id} 落点`}
            disabled={disabled}
            style={{
              left: `${100 * item.targetX}%`,
              top: `${100 * item.targetY}%`,
              borderColor: item.color,
            }}
            onClick={() => selectLight(item.id)}
            onKeyDown={(event) => {
              const movement = lightMoves.get(event.key);
              if (!movement) return;
              event.preventDefault();
              selectLight(item.id);
              updateLight(item.id, {
                targetX: clamp01(item.targetX + movement[0]),
                targetY: clamp01(item.targetY + movement[1]),
              });
            }}
          />
        ))}
    </div></div>
  );

  const controlsPanel = (
    <div className="panel-reveal relight-sections">
      <div className="relight-light-picker">
        <div className="relight-lamps" role="group" aria-label="编辑光源">
          {lights.map(({ id, color, type }) => (
            <button
              key={id}
              type="button"
              className="relight-lamp"
              aria-label={`灯 ${id} · ${LIGHT_TYPE_LABELS[type]}`}
              title={`灯 ${id} · ${LIGHT_TYPE_LABELS[type]}`}
              aria-pressed={id === light.id}
              disabled={disabled}
              onClick={() => selectLight(id)}
            >
              <span style={{ backgroundColor: color }} />
              {id}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="secondary-button"
          disabled={disabled || lights.length >= lightPositions.length}
          onClick={addLight}
        >
          <Icon name="plus" size={15} />
          加灯
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="删除当前光源"
          title="删除当前光源"
          disabled={disabled || lights.length <= 1}
          onClick={removeLight}
        >
          <Icon name="trash" size={16} />
        </button>
      </div>

      <div className="relight-type-toggle" role="group" aria-label="灯光类型">
        {(["point", "area", "directional", "spot"] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            className="relight-type-button"
            aria-pressed={light.type === kind}
            title={
              kind === "directional"
                ? "全景环境光 · 拖动决定最亮的方向"
                : kind === "area"
                  ? "影棚柔光箱面光"
                  : undefined
            }
            disabled={disabled}
            onClick={() => setLightType(light.id, kind)}
          >
            {LIGHT_TYPE_LABELS[kind]}
          </button>
        ))}
      </div>
      {light.type === "spot" && (
        <div className="relight-beam-hint">
          拖十字移动光斑 · 拖外圈或 Shift + 滚轮缩放
        </div>
      )}
      {light.type === "directional" && (
        <div
          className="relight-preset-strip"
          role="group"
          aria-label="环境光预设"
        >
          {ENV_LIGHT_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="relight-preset-chip"
              disabled={disabled}
              onClick={() =>
                updateLight(light.id, {
                  azimuth: preset.azimuth,
                  elevation: preset.elevation,
                  color: preset.color,
                  intensity: preset.intensity,
                })
              }
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}

      <fieldset className="relight-section" disabled={disabled}>
        <legend className="relight-sr-only">色温色片</legend>
        <div className="relight-section-title" aria-hidden="true">
          <span>色温色片</span>
          <span className="relight-section-badge">
            {matchedGel ? matchedGel.label : "自定义色"}
          </span>
        </div>

        <div className="relight-gel-custom-row">
          <button
            type="button"
            className="relight-gel-chip is-daylight"
            aria-label="5600K 日光白色片"
            aria-pressed={matchedGel?.id === DAYLIGHT_GEL.id}
            title={`${DAYLIGHT_GEL.label} (${DAYLIGHT_GEL.hex})`}
            disabled={disabled}
            onClick={() => updateLight(light.id, { color: DAYLIGHT_GEL.hex })}
          >
            <span
              className="relight-gel-bar"
              style={{ backgroundColor: DAYLIGHT_GEL.hex }}
              aria-hidden="true"
            />
            <span>5600K</span>
          </button>
          <div className="relight-color-custom">
            <input
              type="color"
              aria-label="自定义灯光颜色"
              title="自定义颜色"
              value={light.color}
              disabled={disabled}
              onChange={(event) =>
                updateLight(light.id, { color: event.target.value })
              }
            />
            <HexColorInput
              value={light.color}
              disabled={disabled}
              onChange={(hex) => updateLight(light.id, { color: hex })}
            />
          </div>
        </div>

        <div className="relight-gel-group" role="group" aria-label="CTO 暖色片">
          <span className="relight-gel-row-label is-cto">CTO 暖</span>
          <div className="relight-gel-strip">
            {CTO_GELS.map((gel) => (
              <button
                key={gel.id}
                type="button"
                className="relight-gel-chip"
                aria-label={`${gel.label}（${gel.kelvin}）`}
                aria-pressed={matchedGel?.id === gel.id}
                title={`${gel.label} · ${gel.kelvin}`}
                disabled={disabled}
                onClick={() => updateLight(light.id, { color: gel.hex })}
              >
                <span
                  className="relight-gel-bar"
                  style={{ backgroundColor: gel.hex }}
                  aria-hidden="true"
                />
                <span>{gel.shortLabel}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="relight-gel-group" role="group" aria-label="CTB 冷色片">
          <span className="relight-gel-row-label is-ctb">CTB 冷</span>
          <div className="relight-gel-strip">
            {CTB_GELS.map((gel) => (
              <button
                key={gel.id}
                type="button"
                className="relight-gel-chip"
                aria-label={`${gel.label}（${gel.kelvin}）`}
                aria-pressed={matchedGel?.id === gel.id}
                title={`${gel.label} · ${gel.kelvin}`}
                disabled={disabled}
                onClick={() => updateLight(light.id, { color: gel.hex })}
              >
                <span
                  className="relight-gel-bar"
                  style={{ backgroundColor: gel.hex }}
                  aria-hidden="true"
                />
                <span>{gel.shortLabel}</span>
              </button>
            ))}
          </div>
        </div>
      </fieldset>

      <fieldset className="relight-section" disabled={disabled}>
        <legend className="relight-sr-only">常用调节</legend>
        <div className="relight-param-list">
          <ParamSlider
            label="灯光亮度"
            hint="控制当前灯头的输出功率"
            value={Math.round(light.intensity * 100)}
            min={0}
            max={600}
            step={5}
            unit="%"
            disabled={disabled}
            onChange={(next) =>
              updateLight(light.id, { intensity: next / 100 })
            }
          />
          {light.type !== "directional" && (
            <ParamSlider
              label="光照范围"
              hint="控制当前灯光的有效衰减覆盖范围"
              value={light.radius}
              min={0.15}
              max={3.5}
              step={0.05}
              decimals={2}
              disabled={disabled}
              onChange={(next) => updateLight(light.id, { radius: next })}
            />
          )}
          {light.type === "area" && (
            <ParamSlider
              label="柔光箱尺寸"
              hint="柔光箱面积越大，漫反射包裹越柔和、高光越宽广，投影半影更柔顺"
              value={light.areaSize ?? 0.55}
              min={0.15}
              max={1.8}
              step={0.05}
              decimals={2}
              disabled={disabled}
              onChange={(next) => updateLight(light.id, { areaSize: next })}
            />
          )}
          {light.type === "spot" && (
            <>
              <ParamSlider
                label="光束角度"
                hint="拖动光斑外圈，或按 Shift 滚轮调节光束大小"
                value={light.spotAngle}
                min={6}
                max={110}
                step={1}
                unit="°"
                disabled={disabled}
                onChange={(next) => updateLight(light.id, { spotAngle: next })}
              />
              <ParamSlider
                label="光斑羽化"
                hint="0% 为硬边光学束光筒，越高边缘过渡越柔和"
                value={Math.round(light.spotBlend * 100)}
                min={0}
                max={100}
                step={1}
                unit="%"
                disabled={disabled}
                onChange={(next) =>
                  updateLight(light.id, { spotBlend: next / 100 })
                }
              />
            </>
          )}
          <ParamSlider
            label="环境亮度"
            hint="保留原片现场环境光的比例，压低可增强布光戏剧感"
            value={Math.round(ambient * 100)}
            min={0}
            max={150}
            step={5}
            unit="%"
            disabled={disabled}
            onChange={(next) =>
              onChange((previous) => ({ ...previous, ambient: next / 100 }))
            }
          />
        </div>
      </fieldset>

      <details className="relight-advanced">
        <summary className="relight-advanced-summary">
          <span>灯位与反光</span>
          <span className="relight-section-badge">灯 {light.id}</span>
        </summary>
        <fieldset className="relight-section is-embedded" disabled={disabled}>
          <legend className="relight-sr-only">灯位与反光</legend>
          <div className="relight-param-list">
            {light.type === "directional" ? (
              <>
                <ParamSlider
                  label="照射方位"
                  hint="拖动环境光标记，调整天空最亮的方向"
                  value={Math.round(light.azimuth ?? 35)}
                  min={-180}
                  max={180}
                  step={1}
                  unit="°"
                  disabled={disabled}
                  onChange={(next) => updateLight(light.id, { azimuth: next })}
                />
                <ParamSlider
                  label="光照仰角"
                  hint="调整环境光最亮区域的高度"
                  value={Math.round(light.elevation ?? 42)}
                  min={-45}
                  max={85}
                  step={1}
                  unit="°"
                  disabled={disabled}
                  onChange={(next) =>
                    updateLight(light.id, { elevation: next })
                  }
                />
              </>
            ) : (
              <ParamSlider
                label="前后位置"
                hint="控制灯头离画面的前后纵深距离（数值越小越靠近主体，越大越靠前拉远）"
                value={light.z}
                min={0.1}
                max={2.4}
                step={0.05}
                decimals={2}
                disabled={disabled}
                onChange={(next) => updateLight(light.id, { z: next })}
              />
            )}
            <ParamSlider
              label="高光反射"
              hint="物理高光反射强度（含暗部防发灰保护，黑发深衣不起塑料白雾）"
              value={Math.round((light.specular ?? 0.25) * 100)}
              min={0}
              max={150}
              step={5}
              unit="%"
              disabled={disabled}
              onChange={(next) =>
                updateLight(light.id, { specular: next / 100 })
              }
            />
            <ParamSlider
              label="高光粗糙度"
              hint="数值越低高光越锐利（金属/湿肤），越高越漫散柔和（哑光/织物）"
              value={Math.round((light.roughness ?? 0.45) * 100)}
              min={5}
              max={100}
              step={5}
              unit="%"
              disabled={disabled}
              onChange={(next) =>
                updateLight(light.id, { roughness: next / 100 })
              }
            />
          </div>
        </fieldset>
      </details>

      <details className="relight-advanced">
        <summary className="relight-advanced-summary">
          <span>阴影与质感</span>
          <span className="relight-section-badge">
            {shadowStrength ? `投影 ${shadowStrength}%` : "投影关闭"}
          </span>
        </summary>
        <fieldset className="relight-section is-embedded" disabled={disabled}>
          <legend className="relight-sr-only">阴影与质感</legend>
          <div className="relight-param-list">
            <ParamSlider
              label="投影浓度"
              hint="前景物体遮挡光线时投下的阴影深浅"
              value={shadowStrength}
              min={0}
              max={100}
              step={5}
              unit="%"
              disabled={disabled}
              onChange={(next) =>
                onChange((previous) => ({ ...previous, shadowStrength: next }))
              }
            />
            {shadowStrength > 0 && (
              <ParamSlider
                label="阴影羽化"
                hint="0% 为硬边直射投影，调高呈现柔光箱式平滑半影过渡"
                value={shadowSoftness}
                min={0}
                max={100}
                step={5}
                unit="%"
                disabled={disabled}
                onChange={(next) =>
                  onChange((previous) => ({
                    ...previous,
                    shadowSoftness: next,
                  }))
                }
              />
            )}
            <ParamSlider
              label="立体质感"
              hint="增强面部与衣褶表面受光起伏（原法线强度）"
              value={normalStrength}
              min={0}
              max={400}
              step={10}
              unit="%"
              disabled={disabled}
              onChange={(next) =>
                onChange((previous) => ({ ...previous, normalStrength: next }))
              }
            />
            <ParamSlider
              label="景深羽化"
              hint="结合深度图对焦点平面外的前后景做光学柔边与层次隔离"
              value={depthEdge}
              min={0}
              max={100}
              step={5}
              unit="%"
              disabled={disabled}
              onChange={(next) =>
                onChange((previous) => ({ ...previous, depthEdge: next }))
              }
            />
          </div>
        </fieldset>
      </details>

      <details
        className="relight-advanced"
        onToggle={(event) => {
          if (!event.currentTarget.open) setMarkingEye(null);
        }}
      >
        <summary className="relight-advanced-summary">
          <span>人像眼神光</span>
          <span className="relight-section-badge">
            {activeEyes.length ? `已标定 ${activeEyes.length} 眼` : "未标定"}
          </span>
        </summary>
        <fieldset className="relight-section is-embedded" disabled={disabled}>
          <legend className="relight-sr-only">人像眼神光</legend>
          <div className="relight-eye-actions">
            <button
              type="button"
              className={`relight-eye-btn${eyes[0] ? " is-set" : ""}`}
              aria-pressed={markingEye === 0}
              disabled={disabled}
              onClick={() => {
                setPanMode(false);
                setMarkingEye((cur) => (cur === 0 ? null : 0));
              }}
            >
              {markingEye === 0
                ? "拖动标定中…"
                : eyes[0]
                  ? "重标左眼"
                  : "标定左眼"}
            </button>
            <button
              type="button"
              className={`relight-eye-btn${eyes[1] ? " is-set" : ""}`}
              aria-pressed={markingEye === 1}
              disabled={disabled}
              onClick={() => {
                setPanMode(false);
                setMarkingEye((cur) => (cur === 1 ? null : 1));
              }}
            >
              {markingEye === 1
                ? "拖动标定中…"
                : eyes[1]
                  ? "重标右眼"
                  : "标定右眼"}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="清除眼神光标定"
              title="清除眼神光标定"
              disabled={disabled || !activeEyes.length}
              onClick={() => {
                setMarkingEye(null);
                onChange((previous) => ({ ...previous, eyes: [null, null] }));
              }}
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
          {markingEye !== null && (
            <p className="relight-eye-hint" role="status">
              请在照片上从瞳孔中心拖动到虹膜外缘以标定
              {markingEye === 0 ? "左眼" : "右眼"}（按 Esc 取消）。
            </p>
          )}
          {activeEyes.length > 0 && (
            <>
              <div
                className="relight-catch-shapes"
                role="group"
                aria-label="眼神光形状"
              >
                {CATCHLIGHT_SHAPES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={catchlight.shape === item.id}
                    disabled={disabled}
                    onClick={() => updateCatchlight({ shape: item.id })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {catchlight.shape !== "off" && (
                <div className="relight-param-list">
                  <ParamSlider
                    label="眼神光亮度"
                    hint="控制角膜反光强度（自动按头部倾斜裁切上眼睑，随灯光方向联动）"
                    value={Math.round(catchlight.brightness * 100)}
                    min={0}
                    max={200}
                    step={5}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) =>
                      updateCatchlight({ brightness: next / 100 })
                    }
                  />
                  <ParamSlider
                    label="光斑大小"
                    hint="眼神光占虹膜半径的比例"
                    value={Math.round(catchlight.size * 100)}
                    min={8}
                    max={60}
                    step={2}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) => updateCatchlight({ size: next / 100 })}
                  />
                  <ParamSlider
                    label="边缘柔和"
                    hint="角膜反光边缘羽化过渡"
                    value={Math.round(catchlight.softness * 100)}
                    min={2}
                    max={45}
                    step={1}
                    unit="%"
                    disabled={disabled}
                    onChange={(next) =>
                      updateCatchlight({ softness: next / 100 })
                    }
                  />
                </div>
              )}
            </>
          )}
        </fieldset>
      </details>
    </div>
  );

  if (fullscreen) {
    return (
      <div
        className={`relight-fs-shell${sidebarHidden ? " is-sidebar-hidden" : ""}`}
      >
        <div className="relight-fs-stage">
          <div className="relight-fs-toolbar">
            <span>原像素 {renderer.width}×{renderer.height} · {renderBackend==="cpu"?"CPU":"GPU"}</span>
            <span className="relight-fs-hint">
              {light.type === "spot" ? "拖动十字移光斑，拖外圈调大小" : "拖动灯号调整光向"} · 滚轮缩放 · 中键平移
            </span>
            <div className="relight-fs-toolbar-actions">
              <button
                type="button"
                className="secondary-button relight-fs-tool-btn"
                aria-label={sidebarHidden ? "展开参数栏" : "收起参数栏"}
                onClick={() => setSidebarHidden((value) => !value)}
              >
                <Icon name="sidebar" size={14} />
                {sidebarHidden ? "展开参数" : "纯图查看"}
              </button>
              {sidebarHidden && onExitFullscreen && (
                <button
                  type="button"
                  className="secondary-button relight-fs-tool-btn"
                  onClick={onExitFullscreen}
                >
                  <Icon name="minimize" size={14} />
                  退出全屏
                </button>
              )}
              {sidebarHidden && onApply && (
                <button
                  type="button"
                  className="primary-button relight-fs-tool-btn"
                  disabled={disabled}
                  onClick={onApply}
                >
                  {starting ? "正在提交…" : "回贴到 PS"}
                </button>
              )}
            </div>
          </div>
          <div className="relight-fs-canvas-frame">{photoStage}</div>
          {zoomBar}
        </div>
        {!sidebarHidden && (
          <aside className="relight-fs-sidebar" aria-label="全屏打光参数">
            <div className="relight-fs-sidebar-header">
              <h2>
                二次打光
                {highBitDepth && (
                  <span
                    className="relight-bit-badge"
                    title="端到端 16-bit 无损通道处理"
                  >
                    16-bit
                  </span>
                )}
              </h2>
              {onExitFullscreen && (
                <button
                  type="button"
                  className="secondary-button relight-fs-tool-btn"
                  disabled={disabled}
                  onClick={onExitFullscreen}
                >
                  <Icon name="minimize" size={14} />
                  退出全屏
                </button>
              )}
            </div>
            <div className="relight-fs-sidebar-body">{controlsPanel}</div>
            <div className="relight-actions">
              {onApply && (
                <button
                  type="button"
                  className="primary-button"
                  disabled={disabled}
                  onClick={onApply}
                >
                  {starting ? "正在提交…" : "回贴到 PS"}
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="relight-stage panel-reveal">
        <div style={{ overflow: "hidden" }}>{photoStage}</div>
        {zoomBar}
      </div>
      <div className="relight-body">{controlsPanel}</div>
    </>
  );
}

export function RelightFullscreenApp() {
  const [renderer, setRenderer] = useState<LoadedRenderer>();
  const [state, setState] = useState<RelightStudioState>(initialStudioState);
  const [highBitDepth, setHighBitDepth] = useState(false);
  const [error, setError] = useState("");
  const [finishing, setFinishing] = useState(false);

  useEffect(() => {
    let active = true;
    void requestHost<{
      preview: RelightPasses;
      state: RelightStudioState;
      bitDepth?: 8 | 16 | 32;
      theme?: string;
    }>("relight.fullscreen.init", undefined, 15_000)
      .then(async (payload) => {
        if (!active || !payload?.preview)
          throw new Error("未收到打光预览数据。");
        if (payload.theme)
          document.documentElement.dataset.theme = payload.theme;
        setHighBitDepth((payload.bitDepth ?? 8) > 8);
        if (payload.state?.lights?.length) {
          setState(hydrateStudioState(payload.state));
        }
        const loaded = await loadRelightRenderer(payload.preview);
        if (active) setRenderer(loaded);
      })
      .catch((failure) => {
        if (active) setError(readableError(failure));
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!renderer || finishing) return;
    const timer = window.setTimeout(() => {
      void requestHost("relight.fullscreen.sync", { state }, 5_000).catch(
        () => {},
      );
    }, 80);
    return () => window.clearTimeout(timer);
  }, [renderer, state, finishing]);

  async function finish(action: "back" | "apply") {
    if (finishing) return;
    setFinishing(true);
    try {
      await requestHost("relight.fullscreen.finish", { action, state }, 10_000);
    } catch (failure) {
      setError(readableError(failure));
      setFinishing(false);
    }
  }

  return (
    <div
      className="relight-fullscreen-root"
      role="dialog"
      aria-label="二次打光全屏预览"
    >
      {!renderer && !error && (
        <p className="relight-fs-status" role="status">
          正在打开全屏打光预览…
        </p>
      )}
      {error && (
        <p className="validation-message error relight-fs-status" role="alert">
          {error}
        </p>
      )}
      {renderer && (
        <RelightWorkspace
          renderer={renderer}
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

export function RelightStudio({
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
  catalog?: NodeCatalog;
}) {
  const [open, setOpen] = useState(false);
  const [prepared, setPrepared] = useState<Prepared>();
  const [state, setState] = useState<RelightStudioState>(initialStudioState);
  const [inPanelFullscreen, setInPanelFullscreen] = useState(false);
  const [nativeFullscreenOpen, setNativeFullscreenOpen] = useState(false);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const request = useRef<AbortController>();
  const submitId = useRef("");
  const submitting = useRef(false);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(()=>{
    const key=prepared?.preview.rgb;
    return ()=>{if(key?.startsWith("frame:"))void requestHost("preview.release",{key}).catch(()=>{});};
  },[prepared?.preview.rgb]);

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
    setState(initialStudioState());
    setInPanelFullscreen(false);
    setOpen(true);
    try {
      const graph = readRelightGraph(workflow);
      if (pending.signal.aborted) return;
      const result = await requestHost<{
        capture: CapturedInput;
        preview: RelightPasses;
      }>(
        "relight.prepare",
        { url: serverUrl },
        155_000,
        undefined,
        pending.signal,
      );
      const renderer = await loadRelightRenderer(result.preview);
      if (!pending.signal.aborted)
        setPrepared({
          capture: result.capture,
          preview: result.preview,
          graph,
          renderer,
        });
    } catch (failure) {
      if (!pending.signal.aborted) setError(readableError(failure));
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
          state?: RelightStudioState;
        }>(
          "relight.fullscreen",
          {
            preview: prepared.preview,
            state,
            bitDepth: prepared.capture.bitDepth,
            theme: document.documentElement.dataset.theme ?? "ps-blue",
          },
          3_600_000,
        );
        if (result?.supported) {
          const nextState = result.state
            ? hydrateStudioState(result.state)
            : state;
          if (result.state) setState(nextState);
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

  async function submit(overrideState?: RelightStudioState) {
    if (!prepared || submitting.current) return;
    const current = overrideState ?? state;
    submitting.current = true;
    setStarting(true);
    setError("");
    try {
      const activeEyes = current.eyes.filter(
        (item): item is EyeMarker => item !== null,
      );
      const job = await requestHost<BasicJob>(
        "relight.apply",
        {
          requestId: submitId.current,
          capture: prepared.capture,
          lights: current.lights,
          ambient: current.ambient,
          normalStrength: current.normalStrength / 100,
          depthEdge: current.depthEdge / 100,
          shadowStrength: current.shadowStrength / 100,
          shadowSoftness: current.shadowSoftness / 100,
          eyes: activeEyes,
          catchlight: current.catchlight,
        },
        180_000,
      );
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
        打开打光预览
      </button>
      {open && (
        <PanelDialog
          className={`relight-dialog${inPanelFullscreen ? " is-fullscreen" : ""}`}
          title="二次打光"
          titleId="relight-title"
          closeLabel="关闭二次打光"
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
                  title="打开全屏大窗预览"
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
              <p role="status">正在读取照片并准备光影预览…</p>
            </div>
          )}
          {prepared && (
            <RelightWorkspace
              renderer={prepared.renderer}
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
                {starting ? "正在提交…" : "回贴到 PS"}
              </button>
            </div>
          )}
        </PanelDialog>
      )}
    </>
  );
}

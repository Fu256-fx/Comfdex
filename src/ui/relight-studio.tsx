import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent } from "react";
import { readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { bindCapturedInput } from "../core/workflow-document";
import { requestHost, isPhotoshopHost } from "../services/bridge";
import type {
  ApiWorkflow,
  BasicJob,
  CapturedInput,
  WorkflowDocument,
} from "../types";
import {
  loadRelightRenderer,
  readRelightGraph,
  relightConfig,
} from "./relight-preview";
import type { LightType, RelightLight, RelightPasses } from "./relight-preview";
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
}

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
  { id: "cto-1-8", label: "1/8 CTO", shortLabel: "1/8", kelvin: "~5000K", hex: "#fff3e2", group: "cto" },
  { id: "cto-1-4", label: "1/4 CTO", shortLabel: "1/4", kelvin: "~4600K", hex: "#ffe6c4", group: "cto" },
  { id: "cto-1-2", label: "1/2 CTO", shortLabel: "1/2", kelvin: "~3800K", hex: "#ffd096", group: "cto" },
  { id: "cto-3-4", label: "3/4 CTO", shortLabel: "3/4", kelvin: "~3400K", hex: "#ffb86b", group: "cto" },
  { id: "cto-full", label: "Full CTO", shortLabel: "Full", kelvin: "~3200K", hex: "#ffa448", group: "cto" },
];

export const CTB_GELS: readonly ColorGel[] = [
  { id: "ctb-1-8", label: "1/8 CTB", shortLabel: "1/8", kelvin: "~6200K", hex: "#eef5ff", group: "ctb" },
  { id: "ctb-1-4", label: "1/4 CTB", shortLabel: "1/4", kelvin: "~6900K", hex: "#d8e8ff", group: "ctb" },
  { id: "ctb-1-2", label: "1/2 CTB", shortLabel: "1/2", kelvin: "~8900K", hex: "#b3d1ff", group: "ctb" },
  { id: "ctb-3-4", label: "3/4 CTB", shortLabel: "3/4", kelvin: "~12500K", hex: "#8ab7ff", group: "ctb" },
  { id: "ctb-full", label: "Full CTB", shortLabel: "Full", kelvin: "~16000K", hex: "#649dff", group: "ctb" },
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
  type: "point",
  x: 0.32,
  y: 0.28,
  z: 0.9,
  targetX: 0.5,
  targetY: 0.5,
  intensity: 1.8,
  radius: 1.25,
  color: "#ffd096",
  spotAngle: 28,
  spotBlend: 0.35,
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
const defaultAmbient = 0.45;
const defaultNormalStrength = 150;
const defaultDepthEdge = 35;
const defaultShadowStrength = 0;
const defaultShadowSoftness = 45;
const addedLightIntensity = 1.25;

function initialStudioState(): RelightStudioState {
  return {
    lights: [{ ...defaultLight }],
    selectedLight: defaultLight.id,
    ambient: defaultAmbient,
    normalStrength: defaultNormalStrength,
    depthEdge: defaultDepthEdge,
    shadowStrength: defaultShadowStrength,
    shadowSoftness: defaultShadowSoftness,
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
      const next = roundTo(Math.max(min, Math.min(max, base + delta)), decimals);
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
            title={hint ? `${hint}（可直接输入 ${min}–${max}${unit}）` : `可直接输入 ${min}–${max}${unit}`}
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
  } = state;
  const light = lights.find(({ id }) => id === selectedLight) ?? lights[0];
  const matchedGel = findMatchingGel(light.color);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{
    pointer: number;
    light: number;
    kind: "lamp" | "target";
    offsetX: number;
    offsetY: number;
  }>();

  useEffect(() => {
    if (!canvas.current) return;
    const context = canvas.current.getContext("2d");
    if (!context) return;
    const frame = requestAnimationFrame(() =>
      context.putImageData(
        renderer.render(lights, {
          ambient,
          normalStrength: normalStrength / 100,
          depthEdge: depthEdge / 100,
          shadowStrength: shadowStrength / 100,
          shadowSoftness: shadowSoftness / 100,
        }),
        0,
        0,
      ),
    );
    return () => cancelAnimationFrame(frame);
  }, [
    renderer,
    lights,
    ambient,
    normalStrength,
    depthEdge,
    shadowStrength,
    shadowSoftness,
  ]);

  useEffect(() => {
    if (!fullscreen || !onExitFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || disabled) return;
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

  function startDragging(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || disabled || drag.current) return;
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
    const active = drag.current;
    if (disabled || !active || active.pointer !== event.pointerId) return;
    const point = photoPoint(event);
    const nextX = clamp01(point.x - active.offsetX);
    const nextY = clamp01(point.y - active.offsetY);
    if (active.kind === "target") {
      updateLight(active.light, { targetX: nextX, targetY: nextY });
    } else {
      updateLight(active.light, { x: nextX, y: nextY });
    }
  }

  const photoStage = (
    <div
      className="relight-photo"
      style={
        {
          "--relight-aspect": `${renderer.width / Math.max(1, renderer.height)}`,
        } as CSSProperties
      }
      onPointerDown={startDragging}
      onPointerMove={moveLight}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointer === event.pointerId) drag.current = undefined;
      }}
    >
      <canvas
        ref={canvas}
        width={renderer.width}
        height={renderer.height}
        aria-label="实时打光预览"
      />
      <svg
        className="relight-overlay"
        viewBox={`0 0 ${renderer.width} ${renderer.height}`}
        aria-hidden="true"
      >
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
            const halfAngle =
              (Math.min(110, Math.max(6, item.spotAngle)) * Math.PI) / 360;
            const reach = Math.max(len, Math.min(w, h) * 0.16);
            const coneR = Math.max(
              10,
              Math.tan(Math.min(halfAngle, 1.05)) * reach,
            );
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
                  strokeOpacity={active ? 0.45 : 0.2}
                  strokeWidth={1}
                  strokeDasharray="3 3"
                />
              </g>
            );
          })}
      </svg>
      {lights.map((item) => {
        const isSpot = item.type === "spot";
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
            className={`relight-pin${isSpot ? " is-spot" : ""}`}
            data-light-id={item.id}
            aria-label={`移动光源 ${item.id}`}
            aria-pressed={item.id === light.id}
            title={`拖动光源 ${item.id}`}
            disabled={disabled}
            style={{
              left: `${100 * item.x}%`,
              top: `${100 * item.y}%`,
              backgroundColor: item.color,
            }}
            onClick={() => selectLight(item.id)}
            onKeyDown={(event) => {
              const movement = lightMoves.get(event.key);
              if (!movement) return;
              event.preventDefault();
              selectLight(item.id);
              updateLight(item.id, {
                x: clamp01(item.x + movement[0]),
                y: clamp01(item.y + movement[1]),
              });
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
    </div>
  );

  const controlsPanel = (
    <div className="panel-reveal relight-sections">
      <div className="relight-light-picker">
        <select
          aria-label="编辑光源"
          value={light.id}
          disabled={disabled}
          onChange={(event) => selectLight(Number(event.target.value))}
        >
          {lights.map(({ id, type }) => (
            <option key={id} value={id}>
              灯 {id} · {type === "spot" ? "束光筒" : "点光源"}
            </option>
          ))}
        </select>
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

      <div className="relight-type-toggle" role="group" aria-label="控光附件">
        <button
          type="button"
          className="relight-type-button"
          aria-pressed={light.type === "point"}
          disabled={disabled}
          onClick={() => setLightType(light.id, "point")}
        >
          点光源
        </button>
        <button
          type="button"
          className="relight-type-button"
          aria-pressed={light.type === "spot"}
          disabled={disabled}
          onClick={() => setLightType(light.id, "spot")}
        >
          束光筒
        </button>
      </div>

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
        <legend className="relight-sr-only">灯头布光</legend>
        <div className="relight-section-title" aria-hidden="true">
          <span>灯头布光</span>
          <span className="relight-section-badge">灯 {light.id}</span>
        </div>
        <div className="relight-param-list">
          <ParamSlider
            label="亮度"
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
          {light.type === "spot" && (
            <>
              <ParamSlider
                label="光束角度"
                hint="束光筒出光张角，越小越聚光"
                value={light.spotAngle}
                min={6}
                max={110}
                step={1}
                unit="°"
                disabled={disabled}
                onChange={(next) =>
                  updateLight(light.id, { spotAngle: next })
                }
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
        </div>
      </fieldset>

      <fieldset className="relight-section" disabled={disabled}>
        <legend className="relight-sr-only">现场与阴影</legend>
        <div className="relight-section-title" aria-hidden="true">
          <span>现场与阴影</span>
          <span className="relight-section-badge">全局</span>
        </div>
        <div className="relight-param-list">
          <ParamSlider
            label="环境底光"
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
              onChange((previous) => ({ ...previous, shadowSoftness: next }))
            }
          />
        </div>
      </fieldset>

      <details className="relight-advanced" open={fullscreen}>
        <summary className="relight-advanced-summary">
          <span>质感与景深微调</span>
          <span className="relight-section-badge">
            立体 {normalStrength}% · 景深 {depthEdge}%
          </span>
        </summary>
        <fieldset className="relight-section is-embedded" disabled={disabled}>
          <legend className="relight-sr-only">质感与景深微调</legend>
          <div className="relight-param-list">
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
    </div>
  );

  if (fullscreen) {
    return (
      <div
        className={`relight-fs-shell${sidebarHidden ? " is-sidebar-hidden" : ""}`}
      >
        <div className="relight-fs-stage">
          <div className="relight-fs-toolbar">
            <span className="relight-fs-hint">
              拖动灯头与落点精调光位 · Esc 退出全屏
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
                  {starting ? "正在提交…" : "确定并回贴"}
                </button>
              )}
            </div>
          </div>
          <div className="relight-fs-canvas-frame">{photoStage}</div>
        </div>
        {!sidebarHidden && (
          <aside className="relight-fs-sidebar" aria-label="全屏打光参数">
            <div className="relight-fs-sidebar-header">
              <h2>
                二次打光 · 全屏
                {highBitDepth && (
                  <span className="relight-bit-badge" title="端到端 16-bit 无损通道处理">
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
              {onExitFullscreen && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={disabled}
                  onClick={onExitFullscreen}
                >
                  返回小窗
                </button>
              )}
              {onApply && (
                <button
                  type="button"
                  className="primary-button"
                  disabled={disabled}
                  onClick={onApply}
                >
                  {starting ? "正在提交…" : "确定并回贴"}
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
      <div className="relight-stage panel-reveal">{photoStage}</div>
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
          setState({ ...initialStudioState(), ...payload.state });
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
      await requestHost(
        "relight.fullscreen.finish",
        { action, state },
        10_000,
      );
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

  async function openFullscreen() {
    if (!prepared || starting || nativeFullscreenOpen) return;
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
            ? { ...initialStudioState(), ...result.state }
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
    setInPanelFullscreen(true);
  }

  async function submit(overrideState?: RelightStudioState) {
    if (!prepared || submitting.current) return;
    const current = overrideState ?? state;
    submitting.current = true;
    setStarting(true);
    setError("");
    try {
      const { graph, input, light: lightId, output } = prepared.graph;
      const bound: ApiWorkflow = bindCapturedInput(
        graph,
        input,
        "image",
        prepared.capture,
      );
      const originalInputs = bound[lightId].inputs;
      bound[lightId] = {
        class_type: "ComfdexRelight",
        inputs: {
          // Wire full original pixels directly from LoadImage while MoGe runs at 1MP.
          rgb: [input, 0],
          normals: originalInputs.normals,
          depth: originalInputs.depth,
          lights_config: relightConfig(current.lights, {
            ambient: current.ambient,
            normalStrength: current.normalStrength / 100,
            depthEdge: current.depthEdge / 100,
            shadowStrength: current.shadowStrength / 100,
            shadowSoftness: current.shadowSoftness / 100,
            sampleDepth: prepared.renderer.sampleDepth,
          }),
        },
      };
      const job = await requestHost<BasicJob>("job.start", {
        requestId: submitId.current,
        toolId: "relight",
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
        workflowPrimaryInputNode: input,
        workflowOutputNode: output,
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
                  <span className="relight-bit-badge" title="端到端 16-bit 无损通道处理">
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
                {starting ? "正在提交…" : "确定并回贴"}
              </button>
            </div>
          )}
        </PanelDialog>
      )}
    </>
  );
}

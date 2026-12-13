import React, { useState } from "react";
import type { SdpppWidget } from "../core/sdppp-runtime";

interface NumericOptions {
  integer?: boolean;
  min?: number;
  max?: number;
}

export function catalogNumber(schema?: unknown[]): NumericOptions {
  const options = schema?.[1] as NumericOptions | undefined;
  return {
    integer: schema?.[0] === "INT",
    min: options?.min,
    max: options?.max,
  };
}

export function sdpppNumber(
  widget: SdpppWidget,
  nodeType?: string,
): NumericOptions {
  const options = widget.options ?? {};
  // LiteGraph's legacy step is scaled by 10. Neither step nor an integral
  // current value distinguishes a float from an integer.
  const primitive =
    nodeType === "PrimitiveInt"
      ? "INT"
      : nodeType === "PrimitiveFloat"
        ? "FLOAT"
        : undefined;
  const type = [
    widget.outputType,
    widget.type,
    widget.inputType,
    options.type,
    options.dataType,
    primitive,
  ]
    .map((value) => String(value).toUpperCase())
    .find((value) => ["INT", "INTEGER", "FLOAT"].includes(value));
  const integer = type
    ? type !== "FLOAT"
    : options.precision === 0 ||
      options.integer === true ||
      (options.precision == null && options.round === 1);
  return { integer, min: options.min, max: options.max };
}

function clamp(value: number, { integer, min, max }: NumericOptions) {
  if (integer) value = Math.round(value);
  if (Number.isFinite(min))
    value = Math.max(value, integer ? Math.ceil(min!) : min!);
  if (Number.isFinite(max))
    value = Math.min(value, integer ? Math.floor(max!) : max!);
  return value === 0 ? 0 : value;
}

export function parseNumericDraft(text: string): number | undefined {
  const value = text.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function numericValue(
  current: number,
  draft: string | undefined,
  options: NumericOptions,
  direction: -1 | 0 | 1 = 0,
  shift = false,
) {
  const value = draft === undefined ? current : parseNumericDraft(draft);
  if (!direction) return value === undefined ? current : clamp(value, options);
  const step = options.integer ? (shift ? 10 : 1) : shift ? 1 : 0.1;
  const base = value ?? current;
  // Add decimal tenths in integer units, retaining any finer typed precision.
  const [mantissa, exponent] = String(base).split("e");
  const decimals = Math.max(
    1,
    (mantissa.split(".")[1]?.length ?? 0) - Number(exponent ?? 0),
  );
  const scale = 10 ** decimals;
  const units = Math.round(base * scale) + direction * Math.round(step * scale);
  const next = Number.isSafeInteger(units)
    ? units / scale
    : base + direction * step;
  return clamp(next, options);
}

export function NumericStepper({
  label,
  value,
  onChange,
  ...options
}: NumericOptions & {
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  function commit(direction: -1 | 0 | 1, shift = false) {
    const next = numericValue(value, draft, options, direction, shift);
    setDraft(undefined);
    if (next !== value) onChange(next);
  }
  return (
    <span className="numeric-stepper">
      <input
        type="text"
        inputMode={options.integer ? "numeric" : "decimal"}
        role="spinbutton"
        aria-label={label}
        aria-valuenow={draft === undefined ? value : parseNumericDraft(draft)}
        aria-valuemin={options.min}
        aria-valuemax={options.max}
        value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft !== undefined) commit(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            commit(event.key === "ArrowUp" ? 1 : -1, event.shiftKey);
          } else if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            if (event.key === "Enter") commit(0);
            else setDraft(undefined);
          }
        }}
      />
      <span className="numeric-stepper-actions">
        {([1, -1] as const).map((direction) => (
          <button
            key={direction}
            type="button"
            tabIndex={-1}
            aria-label={(direction > 0 ? "增加 " : "减少 ") + label}
            title={
              options.integer
                ? "步长 1，按住 Shift 为 10"
                : "步长 0.1，按住 Shift 为 1"
            }
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => commit(direction, event.shiftKey)}
          >
            {direction > 0 ? "▲" : "▼"}
          </button>
        ))}
      </span>
    </span>
  );
}

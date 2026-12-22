import React from "react";

export function NaturalColorControl({
  enabled,
  busy,
  onChange,
}: {
  enabled: boolean;
  busy: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="natural-color-control">
      <div className="natural-color-copy">
        <span>自然校色</span>
        <span className="natural-color-hint">原图校色</span>
      </div>
      <button
        type="button"
        role="switch"
        aria-label="自然校色"
        aria-checked={enabled}
        disabled={busy}
        className="natural-color-switch"
        title="自然校色 v1.8.3 · 作者：吻君（可在设置 → 偏好中调整）"
        onClick={() => onChange(!enabled)}
      >
        <span />
      </button>
    </div>
  );
}

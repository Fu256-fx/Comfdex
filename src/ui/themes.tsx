import { useRef, useState } from "react";
import type { ThemeId } from "../types";
import { Icon } from "./icons";

export const themes: Array<{ id: ThemeId; name: string }> = [
  { id: "codex", name: "Codex 墨黑" },
  { id: "claude", name: "Claude 暖炭" },
  { id: "harness", name: "DeepSeek Harness 灰黑" },
  { id: "ps-blue", name: "PS 蓝" },
];
export function ThemeSwitcher({
  selected,
  onSelect,
  disabled,
}: {
  selected: ThemeId;
  onSelect: (theme: ThemeId) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div
      className="theme-toolbar"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        className="icon-button theme-toggle"
        type="button"
        ref={trigger}
        aria-label="界面主题"
        aria-controls="theme-options"
        aria-expanded={open}
        title="界面主题"
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        <Icon name="palette" size={17} />
      </button>
      <div
        id="theme-options"
        className="theme-switcher"
        role="group"
        aria-label="选择界面主题"
        hidden={!open}
      >
        {themes.map((theme) => (
          <button
            key={theme.id}
            type="button"
            className="theme-choice"
            data-theme={theme.id}
            aria-label={`切换至 ${theme.name} 主题`}
            aria-pressed={selected === theme.id}
            title={theme.name}
            disabled={disabled}
            onClick={() => {
              onSelect(theme.id);
              close();
            }}
          >
            <span className="theme-swatch" aria-hidden="true" />
            <span>{theme.name}</span>
            {selected === theme.id && <Icon name="check" size={14} />}
          </button>
        ))}
      </div>
    </div>
  );
}

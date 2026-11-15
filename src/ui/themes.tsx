import type { ThemeId } from "../types";
export const themes: Array<{ id: ThemeId; label: string; name: string }> = [
  { id: "codex", label: "Codex", name: "Codex 墨黑" },
  { id: "claude", label: "Claude", name: "Claude 暖炭" },
  { id: "harness", label: "Harness", name: "DeepSeek Harness 灰黑" },
  { id: "ps-blue", label: "PS 蓝", name: "PS 蓝" },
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
  return (
    <div className="theme-toolbar">
      <div className="theme-switcher" role="group" aria-label="界面主题">
        <span className="theme-caption">THEME</span>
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
            onClick={() => onSelect(theme.id)}
          >
            <span className="theme-swatch" aria-hidden="true" />
            <span>{theme.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

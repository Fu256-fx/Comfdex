import React, { useEffect, useState } from "react";
import type { AppConfig } from "../types";
import {
  DEFAULT_NATURAL_COLOR_SETTINGS,
  normalizeNaturalColorSettings,
} from "../core/natural-color";
import type { NaturalColorSettings } from "../core/natural-color";
import { Field } from "./fields";

export function NaturalColorPreferences({
  config,
  busy,
  save,
}: {
  config: AppConfig;
  busy: boolean;
  save: (change: Partial<AppConfig>) => Promise<void>;
}) {
  const saved = normalizeNaturalColorSettings(config.naturalColorSettings);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState(saved);
  useEffect(
    () => setDraft(normalizeNaturalColorSettings(config.naturalColorSettings)),
    [savedKey],
  );
  const dirty = JSON.stringify(draft) !== savedKey;
  const percent = (
    key: "colorStrength" | "toneStrength" | "atmosphere",
    label: string,
  ) => (
    <Field label={label}>
      <div className="settings-color-range">
        <input
          aria-label={label}
          type="range"
          min="0"
          max="100"
          step="1"
          value={draft[key]}
          disabled={busy}
          onChange={(event) =>
            setDraft((previous) => ({
              ...previous,
              [key]: Number(event.target.value),
            }))
          }
        />
        <output>{draft[key]}%</output>
      </div>
    </Field>
  );
  return (
    <section
      className="settings-preference-card settings-natural-color"
      aria-label="自然校色偏好"
    >
      <div className="settings-card-heading">
        <h3>自然校色</h3>
        <span className="settings-color-author">作者：吻君</span>
      </div>
      <label className="checkbox-row">
        <input
          type="checkbox"
          aria-label="启用自然校色"
          checked={config.naturalColor !== false}
          disabled={busy}
          onChange={(event) =>
            void save({ naturalColor: event.target.checked })
          }
        />
        启用自然校色
      </label>
      <p className="settings-caption">
        与编辑页开关同步。成功时会在返回图层上方创建剪贴调整层，不弹出曲线对话框。
      </p>
      <Field label="校色方式">
        <select
          aria-label="校色方式"
          value={draft.mode}
          disabled={busy}
          onChange={(event) =>
            setDraft((previous) => ({
              ...previous,
              mode: event.target.value as NaturalColorSettings["mode"],
            }))
          }
        >
          <option value="precisionCurves">精细曲线</option>
          <option value="actionLayers">亮度对比度与色彩平衡</option>
        </select>
      </Field>
      {percent("colorStrength", "色彩强度")}
      {percent("toneStrength", "明暗强度")}
      <p className="settings-caption">
        0% 不创建对应调整层，100% 使用完整匹配强度。
      </p>
      {percent("atmosphere", "保留生成氛围")}
      <p className="settings-caption">
        越高越保留生成图色调，接缝仍优先保证衔接。
      </p>
      <label className="checkbox-row">
        <input
          type="checkbox"
          aria-label="完成后选中校色层"
          checked={draft.selectAdjustment}
          disabled={busy}
          onChange={(event) =>
            setDraft((previous) => ({
              ...previous,
              selectAdjustment: event.target.checked,
            }))
          }
        />
        完成后选中校色层
      </label>
      <p className="settings-caption">
        便于在 Photoshop 属性面板继续调整。参数保存后用于下一次回传。
      </p>
      <div className="settings-color-actions">
        <button
          className="text-button"
          disabled={busy}
          onClick={() => {
            setDraft({ ...DEFAULT_NATURAL_COLOR_SETTINGS });
            void save({
              naturalColorSettings: { ...DEFAULT_NATURAL_COLOR_SETTINGS },
            });
          }}
        >
          恢复校色默认值
        </button>
        <button
          className="secondary-button"
          disabled={busy || !dirty}
          onClick={() =>
            void save({
              naturalColorSettings: normalizeNaturalColorSettings(draft),
            })
          }
        >
          保存校色设置
        </button>
      </div>
    </section>
  );
}

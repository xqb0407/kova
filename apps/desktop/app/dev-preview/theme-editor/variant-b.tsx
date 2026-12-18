"use client";

/**
 * 变体 B：全屏画布 + 浮动控制卡。
 * 先看效果，再调参数；控件是覆盖层，随时可以收起。
 */
import { useState } from "react";
import { Check, Clipboard, Eye, EyeOff, Moon, RotateCcw, Sun } from "lucide-react";
import { AmbientControls } from "./ambient-controls";
import { Segmented, ThemeControls } from "./prototype-controls";
import { ThemePreview } from "./theme-preview";
import {
  THEME_PRESETS,
  type ColorMode,
  type PrototypeAmbient,
  type PrototypeEnv,
  type PrototypeTheme,
  type SceneResolution,
} from "./prototype-data";

export function VariantB({
  theme,
  ambient,
  env,
  resolution,
  onThemeChange,
  onAmbientChange,
  onEnvChange,
  onReset,
}: {
  theme: PrototypeTheme;
  ambient: PrototypeAmbient;
  env: PrototypeEnv;
  resolution: SceneResolution;
  onThemeChange: (theme: PrototypeTheme) => void;
  onAmbientChange: (ambient: PrototypeAmbient) => void;
  onEnvChange: (patch: Partial<PrototypeEnv>) => void;
  onReset: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const patchTheme = (patch: Partial<PrototypeTheme>) =>
    onThemeChange({ ...theme, ...patch });
  const patchAmbient = (patch: Partial<PrototypeAmbient>) =>
    onAmbientChange({ ...ambient, ...patch });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify({ theme, ambient, env }, null, 2),
      );
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="pv-variant pv-variant-b">
      <div className="pv-b-canvas">
        <ThemePreview
          theme={theme}
          ambient={ambient}
          env={env}
          resolution={resolution}
          className="pv-b-preview"
        />
      </div>

      <div className="pv-b-top">
        <div className="pv-b-title">
          <span className="pv-variant-kicker">Variant B · Canvas First</span>
          <strong>先看，再调</strong>
        </div>
        <div className="pv-b-actions pv-controls">
          <Segmented<ColorMode>
            value={theme.mode}
            options={[
              { value: "light", label: "浅色" },
              { value: "dark", label: "深色" },
            ]}
            onChange={(mode) =>
              patchTheme({ mode, ...THEME_PRESETS[theme.preset][mode] })
            }
          />
          <button type="button" className="pv-icon-btn" title="重置" onClick={onReset}>
            <RotateCcw className="size-3.5" />
          </button>
          <button type="button" className="pv-icon-btn" title="复制配置" onClick={() => void copy()}>
            {copied ? <Check className="size-3.5" /> : <Clipboard className="size-3.5" />}
          </button>
          <button
            type="button"
            className="pv-icon-btn"
            title={open ? "收起控件" : "显示控件"}
            aria-label={open ? "收起控件" : "显示控件"}
            aria-pressed={open}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </div>
      </div>

      {open ? (
        <>
          <aside className="pv-b-card pv-b-theme pv-controls">
            <div className="pv-b-card-head">
              <span>
                <Sun className="size-3.5 pv-sun" />
                <Moon className="size-3.5 pv-moon" />
                主题
              </span>
              <button type="button" className="pv-text-btn" onClick={() => setOpen(false)}>
                <EyeOff className="size-3" />
                收起
              </button>
            </div>
            <div className="pv-b-card-body">
              <ThemeControls theme={theme} onChange={patchTheme} groups={["base", "type"]} />
            </div>
          </aside>

          <aside className="pv-b-card pv-b-ambient pv-controls">
            <div className="pv-b-card-head">
              <span>装饰</span>
              <button type="button" className="pv-text-btn" onClick={() => setOpen(false)}>
                <EyeOff className="size-3" />
                收起
              </button>
            </div>
            <div className="pv-b-card-body">
              <AmbientControls
                ambient={ambient}
                onChange={patchAmbient}
                env={env}
                onEnvChange={onEnvChange}
                compact
              />
            </div>
          </aside>
        </>
      ) : null}
    </div>
  );
}

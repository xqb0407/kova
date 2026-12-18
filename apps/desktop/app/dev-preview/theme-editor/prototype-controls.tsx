"use client";

import type { ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  PRESET_ORDER,
  THEME_PRESETS,
  type ColorMode,
  type Density,
  type FontChoice,
  type FontSize,
  type PrototypeTheme,
  type ThemePresetId,
} from "./prototype-data";

export function Section({
  title,
  hint,
  children,
  className,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("pv-section", className)}>
      <div className="pv-section-head">
        <h3>{title}</h3>
        {hint && <span>{hint}</span>}
      </div>
      <div className="pv-section-body">{children}</div>
    </section>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div className={cn("pv-segmented", className)} role="group">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          className={cn("pv-segment", value === option.value && "pv-segment-active")}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SwitchRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className={cn("pv-ctl-row", disabled && "pv-ctl-disabled")}>
      <div className="pv-ctl-text">
        <span className="pv-ctl-label">{label}</span>
        {hint && <span className="pv-ctl-hint">{hint}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={cn("pv-switch", checked && "pv-switch-on")}
        onClick={() => onChange(!checked)}
      >
        <span className="pv-switch-thumb" />
      </button>
    </div>
  );
}

export function SliderRow({
  label,
  value,
  min,
  max,
  step = 1,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  format?: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="pv-slider-row">
      <div className="pv-ctl-row pv-ctl-row-tight">
        <span className="pv-ctl-label">{label}</span>
        <span className="pv-slider-value">{format ? format(value) : value}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

export function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (hex: string) => void;
}) {
  return (
    <div className="pv-ctl-row">
      <span className="pv-ctl-label">{label}</span>
      <span className="pv-color-wrap">
        <span className="pv-color-swatch" style={{ background: value }} />
        <input
          type="color"
          value={value}
          aria-label={`${label}颜色`}
          onChange={(event) => onChange(event.target.value)}
        />
        <code>{value.toUpperCase()}</code>
      </span>
    </div>
  );
}

export function SelectRow<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="pv-ctl-row">
      <span className="pv-ctl-label">{label}</span>
      <select
        className="pv-select"
        value={String(value)}
        aria-label={label}
        onChange={(event) => {
          const raw = event.target.value;
          const match = options.find((option) => String(option.value) === raw);
          if (match) onChange(match.value);
        }}
      >
        {options.map((option) => (
          <option key={String(option.value)} value={String(option.value)}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function PresetRow({
  value,
  mode,
  onChange,
}: {
  value: ThemePresetId;
  mode: ColorMode;
  onChange: (preset: ThemePresetId) => void;
}) {
  return (
    <div className="pv-preset-row">
      {PRESET_ORDER.map((preset) => {
        const palette = THEME_PRESETS[preset][mode];
        return (
          <button
            key={preset}
            type="button"
            className={cn("pv-preset", value === preset && "pv-preset-active")}
            onClick={() => onChange(preset)}
            title={THEME_PRESETS[preset].label}
          >
            <span
              className="pv-preset-swatch"
              style={{
                background: `linear-gradient(135deg, ${palette.surface}, ${palette.accent} 62%, ${palette.foreground})`,
              }}
            />
            <span className="pv-preset-label">{THEME_PRESETS[preset].label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function ThemeControls({
  theme,
  onChange,
  groups = ["base", "colors", "type"],
}: {
  theme: PrototypeTheme;
  onChange: (patch: Partial<PrototypeTheme>) => void;
  groups?: ("base" | "colors" | "type")[];
}) {
  const setPreset = (preset: ThemePresetId) => {
    onChange({ preset, ...THEME_PRESETS[preset][theme.mode] });
  };
  const setMode = (mode: ColorMode) => {
    onChange({ mode, ...THEME_PRESETS[theme.preset][mode] });
  };

  return (
    <div className="pv-theme-controls">
      {groups.includes("base") && (
        <Section title="基础" hint="预设是起点，不是锁">
          <PresetRow value={theme.preset} mode={theme.mode} onChange={setPreset} />
          <div className="pv-ctl-row">
            <span className="pv-ctl-label">明暗</span>
            <Segmented<ColorMode>
              value={theme.mode}
              options={[
                { value: "light", label: "浅色" },
                { value: "dark", label: "深色" },
              ]}
              onChange={setMode}
            />
          </div>
          <SliderRow
            label="圆角"
            value={theme.radius}
            min={0}
            max={24}
            format={(value) => `${value}px`}
            onChange={(radius) => onChange({ radius })}
          />
          <SliderRow
            label="对话宽度"
            value={theme.chatWidth}
            min={40}
            max={100}
            format={(value) => `${value}%`}
            onChange={(chatWidth) => onChange({ chatWidth })}
          />
        </Section>
      )}

      {groups.includes("colors") && (
        <Section
          title="颜色"
          hint="只暴露真正生效的 token"
          className="pv-section-colors"
        >
          <ColorRow
            label="背景"
            value={theme.background}
            onChange={(background) => onChange({ background })}
          />
          <ColorRow
            label="前景"
            value={theme.foreground}
            onChange={(foreground) => onChange({ foreground })}
          />
          <ColorRow
            label="壳层 / 侧栏"
            value={theme.surface}
            onChange={(surface) => onChange({ surface })}
          />
          <ColorRow
            label="强调色"
            value={theme.accent}
            onChange={(accent) => onChange({ accent })}
          />
          <button
            type="button"
            className="pv-reset-inline"
            onClick={() => onChange({ ...THEME_PRESETS[theme.preset][theme.mode] })}
          >
            <RotateCcw className="size-3" />
            恢复预设配色
          </button>
        </Section>
      )}

      {groups.includes("type") && (
        <Section title="排版" hint="字号档位，不是任意 px">
          <div className="pv-ctl-row">
            <span className="pv-ctl-label">字体</span>
            <Segmented<FontChoice>
              value={theme.font}
              options={[
                { value: "sans", label: "无衬线" },
                { value: "serif", label: "衬线" },
                { value: "mono", label: "等宽" },
              ]}
              onChange={(font) => onChange({ font })}
            />
          </div>
          <div className="pv-ctl-row">
            <span className="pv-ctl-label">字号</span>
            <Segmented<FontSize>
              value={theme.fontSize}
              options={[
                { value: "sm", label: "小" },
                { value: "md", label: "标准" },
                { value: "lg", label: "大" },
              ]}
              onChange={(fontSize) => onChange({ fontSize })}
            />
          </div>
          <div className="pv-ctl-row">
            <span className="pv-ctl-label">密度</span>
            <Segmented<Density>
              value={theme.density}
              options={[
                { value: "comfortable", label: "舒适" },
                { value: "compact", label: "紧凑" },
              ]}
              onChange={(density) => onChange({ density })}
            />
          </div>
        </Section>
      )}
    </div>
  );
}

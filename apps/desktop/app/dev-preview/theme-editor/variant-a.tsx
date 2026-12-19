"use client";

/**
 * 变体 A：检查器分栏。
 * 左边调参数，右边永远是一块完整的实时预览；底部保留「未应用 / 取消 / 应用」，
 * 用来判断草稿语义是否值得保留。
 */
import { useState } from "react";
import { Check, RotateCcw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { AmbientControls } from "./ambient-controls";
import { ThemeControls } from "./prototype-controls";
import { ThemePreview } from "./theme-preview";
import {
  resolveScene,
  type PrototypeAmbient,
  type PrototypeEnv,
  type PrototypeTheme,
} from "./prototype-data";

type Tab = "base" | "colors" | "type" | "ambient";

const TABS: { id: Tab; label: string }[] = [
  { id: "base", label: "基础" },
  { id: "colors", label: "颜色" },
  { id: "type", label: "排版" },
  { id: "ambient", label: "装饰" },
];

export function VariantA({
  theme,
  ambient,
  env,
  onThemeChange,
  onAmbientChange,
  onEnvChange,
}: {
  theme: PrototypeTheme;
  ambient: PrototypeAmbient;
  env: PrototypeEnv;
  onThemeChange: (theme: PrototypeTheme) => void;
  onAmbientChange: (ambient: PrototypeAmbient) => void;
  onEnvChange: (patch: Partial<PrototypeEnv>) => void;
}) {
  const [tab, setTab] = useState<Tab>("base");
  const [draft, setDraft] = useState<PrototypeTheme>(theme);
  const [draftAmbient, setDraftAmbient] = useState<PrototypeAmbient>(ambient);
  const [applied, setApplied] = useState(false);

  const dirtyCount = [
    JSON.stringify(draft) !== JSON.stringify(theme),
    JSON.stringify(draftAmbient) !== JSON.stringify(ambient),
  ].filter(Boolean).length;
  const draftResolution = resolveScene(draftAmbient, env);
  const themeGroup: "base" | "colors" | "type" =
    tab === "base" ? "base" : tab === "colors" ? "colors" : "type";

  const patchDraft = (patch: Partial<PrototypeTheme>) => {
    setApplied(false);
    setDraft((prev) => ({ ...prev, ...patch }));
  };
  const patchAmbient = (patch: Partial<PrototypeAmbient>) => {
    setApplied(false);
    setDraftAmbient((prev) => ({ ...prev, ...patch }));
  };
  const reset = () => {
    setDraft(theme);
    setDraftAmbient(ambient);
    setApplied(false);
  };
  const apply = () => {
    onThemeChange(draft);
    onAmbientChange(draftAmbient);
    setApplied(true);
  };

  return (
    <div className="pv-variant pv-variant-a">
      <header className="pv-variant-head">
        <div>
          <p className="pv-variant-kicker">Variant A · Inspector Split</p>
          <h1>左边调，右边看</h1>
          <p className="pv-variant-desc">
            最接近现在的外观页：信息密度高，适合每天都在调的人。底部保留草稿语义。
          </p>
        </div>
        <div className="pv-head-actions">
          <span className={cn("pv-dirty-pill", dirtyCount === 0 && "pv-dirty-clean")}>
            {dirtyCount === 0 ? (applied ? "已应用" : "无改动") : `未应用 ${dirtyCount} 组`}
          </span>
          <button type="button" className="pv-ghost-btn" onClick={reset}>
            <RotateCcw className="size-3.5" />
            重置
          </button>
        </div>
      </header>

      <div className="pv-a-grid">
        <div className="pv-inspector">
          <div className="pv-tabs">
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={cn("pv-tab", tab === item.id && "pv-tab-active")}
                onClick={() => setTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="pv-inspector-body pv-controls">
            {tab === "ambient" ? (
              <AmbientControls
                ambient={draftAmbient}
                onChange={patchAmbient}
                env={env}
                onEnvChange={onEnvChange}
                compact
              />
            ) : (
              <ThemeControls
                theme={draft}
                onChange={patchDraft}
                groups={[themeGroup]}
              />
            )}
          </div>
          <footer className="pv-inspector-foot">
            <button
              type="button"
              className="pv-ghost-btn"
              disabled={dirtyCount === 0}
              onClick={reset}
            >
              <X className="size-3.5" />
              取消
            </button>
            <button
              type="button"
              className="pv-primary-btn"
              disabled={dirtyCount === 0}
              onClick={apply}
            >
              <Check className="size-3.5" />
              应用
            </button>
          </footer>
        </div>

        <div className="pv-a-stage">
          <div className="pv-stage-head">
            <span className="pv-stage-label">实时预览 · 草稿</span>
            <span className="pv-stage-meta">{draftResolution.detail}</span>
          </div>
          <ThemePreview
            theme={draft}
            ambient={draftAmbient}
            env={env}
            resolution={draftResolution}
            className="pv-a-preview"
          />
          <p className="pv-stage-note">
            预览用草稿色，不写全局；应用后才影响外面的页面。
          </p>
        </div>
      </div>
    </div>
  );
}

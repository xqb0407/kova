"use client";

/**
 * /dev-preview/theme-editor —— 一次性原型。
 *
 * 三个变体共用同一份 mock 状态，切换时用 ?variant=A|B|C 记住选择。
 * 不写 localStorage、不调 sidecar、不请求天气。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { VariantA } from "./variant-a";
import { VariantB } from "./variant-b";
import { VariantC } from "./variant-c";
import {
  DEFAULT_AMBIENT,
  DEFAULT_ENV,
  DEFAULT_THEME,
  makeTheme,
  resolveScene,
  type PrototypeAmbient,
  type PrototypeEnv,
  type PrototypeTheme,
} from "./prototype-data";
import "./prototype.css";

type Variant = "A" | "B" | "C";

const VARIANTS: Record<Variant, { name: string; hint: string }> = {
  A: { name: "Inspector Split", hint: "左侧检查器 + 右侧实时预览，底部草稿语义" },
  B: { name: "Canvas First", hint: "全屏预览 + 左下/右下浮动控制卡" },
  C: { name: "Guided Chapters", hint: "章节式编辑，右上角 sticky 小预览" },
};

const ORDER: Variant[] = ["A", "B", "C"];

function freshDefaults() {
  return {
    theme: makeTheme(),
    ambient: { ...DEFAULT_AMBIENT, sources: { ...DEFAULT_AMBIENT.sources } },
    env: { ...DEFAULT_ENV },
  };
}

export default function ThemeEditorPrototypePage() {
  const [theme, setTheme] = useState<PrototypeTheme>(DEFAULT_THEME);
  const [ambient, setAmbient] = useState<PrototypeAmbient>(DEFAULT_AMBIENT);
  const [env, setEnv] = useState<PrototypeEnv>(DEFAULT_ENV);
  const [variant, setVariant] = useState<Variant>("A");

  const resolution = useMemo(() => resolveScene(ambient, env), [ambient, env]);

  useEffect(() => {
    const read = () => {
      const value = new URLSearchParams(window.location.search).get("variant");
      if (value === "A" || value === "B" || value === "C") setVariant(value);
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);

  const changeVariant = useCallback((next: Variant) => {
    setVariant(next);
    const url = new URL(window.location.href);
    url.searchParams.set("variant", next);
    window.history.replaceState(null, "", url);
  }, []);

  const cycle = useCallback(
    (delta: number) => {
      const index = ORDER.indexOf(variant);
      changeVariant(ORDER[(index + delta + ORDER.length) % ORDER.length]);
    },
    [changeVariant, variant],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      event.preventDefault();
      cycle(event.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cycle]);

  const reset = useCallback(() => {
    const next = freshDefaults();
    setTheme(next.theme);
    setAmbient(next.ambient);
    setEnv(next.env);
  }, []);

  const patchEnv = useCallback((patch: Partial<PrototypeEnv>) => {
    setEnv((prev) => ({ ...prev, ...patch }));
  }, []);

  return (
    <div className="pv-root" data-variant={variant}>
      {variant === "A" && (
        <VariantA
          theme={theme}
          ambient={ambient}
          env={env}
          onThemeChange={setTheme}
          onAmbientChange={setAmbient}
          onEnvChange={patchEnv}
        />
      )}
      {variant === "B" && (
        <VariantB
          theme={theme}
          ambient={ambient}
          env={env}
          resolution={resolution}
          onThemeChange={setTheme}
          onAmbientChange={setAmbient}
          onEnvChange={patchEnv}
          onReset={reset}
        />
      )}
      {variant === "C" && (
        <VariantC
          theme={theme}
          ambient={ambient}
          env={env}
          resolution={resolution}
          onThemeChange={setTheme}
          onAmbientChange={setAmbient}
          onEnvChange={patchEnv}
          onReset={reset}
        />
      )}

      <span className="pv-proto-badge">PROTOTYPE · 仅内存 · 不接真实数据</span>

      {process.env.NODE_ENV !== "production" && (
        <nav className="pv-switcher" aria-label="原型变体切换">
          <button
            type="button"
            className="pv-switch-arrow"
            aria-label="上一个变体"
            onClick={() => cycle(-1)}
          >
            <ArrowLeft className="size-4" />
          </button>
          <div className="pv-switcher-label">
            <strong>
              {variant} · {VARIANTS[variant].name}
            </strong>
            <small>{VARIANTS[variant].hint}</small>
          </div>
          <button
            type="button"
            className="pv-switch-arrow"
            aria-label="下一个变体"
            onClick={() => cycle(1)}
          >
            <ArrowRight className="size-4" />
          </button>
        </nav>
      )}
    </div>
  );
}

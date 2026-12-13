"use client";

/**
 * 终端配色偏好（全局一份，localStorage）。
 *
 * 四档：
 * - follow（默认）：背景/前景取应用主题的实际底色（resolveBaseColors），
 *   应用主题预设、自定义背景、系统深浅切换都会带到终端；
 * - light / dark：终端自己的固定亮/暗配色，不跟应用主题；
 * - custom：用户自选背景/前景/光标/选区色，ANSI 黑白色按背景亮度自动校正。
 *
 * 所有存活 xterm 由 lib/shell.ts 订阅本 store 后重刷；xterm 只认 hex，
 * 所以这里统一收口到 hex，并同步 `--terminal-bg` 给 xterm-viewport 的 CSS。
 */
import { useSyncExternalStore } from "react";
import type { ITheme } from "@xterm/xterm";
import { getUiPrefs, isDarkMode, subscribeUiPrefs } from "@/lib/settings/ui-prefs";
import { resolveBaseColors } from "@/lib/theme/palette";
import { hexToRgb, normalizeHex } from "@/lib/theme/color";

export type TerminalThemeMode = "follow" | "light" | "dark" | "custom";

export type TerminalCustomPalette = {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
};

export type TerminalThemePrefs = {
  mode: TerminalThemeMode;
  custom: TerminalCustomPalette;
};

export type TerminalColorField = keyof TerminalCustomPalette;

const STORAGE_KEY = "terminal-theme-v1";

export const DEFAULT_TERMINAL_CUSTOM: TerminalCustomPalette = {
  background: "#18181b",
  foreground: "#e4e4e7",
  cursor: "#e4e4e7",
  selectionBackground: "#3f3f46",
};

export const DEFAULT_TERMINAL_THEME: TerminalThemePrefs = {
  mode: "follow",
  custom: DEFAULT_TERMINAL_CUSTOM,
};

/** 固定亮/暗配色（与旧 SHELL_THEMES 同源） */
const LIGHT_THEME: ITheme = {
  background: "#ffffff",
  foreground: "#18181b",
  cursor: "#18181b",
  cursorAccent: "#ffffff",
  selectionBackground: "#d4d4d8",
  black: "#52525b",
  white: "#3f3f46",
  brightBlack: "#71717a",
  brightWhite: "#3f3f46",
};

const DARK_THEME: ITheme = {
  background: "#18181b",
  foreground: "#e4e4e7",
  cursor: "#e4e4e7",
  cursorAccent: "#18181b",
  selectionBackground: "#3f3f46",
};

let prefs: TerminalThemePrefs = DEFAULT_TERMINAL_THEME;
let hydrated = false;
const listeners = new Set<() => void>();

function sanitizeMode(value: unknown): TerminalThemeMode {
  return value === "light" || value === "dark" || value === "custom"
    ? value
    : "follow";
}

function sanitizeCustom(raw: unknown): TerminalCustomPalette {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_TERMINAL_CUSTOM };
  const source = raw as Record<string, unknown>;
  const next = { ...DEFAULT_TERMINAL_CUSTOM };
  for (const key of Object.keys(DEFAULT_TERMINAL_CUSTOM) as TerminalColorField[]) {
    const value = normalizeHex(typeof source[key] === "string" ? source[key] : "");
    if (value) next[key] = value;
  }
  return next;
}

function load(): void {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<TerminalThemePrefs>;
    prefs = {
      mode: sanitizeMode(parsed.mode),
      custom: sanitizeCustom(parsed.custom),
    };
  } catch {
    // 坏档：回落默认
  }
}

function persist(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // localStorage 不可用：仅本次会话生效
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function ensureHydrated(): void {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  load();
  applyTerminalThemeToRoot();
}

export function getTerminalThemePrefs(): TerminalThemePrefs {
  ensureHydrated();
  return prefs;
}

export function useTerminalThemePrefs(): TerminalThemePrefs {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureHydrated();
      return prefs;
    },
    () => DEFAULT_TERMINAL_THEME,
  );
}

function commit(next: TerminalThemePrefs): void {
  prefs = next;
  persist();
  applyTerminalThemeToRoot();
  emit();
}

export function setTerminalThemeMode(mode: TerminalThemeMode): void {
  ensureHydrated();
  if (prefs.mode === mode) return;
  commit({ ...prefs, mode });
}

export function setTerminalCustomColor(
  key: TerminalColorField,
  value: string | null,
): void {
  ensureHydrated();
  const normalized = value ? normalizeHex(value) : null;
  const next = { ...prefs.custom, [key]: normalized ?? DEFAULT_TERMINAL_CUSTOM[key] };
  commit({ ...prefs, custom: next });
}

export function resetTerminalTheme(): void {
  ensureHydrated();
  commit({ mode: DEFAULT_TERMINAL_THEME.mode, custom: { ...DEFAULT_TERMINAL_CUSTOM } });
}

/** 终端主题变化（含 follow 模式下的应用深浅切换）：lib/shell 订阅后重刷 xterm */
export function subscribeTerminalTheme(listener: () => void): () => void {
  return subscribe(listener);
}

/** 应用主题变化：follow 档需要重新解析背景/前景，其它档不受影响 */
if (typeof window !== "undefined") {
  subscribeUiPrefs(() => {
    if (getTerminalThemePrefs().mode !== "follow") return;
    // 偏好字段没变，但解析出的终端底色变了：换新引用后 emit，
    // useSyncExternalStore 订阅者（工具栏日/月图标）才会重渲染
    prefs = { ...prefs };
    applyTerminalThemeToRoot();
    emit();
  });
}

function luminance(hex: string): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  return (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
}

function ansiOverrides(background: string): Pick<
  ITheme,
  "black" | "white" | "brightBlack" | "brightWhite"
> | null {
  // 亮底沿用旧亮色档的黑白校正，避免 ANSI 黑/白在浅底上隐身
  return luminance(background) > 0.5
    ? {
        black: "#52525b",
        white: "#3f3f46",
        brightBlack: "#71717a",
        brightWhite: "#3f3f46",
      }
    : null;
}

/** 当前生效的 xterm 主题：所有入口统一调这里 */
export function resolveTerminalTheme(): ITheme {
  const current = getTerminalThemePrefs();
  if (current.mode === "light") return LIGHT_THEME;
  if (current.mode === "dark") return DARK_THEME;

  if (current.mode === "custom") {
    const p = current.custom;
    return {
      background: p.background,
      foreground: p.foreground,
      cursor: p.cursor,
      cursorAccent: p.background,
      selectionBackground: p.selectionBackground,
      ...ansiOverrides(p.background),
    };
  }

  const app = getUiPrefs();
  const dark = isDarkMode(app);
  const base = resolveBaseColors(app, dark ? "dark" : "light");
  return {
    background: base.background,
    foreground: base.foreground,
    cursor: base.foreground,
    cursorAccent: base.background,
    selectionBackground: dark ? DARK_THEME.selectionBackground : LIGHT_THEME.selectionBackground,
    ...ansiOverrides(base.background),
  };
}

/** xterm-viewport 的底色跟主题走（CSS 只认变量） */
export function applyTerminalThemeToRoot(): void {
  if (typeof document === "undefined") return;
  document.documentElement.style.setProperty(
    "--terminal-bg",
    resolveTerminalTheme().background ?? "#000000",
  );
}

/** 当前终端底色是否偏暗（工具栏月亮/太阳图标用） */
export function terminalThemeIsDark(): boolean {
  return luminance(resolveTerminalTheme().background ?? "#000000") < 0.5;
}

"use client";

/**
 * 「我的主题」命名主题库：AI 创建 / 外观页应用与删除。
 *
 * 事实源仍在本机 localStorage（键 ui.themes），与 ui.prefs、壁纸图同一客户端
 * 维度——桌面多窗口经 storage 事件同步，远程网页端各有一份。每条主题保存的是
 * 完整的 kova-theme v1 文件（可带壁纸 dataURL），应用时走 apply-theme.ts，
 * 与设置页「导入主题」完全同一条路径。
 *
 * 配额：localStorage 只有几 MB，主题里的壁纸图先由主题桥压到长边 ≤2560 的
 * webp；这里再做一道 2.5MB/主题 + 40 条上限，写入失败（QuotaExceededError）
 * 返回人话错误，不把半截数据留在存储里。
 */
import { useSyncExternalStore } from "react";
import { parseThemeFile, type ThemeFile } from "./serialize";

export const USER_THEMES_KEY = "ui.themes";
export const USER_THEMES_VERSION = 1;
export const MAX_USER_THEMES = 40;
/** 单主题壁纸图 dataURL 上限；schema 允许 8MB，主题库额外收紧。 */
export const MAX_THEME_IMAGE_CHARS = 2_500_000;
export const MAX_THEME_NAME_CHARS = 80;

export type UserTheme = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  file: ThemeFile;
};

type UserThemesStore = {
  version: 1;
  themes: UserTheme[];
};

export type SaveUserThemeResult =
  | { ok: true; theme: UserTheme; replaced: boolean }
  | {
      ok: false;
      code:
        | "bad-name"
        | "bad-file"
        | "schema"
        | "theme-exists"
        | "limit"
        | "image-too-large"
        | "quota"
        | "unavailable";
      error: string;
    };

export type DeleteUserThemeResult =
  | { ok: true; theme: UserTheme }
  | { ok: false; code: "not-found" | "quota" | "unavailable"; error: string };

const EMPTY_THEMES: UserTheme[] = [];
let cache: UserTheme[] | null = null;
let storageBound = false;
let storageListener: ((event: StorageEvent) => void) | null = null;
const listeners = new Set<() => void>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeId(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID === "function") return randomUUID.call(globalThis.crypto);
  return `theme-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 名称是用户可见的：压空白、去首尾、限长；空串由调用方拒绝。 */
export function normalizeThemeName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_THEME_NAME_CHARS);
}

function sameName(a: string, b: string): boolean {
  return a.toLocaleLowerCase() === b.toLocaleLowerCase();
}

function readStore(): UserTheme[] {
  if (typeof window === "undefined" || !window.localStorage) return EMPTY_THEMES;
  try {
    const raw = window.localStorage.getItem(USER_THEMES_KEY);
    if (!raw) return EMPTY_THEMES;
    const parsed = JSON.parse(raw) as unknown;
    const rows =
      isRecord(parsed) && Array.isArray(parsed.themes) ? parsed.themes : [];
    const themes: UserTheme[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      const name = normalizeThemeName(row.name);
      if (!name) continue;
      // 存储可能被手改/旧版本写坏：逐条过 schema，坏数据直接丢弃而不是
      // 让整页在渲染时炸掉。
      if (!isRecord(row.file)) continue;
      const parsedFile = parseThemeFile(JSON.stringify(row.file));
      if (!parsedFile.ok) continue;
      themes.push({
        id:
          typeof row.id === "string" && row.id.trim()
            ? row.id.trim()
            : makeId(),
        name,
        createdAt:
          typeof row.createdAt === "string" && row.createdAt
            ? row.createdAt
            : new Date(0).toISOString(),
        updatedAt:
          typeof row.updatedAt === "string" && row.updatedAt
            ? row.updatedAt
            : new Date(0).toISOString(),
        file: { ...parsedFile.file, name },
      });
      if (themes.length >= MAX_USER_THEMES) break;
    }
    return themes;
  } catch {
    return EMPTY_THEMES;
  }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function bindStorage(): void {
  if (storageBound || typeof window === "undefined") return;
  storageBound = true;
  storageListener = (event) => {
    if (event.key !== USER_THEMES_KEY && event.key !== null) return;
    cache = readStore();
    emit();
  };
  window.addEventListener("storage", storageListener);
}

function ensureLoaded(): UserTheme[] {
  if (typeof window === "undefined") return EMPTY_THEMES;
  if (cache === null) cache = readStore();
  bindStorage();
  return cache;
}

function writeStore(
  themes: UserTheme[],
): { ok: true } | { ok: false; code: "quota" | "unavailable"; error: string } {
  if (typeof window === "undefined" || !window.localStorage) {
    return {
      ok: false,
      code: "unavailable",
      error: "主题库只在桌面/浏览器窗口内可用。",
    };
  }
  const payload: UserThemesStore = { version: USER_THEMES_VERSION, themes };
  try {
    window.localStorage.setItem(USER_THEMES_KEY, JSON.stringify(payload));
    cache = themes;
    emit();
    return { ok: true };
  } catch {
    return {
      ok: false,
      code: "quota",
      error:
        "主题库空间不足：删除旧主题或去掉主题里的壁纸图后重试。" +
        "（localStorage 配额有限，带大图的主题会很快占满。）",
    };
  }
}

export function listUserThemes(): UserTheme[] {
  return ensureLoaded();
}

export function findUserTheme(nameOrId: string): UserTheme | null {
  const needle = nameOrId.trim();
  if (!needle) return null;
  return (
    ensureLoaded().find(
      (theme) => theme.id === needle || sameName(theme.name, needle),
    ) ?? null
  );
}

export function saveUserTheme(input: {
  name: unknown;
  file: unknown;
  overwrite?: boolean;
}): SaveUserThemeResult {
  const name = normalizeThemeName(input.name);
  if (!name) {
    return {
      ok: false,
      code: "bad-name",
      error: `主题名不能为空（1–${MAX_THEME_NAME_CHARS} 个字符）。`,
    };
  }
  if (!isRecord(input.file)) {
    return { ok: false, code: "bad-file", error: "file 必须是 kova-theme 对象。" };
  }

  // 只补缺失的 format/version；显式写错的值交给 schema 拒绝，不静默纠正。
  const candidate: Record<string, unknown> = { ...input.file, name };
  if (candidate.format === undefined) candidate.format = "kova-theme";
  if (candidate.version === undefined) candidate.version = 1;
  const parsed = parseThemeFile(JSON.stringify(candidate));
  if (!parsed.ok) {
    return { ok: false, code: "schema", error: parsed.error };
  }
  const file: ThemeFile = { ...parsed.file, name };

  const image = file.wallpaper?.image;
  if (typeof image === "string" && image.length > MAX_THEME_IMAGE_CHARS) {
    return {
      ok: false,
      code: "image-too-large",
      error:
        "主题壁纸图过大（超过 2.5MB dataURL）。去掉壁纸图，或先用更小/更压缩的图片。",
    };
  }

  const themes = [...ensureLoaded()];
  const existingIndex = themes.findIndex((theme) => sameName(theme.name, name));
  if (existingIndex >= 0 && input.overwrite !== true) {
    return {
      ok: false,
      code: "theme-exists",
      error: `已存在同名主题「${themes[existingIndex]!.name}」。征得用户同意后带 overwrite: true 再试。`,
    };
  }
  if (existingIndex < 0 && themes.length >= MAX_USER_THEMES) {
    return {
      ok: false,
      code: "limit",
      error: `最多保存 ${MAX_USER_THEMES} 个主题；先删除不用的主题再试。`,
    };
  }

  const now = new Date().toISOString();
  const theme: UserTheme =
    existingIndex >= 0
      ? {
          ...themes[existingIndex]!,
          name,
          file,
          updatedAt: now,
        }
      : {
          id: makeId(),
          name,
          createdAt: now,
          updatedAt: now,
          file,
        };
  if (existingIndex >= 0) themes[existingIndex] = theme;
  else themes.push(theme);

  const written = writeStore(themes);
  if (!written.ok) return written;
  return { ok: true, theme, replaced: existingIndex >= 0 };
}

export function deleteUserTheme(nameOrId: string): DeleteUserThemeResult {
  const needle = nameOrId.trim();
  if (!needle) {
    return { ok: false, code: "not-found", error: "缺少主题名。" };
  }
  const themes = [...ensureLoaded()];
  const index = themes.findIndex(
    (theme) => theme.id === needle || sameName(theme.name, needle),
  );
  if (index < 0) {
    return {
      ok: false,
      code: "not-found",
      error: `没有名为「${needle}」的主题。先用 theme_get 看已保存主题。`,
    };
  }
  const [removed] = themes.splice(index, 1);
  const written = writeStore(themes);
  if (!written.ok) return written;
  return { ok: true, theme: removed! };
}

function subscribe(listener: () => void): () => void {
  ensureLoaded();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUserThemes(): UserTheme[] {
  return useSyncExternalStore(subscribe, listUserThemes, () => EMPTY_THEMES);
}

/** 测试钩子：清缓存/订阅/存储键。 */
export function resetUserThemesForTest(): void {
  cache = null;
  listeners.clear();
  if (typeof window !== "undefined" && storageListener) {
    window.removeEventListener("storage", storageListener);
  }
  storageListener = null;
  storageBound = false;
  try {
    window.localStorage.removeItem(USER_THEMES_KEY);
  } catch {
    // 无 window / 存储不可用时没有可清的
  }
}

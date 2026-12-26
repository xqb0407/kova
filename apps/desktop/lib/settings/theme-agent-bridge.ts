"use client";

/**
 * 渲染层主题桥：主进程 theme-agent-request → 这里执行 → theme_agent_result。
 *
 * 只有桌面 Electron 壳有 window.kovaHost；远程网页/开发预览直接 no-op。桥本身
 * 不保存任何状态：当前外观仍由 ui-prefs 持有，命名主题由 user-themes 持有，
 * 壁纸图仍走 wallpaper.ts 的 localStorage 链路。
 *
 * 所有入参都当不可信数据处理：file 走 serialize.ts 的 zod 白名单，
 * 名称/重复/配额/图片大小在 user-themes 与这里再校验一遍。
 */
import { invoke } from "@/desktop-bridge/core";
import { listen } from "@/desktop-bridge/event";
import { isDesktop } from "@/lib/desktop-env";
import { t } from "@/lib/i18n";
import {
  getUiPrefs,
  patchUiPrefs,
  flushUiPrefs,
  type ThemeMode,
} from "@/lib/settings/ui-prefs";
import {
  ACCENT_PRESETS,
  THEME_PRESET_LIST,
} from "@/lib/theme/presets";
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS } from "@/lib/theme/fonts";
import {
  THEME_SCHEMA_URL,
  parseThemeFile,
  type ThemeFile,
} from "@/lib/theme/serialize";
import { applyThemeFileToPrefs } from "@/lib/theme/apply-theme";
import {
  summarizeThemeFile,
  themeFileHardErrors,
  themeFileWarnings,
} from "@/lib/theme/theme-summary";
import {
  deleteUserTheme,
  findUserTheme,
  listUserThemes,
  normalizeThemeName,
  saveUserTheme,
} from "@/lib/theme/user-themes";
import { WALLPAPER_TARGETS, DECORATION_SCENES } from "@/lib/theme/types";
import {
  bitmapToDataUrl,
  dataUrlToBitmap,
  getWallpaperImage,
} from "@/lib/theme/wallpaper";

type ThemeAgentRequest = {
  requestId?: unknown;
  action?: unknown;
  payload?: unknown;
};

class ThemeBridgeError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultWallpaper(): Record<string, unknown> {
  return {
    enabled: true,
    opacity: 100,
    blur: 0,
    dim: 20,
    mode: "both",
    targets: [...WALLPAPER_TARGETS],
  };
}

/** 把壁纸图统一压到长边 ≤2560 的 webp，避免主题库被大图占满。 */
async function normalizeWallpaperImage(dataUrl: string): Promise<string> {
  const bitmap = await dataUrlToBitmap(dataUrl);
  try {
    return bitmapToDataUrl(bitmap, null, 2560);
  } finally {
    bitmap.close?.();
  }
}

function currentAppearance() {
  const prefs = getUiPrefs();
  return {
    mode: prefs.theme,
    preset: prefs.themePreset,
    overrides: prefs.themeOverrides,
    accent: prefs.accent,
    accentCustom: prefs.accentCustom,
    contrast: prefs.contrast,
    radius: prefs.radius,
    uiFont: prefs.fontFamily,
    uiFontSize: prefs.fontSize,
    codeFont: prefs.codeFontFamily,
    codeFontSize: prefs.codeFontSize,
    chatWidth: prefs.chatWidth,
    codeThemeLight: prefs.codeThemeLight,
    codeThemeDark: prefs.codeThemeDark,
    wallpaper: {
      config: prefs.wallpaper,
      hasImage: Boolean(getWallpaperImage()),
    },
    decorations: prefs.decorations,
  };
}

function themeCatalog() {
  return {
    presets: THEME_PRESET_LIST.map((preset) => ({
      id: preset.id,
      label: t(preset.labelKey),
      description: t(preset.descKey),
      accent: preset.accent,
      radius: preset.radius,
      fonts: preset.fonts ?? null,
      // 完整预设色板：AI 选底子时应该看到真实颜色，而不是只看到名字猜。
      colors: {
        light: {
          background: preset.light.background,
          foreground: preset.light.foreground,
          surface: preset.light.surface ?? null,
          accent: preset.light.accent ?? preset.accent ?? null,
        },
        dark: {
          background: preset.dark.background,
          foreground: preset.dark.foreground,
          surface: preset.dark.surface ?? null,
          accent: preset.dark.accent ?? preset.accent ?? null,
        },
      },
    })),
    accents: ACCENT_PRESETS.map((accent) => ({
      id: accent.value,
      label: t(accent.labelKey),
      color: accent.color,
    })),
    uiFonts: UI_FONT_OPTIONS.map((font) => ({
      id: font.value,
      label: font.label,
    })),
    codeFonts: CODE_FONT_OPTIONS.map((font) => ({
      id: font.value,
      label: font.label,
    })),
    uiFontSizes: ["sm", "md", "lg"],
    codeThemes: ["default", "vscode", "idea"],
    wallpaperTargets: [...WALLPAPER_TARGETS],
    decorationScenes: [...DECORATION_SCENES],
    decorationMotions: ["off", "subtle", "full"],
    limits: {
      contrast: [0, 100],
      radius: [0, 24],
      chatWidth: [40, 100],
      codeFontSize: [11, 24],
    },
    schemaUrl: THEME_SCHEMA_URL,
  };
}

function savedThemes() {
  return listUserThemes().map((theme) => ({
    id: theme.id,
    name: theme.name,
    updatedAt: theme.updatedAt,
    summary: summarizeThemeFile(theme.file),
  }));
}

function getSnapshot() {
  return {
    current: currentAppearance(),
    catalog: themeCatalog(),
    savedThemes: savedThemes(),
    note:
      "This is the desktop window's appearance. The remote web client has its own localStorage.",
  };
}

async function createTheme(payload: Record<string, unknown>) {
  const name = normalizeThemeName(payload.name);
  if (!name) throw new ThemeBridgeError("theme_create: name is required.", "bad-name");
  // 模型有时把 kova-theme 对象序列化成 JSON 字符串传进来（工具参数是
  // unknown，schema 不拦这个形状）。这里接受对象或 JSON 字符串，避免
  // 一次可用的主题因为引号/转义被反复拒绝。Markdown 代码围栏也一并剥掉。
  let rawFile: unknown = payload.file;
  if (typeof rawFile === "string") {
    const text = rawFile
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    try {
      let parsed = JSON.parse(text) as unknown;
      if (typeof parsed === "string") parsed = JSON.parse(parsed) as unknown;
      rawFile = parsed;
    } catch (err) {
      throw new ThemeBridgeError(
        `theme_create: file JSON string is invalid (${err instanceof Error ? err.message : String(err)}).`,
        "bad-file",
      );
    }
  }
  if (!isRecord(rawFile)) {
    throw new ThemeBridgeError(
      "theme_create: file must be a kova-theme object or its JSON string.",
      "bad-file",
    );
  }
  const file: Record<string, unknown> = { ...rawFile };

  if (payload.wallpaperImagePath && payload.useCurrentWallpaper === true) {
    throw new ThemeBridgeError(
      "theme_create: wallpaperImagePath and useCurrentWallpaper cannot be used together.",
      "wallpaper",
    );
  }
  if (payload.useCurrentWallpaper === true) {
    const currentImage = getWallpaperImage();
    if (!currentImage) {
      throw new ThemeBridgeError(
        "theme_create: there is no current wallpaper to copy. Ask the user to add one first, or pass wallpaperImagePath.",
        "no-wallpaper",
      );
    }
    const wallpaper = isRecord(file.wallpaper)
      ? { ...file.wallpaper }
      : defaultWallpaper();
    file.wallpaper = { ...wallpaper, image: currentImage };
  }

  // 覆盖同名主题且这次没有提到 wallpaper：沿用旧主题的壁纸图。编辑一套
  // 圣诞主题时只改配色，不应该顺手把它带的壁纸丢掉；要删壁纸请显式
  // wallpaper: null。
  if (
    payload.overwrite === true &&
    file.wallpaper === undefined &&
    !payload.wallpaperImagePath
  ) {
    const existing = findUserTheme(name);
    if (existing?.file.wallpaper !== undefined) {
      file.wallpaper = existing.file.wallpaper;
    }
  }

  // wallpaperImagePath 已由主进程读成 dataURL 注入 file.wallpaper.image；
  // 这里统一压缩成 webp（长边 ≤2560），再交给 schema 校验。
  if (isRecord(file.wallpaper) && typeof file.wallpaper.image === "string") {
    try {
      file.wallpaper = {
        ...file.wallpaper,
        image: await normalizeWallpaperImage(file.wallpaper.image),
      };
    } catch (err) {
      throw new ThemeBridgeError(
        `theme_create: wallpaper image could not be processed (${
          err instanceof Error ? err.message : String(err)
        }). Use a png/jpeg/webp image, or omit the wallpaper.`,
        "wallpaper",
      );
    }
  }

  // 先按 schema 校验，再落库；saveUserTheme 内部还会再校验一次（防止
  // 直接调用方绕过这里），两道都通过才写 localStorage。
  const candidate: Record<string, unknown> = { ...file, name };
  if (candidate.format === undefined) candidate.format = "kova-theme";
  if (candidate.version === undefined) candidate.version = 1;
  const parsed = parseThemeFile(JSON.stringify(candidate));
  if (!parsed.ok) {
    throw new ThemeBridgeError(`theme_create schema error: ${parsed.error}`, "schema");
  }
  // 正文可读性是硬门槛：低对比主题在壁纸/深色下会直接“字体看不见”，
  // 不允许 AI 通过 create 把这种主题落库；apply 已存旧主题仍会给出 warnings。
  const hardErrors = themeFileHardErrors(parsed.file);
  if (hardErrors.length > 0) {
    throw new ThemeBridgeError(
      `theme_create readability check failed:\n${hardErrors.join("\n")}`,
      "contrast",
    );
  }
  const saved = saveUserTheme({
    name,
    file: parsed.file,
    overwrite: payload.overwrite === true,
  });
  if (!saved.ok) throw new ThemeBridgeError(saved.error, saved.code);
  return {
    saved: {
      id: saved.theme.id,
      name: saved.theme.name,
      replaced: saved.replaced,
    },
    summary: summarizeThemeFile(saved.theme.file),
    warnings: themeFileWarnings(saved.theme.file),
  };
}

/** overrides 按模式/键合并：null 清掉该键回退预设，undefined 保留现值 */
function mergeOverrideModes(
  base: unknown,
  incoming: unknown,
): Record<string, Record<string, string | undefined>> {
  const out: Record<string, Record<string, string | undefined>> = {
    light: { ...((isRecord(base) ? base.light : undefined) as Record<string, string | undefined> | undefined) },
    dark: { ...((isRecord(base) ? base.dark : undefined) as Record<string, string | undefined> | undefined) },
  };
  for (const mode of ["light", "dark"] as const) {
    const inc = incoming ? (incoming as Record<string, unknown>)[mode] : undefined;
    if (!isRecord(inc)) continue;
    for (const [key, value] of Object.entries(inc)) {
      if (value === null) delete out[mode]![key];
      else out[mode]![key] = value as string | undefined;
    }
  }
  return out;
}

/**
 * theme_update：增量修改已保存主题。
 * - file 缺省 = 只改壁纸/点缀；提供了就按节合并（theme.overrides 按模式/键，
 *   null 清键；wallpaper/decorations omit=保留、null=移除、对象=覆盖）。
 * - 合并结果重新过 schema + 硬校验，任何一步失败都不落库。
 */
async function updateTheme(payload: Record<string, unknown>) {
  const name = normalizeThemeName(payload.name);
  if (!name) throw new ThemeBridgeError("theme_update: name is required.", "bad-name");
  const existing = findUserTheme(name);
  if (!existing) {
    const names = listUserThemes()
      .map((candidate) => candidate.name)
      .join("、");
    throw new ThemeBridgeError(
      `没有名为「${name}」的主题。已保存：${names || "（暂无）"}。先用 theme_get 看已保存主题。`,
      "not-found",
    );
  }

  // 入参 file：对象或 JSON 字符串（主进程已归一，但直接调用方可能传字符串）
  let incoming: Record<string, unknown> | null = null;
  if (payload.file !== undefined) {
    let rawFile: unknown = payload.file;
    if (typeof rawFile === "string") {
      const text = rawFile
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "");
      try {
        let parsedFile = JSON.parse(text) as unknown;
        if (typeof parsedFile === "string") parsedFile = JSON.parse(parsedFile) as unknown;
        rawFile = parsedFile;
      } catch (err) {
        throw new ThemeBridgeError(
          `theme_update: file JSON string is invalid (${err instanceof Error ? err.message : String(err)}).`,
          "bad-file",
        );
      }
    }
    if (!isRecord(rawFile)) {
      throw new ThemeBridgeError(
        "theme_update: file must be a partial kova-theme object or its JSON string.",
        "bad-file",
      );
    }
    incoming = rawFile;
  }

  const base = existing.file as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...base, format: "kova-theme", version: 1 };

  if (incoming) {
    // theme 节：非 overrides 键浅合并；overrides 按模式/键合并
    if (isRecord(incoming.theme)) {
      const baseTheme = isRecord(base.theme) ? base.theme : {};
      const { overrides: incOverrides, ...restTheme } = incoming.theme;
      const nextTheme: Record<string, unknown> = { ...baseTheme, ...restTheme };
      if (incOverrides !== undefined) {
        nextTheme.overrides =
          incOverrides === null
            ? { light: {}, dark: {} }
            : mergeOverrideModes(baseTheme.overrides, incOverrides);
      }
      merged.theme = nextTheme;
    }
    // typography / layout / code：按节浅合并，null 移除该节
    for (const section of ["typography", "layout", "code"] as const) {
      const incSection = incoming[section];
      if (incSection === null) delete merged[section];
      else if (isRecord(incSection)) {
        merged[section] = {
          ...(isRecord(base[section]) ? base[section] : {}),
          ...incSection,
        };
      }
    }
    // wallpaper / decorations：omit=保留（走 base），null=移除，对象=覆盖
    if (incoming.wallpaper !== undefined) merged.wallpaper = incoming.wallpaper;
    if (incoming.decorations !== undefined) merged.decorations = incoming.decorations;
  }

  // 壁纸来源互斥：显式 wallpaper:null（移除）与换图参数同时给出时语义冲突，
  // 直接拒绝而不是让后写的一方悄悄覆盖另一方。
  const wallpaperImageSource =
    (typeof payload.wallpaperImageDataUrl === "string" && !!payload.wallpaperImageDataUrl) ||
    payload.useCurrentWallpaper === true;
  if (wallpaperImageSource && incoming?.wallpaper === null) {
    throw new ThemeBridgeError(
      "theme_update: pass either wallpaper: null (remove) or a new wallpaper image, not both.",
      "wallpaper",
    );
  }
  if (payload.useCurrentWallpaper === true && payload.wallpaperImageDataUrl) {
    throw new ThemeBridgeError(
      "theme_update: wallpaperImagePath and useCurrentWallpaper cannot be used together.",
      "wallpaper",
    );
  }

  // 壁纸图：路径图（主进程已读成 dataURL）> 当前壁纸 > 保留 base
  if (typeof payload.wallpaperImageDataUrl === "string" && payload.wallpaperImageDataUrl) {
    merged.wallpaper = {
      ...(isRecord(merged.wallpaper) ? merged.wallpaper : {}),
      enabled: isRecord(merged.wallpaper) ? merged.wallpaper.enabled !== false : true,
      opacity: isRecord(merged.wallpaper) && typeof merged.wallpaper.opacity === "number" ? merged.wallpaper.opacity : 100,
      blur: isRecord(merged.wallpaper) && typeof merged.wallpaper.blur === "number" ? merged.wallpaper.blur : 0,
      dim: isRecord(merged.wallpaper) && typeof merged.wallpaper.dim === "number" ? merged.wallpaper.dim : 20,
      mode: isRecord(merged.wallpaper) && typeof merged.wallpaper.mode === "string" ? merged.wallpaper.mode : "both",
      targets: isRecord(merged.wallpaper) && Array.isArray(merged.wallpaper.targets) && merged.wallpaper.targets.length > 0 ? merged.wallpaper.targets : ["chat", "sidebar", "pages"],
      image: payload.wallpaperImageDataUrl,
    };
  } else if (payload.useCurrentWallpaper === true) {
    const currentImage = getWallpaperImage();
    if (!currentImage) {
      throw new ThemeBridgeError(
        "theme_update: there is no current wallpaper to copy.",
        "no-wallpaper",
      );
    }
    merged.wallpaper = {
      ...(isRecord(merged.wallpaper) ? merged.wallpaper : {}),
      image: currentImage,
    };
  }

  // 壁纸图统一压成 webp（长边 ≤2560），再交给 schema 校验
  if (isRecord(merged.wallpaper) && typeof merged.wallpaper.image === "string") {
    try {
      merged.wallpaper = {
        ...merged.wallpaper,
        image: await normalizeWallpaperImage(merged.wallpaper.image),
      };
    } catch (err) {
      throw new ThemeBridgeError(
        `theme_update: wallpaper image could not be processed (${
          err instanceof Error ? err.message : String(err)
        }).`,
        "wallpaper",
      );
    }
  }

  const candidate: Record<string, unknown> = { ...merged, name: existing.name };
  if (candidate.format === undefined) candidate.format = "kova-theme";
  if (candidate.version === undefined) candidate.version = 1;
  const parsed = parseThemeFile(JSON.stringify(candidate));
  if (!parsed.ok) {
    throw new ThemeBridgeError(`theme_update schema error: ${parsed.error}`, "schema");
  }
  const hardErrors = themeFileHardErrors(parsed.file);
  if (hardErrors.length > 0) {
    throw new ThemeBridgeError(
      `theme_update readability check failed:\n${hardErrors.join("\n")}`,
      "contrast",
    );
  }
  const saved = saveUserTheme({ name: existing.name, file: parsed.file, overwrite: true });
  if (!saved.ok) throw new ThemeBridgeError(saved.error, saved.code);
  return {
    updated: saved.theme.name,
    summary: summarizeThemeFile(saved.theme.file),
    warnings: themeFileWarnings(saved.theme.file),
  };
}

function applyTheme(payload: Record<string, unknown>) {
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!name) throw new ThemeBridgeError("theme_apply: name is required.", "bad-name");
  const rawMode = typeof payload.mode === "string" ? payload.mode.trim() : "";
  const mode: ThemeMode | "" =
    rawMode === "system" || rawMode === "light" || rawMode === "dark"
      ? rawMode
      : "";
  if (rawMode && !mode) {
    throw new ThemeBridgeError(
      `theme_apply: invalid mode "${rawMode}" (expected system, light or dark).`,
      "bad-mode",
    );
  }
  const theme = findUserTheme(name);
  if (!theme) {
    const names = listUserThemes()
      .map((candidate) => candidate.name)
      .join("、");
    throw new ThemeBridgeError(
      `没有名为「${name}」的主题。已保存：${names || "（暂无）"}。先用 theme_get 看已保存主题。`,
      "not-found",
    );
  }
  const result = applyThemeFileToPrefs(theme.file);
  if (!result.ok) throw new ThemeBridgeError(result.error, result.code);
  if (mode) {
    patchUiPrefs({ theme: mode });
    flushUiPrefs();
  }
  return {
    applied: theme.name,
    current: currentAppearance(),
    summary: summarizeThemeFile(theme.file),
    wallpaper: result.wallpaper,
    warnings: result.warnings,
  };
}

function removeTheme(payload: Record<string, unknown>) {
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!name) throw new ThemeBridgeError("theme_delete: name is required.", "bad-name");
  const result = deleteUserTheme(name);
  if (!result.ok) throw new ThemeBridgeError(result.error, result.code);
  return {
    deleted: result.theme.name,
    savedThemes: savedThemes(),
  };
}

async function dispatch(action: unknown, payload: unknown): Promise<unknown> {
  const body = isRecord(payload) ? payload : {};
  switch (action) {
    case "get":
      return getSnapshot();
    case "create":
      return createTheme(body);
    case "update":
      return updateTheme(body);
    case "apply":
      return applyTheme(body);
    case "delete":
      return removeTheme(body);
    default:
      throw new ThemeBridgeError(`unknown theme action: ${String(action)}`, "bad-action");
  }
}

async function handleRequest(request: ThemeAgentRequest): Promise<void> {
  const requestId =
    typeof request.requestId === "string" ? request.requestId : "";
  if (!requestId) return;
  try {
    const data = await dispatch(request.action, request.payload);
    await invoke("theme_agent_result", { requestId, ok: true, data });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof ThemeBridgeError ? err.code : undefined;
    try {
      await invoke("theme_agent_result", {
        requestId,
        ok: false,
        error: message,
        ...(code ? { code } : {}),
      });
    } catch {
      // 主进程已超时/窗口关闭时回执失败是预期内的，不再抛。
    }
  }
}

let installed = false;

/**
 * 安装一次事件监听；返回卸载函数。非桌面壳/没有 kovaHost 时返回 no-op。
 * 由 ThemeRuntime 在客户端挂载时调用。
 */
export function installThemeAgentBridge(): () => void {
  if (
    installed ||
    typeof window === "undefined" ||
    !isDesktop() ||
    !window.kovaHost
  ) {
    return () => {};
  }
  installed = true;
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listen<ThemeAgentRequest>("theme-agent-request", (event) => {
    void handleRequest(event.payload ?? {});
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {
      installed = false;
    });
  return () => {
    disposed = true;
    installed = false;
    unlisten?.();
  };
}

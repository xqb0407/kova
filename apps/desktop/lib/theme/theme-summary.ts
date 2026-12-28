/**
 * 主题文件 → 模型可读摘要 / 可读性警告。
 *
 * theme_get、theme_create、theme_apply 都返回同一个摘要形状，避免模型在
 * 不同工具结果之间猜测字段。颜色取 resolveBaseColors 的“覆盖后实际值”，
 * 而不是文件里可能缺省的字段。
 */
import { contrastRatio } from "./color";
import { resolveBaseColors } from "./palette";
import { THEME_PRESETS } from "./presets";
import type { ThemeFile } from "./serialize";

export type ThemeSummary = {
  preset: string;
  light: { background: string; foreground: string };
  dark: { background: string; foreground: string };
  /** 主题文件里的原始角色覆盖（含 surface/card/codeSurface/accent） */
  overrides: {
    light: Record<string, string | undefined>;
    dark: Record<string, string | undefined>;
  };
  accent: string;
  accentCustom: string | null;
  contrast: number;
  radius: number | null;
  uiFont: string | undefined;
  uiFontSize: string | undefined;
  codeFont: string | undefined;
  codeFontSize: number | undefined;
  chatWidth: number | undefined;
  codeThemeLight: string | undefined;
  codeThemeDark: string | undefined;
  wallpaper: "keep" | "set" | "remove";
  hasWallpaperImage: boolean;
  decorations: "keep" | "set" | "remove";
};

function overridesOf(file: ThemeFile) {
  return file.theme.overrides ?? { light: {}, dark: {} };
}

export function summarizeThemeFile(file: ThemeFile): ThemeSummary {
  const overrides = overridesOf(file);
  const light = resolveBaseColors(
    { themePreset: file.theme.preset, themeOverrides: overrides },
    "light",
  );
  const dark = resolveBaseColors(
    { themePreset: file.theme.preset, themeOverrides: overrides },
    "dark",
  );
  const wallpaper =
    file.wallpaper === null ? "remove" : file.wallpaper ? "set" : "keep";
  const decorations =
    file.decorations === null
      ? "remove"
      : file.decorations
        ? "set"
        : "keep";
  return {
    preset: file.theme.preset,
    light,
    dark,
    overrides: {
      light: { ...overrides.light },
      dark: { ...overrides.dark },
    },
    accent: file.theme.accent,
    accentCustom: file.theme.accentCustom ?? null,
    contrast: file.theme.contrast ?? 50,
    radius: file.theme.radius ?? null,
    uiFont: file.typography?.uiFont,
    uiFontSize: file.typography?.uiFontSize,
    codeFont: file.typography?.codeFont,
    codeFontSize: file.typography?.codeFontSize,
    chatWidth: file.layout?.chatWidth,
    codeThemeLight: file.code?.themeLight,
    codeThemeDark: file.code?.themeDark,
    wallpaper,
    hasWallpaperImage: Boolean(file.wallpaper?.image),
    decorations,
  };
}

/** 创建主题时的硬性可读性门槛：正文对比度低于 4.5:1 直接拒绝。
 *  只卡 background/foreground；surface/card 是装饰层，交给 warnings。 */
export function themeFileHardErrors(file: ThemeFile): string[] {
  const errors: string[] = [];
  const overrides = overridesOf(file);
  for (const mode of ["light", "dark"] as const) {
    const { background, foreground } = resolveBaseColors(
      { themePreset: file.theme.preset, themeOverrides: overrides },
      mode,
    );
    const ratio = contrastRatio(background, foreground);
    if (ratio < 4.5) {
      errors.push(
        `${mode} mode body contrast is ${ratio.toFixed(1)}:1; ` +
          "theme_create requires at least 4.5:1 between foreground and background",
      );
    }
  }
  return errors;
}

/** 只做提示，不阻止保存：模型可以据此再改一版。 */
export function themeFileWarnings(file: ThemeFile): string[] {
  const warnings: string[] = [];
  const overrides = overridesOf(file);
  const preset = THEME_PRESETS[file.theme.preset] ?? THEME_PRESETS.kova;
  for (const mode of ["light", "dark"] as const) {
    const { background, foreground } = resolveBaseColors(
      { themePreset: file.theme.preset, themeOverrides: overrides },
      mode,
    );
    const ratio = contrastRatio(background, foreground);
    if (ratio < 4.5) {
      warnings.push(
        `${mode} mode body contrast is ${ratio.toFixed(1)}:1 (< 4.5:1); ` +
          "increase foreground/background contrast for readability",
      );
    }
    const modeOverride = overrides[mode] ?? {};
    const accent =
      modeOverride.accent ??
      file.theme.accentCustom ??
      preset[mode].accent ??
      preset.accent;
    if (accent && /^#[0-9a-f]{6}$/i.test(accent)) {
      const accentRatio = contrastRatio(accent, background);
      if (accentRatio < 3) {
        warnings.push(
          `${mode} mode accent contrast is ${accentRatio.toFixed(1)}:1 (< 3:1); ` +
            "the accent is hard to distinguish from the background",
        );
      }
    }
    for (const [role, label] of [
      ["surface", "shell/sidebar"],
      ["card", "content card"],
      ["codeSurface", "code surface"],
    ] as const) {
      const color = modeOverride[role];
      if (!color || !/^#[0-9a-f]{6}$/i.test(color)) continue;
      const roleRatio = contrastRatio(color, foreground);
      if (roleRatio < 4.5) {
        warnings.push(
          `${mode} mode ${label} contrast with body text is ${roleRatio.toFixed(1)}:1 ` +
            "(< 4.5:1); adjust that surface or the foreground",
        );
      }
    }
  }
  const wallpaper = file.wallpaper;
  if (wallpaper?.enabled) {
    if (wallpaper.opacity < 55) {
      warnings.push(
        `wallpaper opacity is ${wallpaper.opacity}% (very faint); ` +
          "the theme background will dominate and the window can look washed out — " +
          "60–100% is usually better",
      );
    }
    if (wallpaper.opacity < 60 && wallpaper.dim > 40) {
      warnings.push(
        "low wallpaper opacity together with a high dim value tends to make the whole " +
          "window muddy; raise opacity or lower dim instead of stacking both",
      );
    }
    if (wallpaper.blur > 16) {
      warnings.push(
        `wallpaper blur is ${wallpaper.blur}px; values above 16px tend to look flat`,
      );
    }
    if (wallpaper.mode !== "both") {
      warnings.push(
        `wallpaper mode is ${wallpaper.mode}-only; the other mode shows no wallpaper. ` +
          "This is a valid choice for mode-specific themes — just tell the user the " +
          `wallpaper only shows in ${wallpaper.mode} mode when applying`,
      );
    }
  }
  const uiFont = file.typography?.uiFont;
  if (uiFont === "wenkai" || uiFont === "kai") {
    warnings.push(
      "the UI font is a calligraphic face (wenkai/kai); body text often looks thin " +
        "and hard to read at UI sizes — prefer default/system sans unless the user " +
        "explicitly asked for a calligraphic look",
    );
  }
  return warnings;
}

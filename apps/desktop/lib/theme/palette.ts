/**
 * 主题配色派生：从「预设 + 自定义覆盖 + 强调色 + 对比度」算出一份 CSS
 * 变量表，由 ui-prefs 内联到 <html>。所有语义色（card/muted/border/sidebar…）
 * 都由前景/背景两色派生，因此任意背景/前景组合都能得到自洽的界面。
 *
 * 百分比基准是现有中性主题反算出来的：对比度 50 时与旧观感基本一致；
 * 对比度滑杆只缩放这些比例，不改变色相。
 */
import { accentTextOn, adaptAccent, normalizeHex } from "./color";
import {
  CODE_FONT_STACKS,
  FONT_WEIGHT_BOOST,
  UI_FONT_STACKS,
  resolveCodeFontValue,
  resolveUiFontValue,
  type CodeFontFamilyName,
  type FontFamilyName,
} from "./fonts";
import { ACCENT_PRESETS, THEME_PRESETS } from "./presets";
import {
  WALLPAPER_TARGETS,
  type AccentName,
  type ColorMode,
  type PaletteOverride,
  type ThemePresetName,
  type WallpaperConfig,
  type WallpaperTarget,
} from "./types";

export type ThemeTokens = Record<string, string>;

export type ThemeInput = {
  themePreset: ThemePresetName;
  themeOverrides: Record<ColorMode, PaletteOverride>;
  accent: AccentName;
  accentCustom: string | null;
  /** 0–100，50 = 默认 */
  contrast: number;
  /** px；null = 跟随预设 */
  radius: number | null;
  fontFamily: FontFamilyName;
  codeFontFamily: CodeFontFamilyName;
  wallpaper: WallpaperConfig | null;
};

const clamp = (v: number, min: number, max: number) =>
  Math.min(max, Math.max(min, v));

const pct = (v: number) => `${Math.round(v * 10) / 10}%`;

/** 当前主题的背景/前景（已应用覆盖色与合法性校验） */
export function resolveBaseColors(
  input: Pick<ThemeInput, "themePreset" | "themeOverrides">,
  mode: ColorMode,
): { background: string; foreground: string } {
  const preset = THEME_PRESETS[input.themePreset] ?? THEME_PRESETS.kova;
  const override = input.themeOverrides?.[mode] ?? {};
  return {
    background:
      normalizeHex(override.background ?? "") ?? preset[mode].background,
    foreground:
      normalizeHex(override.foreground ?? "") ?? preset[mode].foreground,
  };
}

export type ResolvedFonts = {
  ui: FontFamilyName;
  code: CodeFontFamilyName;
  uiStack: string;
  codeStack: string;
  /** Noto 系在 Windows 小字号下偏虚，根节点补的字重；null = 不覆盖 */
  weight: number | null;
};

export function resolveFonts(
  input: Pick<ThemeInput, "themePreset" | "fontFamily" | "codeFontFamily">,
): ResolvedFonts {
  const preset = THEME_PRESETS[input.themePreset] ?? THEME_PRESETS.kova;
  const ui = resolveUiFontValue(input.fontFamily, preset.fonts?.ui);
  const code = resolveCodeFontValue(input.codeFontFamily, preset.fonts?.code);
  return {
    ui,
    code,
    uiStack: UI_FONT_STACKS[ui],
    codeStack: CODE_FONT_STACKS[code],
    weight: FONT_WEIGHT_BOOST[ui] ?? null,
  };
}

type AccentTokens = {
  primary: string;
  primaryForeground: string;
  ring: string;
};

/** 强调色的最终取值：模式覆盖 > 自定义 > 命名强调色 > 预设强调色 > 前景（单色） */
function resolveAccent(
  input: Pick<
    ThemeInput,
    "themePreset" | "themeOverrides" | "accent" | "accentCustom"
  >,
  mode: ColorMode,
  foreground: string,
  background: string,
  mixFg: (value: number) => string,
  neutralRingPct: number,
): AccentTokens {
  // 每个模式独立覆盖：浅色想要深红、深色想要亮红时不必二选一。
  const override = normalizeHex(input.themeOverrides?.[mode]?.accent ?? "");
  if (override) {
    const primary = adaptAccent(override, mode) ?? override;
    return {
      primary,
      primaryForeground: accentTextOn(primary, background),
      ring: primary,
    };
  }
  const custom = normalizeHex(input.accentCustom ?? "");
  if (custom) {
    const primary = adaptAccent(custom, mode) ?? custom;
    return {
      primary,
      primaryForeground: accentTextOn(primary, background),
      ring: primary,
    };
  }
  const named = ACCENT_PRESETS.find(
    (accent) => accent.value === input.accent && accent.value !== "default",
  );
  const namedTokens = named?.[mode];
  if (namedTokens) return namedTokens;

  const preset = THEME_PRESETS[input.themePreset] ?? THEME_PRESETS.kova;
  // 完整色板主题按模式给独立强调色（深/浅各自调过亮度），旧预设回落单一 accent
  const presetAccent = normalizeHex(preset[mode].accent ?? "") ?? normalizeHex(preset.accent ?? "");
  if (presetAccent) {
    const primary = adaptAccent(presetAccent, mode) ?? presetAccent;
    return {
      primary,
      primaryForeground:
        normalizeHex(preset.accentForeground ?? "") ??
        accentTextOn(primary, background),
      ring: primary,
    };
  }
  return {
    primary: foreground,
    primaryForeground: background,
    ring: mixFg(neutralRingPct),
  };
}

/**
 * 派生当前模式的全部令牌。
 * - 表面色用不透明背景参与 color-mix（壁纸只作用于聊天卡片，其余表面保持实色）
 * - 线条/悬停用前景 alpha
 */
export function resolveTheme(
  input: ThemeInput,
  mode: ColorMode,
): ThemeTokens {
  const { background, foreground } = resolveBaseColors(input, mode);
  const preset = THEME_PRESETS[input.themePreset] ?? THEME_PRESETS.kova;
  const presetColors = preset[mode];
  const surfaceBase = background;
  const light = mode === "light";
  const k = 0.4 + (clamp(input.contrast, 0, 100) / 100) * 1.2;

  const mixFg = (value: number) =>
    `color-mix(in oklab, var(--foreground) ${pct(clamp(value * k, 0, 100))}, ${surfaceBase})`;
  const alphaFg = (value: number) =>
    `color-mix(in srgb, var(--foreground) ${pct(clamp(value * k, 0, 100))}, transparent)`;

  // 浅/深两套表面比例（对比度 50 时按旧 oklch 令牌反算）
  const mutedPct = light ? 3.5 : 14.8;
  const cardPct = light ? 0 : 7.1;
  const sidebarPct = light ? 1.75 : 7.1;
  const mutedFgPct = light ? 58 : 67;
  const ringPct = light ? 30 : 49;
  const borderPct = light ? 9 : 12;
  const inputPct = light ? 9 : 16;

  const fonts = resolveFonts(input);
  const radiusPx = clamp(input.radius ?? preset.radius, 0, 24);

  const accent = resolveAccent(
    input,
    mode,
    foreground,
    background,
    mixFg,
    ringPct,
  );

  const hoverBase = light ? 4 : 6;
  const activeBase = light ? 7 : 10;
  const overlay = light ? "0 0 0" : "255 255 255";

  // 完整色板主题按 Monocode 的角色落 token：
  //   surface（壳层/侧栏/菜单）→ --surface / --sidebar / --popover
  //   panelSolid（工作区卡片）→ --background（resolveBaseColors 已取）
  // 旧版 Kova 预设没有 surface：壳层/弹出层仍走原有派生，保持旧观感。
  // 用户覆盖底色后壳层回退派生，避免侧栏停在预设 surface 与新底色错位。
  const userBackground = normalizeHex(input.themeOverrides?.[mode]?.background ?? "");
  const userSurface = normalizeHex(input.themeOverrides?.[mode]?.surface ?? "");
  const userCard = normalizeHex(input.themeOverrides?.[mode]?.card ?? "");
  const userCodeSurface = normalizeHex(
    input.themeOverrides?.[mode]?.codeSurface ?? "",
  );
  const explicitSurface = normalizeHex(presetColors.surface ?? "");
  const hasExplicitSurface = !userBackground && explicitSurface !== null;
  const surface =
    userSurface ?? (hasExplicitSurface ? explicitSurface : mixFg(sidebarPct));
  const sidebar = surface;
  const card = userCard ?? mixFg(cardPct);
  const popover = userSurface ?? (hasExplicitSurface ? explicitSurface : card);

  return {
    "--background": background,
    "--foreground": foreground,
    "--card": card,
    "--card-foreground": foreground,
    "--popover": popover,
    "--popover-foreground": foreground,
    "--primary": accent.primary,
    "--primary-foreground": accent.primaryForeground,
    "--secondary": mixFg(mutedPct),
    "--secondary-foreground": foreground,
    "--muted": mixFg(mutedPct),
    "--muted-foreground": mixFg(mutedFgPct),
    // 输入框占位文案：明显弱于正文的一档提示灰。先后取过 60/67（约 4.9:1）与
    // 54/61（约 4.2:1），用户仍反馈太深，2026-12 再降到 40/48（约 2.8:1）——
    // 占位符是提示不是必读正文，这里优先「一眼就知道是灰提示」
    "--placeholder": mixFg(light ? 40 : 48),
    "--accent": mixFg(mutedPct),
    "--accent-foreground": foreground,
    "--destructive": light
      ? "oklch(0.577 0.245 27.325)"
      : "oklch(0.704 0.191 22.216)",
    "--destructive-light": light ? "#fef2f2" : "#450a0a",
    "--border": alphaFg(borderPct),
    "--input": alphaFg(inputPct),
    // 表单域底色：Input/Textarea/SelectTrigger/InputGroup 的 bg-muted/60 在控件
    // 作用域内改读本令牌（globals.css）。--muted 混自 --background，浅色下比带色
    // 的 surface 弹窗还亮、输入框会“消失”；这里以 --popover 为底叠前景，用 sRGB
    // 混色（纯黑/纯白 surface 上不会像 oklab 那样被压得过暗）。
    // 浅色 4%（经 60% 透明度合成后约剩 2.4% 明度差，白弹窗上只留很淡一档灰），
    // 深色保留 12%（深底提亮需更高比例才看得出输入区域）。
    "--field": light
      ? "color-mix(in srgb, var(--foreground) 4%, var(--popover))"
      : "color-mix(in srgb, var(--foreground) 12%, var(--popover))",
    "--ring": accent.ring,
    "--surface": surface,
    // 壁纸未覆盖区域的回落面板色（globals.css 兜底同值）：比 surface 略沉一档，
    // 避免浅色主题 + 窗口材质下退成纯白；主内容卡用 soft，壳层/侧栏用 strong。
    "--surface-strong":
      "color-mix(in oklab, var(--surface) 94%, var(--foreground))",
    "--surface-soft":
      "color-mix(in oklab, var(--surface-strong) 70%, var(--background))",
    "--sidebar": sidebar,
    "--sidebar-foreground": foreground,
    "--sidebar-primary": accent.primary,
    "--sidebar-primary-foreground": accent.primaryForeground,
    "--sidebar-accent": mixFg(mutedPct),
    "--sidebar-accent-foreground": foreground,
    "--sidebar-border": alphaFg(borderPct),
    "--sidebar-ring": accent.ring,
    "--chart-1": accent.primary,
    "--chart-2": mixFg(70),
    "--chart-3": mixFg(45),
    "--chart-4": mixFg(25),
    "--chart-5": mixFg(12),
    "--hover": `rgb(${overlay} / ${pct(clamp(hoverBase * k, 0, 100))})`,
    "--active": `rgb(${overlay} / ${pct(clamp(activeBase * k, 0, 100))})`,
    "--selected": "var(--muted)",
    "--code-surface":
      userCodeSurface ??
      `color-mix(in oklab, var(--foreground) 4%, ${surfaceBase})`,
    "--drop-line": "color-mix(in oklab, var(--primary) 45%, transparent)",
    "--focus-ring": accent.primary,
    "--overlay": overlay,
    "--app-font-sans": fonts.uiStack,
    "--app-font-mono": fonts.codeStack,
    "--radius": `${Math.round(radiusPx * 100) / 100 / 16}rem`,
  };
}

/** 首帧缓存口径版本：字段语义变更时递增，预绘制脚本据此决定是否套用对应字段。
 *  v7：聊天正文字号/行高回调（md 恢复 15/24），旧缓存不再套用。 */
export const BOOT_CACHE_VERSION = 7;

/** 首帧缓存：两套模式各一份令牌 + 非令牌字段，供 layout 预绘制脚本直接套用 */
export type BootThemeCache = {
  v: typeof BOOT_CACHE_VERSION;
  light: ThemeTokens;
  dark: ThemeTokens;
  /** 根字号（rem 基准）；null = 浏览器默认 16px */
  fontSize: string | null;
  /** Noto 系的 500 字重；null = 不覆盖（仅 Windows 使用） */
  fontWeight: string | null;
  /** 聊天正文字号（整数 px），跟随字号档位 */
  chatFontSize: string;
  /** 聊天正文行高（整数 px），跟随字号档位 */
  chatLineHeight: string;
  chatWidth: string;
  wallpaper: null | {
    mode: WallpaperConfig["mode"];
    targets: WallpaperTarget[];
    vars: Record<string, string>;
    /** 内置主题壁纸的随包 URL；用户壁纸走 localStorage（dataURL 不进缓存） */
    img?: string;
  };
};

/** 对话宽度设置（rem 上限，40–100）→ CSS 值：100 表示始终平铺 */
export function formatChatWidth(rem: number): string {
  const cap = clamp(rem, 40, 100);
  return cap >= 100 ? "100%" : `${cap}rem`;
}

/** 壁纸强度 → 卡片染色层的底色比例：强度越高，压在图上的底色越薄 */
export function wallpaperVeil(opacity: number): string {
  return `${Math.round((88 - clamp(opacity, 0, 100) * 0.38) * 10) / 10}%`;
}

export function buildBootCache(
  input: ThemeInput & {
    fontSize: string | null;
    chatFontSize: string;
    chatLineHeight: string;
    chatWidth: number;
    /** 当前生效的壁纸图；dataURL（用户壁纸）不进缓存，随包 URL 会带上 */
    wallpaperImage?: string | null;
  },
): BootThemeCache {
  const fonts = resolveFonts(input);
  const wallpaper = input.wallpaper;
  const wallpaperVars: Record<string, string> | null = wallpaper?.enabled
    ? {
        "--wallpaper-opacity": String(clamp(wallpaper.opacity, 0, 100) / 100),
        "--wallpaper-blur": `${clamp(wallpaper.blur, 0, 40)}px`,
        "--wallpaper-dim": String(clamp(wallpaper.dim, 0, 80) / 100),
        "--wallpaper-veil": wallpaperVeil(wallpaper.opacity),
      }
    : null;
  // 主题内置壁纸是随包小体积 URL，可直接进缓存供预绘制用；
  // 用户壁纸是几百 KB 的 dataURL，预绘制自己读 localStorage。
  // img 进缓存前按「站内绝对路径」白名单收口——缓存会被预绘制脚本拼进
  // url("...")，不放任意字符串（与 serialize 的注入防线同一原则）
  const themeImage =
    wallpaper &&
    input.wallpaperImage &&
    /^\/[\w\-./%~]+$/.test(input.wallpaperImage)
      ? { img: input.wallpaperImage }
      : null;
  return {
    v: BOOT_CACHE_VERSION,
    light: resolveTheme(input, "light"),
    dark: resolveTheme(input, "dark"),
    fontSize: input.fontSize,
    fontWeight: fonts.weight === null ? null : String(fonts.weight),
    chatFontSize: input.chatFontSize,
    chatLineHeight: input.chatLineHeight,
    chatWidth: formatChatWidth(input.chatWidth),
    wallpaper: wallpaper?.enabled
      ? {
          mode: wallpaper.mode,
          targets: wallpaper.targets?.length
            ? [...wallpaper.targets]
            : [...WALLPAPER_TARGETS],
          vars: wallpaperVars ?? {},
          ...themeImage,
        }
      : null,
  };
}

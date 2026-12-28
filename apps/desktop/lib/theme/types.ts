/**
 * 主题领域类型：预设 / 强调色 / 页面配色覆盖 / 壁纸。
 * 只放类型与常量，不放实现，避免 ui-prefs、palette、设置页之间循环依赖。
 */
import type { CodeFontFamilyName, FontFamilyName } from "./fonts";

export type ThemePresetName =
  | "kova"
  | "paper"
  | "default"
  | "harbor"
  | "moss"
  | "ember"
  | "orchid"
  | "tidepool"
  | "dune"
  | "rosewood"
  | "glacier"
  | "arcade"
  | "ink"
  | "china"
  | "qinghua"
  | "celadon"
  | "mowen"
  | "lacquer";

export type ColorMode = "light" | "dark";

export type AccentName =
  | "default"
  | "blue"
  | "violet"
  | "green"
  | "orange"
  | "rose"
  | "periwinkle";

/** 单个模式下的自定义页面颜色；缺省字段表示沿用预设 */
export type PaletteOverride = {
  background?: string;
  foreground?: string;
  /** 壳层/侧栏/弹层底色；未设置时由 background/foreground 派生 */
  surface?: string;
  /** 主内容卡片底色；未设置时由 background/foreground 派生 */
  card?: string;
  /** 代码块/等宽区域底色；未设置时由 foreground + surface 派生 */
  codeSurface?: string;
  /** 该模式独立强调色；优先于 accentCustom/named accent/preset accent */
  accent?: string;
};

/** 代码语法高亮色（与 workspaceThemes 的单源色板同构，10 档） */
export type ThemeSyntaxColors = {
  keyword: string;
  callable: string;
  string: string;
  type: string;
  tag: string;
  number: string;
  comment: string;
  property: string;
  meta: string;
  invalid: string;
};

export type ThemeColors = {
  /** 主内容/工作区卡片底色（Monocode panelSolid；Kova 主卡片背景用它） */
  background: string;
  /** 正文色（Monocode content） */
  foreground: string;
  /** 壳层/侧栏/菜单底色（Monocode surface）；省略 = 由 background/foreground 派生 */
  surface?: string;
  /** 深色玻璃面板底色（Monocode panel）；随包主题保留原始值，供后续玻璃面板复用 */
  panel?: string;
  /** 当前模式的强调色；省略 = ThemePreset.accent */
  accent?: string;
  /** Markdown 链接色；省略 = 强调色 */
  link?: string;
  /** Markdown 标题色；省略 = 正文色 */
  heading?: string;
  /** 代码语法高亮色；省略 = 沿用内置 Shiki 默认主题 */
  syntax?: ThemeSyntaxColors;
};

export type WallpaperMode = "both" | "light" | "dark";

/** 壁纸铺设区域：chat=会话页主区 / sidebar=左侧栏（Windows 含标题栏） / pages=收件箱、自动化、资料库等其他页面 */
export const WALLPAPER_TARGETS = ["chat", "sidebar", "pages"] as const;
export type WallpaperTarget = (typeof WALLPAPER_TARGETS)[number];

export type WallpaperConfig = {
  enabled: boolean;
  /** 壁纸图透明度 0–100 */
  opacity: number;
  /** 模糊半径 px 0–40 */
  blur: number;
  /** 黑色遮罩浓度 0–80 */
  dim: number;
  /** 只在某个明暗模式下显示 */
  mode: WallpaperMode;
  /** 铺设区域；至少保留一个，空/缺失按全部区域处理 */
  targets: WallpaperTarget[];
};

/** 氛围点缀场景（v2）：canvas 粒子层，跟随主题文件或手动设置 */
export const DECORATION_SCENES = ["snow", "petals", "lantern", "fireflies"] as const;
export type DecorationScene = (typeof DECORATION_SCENES)[number];

export type DecorationMotion = "off" | "subtle" | "full";

export type DecorationsConfig = {
  enabled: boolean;
  scene: DecorationScene;
  /** 粒子密度 0–100 */
  intensity: number;
  /** off = 静态帧 / subtle = 慢速 / full = 正常 */
  motion: DecorationMotion;
  /** 铺设区域；至少保留一个，空/缺失按会话区处理 */
  targets: WallpaperTarget[];
};

export type ThemePreset = {
  id: ThemePresetName;
  /** 展示名/描述走词典（settings.appearance.presets.theme.<id>.label/.desc） */
  labelKey: string;
  descKey: string;
  /** 预设的默认强调色；null = 单色（跟随前景） */
  accent: string | null;
  /** 强调色上的文字色；省略 = 按对比度自动选黑/白 */
  accentForeground?: string;
  /** 圆角半径 px */
  radius: number;
  light: ThemeColors;
  dark: ThemeColors;
  /** 主题附带的字体配对；"跟随主题"时生效 */
  fonts?: {
    ui?: FontFamilyName;
    code?: CodeFontFamilyName;
  };
  /**
   * 主题自带的壁纸：用户未设置壁纸时兜底展示，上传图片即被覆盖。
   * image 是随包静态资源 URL（public/ 下），不进主题导入导出（对方应用同样内置）。
   */
  wallpaper?: ThemeWallpaper;
};

/** 主题内置壁纸：图 + 默认观感；用户配置（含「关闭」）始终优先 */
export type ThemeWallpaper = {
  image: string;
  config: WallpaperConfig;
};

export const COLOR_MODES: ColorMode[] = ["light", "dark"];

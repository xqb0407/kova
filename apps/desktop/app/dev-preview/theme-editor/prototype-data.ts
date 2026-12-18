/**
 * 主题编辑器 / 动态装饰 —— dev-preview 一次性原型的数据层。
 *
 * 这里不引用生产主题代码：原型要能独立判断「编辑器长什么样」，
 * 所以预设、场景、派生变量都故意做成简化版。确认选型后再折回
 * lib/theme 与 lib/ambient。
 */
import type { CSSProperties } from "react";

export type ThemePresetId = "kova" | "paper" | "harbor" | "ember";
export type ColorMode = "light" | "dark";
export type FontChoice = "sans" | "serif" | "mono";
export type Density = "comfortable" | "compact";
export type FontSize = "sm" | "md" | "lg";

export type PrototypeTheme = {
  preset: ThemePresetId;
  mode: ColorMode;
  background: string;
  foreground: string;
  surface: string;
  accent: string;
  radius: number;
  fontSize: FontSize;
  chatWidth: number;
  density: Density;
  font: FontChoice;
};

export const SCENE_IDS = [
  "spring-petals",
  "summer-fireflies",
  "autumn-leaves",
  "winter-snow",
  "new-year",
  "lantern-festival",
  "qingming",
  "dragon-boat",
  "mid-autumn",
  "national-day",
  "christmas",
  "clear-day",
  "clear-night",
  "rain",
  "snow",
  "fog",
] as const;

export type SceneId = (typeof SCENE_IDS)[number];
export type SceneKind = "season" | "holiday" | "weather";
export type AmbientSource = "season" | "holiday" | "weather";
export type AmbientMotion = "off" | "subtle" | "full";
export type AmbientPlacement = "window" | "empty" | "both";
export type WeatherRefresh = 5 | 15 | 30 | 60 | "manual";

export type MockDateId = "today" | "spring" | "new-year" | "mid-autumn" | "christmas" | "winter-night";
export type MockWeatherId = "clear" | "rain" | "snow" | "fog";

export type PrototypeAmbient = {
  enabled: boolean;
  sources: Record<AmbientSource, boolean>;
  intensity: number;
  motion: AmbientMotion;
  placement: AmbientPlacement;
  scene: SceneId | "auto";
  weather: { city: string; kind: MockWeatherId; source: "manual" | "ip" } | null;
  refresh: WeatherRefresh;
};

export type PrototypeEnv = {
  date: MockDateId;
  weather: MockWeatherId;
};

export type SceneMeta = {
  label: string;
  kind: SceneKind;
  colors: [string, string];
};

export const SCENES: Record<SceneId, SceneMeta> = {
  "spring-petals": { label: "春·花瓣", kind: "season", colors: ["#f9a8d4", "#fde68a"] },
  "summer-fireflies": { label: "夏·萤火", kind: "season", colors: ["#34d399", "#fde047"] },
  "autumn-leaves": { label: "秋·落叶", kind: "season", colors: ["#f59e0b", "#b45309"] },
  "winter-snow": { label: "冬·雪", kind: "season", colors: ["#bfdbfe", "#e2e8f0"] },
  "new-year": { label: "春节·灯笼", kind: "holiday", colors: ["#ef4444", "#f59e0b"] },
  "lantern-festival": { label: "元宵·灯", kind: "holiday", colors: ["#fb7185", "#fbbf24"] },
  qingming: { label: "清明·细雨", kind: "holiday", colors: ["#86efac", "#cbd5e1"] },
  "dragon-boat": { label: "端午·水纹", kind: "holiday", colors: ["#34d399", "#0ea5e9"] },
  "mid-autumn": { label: "中秋·月", kind: "holiday", colors: ["#fcd34d", "#f59e0b"] },
  "national-day": { label: "国庆·礼花", kind: "holiday", colors: ["#ef4444", "#facc15"] },
  christmas: { label: "圣诞·雪松", kind: "holiday", colors: ["#22c55e", "#ef4444"] },
  "clear-day": { label: "晴日", kind: "weather", colors: ["#fde68a", "#fca5a5"] },
  "clear-night": { label: "晴夜", kind: "weather", colors: ["#818cf8", "#38bdf8"] },
  rain: { label: "雨", kind: "weather", colors: ["#60a5fa", "#94a3b8"] },
  snow: { label: "雪", kind: "weather", colors: ["#e0f2fe", "#c7d2fe"] },
  fog: { label: "雾", kind: "weather", colors: ["#cbd5e1", "#e2e8f0"] },
};

type BasePalette = Pick<PrototypeTheme, "background" | "foreground" | "surface" | "accent">;

export const THEME_PRESETS: Record<
  ThemePresetId,
  { label: string; light: BasePalette; dark: BasePalette }
> = {
  kova: {
    label: "Kova",
    light: { background: "#ffffff", foreground: "#171717", surface: "#f5f5f5", accent: "#171717" },
    dark: { background: "#0a0a0a", foreground: "#fafafa", surface: "#141414", accent: "#fafafa" },
  },
  paper: {
    label: "Paper",
    light: { background: "#f7f2e8", foreground: "#2b2620", surface: "#efe7d8", accent: "#a16207" },
    dark: { background: "#17130e", foreground: "#ece4d6", surface: "#201a13", accent: "#d6a34a" },
  },
  harbor: {
    label: "Harbor",
    light: { background: "#ffffff", foreground: "#1d2a3a", surface: "#eef2f7", accent: "#2f6fd0" },
    dark: { background: "#121a26", foreground: "#dbe4f0", surface: "#0b1018", accent: "#5b9cf2" },
  },
  ember: {
    label: "Ember",
    light: { background: "#fffaf5", foreground: "#33231a", surface: "#f7ece2", accent: "#c2410c" },
    dark: { background: "#15100d", foreground: "#f3e7dc", surface: "#1e1611", accent: "#fb923c" },
  },
};

export const PRESET_ORDER: ThemePresetId[] = ["kova", "paper", "harbor", "ember"];

export function makeTheme(preset: ThemePresetId = "kova", mode: ColorMode = "light"): PrototypeTheme {
  const palette = THEME_PRESETS[preset][mode];
  return {
    preset,
    mode,
    ...palette,
    radius: preset === "paper" ? 6 : 10,
    fontSize: "md",
    chatWidth: 84,
    density: "comfortable",
    font: "sans",
  };
}

export const DEFAULT_THEME = makeTheme();

export const DEFAULT_AMBIENT: PrototypeAmbient = {
  enabled: true,
  sources: { season: true, holiday: true, weather: false },
  intensity: 30,
  motion: "subtle",
  placement: "both",
  scene: "auto",
  weather: null,
  refresh: 15,
};

export const DEFAULT_ENV: PrototypeEnv = { date: "today", weather: "clear" };

export const MOCK_DATE_OPTIONS: { value: MockDateId; label: string }[] = [
  { value: "today", label: "今天" },
  { value: "spring", label: "春日" },
  { value: "new-year", label: "春节" },
  { value: "mid-autumn", label: "中秋" },
  { value: "christmas", label: "圣诞" },
  { value: "winter-night", label: "冬夜" },
];

export const MOCK_WEATHER_OPTIONS: { value: MockWeatherId; label: string }[] = [
  { value: "clear", label: "晴" },
  { value: "rain", label: "雨" },
  { value: "snow", label: "雪" },
  { value: "fog", label: "雾" },
];

export const REFRESH_OPTIONS: { value: WeatherRefresh; label: string }[] = [
  { value: 5, label: "5 分钟" },
  { value: 15, label: "15 分钟" },
  { value: 30, label: "30 分钟" },
  { value: 60, label: "60 分钟" },
  { value: "manual", label: "手动" },
];

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

/** 十六进制色的相对亮度：用来决定强调色上的文字用黑还是白 */
function luminance(hex: string): number {
  const raw = hex.replace("#", "");
  if (raw.length !== 6) return 0.5;
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(raw.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function readableOn(hex: string): string {
  return luminance(hex) > 0.56 ? "#111111" : "#ffffff";
}

const FONT_STACKS: Record<FontChoice, string> = {
  sans: "'Geist Variable', ui-sans-serif, 'PingFang SC', 'Microsoft YaHei', sans-serif",
  serif: "Georgia, 'Songti SC', 'SimSun', serif",
  mono: "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
};

const FONT_SIZES: Record<FontSize, string> = { sm: "13px", md: "14px", lg: "15px" };

/** 把 mock 主题派生为预览容器上的 CSS 变量，不碰全局 token */
export function themeVars(theme: PrototypeTheme): CSSProperties {
  const { background, foreground, surface, accent } = theme;
  return {
    "--pv-bg": background,
    "--pv-fg": foreground,
    "--pv-surface": surface,
    "--pv-accent": accent,
    "--pv-accent-fg": readableOn(accent),
    "--pv-border": `color-mix(in oklab, ${foreground} 14%, transparent)`,
    "--pv-border-strong": `color-mix(in oklab, ${foreground} 24%, transparent)`,
    "--pv-muted": `color-mix(in oklab, ${foreground} 6%, ${background})`,
    "--pv-muted-2": `color-mix(in oklab, ${foreground} 10%, ${background})`,
    "--pv-muted-fg": `color-mix(in oklab, ${foreground} 56%, ${background})`,
    "--pv-card": `color-mix(in oklab, ${foreground} 3%, ${background})`,
    "--pv-code-bg": theme.mode === "light" ? "#f6f7f9" : "#101216",
    "--pv-tok-key": theme.mode === "light" ? "#7c3aed" : "#c084fc",
    "--pv-tok-str": theme.mode === "light" ? "#0f766e" : "#86efac",
    "--pv-tok-num": theme.mode === "light" ? "#b45309" : "#fbbf24",
    "--pv-tok-var": theme.mode === "light" ? "#1d4ed8" : "#93c5fd",
    "--pv-radius": `${clamp(theme.radius, 0, 24)}px`,
    "--pv-font": FONT_STACKS[theme.font],
    "--pv-font-size": FONT_SIZES[theme.fontSize],
    "--pv-chat-width": `${clamp(theme.chatWidth, 40, 100)}%`,
    "--pv-pad": theme.density === "compact" ? "10px" : "14px",
  } as CSSProperties;
}

export function sceneVars(scene: SceneId, intensity: number): CSSProperties {
  const meta = SCENES[scene];
  return {
    "--pv-scene-a": meta.colors[0],
    "--pv-scene-b": meta.colors[1],
    "--pv-ambient-opacity": String(
      Number((0.16 + (clamp(intensity, 0, 100) / 100) * 0.54).toFixed(3)),
    ),
  } as CSSProperties;
}

export type Season = "spring" | "summer" | "autumn" | "winter";

export function seasonForMonth(month: number): Season {
  if (month >= 2 && month <= 4) return "spring";
  if (month >= 5 && month <= 7) return "summer";
  if (month >= 8 && month <= 10) return "autumn";
  return "winter";
}

const SEASON_SCENES: Record<Season, SceneId> = {
  spring: "spring-petals",
  summer: "summer-fireflies",
  autumn: "autumn-leaves",
  winter: "winter-snow",
};

const SEASON_LABELS: Record<Season, string> = {
  spring: "春",
  summer: "夏",
  autumn: "秋",
  winter: "冬",
};

export type SceneResolution = {
  scene: SceneId | null;
  reason: "manual" | "holiday" | "weather" | "season" | "none";
  detail: string;
};

/** 固定公历节日：原型只模拟几个，农历节日用「模拟日期」选择 */
function todayHoliday(now: Date): { scene: SceneId; detail: string } | null {
  const key = `${now.getMonth() + 1}-${now.getDate()}`;
  const table: Record<string, { scene: SceneId; detail: string }> = {
    "1-1": { scene: "new-year", detail: "元旦" },
    "2-14": { scene: "lantern-festival", detail: "情人节（占位场景）" },
    "5-1": { scene: "national-day", detail: "劳动节" },
    "6-1": { scene: "spring-petals", detail: "儿童节" },
    "10-1": { scene: "national-day", detail: "国庆节" },
    "12-24": { scene: "christmas", detail: "平安夜" },
    "12-25": { scene: "christmas", detail: "圣诞节" },
  };
  return table[key] ?? null;
}

function mockHoliday(env: PrototypeEnv): { scene: SceneId; detail: string } | null {
  if (env.date === "new-year") return { scene: "new-year", detail: "春节" };
  if (env.date === "mid-autumn") return { scene: "mid-autumn", detail: "中秋" };
  if (env.date === "christmas") return { scene: "christmas", detail: "圣诞" };
  return null;
}

function mockSeason(env: PrototypeEnv, now: Date): Season {
  if (env.date === "spring") return "spring";
  if (env.date === "new-year" || env.date === "christmas" || env.date === "winter-night") {
    return "winter";
  }
  if (env.date === "mid-autumn") return "autumn";
  return seasonForMonth(now.getMonth());
}

function isNight(env: PrototypeEnv, now: Date): boolean {
  if (env.date === "winter-night") return true;
  return now.getHours() >= 18 || now.getHours() < 6;
}

/**
 * 优先级：手动 > 节日 > 天气 > 季节。
 * 天气来源没有城市时视为不可用，继续往季节回落。
 */
export function resolveScene(
  ambient: PrototypeAmbient,
  env: PrototypeEnv,
  now: Date = new Date(),
): SceneResolution {
  if (!ambient.enabled) return { scene: null, reason: "none", detail: "动态装饰已关闭" };

  if (ambient.scene !== "auto") {
    return { scene: ambient.scene, reason: "manual", detail: `手动固定：${SCENES[ambient.scene].label}` };
  }

  if (ambient.sources.holiday) {
    const holiday = mockHoliday(env) ?? (env.date === "today" ? todayHoliday(now) : null);
    if (holiday) {
      return {
        scene: holiday.scene,
        reason: "holiday",
        detail: `节日优先：${holiday.detail}`,
      };
    }
  }

  if (ambient.sources.weather && ambient.weather) {
    if (env.weather === "rain") return { scene: "rain", reason: "weather", detail: "模拟天气：小雨" };
    if (env.weather === "snow") return { scene: "snow", reason: "weather", detail: "模拟天气：小雪" };
    if (env.weather === "fog") return { scene: "fog", reason: "weather", detail: "模拟天气：有雾" };
    return {
      scene: isNight(env, now) ? "clear-night" : "clear-day",
      reason: "weather",
      detail: isNight(env, now) ? "模拟天气：晴夜" : "模拟天气：晴",
    };
  }

  if (ambient.sources.season) {
    const season = mockSeason(env, now);
    return {
      scene: SEASON_SCENES[season],
      reason: "season",
      detail: `季节：${SEASON_LABELS[season]}`,
    };
  }

  return { scene: null, reason: "none", detail: "所有来源已关闭" };
}

/** 只在客户端使用的定位模拟：1.2 秒后返回一个城市，不发网络请求 */
export function simulateLocate(): Promise<{ city: string; source: "ip" }> {
  return new Promise((resolve) => {
    window.setTimeout(() => resolve({ city: "杭州", source: "ip" }), 1200);
  });
}

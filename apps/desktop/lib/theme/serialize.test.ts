import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_PREFS, type UiPrefs } from "../settings/ui-prefs";
import { ACCENT_VALUES, THEME_PRESET_IDS } from "./presets";
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS } from "./fonts";
import {
  THEME_SCHEMA_URL,
  buildThemeFile,
  parseThemeFile,
  serializeThemeFile,
  themeFileToPatch,
} from "./serialize";

const prefs: UiPrefs = {
  ...DEFAULT_PREFS,
  themePreset: "harbor",
  themeOverrides: {
    light: {
      background: "#101820",
      foreground: "#eef3f8",
      surface: "#0d1520",
      card: "#121c29",
      codeSurface: "#0a111a",
      accent: "#7c5cff",
    },
    dark: {},
  },
  accent: "violet",
  accentCustom: "#7c5cff",
  contrast: 64,
  radius: 12,
  chatWidth: 60,
  fontFamily: "inter",
  codeFontFamily: "jetbrains",
  wallpaper: {
    enabled: true,
    opacity: 88,
    blur: 10,
    dim: 24,
    mode: "dark",
    targets: ["chat", "pages"],
  },
};

const IMAGE =
  "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vuUAAA=";

describe("buildThemeFile / serializeThemeFile", () => {
  test("只导出外观相关字段并带上壁纸图", () => {
    const file = buildThemeFile(prefs, IMAGE);
    expect(file.$schema).toBe(THEME_SCHEMA_URL);
    expect(file.format).toBe("kova-theme");
    expect(file.version).toBe(1);
    expect(file.theme.preset).toBe("harbor");
    expect(file.theme.accentCustom).toBe("#7c5cff");
    expect(file.theme.overrides?.light?.surface).toBe("#0d1520");
    expect(file.theme.overrides?.light?.card).toBe("#121c29");
    expect(file.theme.overrides?.light?.codeSurface).toBe("#0a111a");
    expect(file.theme.overrides?.light?.accent).toBe("#7c5cff");
    expect(file.wallpaper?.image).toBe(IMAGE);
    // 声音设置不外带
    expect(JSON.stringify(file)).not.toContain("soundVolume");
  });

  test("includeWallpaper=false 时省略图片但保留配置", () => {
    const file = buildThemeFile(prefs, IMAGE, { includeWallpaper: false });
    expect(file.wallpaper?.image).toBeUndefined();
    expect(file.wallpaper?.blur).toBe(10);
  });

  test("序列化 → 解析往返一致", () => {
    const raw = serializeThemeFile(prefs, IMAGE);
    const parsed = parseThemeFile(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.theme.contrast).toBe(64);
    expect(parsed.file.theme.overrides?.light?.surface).toBe("#0d1520");
    expect(parsed.file.theme.overrides?.light?.card).toBe("#121c29");
    expect(parsed.file.theme.overrides?.light?.codeSurface).toBe("#0a111a");
    expect(parsed.file.theme.overrides?.light?.accent).toBe("#7c5cff");
    expect(parsed.file.wallpaper?.mode).toBe("dark");
    expect(parsed.file.wallpaper?.targets).toEqual(["chat", "pages"]);
  });

  test("decorations 往返与 toPatch 动作", () => {
    const withDecor: UiPrefs = {
      ...prefs,
      decorations: {
        enabled: true,
        scene: "snow",
        intensity: 70,
        motion: "subtle",
        targets: ["chat"],
      },
    };
    const parsed = parseThemeFile(serializeThemeFile(withDecor, null));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.decorations?.scene).toBe("snow");
    expect(parsed.file.decorations?.intensity).toBe(70);

    const { patch, decorations } = themeFileToPatch(parsed.file);
    expect(decorations).toBe("replace");
    expect(patch.decorations?.enabled).toBe(true);

    const removed = themeFileToPatch({ ...parsed.file, decorations: null });
    expect(removed.decorations).toBe("remove");
    expect(removed.patch.decorations).toBeNull();

    const untouched = themeFileToPatch({ ...parsed.file, decorations: undefined });
    expect(untouched.decorations).toBe("keep");
    expect(untouched.patch.decorations).toBeUndefined();
  });

  test("随包 Schema 的枚举与注册表一致（防漂移）", async () => {
    const schemaPath = join(
      import.meta.dir,
      "../../public/schemas/kova-theme-1.json",
    );
    const schema = JSON.parse(await readFile(schemaPath, "utf8"));
    const theme = schema.properties.theme.properties;
    expect(theme.preset.enum).toEqual(THEME_PRESET_IDS);
    expect(theme.accent.enum).toEqual(ACCENT_VALUES);
    expect(schema.properties.typography.properties.uiFont.enum).toEqual(
      UI_FONT_OPTIONS.map((o) => o.value),
    );
    expect(schema.properties.typography.properties.codeFont.enum).toEqual(
      CODE_FONT_OPTIONS.map((o) => o.value),
    );
    expect(
      schema.properties.wallpaper.oneOf[1].properties.targets.items.enum,
    ).toEqual(["chat", "sidebar", "pages"]);
  });
});

describe("parseThemeFile", () => {
  test("拒绝非 JSON", () => {
    const result = parseThemeFile("{nope");
    expect(result).toEqual({ ok: false, error: "不是合法的 JSON" });
  });

  test("贴错文件（如 shadcn components.json）给人话提示而不是 zod 英文报错", () => {
    const raw = JSON.stringify({
      $schema: "https://ui.shadcn.com/schema.json",
      style: "base-vega",
      tsx: true,
    });
    const result = parseThemeFile(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('format: "kova-theme"');
      expect(result.error).toContain("导出主题");
    }
  });

  test("拒绝非法颜色（防止任意 CSS 注入）", () => {
    const raw = JSON.stringify({
      format: "kova-theme",
      version: 1,
      theme: {
        preset: "kova",
        overrides: { light: { background: "red; background: url(x)" } },
        accent: "default",
      },
    });
    const result = parseThemeFile(raw);
    expect(result.ok).toBe(false);
  });

  test("拒绝非图片 dataURL", () => {
    const raw = JSON.stringify({
      format: "kova-theme",
      version: 1,
      theme: { preset: "kova", accent: "default" },
      wallpaper: {
        enabled: true,
        opacity: 100,
        blur: 0,
        dim: 20,
        mode: "both",
        image: "javascript:alert(1)",
      },
    });
    expect(parseThemeFile(raw).ok).toBe(false);
  });

  test("未知预设/强调色被拒绝", () => {
    const raw = JSON.stringify({
      format: "kova-theme",
      version: 1,
      theme: { preset: "nope", accent: "default" },
    });
    expect(parseThemeFile(raw).ok).toBe(false);
  });

  test("旧版导出文件的已下线 preset 按别名迁移到现行预设", () => {
    const raw = JSON.stringify({
      format: "kova-theme",
      version: 1,
      theme: { preset: "atlassian", accent: "default" },
    });
    const result = parseThemeFile(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.file.theme.preset).toBe("harbor");
    expect(themeFileToPatch(result.file).patch.themePreset).toBe("harbor");
  });
});

describe("themeFileToPatch", () => {
  test("导入后映射为 prefs 补丁与壁纸动作", () => {
    const file = buildThemeFile(prefs, IMAGE);
    const { patch, wallpaper } = themeFileToPatch(file);
    expect(patch.themePreset).toBe("harbor");
    expect(patch.themeOverrides?.light.background).toBe("#101820");
    expect(patch.chatWidth).toBe(60);
    expect(patch.fontFamily).toBe("inter");
    expect(patch.codeFontFamily).toBe("jetbrains");
    expect(wallpaper).toEqual({
      type: "replace",
      image: IMAGE,
      config: {
        enabled: true,
        opacity: 88,
        blur: 10,
        dim: 24,
        mode: "dark",
        targets: ["chat", "pages"],
      },
    });
  });

  test("旧版主题文件缺少 targets 时回退全部区域", () => {
    const raw = JSON.stringify({
      format: "kova-theme",
      version: 1,
      theme: { preset: "kova", accent: "default" },
      wallpaper: {
        enabled: true,
        opacity: 80,
        blur: 4,
        dim: 10,
        mode: "both",
        image: IMAGE,
      },
    });
    const parsed = parseThemeFile(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const { wallpaper } = themeFileToPatch(parsed.file);
    expect(wallpaper.type).toBe("replace");
    if (wallpaper.type !== "replace") return;
    expect(wallpaper.config.targets).toEqual(["chat", "sidebar", "pages"]);
  });

  test("wallpaper=null 表示移除", () => {
    const file = { ...buildThemeFile(prefs, null), wallpaper: null };
    expect(themeFileToPatch(file).wallpaper).toEqual({ type: "remove" });
  });

  test("未携带 wallpaper 字段时保持现状", () => {
    const { wallpaper: _omit, ...rest } = buildThemeFile(prefs, null);
    expect(themeFileToPatch(rest).wallpaper).toEqual({ type: "keep" });
  });
});

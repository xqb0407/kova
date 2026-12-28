import { describe, expect, test } from "bun:test";
import {
  summarizeThemeFile,
  themeFileHardErrors,
  themeFileWarnings,
} from "./theme-summary";
import type { ThemeFile } from "./serialize";

const base: ThemeFile = {
  format: "kova-theme",
  version: 1,
  name: "测试主题",
  theme: {
    preset: "kova",
    overrides: {
      light: { background: "#f6f3ea", foreground: "#1f3a2d" },
      dark: { background: "#0d1712", foreground: "#e9f0ea" },
    },
    accent: "default",
    accentCustom: "#b8322a",
    contrast: 55,
    radius: 8,
  },
  typography: {
    uiFont: "default",
    uiFontSize: "md",
    codeFont: "theme",
    codeFontSize: 12,
  },
  layout: { chatWidth: 52.5 },
  code: { themeLight: "default", themeDark: "vscode" },
};

describe("summarizeThemeFile", () => {
  test("返回覆盖后的实际明暗色与壁纸条目语义", () => {
    const summary = summarizeThemeFile(base);
    expect(summary.light).toEqual({
      background: "#f6f3ea",
      foreground: "#1f3a2d",
    });
    expect(summary.dark).toEqual({
      background: "#0d1712",
      foreground: "#e9f0ea",
    });
    expect(summary.accentCustom).toBe("#b8322a");
    expect(summary.wallpaper).toBe("keep");
    expect(summary.hasWallpaperImage).toBe(false);
    expect(summary.codeThemeDark).toBe("vscode");
  });

  test("wallpaper: null 表示移除", () => {
    expect(summarizeThemeFile({ ...base, wallpaper: null }).wallpaper).toBe(
      "remove",
    );
  });

  test("overrides 原样透出（surface/card/codeSurface/accent）", () => {
    const withRoles: ThemeFile = {
      ...base,
      theme: {
        ...base.theme,
        overrides: {
          light: {
            ...base.theme.overrides!.light!,
            surface: "#e8e4d8",
            card: "#fffdf7",
            codeSurface: "#eee9dc",
            accent: "#8f6b0d",
          },
          dark: { ...base.theme.overrides!.dark! },
        },
      },
    };
    const summary = summarizeThemeFile(withRoles);
    expect(summary.overrides.light.surface).toBe("#e8e4d8");
    expect(summary.overrides.light.card).toBe("#fffdf7");
    expect(summary.overrides.light.codeSurface).toBe("#eee9dc");
    expect(summary.overrides.light.accent).toBe("#8f6b0d");
  });
});

describe("themeFileHardErrors", () => {
  test("正文对比度低于 4.5:1 返回硬错误", () => {
    const low: ThemeFile = {
      ...base,
      theme: {
        ...base.theme,
        overrides: {
          light: { background: "#ffffff", foreground: "#eeeeee" },
          dark: {},
        },
      },
    };
    const errors = themeFileHardErrors(low);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("light mode body contrast");
    expect(themeFileHardErrors(base)).toEqual([]);
  });
});

describe("themeFileWarnings", () => {
  test("正常对比度不产生警告", () => {
    expect(themeFileWarnings(base)).toEqual([]);
  });

  test("正文/背景太接近时产生可读性警告", () => {
    const low: ThemeFile = {
      ...base,
      theme: {
        ...base.theme,
        overrides: {
          light: { background: "#ffffff", foreground: "#eeeeee" },
          dark: { background: "#000000", foreground: "#111111" },
        },
        accentCustom: null,
      },
    };
    const warnings = themeFileWarnings(low);
    expect(warnings.some((w) => w.includes("light mode body contrast"))).toBe(true);
    expect(warnings.some((w) => w.includes("dark mode body contrast"))).toBe(true);
  });

  test("低透明度 + 高遮罩的壁纸给出浑浊警告", () => {
    const muddy: ThemeFile = {
      ...base,
      wallpaper: {
        enabled: true,
        opacity: 30,
        blur: 10,
        dim: 55,
        mode: "both",
        targets: ["chat", "sidebar", "pages"],
      },
    };
    const warnings = themeFileWarnings(muddy);
    expect(warnings.some((w) => w.includes("wallpaper opacity is 30%"))).toBe(true);
    expect(warnings.some((w) => w.includes("muddy"))).toBe(true);
  });

  test("仅单模式生效的壁纸给出警告（防止用户以为壁纸丢了）", () => {
    const darkOnly: ThemeFile = {
      ...base,
      wallpaper: {
        enabled: true,
        opacity: 90,
        blur: 0,
        dim: 25,
        mode: "dark",
        targets: ["chat", "sidebar", "pages"],
      },
    };
    const warnings = themeFileWarnings(darkOnly);
    expect(warnings.some((w) => w.includes("wallpaper mode is dark-only"))).toBe(true);
    expect(themeFileWarnings(base)).toEqual([]);
  });

  test("文楷/楷体作为 UI 字体给出可读性警告", () => {
    const calligraphy: ThemeFile = {
      ...base,
      typography: { ...base.typography!, uiFont: "wenkai" },
    };
    const warnings = themeFileWarnings(calligraphy);
    expect(warnings.some((w) => w.includes("calligraphic face"))).toBe(true);
  });

  test("surface 与正文对比度过低给出警告", () => {
    const flat: ThemeFile = {
      ...base,
      theme: {
        ...base.theme,
        overrides: {
          light: {
            ...base.theme.overrides!.light!,
            surface: "#24463a",
          },
          dark: { ...base.theme.overrides!.dark! },
        },
      },
    };
    const warnings = themeFileWarnings(flat);
    expect(warnings.some((w) => w.includes("shell/sidebar contrast"))).toBe(true);
  });
});

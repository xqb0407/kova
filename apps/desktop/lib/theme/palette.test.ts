import { describe, expect, test } from "bun:test";

import {
  BOOT_CACHE_VERSION,
  buildBootCache,
  resolveBaseColors,
  resolveFonts,
  resolveTheme,
  wallpaperVeil,
  type ThemeInput,
} from "./palette";
import { adaptAccent } from "./color";

const base: ThemeInput = {
  themePreset: "kova",
  themeOverrides: { light: {}, dark: {} },
  accent: "default",
  accentCustom: null,
  contrast: 50,
  radius: null,
  fontFamily: "default",
  codeFontFamily: "theme",
  wallpaper: null,
};

const theme = (patch: Partial<ThemeInput> = {}) =>
  resolveTheme({ ...base, ...patch }, "light");

describe("resolveBaseColors", () => {
  test("默认预设：白底黑字", () => {
    expect(resolveBaseColors(base, "light")).toEqual({
      background: "#ffffff",
      foreground: "#171717",
    });
  });

  test("自定义覆盖优先，非法值忽略", () => {
    const input = {
      ...base,
      themeOverrides: {
        light: { background: "#101010", foreground: "nope" },
        dark: {},
      },
    };
    expect(resolveBaseColors(input, "light")).toEqual({
      background: "#101010",
      foreground: "#171717",
    });
  });
});

describe("resolveTheme", () => {
  test("surface/card/codeSurface 与每模式 accent 覆盖生效", () => {
    const tokens = resolveTheme(
      {
        ...base,
        themeOverrides: {
          light: {
            surface: "#112233",
            card: "#223344",
            codeSurface: "#334455",
            accent: "#7c5cff",
          },
          dark: {},
        },
      },
      "light",
    );
    expect(tokens["--surface"]).toBe("#112233");
    expect(tokens["--sidebar"]).toBe("#112233");
    expect(tokens["--popover"]).toBe("#112233");
    expect(tokens["--card"]).toBe("#223344");
    expect(tokens["--code-surface"]).toBe("#334455");
    expect(tokens["--primary"]).toBe(
      adaptAccent("#7c5cff", "light") ?? "#7c5cff",
    );
  });

  test("默认主题保持单色强调：primary = 前景、primary-foreground = 背景", () => {
    const tokens = theme();
    expect(tokens["--background"]).toBe("#ffffff");
    expect(tokens["--foreground"]).toBe("#171717");
    expect(tokens["--primary"]).toBe("#171717");
    expect(tokens["--primary-foreground"]).toBe("#ffffff");
  });

  test("派生表面色用 foreground/background 的 color-mix", () => {
    const light = resolveTheme(base, "light");
    expect(light["--muted"]).toBe(
      "color-mix(in oklab, var(--foreground) 3.5%, #ffffff)",
    );
    expect(light["--card"]).toBe(
      "color-mix(in oklab, var(--foreground) 0%, #ffffff)",
    );
    const dark = resolveTheme(base, "dark");
    expect(dark["--muted"]).toBe(
      "color-mix(in oklab, var(--foreground) 14.8%, #0a0a0a)",
    );
    expect(dark["--card"]).toBe(
      "color-mix(in oklab, var(--foreground) 7.1%, #0a0a0a)",
    );
  });

  test("对比度缩放表面比例（50 = 1.0，100 = 1.6，0 = 0.4）", () => {
    const high = resolveTheme({ ...base, contrast: 100 }, "light");
    expect(high["--muted"]).toContain("5.6%");
    const low = resolveTheme({ ...base, contrast: 0 }, "light");
    expect(low["--muted"]).toContain("1.4%");
  });

  test("自定义强调色：primary 用自定义色，文字走反色（浅色底白字）", () => {
    const tokens = resolveTheme({ ...base, accentCustom: "#ff0000" }, "light");
    expect(tokens["--primary"]).toBe("#ff0000");
    expect(tokens["--primary-foreground"]).toBe("#ffffff");
    expect(tokens["--ring"]).toBe("#ff0000");
  });

  test("彩色预设强调色在浅色下用反色文字，不再落成黑字", () => {
    // 苔原浅色 accent #3d8a45：旧 readableTextOn 会按亮度判成 #111
    const moss = resolveTheme({ ...base, themePreset: "moss" }, "light");
    expect(moss["--primary"]).toBe("#3d8a45");
    expect(moss["--primary-foreground"]).toBe("#ffffff");
    const def = resolveTheme({ ...base, themePreset: "default" }, "light");
    expect(def["--primary-foreground"]).toBe("#ffffff");
    // 深色底上亮强调色仍走深色反色文字
    const mossDark = resolveTheme({ ...base, themePreset: "moss" }, "dark");
    expect(mossDark["--primary-foreground"]).toBe("#151b17");
  });

  test("过浅的自定义强调色仍回落黑白选字，避免白字压亮黄", () => {
    const yellow = resolveTheme({ ...base, accentCustom: "#ffd700" }, "light");
    expect(yellow["--primary-foreground"]).toBe("#111");
  });

  test("表单域底色 --field 按 popover 混前景派生（不再依赖 muted）", () => {
    const light = resolveTheme({ ...base, themePreset: "moss" }, "light");
    expect(light["--field"]).toBe(
      "color-mix(in srgb, var(--foreground) 4%, var(--popover))",
    );
    const dark = resolveTheme({ ...base, themePreset: "moss" }, "dark");
    expect(dark["--field"]).toBe(
      "color-mix(in srgb, var(--foreground) 12%, var(--popover))",
    );
    // 壁纸未覆盖区域的回落面板色也走主题令牌，便于首帧缓存/主题导出一致
    expect(light["--surface-strong"]).toBe(
      "color-mix(in oklab, var(--surface) 94%, var(--foreground))",
    );
    expect(light["--surface-soft"]).toBe(
      "color-mix(in oklab, var(--surface-strong) 70%, var(--background))",
    );
  });

  test("命名强调色沿用浅深两档", () => {
    const light = resolveTheme({ ...base, accent: "blue" }, "light");
    const dark = resolveTheme({ ...base, accent: "blue" }, "dark");
    expect(light["--primary"]).toBe("oklch(0.55 0.22 257)");
    expect(dark["--primary"]).toBe("oklch(0.65 0.19 257)");
    expect(light["--ring"]).toBe("oklch(0.62 0.19 257)");
  });

  test("壁纸只作用于聊天卡片，不改变全局底色", () => {
    const tokens = resolveTheme(base, "light");
    expect(tokens["--background"]).toBe("#ffffff");
    expect(tokens["--card"]).toBe(
      "color-mix(in oklab, var(--foreground) 0%, #ffffff)",
    );
  });

  test("圆角：显式值优先，否则跟随预设", () => {
    expect(resolveTheme({ ...base, radius: 16 }, "light")["--radius"]).toBe(
      "1rem",
    );
    expect(resolveTheme({ ...base }, "light")["--radius"]).toBe("0.625rem");
    expect(
      resolveTheme({ ...base, themePreset: "paper" }, "light")["--radius"],
    ).toBe("0.375rem");
  });

  test("主题字体配对通过 --app-font-* 输出", () => {
    const tokens = resolveTheme({ ...base, themePreset: "paper" }, "light");
    // paper 预设改走系统衬线链（思源宋体已移出随包字体）
    expect(tokens["--app-font-sans"]).toContain("Songti SC");
    expect(tokens["--app-font-sans"]).not.toContain("Noto Serif SC");
    expect(tokens["--app-font-mono"]).toContain("Cascadia Mono");
    const harbor = resolveTheme({ ...base, themePreset: "harbor" }, "light");
    expect(harbor["--app-font-mono"]).toContain("Cascadia Mono");
  });

  test("迁移主题带完整色板：surface/panelSolid、链接/标题与语法色落 token", () => {
    const dark = resolveTheme({ ...base, themePreset: "harbor" }, "dark");
    expect(dark["--background"]).toBe("#121a26");
    expect(dark["--surface"]).toBe("#0b1018");
    expect(dark["--sidebar"]).toBe("#0b1018");
    expect(dark["--popover"]).toBe("#0b1018");
    expect(dark["--card"]).toContain("color-mix");
    expect(dark["--foreground"]).toBe("#dbe4f0");
    expect(dark["--primary"]).toBe("#5b9cf2");

    const light = resolveTheme({ ...base, themePreset: "harbor" }, "light");
    expect(light["--background"]).toBe("#ffffff");
    expect(light["--surface"]).toBe("#eef2f7");
    expect(light["--sidebar"]).toBe("#eef2f7");
    expect(light["--popover"]).toBe("#eef2f7");
    expect(light["--card"]).toContain("color-mix");
    expect(light["--primary"]).toBe("#2f6fd0");
  });

  test("Markdown 专用色不再输出 token（保持 Kova 原有 Markdown 配色）", () => {
    const tokens = resolveTheme({ ...base, themePreset: "harbor" }, "light");
    expect(tokens["--link"]).toBeUndefined();
    expect(tokens["--markdown-heading"]).toBeUndefined();
    expect(tokens["--syntax-keyword"]).toBeUndefined();
  });

  test("用户覆盖背景后，迁移主题的侧栏表面不再停在预设 surface", () => {
    const tokens = resolveTheme(
      {
        ...base,
        themePreset: "harbor",
        themeOverrides: { light: { background: "#101010" }, dark: {} },
      },
      "light",
    );
    expect(tokens["--background"]).toBe("#101010");
    expect(tokens["--sidebar"]).toContain("color-mix");
    expect(tokens["--surface"]).toContain("color-mix");
  });
});

describe("resolveFonts", () => {
  test("跟随主题时取预设字体，自定义后以其为准", () => {
    expect(resolveFonts({ ...base, themePreset: "harbor" }).ui).toBe("default");
    expect(
      resolveFonts({ ...base, themePreset: "harbor", fontFamily: "serif" }).ui,
    ).toBe("serif");
    // paper 预设改走系统衬线（无字重补偿）；500 补偿改用显式思源黑体验证
    expect(resolveFonts({ ...base, themePreset: "paper" }).weight).toBeNull();
    expect(resolveFonts({ ...base, fontFamily: "noto-sans-sc" }).weight).toBe(
      500,
    );
    expect(resolveFonts(base).weight).toBeNull();
  });
});

describe("wallpaperVeil", () => {
  test("强度越高，卡片底色越薄", () => {
    expect(wallpaperVeil(100)).toBe("50%");
    expect(wallpaperVeil(20)).toBe("80.4%");
    expect(wallpaperVeil(120)).toBe("50%");
    expect(wallpaperVeil(-10)).toBe("88%");
  });
});

describe("buildBootCache", () => {
  test("同时缓存两套模式与非令牌字段", () => {
    const cache = buildBootCache({
      ...base,
      contrast: 60,
      fontSize: "17px",
      chatFontSize: "16px",
      chatLineHeight: "26px",
      chatWidth: 64,
      wallpaper: {
        enabled: true,
        opacity: 80,
        blur: 12,
        dim: 30,
        mode: "light",
        targets: ["chat", "sidebar"],
      },
    });
    expect(cache.v).toBe(BOOT_CACHE_VERSION);
    expect(cache.light["--background"]).toBe("#ffffff");
    expect(cache.dark["--background"]).toBe("#0a0a0a");
    expect(cache.fontSize).toBe("17px");
    expect(cache.chatFontSize).toBe("16px");
    expect(cache.chatLineHeight).toBe("26px");
    expect(cache.chatWidth).toBe("64rem");
    expect(cache.wallpaper?.mode).toBe("light");
    expect(cache.wallpaper?.targets).toEqual(["chat", "sidebar"]);
    expect(cache.wallpaper?.vars["--wallpaper-blur"]).toBe("12px");
    expect(cache.wallpaper?.vars["--wallpaper-dim"]).toBe("0.3");
    expect(cache.wallpaper?.vars["--wallpaper-veil"]).toBe("57.6%");
  });

  test("随包壁纸 URL 进缓存 img，dataURL 与非法串不进（预绘制 url() 注入防线）", () => {
    const withWallpaper = (wallpaperImage: string | null) =>
      buildBootCache({
        ...base,
        fontSize: null,
        chatFontSize: "15px",
        chatLineHeight: "24px",
        chatWidth: 60,
        wallpaper: {
          enabled: true,
          opacity: 100,
          blur: 0,
          dim: 0,
          mode: "both",
          targets: ["chat", "sidebar", "pages"],
        },
        wallpaperImage,
      }).wallpaper;

    expect(withWallpaper("/wallpapers/china-ink.svg")?.img).toBe(
      "/wallpapers/china-ink.svg",
    );
    // 用户壁纸 dataURL 不进缓存（预绘制读 localStorage）
    expect(
      withWallpaper("data:image/webp;base64,UklGRg==")?.img,
    ).toBeUndefined();
    // 非站内路径 / 带 url() 逃逸字符的串一律拒绝
    expect(withWallpaper("https://evil.example/x.svg")?.img).toBeUndefined();
    expect(withWallpaper('/x"));a{behavior:url(evil)}')?.img).toBeUndefined();
  });

  test("对话宽度：100 输出平铺，其余输出 rem 上限", () => {
    const at = (chatWidth: number) =>
      buildBootCache({
        ...base,
        fontSize: null,
        chatFontSize: "15px",
        chatLineHeight: "24px",
        chatWidth,
      }).chatWidth;
    expect(at(100)).toBe("100%");
    expect(at(60)).toBe("60rem");
    expect(at(999)).toBe("100%");
    expect(at(10)).toBe("40rem");
  });
});

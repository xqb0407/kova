import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  deleteUserTheme,
  findUserTheme,
  listUserThemes,
  MAX_THEME_IMAGE_CHARS,
  normalizeThemeName,
  resetUserThemesForTest,
  saveUserTheme,
  USER_THEMES_KEY,
} from "./user-themes";

const memory = new Map<string, string>();
let failWrites = false;
const fakeWindow = {
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failWrites) throw new Error("QuotaExceededError");
      memory.set(key, value);
    },
    removeItem: (key: string) => memory.delete(key),
  },
  addEventListener: () => {},
  removeEventListener: () => {},
};
(globalThis as unknown as { window: unknown }).window = fakeWindow;

const validFile = {
  format: "kova-theme",
  version: 1,
  name: "旧名字会被工具覆盖",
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

beforeEach(() => {
  memory.clear();
  failWrites = false;
  resetUserThemesForTest();
});

afterAll(() => {
  resetUserThemesForTest();
});

describe("normalizeThemeName", () => {
  test("压空白、去首尾、限长", () => {
    expect(normalizeThemeName("  圣  诞  主题  ")).toBe("圣 诞 主题");
    expect(normalizeThemeName("")).toBe("");
    expect(normalizeThemeName("x".repeat(120)).length).toBe(80);
  });
});

describe("saveUserTheme", () => {
  test("合法主题保存后可列出、按名/按 id 查找，file.name 同步", () => {
    const result = saveUserTheme({ name: "圣诞主题", file: validFile });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.theme.name).toBe("圣诞主题");
    expect(result.theme.file.name).toBe("圣诞主题");
    expect(listUserThemes()).toHaveLength(1);
    expect(findUserTheme("圣诞主题")?.id).toBe(result.theme.id);
    expect(findUserTheme(result.theme.id)?.name).toBe("圣诞主题");
  });

  test("同名不覆盖，overwrite=true 替换并保留 id", () => {
    const first = saveUserTheme({ name: "圣诞主题", file: validFile });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const duplicate = saveUserTheme({ name: "圣诞主题", file: validFile });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe("theme-exists");

    const replaced = saveUserTheme({
      name: "圣诞主题",
      file: {
        ...validFile,
        theme: { ...validFile.theme, contrast: 61 },
      },
      overwrite: true,
    });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.replaced).toBe(true);
    expect(replaced.theme.id).toBe(first.theme.id);
    expect(replaced.theme.file.theme.contrast).toBe(61);
    expect(listUserThemes()).toHaveLength(1);
  });

  test("schema 不合法：拒绝且不落库", () => {
    const result = saveUserTheme({
      name: "坏主题",
      file: {
        ...validFile,
        theme: {
          ...validFile.theme,
          overrides: { light: { background: "red" } },
        },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("schema");
    expect(listUserThemes()).toHaveLength(0);
  });

  test("缺 format/version 时工具补齐；显式写错则拒绝", () => {
    const { format: _format, version: _version, ...bare } = validFile;
    const ok = saveUserTheme({ name: "裸文件", file: bare });
    expect(ok.ok).toBe(true);

    const wrong = saveUserTheme({
      name: "错版本",
      file: { ...validFile, version: 99 },
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.code).toBe("schema");
  });

  test("单主题壁纸图超过主题库上限：拒绝且不落库", () => {
    const image = `data:image/webp;base64,${"A".repeat(MAX_THEME_IMAGE_CHARS)}`;
    const result = saveUserTheme({
      name: "大图主题",
      file: {
        ...validFile,
        wallpaper: {
          enabled: true,
          opacity: 100,
          blur: 0,
          dim: 20,
          mode: "both",
          targets: ["chat"],
          image,
        },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("image-too-large");
    expect(listUserThemes()).toHaveLength(0);
  });

  test("写入配额失败：返回 quota 且不保留半截列表", () => {
    failWrites = true;
    const result = saveUserTheme({ name: "圣诞主题", file: validFile });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("quota");
    failWrites = false;
    expect(listUserThemes()).toHaveLength(0);
  });

  test("存储里损坏的条目被丢弃，合法条目保留", () => {
    saveUserTheme({ name: "圣诞主题", file: validFile });
    const raw = JSON.parse(memory.get(USER_THEMES_KEY)!) as {
      themes: unknown[];
    };
    raw.themes.push({ name: "坏数据", file: { format: "nope" } });
    memory.set(USER_THEMES_KEY, JSON.stringify(raw));
    resetUserThemesForTest();
    // reset 会清 key；重新放回去
    memory.set(USER_THEMES_KEY, JSON.stringify(raw));
    const themes = listUserThemes();
    expect(themes).toHaveLength(1);
    expect(themes[0]!.name).toBe("圣诞主题");
  });
});

describe("deleteUserTheme", () => {
  test("按名删除；不存在返回 not-found", () => {
    saveUserTheme({ name: "圣诞主题", file: validFile });
    const removed = deleteUserTheme("圣诞主题");
    expect(removed.ok).toBe(true);
    expect(listUserThemes()).toHaveLength(0);

    const missing = deleteUserTheme("不存在");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("not-found");
  });
});

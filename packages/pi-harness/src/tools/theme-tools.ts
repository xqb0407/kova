/**
 * 应用外观主题工具（theme_get / theme_create / theme_update / theme_apply /
 * theme_delete）。
 *
 * schema 留本侧，执行经 hostdb（hostThemeCall, kind="theme"）转到 Electron
 * 主进程 theme-agent.ts，再由它请求渲染层 theme-agent-bridge 读写 ui.prefs /
 * ui.themes / 壁纸。主题格式复用 kova-theme v1（serialize.ts 的 zod 白名单），
 * 创建/修改时的强校验发生在渲染层；本侧只做参数收集与错误转译。
 *
 * 注册门控见 theme-skill.ts：内置 app-theme 技能已 seed 且本线程 use_skill
 * 加载过才注入；execute 内再校验一次，防轮中禁用/技能文件变化后的旧工具表。
 */
import { bool, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { SandboxPlan } from "pi-sandbox";
import { hostThemeCall } from "../storage/hostdb";
import { themeToolsAllowed } from "./theme-skill";

/** 与 tools.ts textResult 同形（AgentToolResult.details 必填） */
const textResult = (text: string, details?: unknown) => ({
  content: [{ type: "text" as const, text }],
  details,
});

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text: `错误：${text}` }],
    details: { error: text },
  };
}

/** host 侧统一信封：渲染层校验/执行失败也走 data 而不是异常，模型能读到字段。 */
type ThemeAgentResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

export type ThemeToolsInput = {
  cwd: string;
  threadId: string;
  /** buildTools 构建时的附加目录快照；目录变化会重建工具表。 */
  externalDirs: readonly string[];
  getSandboxPlan?: () => Promise<SandboxPlan | null> | SandboxPlan | null;
};

/**
 * 一次工具调用的公共前半段：技能二次校验 → host RPC → 信封解码。
 * 失败返回可直接交给模型的文本错误。
 */
async function runThemeAction<T>(
  input: ThemeToolsInput,
  action: "get" | "create" | "update" | "apply" | "delete",
  payload: Record<string, unknown>,
): Promise<{ ok: true; data: T } | { ok: false; text: string }> {
  if (
    !themeToolsAllowed({
      cwd: input.cwd,
      externalDirs: input.externalDirs,
      threadId: input.threadId,
    })
  ) {
    return {
      ok: false,
      text:
        "The app-theme skill is no longer active for this conversation. " +
        "Load it with use_skill before calling theme_* tools.",
    };
  }
  try {
    const result = await hostThemeCall<ThemeAgentResult<T>>(action, payload);
    if (!result || result.ok !== true) {
      return {
        ok: false,
        text: result?.error ?? "Theme host returned no result.",
      };
    }
    return { ok: true, data: result.data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      text:
        `Theme surface unavailable: ${message}. ` +
        "Do not retry blindly; tell the user the desktop appearance surface could not be reached.",
    };
  }
}

function jsonResult(data: unknown) {
  return textResult(JSON.stringify(data, null, 2), data);
}

export function buildThemeTools(input: ThemeToolsInput): AgentTool[] {
  return [
    {
      name: "theme_get",
      label: "Theme Get",
      description:
        "Read Kova's current appearance (theme preset, light/dark mode, accent, overrides, " +
        "contrast, radius, fonts, chat width, code themes, wallpaper summary), the valid " +
        "catalog (presets/accents/fonts/ranges) and the saved named themes. Call this before " +
        "creating or applying a theme; do not guess preset or font ids. Read-only.",
      parameters: obj({}),
      execute: async () => {
        const result = await runThemeAction(input, "get", {});
        return result.ok ? jsonResult(result.data) : errorResult(result.text);
      },
    },
    {
      name: "theme_create",
      label: "Theme Create",
      description:
        "Validate a full kova-theme v1 object and save it as a named appearance theme. " +
        "Validation is strict (whitelisted fields, #RRGGBB colors, enum ids, ranges); a failed " +
        "validation saves nothing and returns the field path. This does not apply the theme — " +
        "call theme_apply with the same name afterwards. The app-theme skill documents the " +
        "format. Use wallpaperImagePath to attach a local png/jpeg/webp image, or " +
        "useCurrentWallpaper to copy the active wallpaper into the theme. Omit wallpaper to " +
        "keep the user's wallpaper when the theme is applied.",
      parameters: obj({
        name: str({
          description:
            "User-visible theme name, 1–80 characters. Saved themes are listed in 设置 → 外观 → 我的主题.",
        }),
        file: unknown({
          description:
            "Full kova-theme v1 object: { format?, version?, theme: { preset, overrides?, accent?, " +
            "accentCustom?, contrast?, radius? }, typography?, layout?, code?, wallpaper?, decorations? }. " +
            "A JSON string of that object is also accepted; only whitelisted schema fields are valid.",
        }),
        wallpaperImagePath: opt(
          str({
            description:
              "Optional workspace-relative or absolute path to a png/jpeg/webp image to use as " +
              "the theme wallpaper. The app reads it under the current sandbox read rules, " +
              "resizes it to at most 2560px and stores a compressed webp with the theme. " +
              "Do not pass remote URLs.",
          }),
        ),
        useCurrentWallpaper: opt(
          bool({
            description:
              "Copy the currently active wallpaper image into the saved theme. Use when the " +
              "user wants to save their current look. Fails if no wallpaper is set.",
          }),
        ),
        overwrite: opt(
          bool({
            description:
              "Replace an existing saved theme with the same name. Ask the user before setting this.",
          }),
        ),
      }),
      execute: async (_id, params) => {
        const p = params as {
          name?: unknown;
          file?: unknown;
          wallpaperImagePath?: unknown;
          useCurrentWallpaper?: unknown;
          overwrite?: unknown;
        };
        const name = typeof p.name === "string" ? p.name.trim() : "";
        if (!name) return errorResult("theme_create: name is required.");
        const sandbox = await input.getSandboxPlan?.();
        const result = await runThemeAction(input, "create", {
          name,
          file: p.file,
          ...(typeof p.wallpaperImagePath === "string" && p.wallpaperImagePath.trim()
            ? { wallpaperImagePath: p.wallpaperImagePath.trim() }
            : {}),
          ...(p.useCurrentWallpaper === true ? { useCurrentWallpaper: true } : {}),
          ...(p.overwrite === true ? { overwrite: true } : {}),
          cwd: input.cwd,
          sandbox: sandbox ?? null,
        });
        return result.ok ? jsonResult(result.data) : errorResult(result.text);
      },
    },
    {
      name: "theme_update",
      label: "Theme Update",
      description:
        "Modify an existing saved theme with a PARTIAL kova-theme object — sections and roles " +
        "you provide are merged into the saved theme; omitted fields keep their current values. " +
        "Per-override keys accept null to clear (e.g. overrides.light.accent: null falls back to " +
        "accentCustom). wallpaper/decorations: omit to keep, null to remove, object to replace. " +
        "The theme must already exist (use theme_create for new themes). Validation and the " +
        "readability check run on the merged result. This does not apply the theme — call " +
        "theme_apply afterwards if the theme is currently in use.",
      parameters: obj({
        name: str({
          description:
            "Saved theme name from theme_get (case-insensitive). Must already exist.",
        }),
        file: opt(
          unknown({
            description:
              "Partial kova-theme v1 object to merge: { theme?: { preset?, overrides?, accent?, " +
              "accentCustom?, contrast?, radius? }, typography?, layout?, code?, wallpaper?, " +
              "decorations? }. Omit fields you want to keep unchanged. A JSON string is also accepted.",
          }),
        ),
        wallpaperImagePath: opt(
          str({
            description:
              "Optional path to a new png/jpeg/webp wallpaper image for this theme; the app " +
              "reads it under the current sandbox read rules and stores a compressed webp.",
          }),
        ),
        useCurrentWallpaper: opt(
          bool({
            description: "Copy the currently active wallpaper image into this theme.",
          }),
        ),
      }),
      execute: async (_id, params) => {
        const p = params as {
          name?: unknown;
          file?: unknown;
          wallpaperImagePath?: unknown;
          useCurrentWallpaper?: unknown;
        };
        const name = typeof p.name === "string" ? p.name.trim() : "";
        if (!name) return errorResult("theme_update: name is required.");
        const sandbox = await input.getSandboxPlan?.();
        const result = await runThemeAction(input, "update", {
          name,
          ...(p.file !== undefined ? { file: p.file } : {}),
          ...(typeof p.wallpaperImagePath === "string" && p.wallpaperImagePath.trim()
            ? { wallpaperImagePath: p.wallpaperImagePath.trim() }
            : {}),
          ...(p.useCurrentWallpaper === true ? { useCurrentWallpaper: true } : {}),
          cwd: input.cwd,
          sandbox: sandbox ?? null,
        });
        return result.ok ? jsonResult(result.data) : errorResult(result.text);
      },
    },
    {
      name: "theme_apply",
      label: "Theme Apply",
      description:
        "Apply a saved named theme to the desktop window (colors, typography, layout, code " +
        "theme and — when the theme carries one — the wallpaper). This persists the change. " +
        "Call theme_get first to find the exact saved name. Applying a theme never deletes it. " +
        "This targets the desktop Electron window; a remote web client keeps its own appearance. " +
        "The theme defines both light and dark palettes; pass mode only when the user wants to " +
        "switch Kova's current light/dark setting too.",
      parameters: obj({
        name: str({
          description: "Saved theme name from theme_get (case-insensitive).",
        }),
        mode: opt(
          str({
            description:
              "Optional light/dark mode to switch to after applying: system, light or dark. " +
              "Omit to keep the user's current mode.",
          }),
        ),
      }),
      execute: async (_id, params) => {
        const p = params as { name?: unknown; mode?: unknown };
        const name = String(p.name ?? "").trim();
        if (!name) return errorResult("theme_apply: name is required.");
        const result = await runThemeAction(input, "apply", {
          name,
          ...(typeof p.mode === "string" && p.mode.trim()
            ? { mode: p.mode.trim() }
            : {}),
        });
        return result.ok ? jsonResult(result.data) : errorResult(result.text);
      },
    },
    {
      name: "theme_delete",
      label: "Theme Delete",
      description:
        "Delete a saved named appearance theme. The current appearance is not changed. Use " +
        "only when the user explicitly asks to remove the theme; this needs user approval.",
      parameters: obj({
        name: str({
          description: "Saved theme name from theme_get (case-insensitive).",
        }),
      }),
      execute: async (_id, params) => {
        const name = String((params as { name?: unknown }).name ?? "").trim();
        if (!name) return errorResult("theme_delete: name is required.");
        const result = await runThemeAction(input, "delete", { name });
        return result.ok ? jsonResult(result.data) : errorResult(result.text);
      },
    },
  ];
}

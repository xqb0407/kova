/**
 * 应用外观主题桥（主进程侧）。
 *
 * theme_* 工具的配置事实源在渲染层 localStorage（ui.prefs / ui.themes /
 * 壁纸图），主进程不能直接读写，所以这条链路是：
 *
 *   sidecar host_query(kind="theme")
 *     → data.ts dispatch
 *     → runThemeAgent(action, payload)
 *     → main window webContents "kova-event" { event: "theme-agent-request" }
 *     → 渲染层 theme-agent-bridge
 *     → window.kovaHost.invoke("theme_agent_result", { requestId, ... })
 *     → pending map 配对后把结果回给 sidecar
 *
 * 安全边界：
 * - 只把请求发给 main 窗口；只接受该 webContents 的回执（别的渲染页伪造
 *   requestId 也会被 sender 校验拒绝）。
 * - 壁纸图片路径走 read 工具的同一套 sandbox 裁决（assertReadAllowed），
 *   只支持 png/jpeg/webp，原始文件 ≤6MB，dataURL ≤8MB；不接受远程 URL。
 * - 超时/窗口销毁都会清理 pending，不留悬挂 Promise。
 */
import { BrowserWindow, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolveToolPath } from "pi-sandbox";
import type { CmdCtx } from "./ipc";
import { getWindow } from "./ipc";
import { parseSandboxPlan } from "./sandbox";
import { assertReadAllowed } from "./sandbox/path-guard";
import { parseThemeFileValue } from "./theme-file-input";
import { logWarn } from "./logging";

const THEME_AGENT_TIMEOUT_MS = 15_000;
const MAX_RAW_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_DATA_URL_CHARS = 8_000_000;

export type ThemeAgentAction = "get" | "create" | "update" | "apply" | "delete";

export type ThemeAgentResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string; code?: string };

type Pending = {
  requestId: string;
  senderId: number;
  sender: WebContents;
  resolve: (result: ThemeAgentResult) => void;
  timer: ReturnType<typeof setTimeout>;
  onDestroy: () => void;
};

const pending = new Map<string, Pending>();

function isThemeAction(value: unknown): value is ThemeAgentAction {
  return (
    value === "get" ||
    value === "create" ||
    value === "update" ||
    value === "apply" ||
    value === "delete"
  );
}

function targetWindow(): BrowserWindow {
  const win =
    getWindow("main") ??
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
  if (!win || win.isDestroyed()) {
    throw new Error(
      "no desktop window is available for the appearance theme surface",
    );
  }
  return win;
}

/** PNG / JPEG / WebP magic bytes；不认扩展名，避免把任意文件当图片塞进主题。 */
function imageMimeOf(buf: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把 wallpaperImagePath 读成 dataURL。create 注入 file.wallpaper.image；
 * update 的 file 可能是部分对象甚至缺省，所以把 dataURL 挂在
 * payload.wallpaperImageDataUrl 上，由渲染层合并进现有主题的壁纸配置。
 */
function readWallpaperImage(
  payload: Record<string, unknown>,
): { dataUrl: string } {
  const rawPath =
    typeof payload.wallpaperImagePath === "string"
      ? payload.wallpaperImagePath.trim()
      : "";
  if (!rawPath) return { dataUrl: "" };

  const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
  const plan = parseSandboxPlan(payload.sandbox);
  assertReadAllowed(plan, cwd, rawPath);
  const abs = resolveToolPath(cwd, rawPath);

  let stat;
  try {
    stat = statSync(abs);
  } catch (err) {
    throw new Error(
      `wallpaper image not found: ${rawPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!stat.isFile()) throw new Error(`wallpaper path is not a file: ${rawPath}`);
  if (stat.size > MAX_RAW_IMAGE_BYTES) {
    throw new Error(
      `wallpaper image is too large (${(stat.size / 1024 / 1024).toFixed(1)}MB; max 6MB). ` +
        "Resize or compress it first.",
    );
  }

  const buf = readFileSync(abs);
  const mime = imageMimeOf(buf);
  if (!mime) {
    throw new Error(
      "wallpaper image must be PNG, JPEG or WebP (magic bytes could not be recognized)",
    );
  }
  const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
  if (dataUrl.length > MAX_DATA_URL_CHARS) {
    throw new Error(
      "wallpaper image is too large after base64 encoding; resize or compress it first",
    );
  }
  return { dataUrl };
}

/**
 * create：把壁纸 dataURL 注入 file.wallpaper.image。
 * 显式拒绝 image 与 path 同时存在：两种来源混用时行为不可预期。
 */
function withWallpaperImage(
  payload: Record<string, unknown>,
  dataUrl: string,
): Record<string, unknown> {
  if (!dataUrl) return payload;
  const file = parseThemeFileValue(payload.file);
  if (!file) {
    throw new Error(
      "theme_create: file must be a kova-theme object or its JSON string",
    );
  }
  const wallpaper = file.wallpaper;
  if (isRecord(wallpaper) && typeof wallpaper.image === "string" && wallpaper.image) {
    throw new Error(
      "theme_create: pass either wallpaper.image or wallpaperImagePath, not both",
    );
  }

  const nextWallpaper: Record<string, unknown> = isRecord(wallpaper)
    ? { ...wallpaper, image: dataUrl }
    : {
        enabled: true,
        opacity: 100,
        blur: 0,
        dim: 20,
        mode: "both",
        targets: ["chat", "sidebar", "pages"],
        image: dataUrl,
      };

  return { ...payload, file: { ...file, wallpaper: nextWallpaper } };
}

/**
 * 执行一次主题桥请求：sidecar → 主进程 → 渲染层。
 * 返回渲染层的结果信封；超时/无窗口返回可读错误，不抛异常给 dispatch。
 */
export async function runThemeAgent(
  action: unknown,
  rawPayload: unknown,
): Promise<ThemeAgentResult> {
  if (!isThemeAction(action)) {
    return { ok: false, error: `unknown theme action: ${String(action)}` };
  }
  let payload: Record<string, unknown> = isRecord(rawPayload)
    ? { ...rawPayload }
    : {};
  if (action === "create" || action === "update") {
    // file 允许对象或 JSON 字符串：先统一成对象，壁纸路径注入与渲染层
    // schema 校验都按对象处理；无效字符串在这里就返回可读错误。
    // update 的 file 可以缺省（只改壁纸/点缀），不当作错误。
    if (typeof payload.file === "string") {
      const parsed = parseThemeFileValue(payload.file);
      if (!parsed) {
        return {
          ok: false,
          error:
            `${action}: file JSON string is invalid; pass a kova-theme object or valid JSON`,
        };
      }
      payload = { ...payload, file: parsed };
    }
    try {
      const { dataUrl } = readWallpaperImage(payload);
      if (action === "create") {
        payload = withWallpaperImage(payload, dataUrl);
      } else if (dataUrl) {
        // update：壁纸 dataURL 顶层传递，渲染层合并进现有主题的壁纸配置
        payload = { ...payload, wallpaperImageDataUrl: dataUrl };
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let wc: WebContents;
  try {
    wc = targetWindow().webContents;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const requestId = randomUUID();
  return new Promise<ThemeAgentResult>((resolve) => {
    const cleanup = () => {
      const entry = pending.get(requestId);
      if (!entry) return;
      pending.delete(requestId);
      clearTimeout(entry.timer);
      resolve({
        ok: false,
        error: "the desktop window closed before the theme request completed",
      });
    };
    const timer = setTimeout(() => {
      pending.delete(requestId);
      wc.removeListener("destroyed", cleanup);
      resolve({
        ok: false,
        error:
          "the desktop theme surface did not respond within 15s; " +
          "do not retry blindly — check that the main window is alive",
      });
    }, THEME_AGENT_TIMEOUT_MS);
    pending.set(requestId, {
      requestId,
      senderId: wc.id,
      sender: wc,
      resolve,
      timer,
      onDestroy: cleanup,
    });
    wc.once("destroyed", cleanup);
    try {
      wc.send("kova-event", {
        event: "theme-agent-request",
        payload: { requestId, action, payload },
      });
    } catch (err) {
      wc.removeListener("destroyed", cleanup);
      pending.delete(requestId);
      clearTimeout(timer);
      resolve({
        ok: false,
        error: `could not deliver the theme request: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  });
}

/** 渲染层回执命令：只有发起请求的那个 webContents 的回复才会被接受。 */
export function setupThemeAgentCommands(
  register: (name: string, fn: (args: any, ctx: CmdCtx) => any) => void,
): void {
  register("theme_agent_result", (args, ctx) => {
    const requestId = typeof args?.requestId === "string" ? args.requestId : "";
    const entry = pending.get(requestId);
    if (!entry) throw new Error("theme_agent_result: unknown or expired request");
    if (!ctx.sender || ctx.sender.id !== entry.senderId) {
      logWarn(
        `[theme-agent] rejected result from webContents ${ctx.sender?.id ?? "?"} for request ${requestId}`,
      );
      throw new Error("theme_agent_result: sender mismatch");
    }
    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.sender.removeListener("destroyed", entry.onDestroy);
    if (args?.ok === true) {
      entry.resolve({ ok: true, data: args.data ?? null });
    } else {
      const error =
        typeof args?.error === "string" && args.error
          ? args.error
          : "theme request failed";
      const code = typeof args?.code === "string" ? args.code : undefined;
      entry.resolve({ ok: false, error, ...(code ? { code } : {}) });
    }
    return { accepted: true };
  });
}

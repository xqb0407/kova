/** 关于页能力（对齐 about.rs）：打开日志目录/外链、开发者模式（kv 持久化 + 启动恢复）。 */
import { app, BrowserWindow, shell } from "electron";
import { mkdirSync } from "node:fs";
import { appLogDir } from "./paths";
import { kvGet, kvSet, kvDelete } from "./store";
import { emitToWindows } from "./ipc";

export const DEV_KV_KEY = "dev.mode";

/** 仅允许 http(s)/mailto（与 Rust 同款白名单） */
export function openExternal(url: string): null {
  if (!(url.startsWith("https://") || url.startsWith("http://") || url.startsWith("mailto:"))) {
    throw new Error("仅允许打开 http(s)/mailto 链接");
  }
  void shell.openExternal(url);
  return null;
}

export function openLogsDir(): string {
  const dir = appLogDir();
  mkdirSync(dir, { recursive: true });
  void shell.openPath(dir);
  return dir;
}

export function setDevMode(enabled: boolean, sender: Electron.WebContents): null {
  const win = BrowserWindow.fromWebContents(sender);
  if (enabled) {
    win?.webContents.openDevTools({ mode: "detach" });
    kvSet(DEV_KV_KEY, "1");
  } else {
    // 先删键再关窗：devtools-closed 回调查到开关已清便不再重复广播
    kvDelete(DEV_KV_KEY);
    win?.webContents.closeDevTools();
  }
  // 广播给设置页：开关状态是全局的，别的窗口打开着也要跟着变
  emitToWindows("dev-mode-changed", { enabled });
  return null;
}

/**
 * DevTools 窗口被关闭（detach 模式的 X 按钮）时清掉持久化开关。
 *
 * 这是「重启后自动恢复」的唯一知情点：没有它，用户用 DevTools 自己的关闭按钮
 * 关掉控制台，dev.mode 仍是 "1"，下次启动又自动弹出来。退出流程（__quitting）
 * 不清：那是退出整个应用，不是用户要关控制台。
 */
export function watchDevToolsClosed(win: BrowserWindow): void {
  win.webContents.on("devtools-closed", () => {
    if ((win as any).__quitting) return;
    if (kvGet(DEV_KV_KEY) !== "1") return;
    kvDelete(DEV_KV_KEY);
    emitToWindows("dev-mode-changed", { enabled: false });
  });
}

/** 启动恢复：dev 模式开启时自动唤起 DevTools（main 窗口） */
export function restoreDevMode(mainWin: BrowserWindow): void {
  try {
    if (kvGet(DEV_KV_KEY) === "1") mainWin.webContents.openDevTools({ mode: "detach" });
  } catch {
    /* 失败不阻塞启动 */
  }
}

/** 帮助菜单的「开发者控制台」：只开/关当前窗口 DevTools，不直接写 dev.mode。
 *  关掉时由 watchDevToolsClosed 的 devtools-closed 兜底清开关——用户既然关了
 *  控制台，下次启动就不该再自动弹出来。 */
export function toggleDevTools(sender: Electron.WebContents): null {
  const win = BrowserWindow.fromWebContents(sender);
  const wc = win?.webContents;
  if (!wc) return null;
  if (wc.isDevToolsOpened()) wc.closeDevTools();
  else wc.openDevTools({ mode: "detach" });
  return null;
}

export function setupAboutCommands(register: (name: string, fn: (args: any, ctx: any) => any) => void): void {
  register("open_logs_dir", () => openLogsDir());
  register("open_external", (a) => openExternal(String(a.url)));
  register("set_dev_mode", (a, ctx) => setDevMode(Boolean(a.enabled), ctx.sender));
  register("toggle_devtools", (_a, ctx) => toggleDevTools(ctx.sender));
}

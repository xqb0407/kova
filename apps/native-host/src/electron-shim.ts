/**
 * electron 模块替身（由 esbuild alias 替换所有 `from "electron"` / `require("electron")`）。
 *
 * 设计原则：让 apps/electron/main 下的原业务源码 **零修改** 在非 Electron 的 Node 进程里运行。
 *  1. ipcMain.handle/on：只把 handler 存进内存表，WS 桥直接调 `__nativeBridge.dispatchIpc`。
 *     这样 ipc.ts 的 `setupIpc()` 原封不动执行，原文件里的命令参数校验、慢命令统计、
 *     统一错误形状（{ ok:false, error }）全部保留。
 *  2. 虚拟 BrowserWindow / WebContents：一个 WS 客户端连接 = 一个虚拟窗口。
 *     - `webContents.send("kova-event", ...)` / `("kova-channel", ...)` 原样透传到该客户端；
 *     - `ipc.ts` 的 `emitToWindows` / `emitChunkBatch` 遍历 `getAllWindows()` 广播完全照常工作，
 *       连 `pi_watch_sessions` 的按窗口裁剪都直接生效；
 *     - `ctx.sender`（WebContents）支持 EventEmitter（theme-agent 依赖 `wc.once("destroyed")`），
 *       `BrowserWindow.fromWebContents(ctx.sender)` 返回对应虚拟窗口。
 *  3. dialog / Notification / Menu.popup 等需要真人交互的能力：通过 WS 向 GPUI 客户端发送
 *     `kova-host-ui` 请求并等待回执（客户端未实现或超时则按取消处理，绝不挂死）。
 *  4. shell / clipboard / safeStorage 用 Node 系统能力直接实现，确保开外链、开 Finder、复制粘贴、
 *     主密钥钥匙串解包在后端独立可用（即使前端还没连上）。
 */
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { existsSync, readFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createSafeStorage } from "./safe-storage";

type Json = unknown;
type WsSendFn = (win: NativeWindow, channel: string, args: Json[]) => void;
type UiRequestFn = (
  win: NativeWindow | null,
  kind: string,
  payload: Json,
  timeoutMs?: number,
) => Promise<Json>;

let wsSendFn: WsSendFn | null = null;
let uiRequestFn: UiRequestFn | null = null;

export function __configureElectronShim(opts: {
  sendToWindow: WsSendFn;
  uiRequest: UiRequestFn;
}): void {
  wsSendFn = opts.sendToWindow;
  uiRequestFn = opts.uiRequest;
}

/* --------------------------------- app --------------------------------- */

const appEvents = new EventEmitter();
let appName = "Kova";
let appPath = resolve(process.cwd());
const pathMap = new Map<string, string>();
const isPackaged = process.env.KOVA_APP_IS_PACKAGED === "1";

function resolveDefaultPath(name: string): string {
  switch (name) {
    case "home":
      return homedir();
    case "temp":
      return tmpdir();
    case "exe":
      return process.execPath;
    case "appData":
      return process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : process.platform === "win32"
          ? process.env.APPDATA ?? join(homedir(), "AppData", "Roaming")
          : process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
    case "logs":
      return pathMap.get("logs") ?? join(app.getPath("userData"), "logs");
    case "userData":
      return pathMap.get("userData") ?? join(app.getPath("appData"), appName);
    default:
      return pathMap.get(name) ?? join(app.getPath("appData"), appName);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const app: any = {
  get isPackaged() {
    return isPackaged;
  },
  get dock() {
    return null;
  },
  get commandLine() {
    return {
      appendSwitch: (_sw: string, _val?: string) => {},
      hasSwitch: () => false,
      appendArgument: (_arg: string) => {},
    };
  },
  getPath(name: string): string {
    return pathMap.get(name) ?? resolveDefaultPath(name);
  },
  setPath(name: string, value: string): void {
    pathMap.set(name, value);
    try {
      mkdirSync(value, { recursive: true });
    } catch {
      /* ignore */
    }
  },
  getName(): string {
    return appName;
  },
  setName(name: string): void {
    appName = name;
  },
  getAppPath(): string {
    // 指向不含 kovaChannel=dev 的 native-host 目录，packagedChannel() 读到 null
    return appPath;
  },
  setAppPathForNative(dir: string): void {
    appPath = dir;
  },
  getVersion(): string {
    try {
      const pkgPath = join(appPath, "..", "electron", "package.json");
      const doc = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
      if (doc.version) return doc.version;
    } catch {
      /* ignore */
    }
    try {
      const pkg = JSON.parse(
        readFileSync(resolve(dirname(__dirname), "electron", "package.json"), "utf8"),
      ) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch {
      /* ignore */
    }
    return "0.0.0-native";
  },
  isReady(): boolean {
    return true;
  },
  whenReady(): Promise<void> {
    return Promise.resolve();
  },
  on(event: string, listener: (...args: any[]) => void): typeof app {
    appEvents.on(event, listener);
    return app;
  },
  once(event: string, listener: (...args: any[]) => void): typeof app {
    appEvents.once(event, listener);
    return app;
  },
  off(event: string, listener: (...args: any[]) => void): typeof app {
    appEvents.off(event, listener);
    return app;
  },
  removeListener(event: string, listener: (...args: any[]) => void): typeof app {
    appEvents.off(event, listener);
    return app;
  },
  emit(event: string, ...args: any[]): boolean {
    return appEvents.emit(event, ...args);
  },
  requestSingleInstanceLock(): boolean {
    // 真正的数据目录互斥由 instance-lock.ts 负责（原生版不跟 Electron 抢它的 userData 目录锁）
    return true;
  },
  quit(): void {
    const prevented = __nativeBridge.emitAppBeforeQuit();
    if (prevented) return;
    void __nativeBridge.requestQuit(false);
  },
  exit(code = 0): never {
    process.exit(code);
  },
  relaunch(_opts?: unknown): void {
    process.env.KOVA_NATIVE_RELAUNCH = "1";
  },
  disableHardwareAcceleration(): void {},
  getGPUFeatureStatus(): Record<string, string> {
    return { gpu_compositing: "native", webgl: "native", webgl2: "native", video_decode: "unknown" };
  },
  async getGPUInfo(_type?: string): Promise<Record<string, unknown>> {
    return { gpuDevice: [] };
  },
  show(): void {},
  hide(): void {},
  focus(): void {},
  setAppUserModelId(_id: string): void {},
};

/* -------------------------------- ipcMain -------------------------------- */

type IpcHandler = (event: any, ...args: any[]) => any;
const ipcHandlers = new Map<string, IpcHandler>();
const ipcListeners = new Map<string, Set<(...args: any[]) => void>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ipcMain: any = {
  handle(channel: string, listener: IpcHandler): void {
    ipcHandlers.set(channel, listener);
  },
  handleOnce(channel: string, listener: IpcHandler): void {
    ipcHandlers.set(channel, listener);
  },
  on(channel: string, listener: (...args: any[]) => void): typeof ipcMain {
    if (!ipcListeners.has(channel)) ipcListeners.set(channel, new Set());
    ipcListeners.get(channel)!.add(listener);
    return ipcMain;
  },
  removeAllListeners(channel?: string): void {
    if (channel) ipcListeners.delete(channel);
    else ipcListeners.clear();
  },
  removeHandler(channel: string): void {
    ipcHandlers.delete(channel);
  },
};

/* ---------------------------- WebContents / Window ---------------------------- */

let nextWcId = 100;
const allWindows = new Set<NativeWindow>();
const windowsBySenderId = new Map<number, NativeWindow>();
const webContentsById = new Map<number, ShimWebContents>();

type Rect = { x: number; y: number; width: number; height: number };

export class ShimWebContents extends EventEmitter {
  readonly id: number;
  readonly session = sessionDefaultSingleton();
  destroyed = false;
  ownerWin: NativeWindow;
  hostWebContents: ShimWebContents | null = null;

  constructor(owner: NativeWindow) {
    super();
    this.id = ++nextWcId;
    this.ownerWin = owner;
    webContentsById.set(this.id, this);
  }

  send(channel: string, ...args: any[]): void {
    if (this.destroyed) return;
    wsSendFn?.(this.ownerWin, channel, args);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getType(): string {
    return "window";
  }

  getURL(): string {
    return this.ownerWin.url;
  }

  async executeJavaScript(_code: string, _userGesture?: boolean): Promise<unknown> {
    return null;
  }

  async loadURL(url: string): Promise<void> {
    this.ownerWin.url = url;
  }

  focus(): void {}
  blur(): void {}
  undo(): void {}
  redo(): void {}
  cut(): void {}
  copy(): void {}
  paste(): void {}
  selectAll(): void {}
  setZoomFactor(_f: number): void {}
  setZoomLevel(_l: number): void {}
  close(): void {}
  openDevTools(): void {}
  closeDevTools(): void {}
  isDevToolsOpened(): boolean {
    return false;
  }

  _markDestroyed(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("destroyed");
    windowsBySenderId.delete(this.id);
    webContentsById.delete(this.id);
  }
}

export class NativeWindow extends EventEmitter {
  readonly webContents: ShimWebContents;
  label = "main";
  destroyed = false;
  visible = true;
  minimized = false;
  maximized = false;
  fullscreen = false;
  focused = true;
  url = "app://kova-native";
  bounds: Rect = { x: 0, y: 0, width: 1280, height: 840 };
  backgroundColor = "#ffffffff";

  constructor(opts?: { x?: number; y?: number; width?: number; height?: number }) {
    super();
    if (opts?.x !== undefined) this.bounds.x = opts.x;
    if (opts?.y !== undefined) this.bounds.y = opts.y;
    if (opts?.width !== undefined) this.bounds.width = opts.width;
    if (opts?.height !== undefined) this.bounds.height = opts.height;
    this.webContents = new ShimWebContents(this);
    windowsBySenderId.set(this.webContents.id, this);
    allWindows.add(this);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
  isVisible(): boolean {
    return this.visible && !this.destroyed;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  isMaximized(): boolean {
    return this.maximized;
  }
  isFullScreen(): boolean {
    return this.fullscreen;
  }
  isFocused(): boolean {
    return this.focused && !this.destroyed;
  }
  getBounds(): Rect {
    return { ...this.bounds };
  }
  getContentBounds(): Rect {
    return { ...this.bounds };
  }
  getContentSize(): [number, number] {
    return [this.bounds.width, this.bounds.height];
  }
  getSize(): [number, number] {
    return [this.bounds.width, this.bounds.height];
  }
  getPosition(): [number, number] {
    return [this.bounds.x, this.bounds.y];
  }
  setBounds(r: Partial<Rect>): void {
    Object.assign(this.bounds, r);
  }
  setPosition(x: number, y: number): void {
    this.bounds.x = x;
    this.bounds.y = y;
  }
  setSize(w: number, h: number): void {
    this.bounds.width = w;
    this.bounds.height = h;
  }
  setContentSize(w: number, h: number): void {
    this.bounds.width = w;
    this.bounds.height = h;
  }
  minimize(): void {
    this.minimized = true;
    this.visible = false;
    void uiRequestFn?.(this, "win_minimize", {}, 2_000).catch(() => {});
  }
  maximize(): void {
    this.maximized = true;
    void uiRequestFn?.(this, "win_maximize", {}, 2_000).catch(() => {});
  }
  unmaximize(): void {
    this.maximized = false;
    void uiRequestFn?.(this, "win_unmaximize", {}, 2_000).catch(() => {});
  }
  fullScreen(_flag?: boolean): void {
    this.fullscreen = Boolean(_flag);
  }
  setFullScreen(flag: boolean): void {
    this.fullscreen = flag;
  }
  show(): void {
    this.visible = true;
    this.minimized = false;
    void uiRequestFn?.(this, "win_show", {}, 2_000).catch(() => {});
  }
  showInactive(): void {
    this.visible = true;
  }
  hide(): void {
    this.visible = false;
    void uiRequestFn?.(this, "win_hide", {}, 2_000).catch(() => {});
  }
  restore(): void {
    this.minimized = false;
    this.visible = true;
  }
  focus(): void {
    for (const w of allWindows) w.focused = false;
    this.focused = true;
    app.emit("browser-window-focus", { preventDefault() {} }, this);
    void uiRequestFn?.(this, "win_focus", {}, 2_000).catch(() => {});
  }
  blur(): void {
    this.focused = false;
  }
  close(): void {
    this.destroy();
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    allWindows.delete(this);
    this.webContents._markDestroyed();
    this.emit("close", { preventDefault() {} });
    this.emit("closed");
    app.emit("browser-window-blur", { preventDefault() {} }, this);
  }
  loadURL(url: string): Promise<void> {
    this.url = url;
    return Promise.resolve();
  }
  loadFile(_file: string): Promise<void> {
    return Promise.resolve();
  }
  reload(): void {}
  setTitle(_t: string): void {}
  setBackgroundColor(c: string): void {
    this.backgroundColor = c;
  }
  setBackgroundMaterial(_m: string): void {}
  setVibrancy(_v: string | null): void {}
  setAlwaysOnTop(_flag: boolean, _level?: string): void {}
  setIgnoreMouseEvents(_ignore: boolean, _opts?: unknown): void {}
  setOpacity(_v: number): void {}
  setMenu(_m: unknown): void {}
  setMenuBarVisibility(_v: boolean): void {}
  autoHideMenuBar = false;
  setAutoHideMenuBar(_v: boolean): void {}
  webContentsDebugger = { attach: () => {}, detach: () => {}, sendCommand: async () => ({}) };
}

export const BrowserWindow = Object.assign(NativeWindow, {
  fromWebContents(wc: ShimWebContents | null | undefined): NativeWindow | null {
    if (!wc) return null;
    return windowsBySenderId.get(wc.id) ?? wc.ownerWin ?? null;
  },
  getAllWindows(): NativeWindow[] {
    return [...allWindows].filter((w) => !w.isDestroyed());
  },
  getFocusedWindow(): NativeWindow | null {
    return BrowserWindow.getAllWindows().find((w) => w.isFocused()) ?? BrowserWindow.getAllWindows()[0] ?? null;
  },
  fromId(id: number): NativeWindow | null {
    return BrowserWindow.getAllWindows().find((w) => w.webContents.id === id) ?? null;
  },
});

export const webContents = {
  fromId(id: number): ShimWebContents | undefined {
    const wc = webContentsById.get(id);
    return wc && !wc.isDestroyed() ? wc : undefined;
  },
  getAllWebContents(): ShimWebContents[] {
    return [...webContentsById.values()].filter((w) => !w.isDestroyed());
  },
};

export function __createVirtualWindow(opts?: { label?: string; x?: number; y?: number; width?: number; height?: number }): NativeWindow {
  const w = new NativeWindow(opts);
  if (opts?.label) w.label = opts.label;
  app.emit("browser-window-created", { preventDefault() {} }, w);
  return w;
}

/* --------------------------------- dialog --------------------------------- */

function parentWindowOf(arg: unknown): NativeWindow | null {
  return arg instanceof NativeWindow ? arg : BrowserWindow.getFocusedWindow();
}

export const dialog = {
  async showOpenDialog(winOrOpts: any, maybeOpts?: any): Promise<{ canceled: boolean; filePaths: string[]; bookmarks?: string[] }> {
    const win = maybeOpts ? (winOrOpts ?? null) : null;
    const options = maybeOpts ?? winOrOpts ?? {};
    if (uiRequestFn) {
      const res = (await uiRequestFn(win, "dialog_open", options, 300_000).catch(() => null)) as
        | { canceled?: boolean; filePaths?: string[] }
        | null;
      if (res) return { canceled: Boolean(res.canceled), filePaths: Array.isArray(res.filePaths) ? res.filePaths : [] };
    }
    return { canceled: true, filePaths: [] };
  },
  async showSaveDialog(winOrOpts: any, maybeOpts?: any): Promise<{ canceled: boolean; filePath?: string }> {
    const win = maybeOpts ? (winOrOpts ?? null) : null;
    const options = maybeOpts ?? winOrOpts ?? {};
    if (uiRequestFn) {
      const res = (await uiRequestFn(win, "dialog_save", options, 300_000).catch(() => null)) as
        | { canceled?: boolean; filePath?: string }
        | null;
      if (res) return { canceled: Boolean(res.canceled), filePath: res.filePath };
    }
    return { canceled: true };
  },
  async showMessageBox(winOrOpts: any, maybeOpts?: any): Promise<{ response: number; checkboxChecked: boolean }> {
    const win = maybeOpts ? (winOrOpts ?? null) : null;
    const options = maybeOpts ?? winOrOpts ?? {};
    if (uiRequestFn) {
      const res = (await uiRequestFn(win, "dialog_message", options, 120_000).catch(() => null)) as
        | { response?: number; checkboxChecked?: boolean }
        | null;
      if (res && typeof res.response === "number") {
        return { response: res.response, checkboxChecked: Boolean(res.checkboxChecked) };
      }
    }
    // 无 UI 应答时取默认按钮，避免把「取消」当成破坏性确认
    return { response: typeof options.defaultId === "number" ? options.defaultId : 0, checkboxChecked: false };
  },
  showMessageBoxSync(winOrOpts: any, maybeOpts?: any): number {
    // 同步对话框不能阻塞 Node 事件循环等 WS（会自死锁）：返回默认按钮
    const options = maybeOpts ?? winOrOpts ?? {};
    return typeof options.defaultId === "number" ? options.defaultId : 0;
  },
  showErrorBox(title: string, content: string): void {
    console.error(`[dialog:error] ${title}: ${content}`);
    wsSendToAll("kova-host-error-box", { title, content });
  },
  async showCertificateTrustDialog(): Promise<void> {},
};

function wsSendToAll(channel: string, ...args: any[]): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, ...args);
}

/* --------------------------------- shell --------------------------------- */

function systemOpen(target: string, reveal = false): Promise<string> {
  return new Promise((res) => {
    try {
      let bin: string;
      let args: string[];
      if (process.platform === "darwin") {
        bin = "open";
        args = reveal ? ["-R", target] : [target];
      } else if (process.platform === "win32") {
        bin = "explorer.exe";
        args = reveal ? [`/select,${target}`] : [target];
      } else {
        bin = "xdg-open";
        args = reveal ? [dirname(target)] : [target];
      }
      const child = spawn(bin, args, { stdio: "ignore", detached: true });
      child.on("error", (e) => res(String(e?.message ?? e)));
      child.on("exit", (code) => res(code === 0 ? "" : `exit code ${code}`));
      child.unref();
    } catch (e: any) {
      res(String(e?.message ?? e));
    }
  });
}

export const shell = {
  async openExternal(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url)) {
      throw new Error(`unsupported external url scheme`);
    }
    const err = await systemOpen(url);
    if (err) throw new Error(err);
  },
  openExternalSync(url: string): void {
    void shell.openExternal(url);
  },
  async openPath(filePath: string): Promise<string> {
    return systemOpen(filePath);
  },
  showItemInFolder(filePath: string): void {
    void systemOpen(filePath, true);
  },
  async trashItem(filePath: string): Promise<void> {
    if (process.platform === "darwin") {
      const trash = join(homedir(), ".Trash");
      mkdirSync(trash, { recursive: true });
      let dest = join(trash, basename(filePath));
      if (existsSync(dest)) dest = join(trash, `${Date.now()}-${basename(filePath)}`);
      renameSync(filePath, dest);
      return;
    }
    throw new Error("trashItem unsupported on this platform in native host");
  },
  async moveItemToTrash(filePath: string): Promise<boolean> {
    try {
      await shell.trashItem(filePath);
      return true;
    } catch {
      return false;
    }
  },
  readShortcutLink(_p: string): Record<string, unknown> {
    return {};
  },
};

/* --------------------------------- safeStorage --------------------------------- */

export const safeStorage = createSafeStorage();

/* --------------------------------- Notification --------------------------------- */

export class Notification extends EventEmitter {
  static isSupported(): boolean {
    return true;
  }
  constructor(private opts: Record<string, any> = {}) {
    super();
  }
  show(): void {
    wsSendToAll("kova-host-notification", {
      title: String(this.opts.title ?? ""),
      body: String(this.opts.body ?? ""),
      silent: Boolean(this.opts.silent),
      data: this.opts.data ?? null,
    });
  }
  close(): void {}
}

/* --------------------------------- session / net / protocol --------------------------------- */

function sessionDefaultSingleton(): ShimSession {
  return sessionDefault;
}

class ShimSession extends EventEmitter {
  cookies = {
    get: async () => [],
    set: async () => {},
    remove: async () => {},
    flushStore: async () => {},
  };
  webRequest = {
    onBeforeRequest: () => {},
    onHeadersReceived: () => {},
    onCompleted: () => {},
    onBeforeSendHeaders: () => {},
  };
  private proxyConfig: Record<string, unknown> = { mode: "system" };

  constructor(public partition?: string) {
    super();
  }

  async setProxy(cfg: Record<string, unknown>): Promise<void> {
    this.proxyConfig = cfg;
  }
  async resolveProxy(_url: string): Promise<string> {
    // 返回 Chromium PAC 格式；系统代理场景交给 sidecar 自身的代理解析，这里 DIRECT 兜底
    return "DIRECT";
  }
  async clearCache(): Promise<void> {}
  async clearCodeCaches(_opts?: unknown): Promise<void> {}
  async clearStorageData(_opts?: unknown): Promise<void> {}
  async clearAuthCache(): Promise<void> {}
  flushStorageData(): void {}
  setPermissionRequestHandler(_fn: unknown): void {}
  setPermissionCheckHandler(_fn: unknown): void {}
  setDevicePermissionHandler(_fn: unknown): void {}
  allowNTLMCredentialsForDomains(_domains: string): void {}
  setUserAgent(_ua: string): void {}
  getUserAgent(): string {
    return "Kova-Native";
  }
}

const sessionDefault = new ShimSession("default");
const sessionsByPartition = new Map<string, ShimSession>();

export const session = {
  defaultSession: sessionDefault,
  fromPartition(part: string): ShimSession {
    if (!sessionsByPartition.has(part)) sessionsByPartition.set(part, new ShimSession(part));
    return sessionsByPartition.get(part)!;
  },
};

/** 最小 net.ClientRequest（基于 Node http/https，支持 inbox-connectors/http.ts 的事件契约） */
class ShimClientRequest extends EventEmitter {
  private req: http.ClientRequest | null = null;
  private bodyChunks: Buffer[] = [];
  private aborted = false;
  private followUrl: string | null = null;

  constructor(private opts: { method?: string; url: string; headers?: Record<string, string>; redirect?: string }) {
    super();
  }

  write(chunk: string | Buffer): void {
    this.bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  end(chunk?: string | Buffer): void {
    if (chunk) this.write(chunk);
    this.startRequest(this.opts.url);
  }

  abort(): void {
    this.aborted = true;
    this.req?.destroy();
  }

  followRedirect(): void {
    if (!this.followUrl) return;
    const next = this.followUrl;
    this.followUrl = null;
    this.startRequest(next);
  }

  private startRequest(url: string): void {
    if (this.aborted) return;
    try {
      const u = new URL(url);
      const mod = u.protocol === "https:" ? https : http;
      const headers = { ...(this.opts.headers ?? {}) };
      const payload = this.bodyChunks.length > 0 ? Buffer.concat(this.bodyChunks) : null;
      if (payload) headers["content-length"] = String(payload.length);
      this.req = mod.request(
        {
          method: this.opts.method ?? "GET",
          hostname: u.hostname,
          port: u.port || undefined,
          path: u.pathname + u.search,
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            this.followUrl = new URL(res.headers.location, url).toString();
            this.emit("redirect", status, this.opts.method ?? "GET", this.followUrl, {});
            res.resume();
            return;
          }
          res.pause();
          queueMicrotask(() => {
            this.emit("response", res);
          });
        },
      );
      this.req.on("error", (err) => {
        if (!this.aborted) this.emit("error", err);
      });
      if (payload) this.req.write(payload);
      this.req.end();
    } catch (e: any) {
      queueMicrotask(() => this.emit("error", e));
    }
  }
}

export const net = {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    return fetch(input as any, init);
  },
  isOnline(): boolean {
    return true;
  },
  request(opts: string | { method?: string; url: string; headers?: Record<string, string>; redirect?: string }): ShimClientRequest {
    const norm = typeof opts === "string" ? { url: opts } : opts;
    return new ShimClientRequest(norm);
  },
};

const protocolHandlers = new Map<string, (req: Request) => Promise<Response> | Response>();
export const protocol = {
  registerSchemesAsPrivileged(_schemes: unknown[]): void {},
  handle(scheme: string, handler: (req: Request) => Promise<Response> | Response): void {
    protocolHandlers.set(scheme, handler);
  },
  unhandle(scheme: string): void {
    protocolHandlers.delete(scheme);
  },
};

/* --------------------------------- Menu / Tray / nativeImage / misc --------------------------------- */

export const Menu = {
  buildFromTemplate(template: any[]): any {
    return {
      template,
      popup(opts?: any): void {
        wsSendToAll("kova-host-context-menu", { template, position: opts?.position ?? null });
      },
      closePopup(): void {},
    };
  },
  setApplicationMenu(_m: unknown): void {},
  getApplicationMenu(): null {
    return null;
  },
};

export class Tray extends EventEmitter {
  constructor(_image: unknown) {
    super();
  }
  setToolTip(_t: string): void {}
  setContextMenu(_m: unknown): void {}
  setImage(_i: unknown): void {}
  destroy(): void {}
  displayBalloon(_o: unknown): void {}
}

export const nativeImage = {
  createFromPath(p: string) {
    return createNativeImage(existsSync(p) ? readFileSync(p) : Buffer.alloc(0));
  },
  createFromDataURL(url: string) {
    const base64 = url.includes(",") ? url.slice(url.indexOf(",") + 1) : "";
    return createNativeImage(Buffer.from(base64, "base64"));
  },
  createEmpty() {
    return createNativeImage(Buffer.alloc(0));
  },
};

function createNativeImage(buf: Buffer): any {
  let width = 0;
  let height = 0;
  if (buf.length >= 24 && buf.subarray(1, 4).toString("latin1") === "PNG") {
    width = buf.readUInt32BE(16);
    height = buf.readUInt32BE(20);
  }
  const self: any = {
    isEmpty: () => buf.length === 0,
    getSize: () => ({ width, height }),
    toPNG: () => buf,
    toJPEG: () => buf,
    toDataURL: () => `data:image/png;base64,${buf.toString("base64")}`,
    resize: () => self,
    crop: () => self,
  };
  return self;
}

export class ClipboardItem {
  constructor(public data: Record<string, unknown>) {}
  types(): string[] {
    return Object.keys(this.data ?? {});
  }
  async getType(mime: string): Promise<unknown> {
    return (this.data as Record<string, unknown>)[mime];
  }
}

export const clipboard = {
  writeText(text: string): void {
    if (process.platform === "darwin") spawnSync("pbcopy", [], { input: text });
  },
  readText(): string {
    if (process.platform === "darwin") return spawnSync("pbpaste", [], { encoding: "utf8" }).stdout ?? "";
    return "";
  },
  write(items: Array<ClipboardItem | Record<string, unknown>>): void {
    const first = items?.[0] as any;
    const text = first?.data?.["text/plain"] ?? first?.text ?? "";
    if (typeof text === "string" && text) clipboard.writeText(text);
  },
  clear(): void {
    clipboard.writeText("");
  },
};

export const desktopCapturer = {
  async getSources(_opts?: unknown): Promise<any[]> {
    return [];
  },
};

export const systemPreferences = {
  isTrustedAccessibilityClient(_prompt?: boolean): boolean {
    return true;
  },
  getMediaAccessStatus(_type: string): string {
    return "granted";
  },
  askForMediaAccess(_type: string): Promise<boolean> {
    return Promise.resolve(true);
  },
};

export const powerMonitor = Object.assign(new EventEmitter(), {
  getSystemIdleTime: () => 0,
  on: (...args: Parameters<EventEmitter["on"]>) => {
    EventEmitter.prototype.on.apply(powerMonitor, args);
    return powerMonitor;
  },
});

export const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 } }),
  getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
  getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
});

export const crashReporter = {
  start(_opts?: unknown): void {},
  getLastCrashReport(): null {
    return null;
  },
};

export const nativeTheme = Object.assign(new EventEmitter(), {
  themeSource: "system",
  shouldUseDarkColors: false,
});

/* --------------------------------- 内部桥接 API（供 native-host 的 ws-server / main-native 调用） --------------------------------- */

let quitHandler: ((relaunch: boolean) => Promise<void> | void) | null = null;

export const __nativeBridge = {
  async dispatchIpc(channel: string, event: { sender: ShimWebContents }, payload: any): Promise<any> {
    const handler = ipcHandlers.get(channel);
    if (!handler) throw new Error(`no ipc handler registered for ${channel}`);
    return handler(event, payload);
  },
  emitIpcMessage(channel: string, ...args: any[]): void {
    for (const fn of ipcListeners.get(channel) ?? []) fn(...args);
  },
  hasIpcHandler(channel: string): boolean {
    return ipcHandlers.has(channel);
  },
  setQuitHandler(fn: (relaunch: boolean) => Promise<void> | void): void {
    quitHandler = fn;
  },
  async requestQuit(relaunch: boolean): Promise<void> {
    if (quitHandler) await quitHandler(relaunch);
    else app.exit(0);
  },
  emitAppBeforeQuit(): boolean {
    let prevented = false;
    const ev = {
      preventDefault() {
        prevented = true;
      },
    };
    app.emit("before-quit", ev);
    return prevented;
  },
};

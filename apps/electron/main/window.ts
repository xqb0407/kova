/**
 * 主窗口创建（对齐 旧桌面壳配置 windows[0] + gpu.rs create_windows +
 * lib.rs on_page_load 首帧显窗 + 5s 兜底 show）。
 */
import { BrowserWindow, shell, systemPreferences } from "electron";
import { onHiddenToTray } from "./tray";
import { join } from "node:path";
import { trackWindow } from "./ipc";
import { applyDevDockIcon, watchWindow } from "./crash";
import { restore as restoreAppearance } from "./appearance";
import { restoreDevMode, watchDevToolsClosed } from "./about";
import { isRendererCaptureArmed } from "./computer/capture-gate";

// CJS 打包（esbuild）下 __dirname 即 dist/ 目录
const here = __dirname;

export let mainWindow: BrowserWindow | null = null;

/** 只读取句柄（browser.ts 等模块用；避免 import 绑定在赋值前后语义分叉） */
export function getMainWindow(): BrowserWindow | null {
  return mainWindow;
}

export function createMainWindow(devUrl: string | null): BrowserWindow {
  const isMac = process.platform === "darwin";
  // Win 走非分层窗：transparent:true 让 DWM 把窗口视为自合成表面——
  // Win11 系统圆角/投影不给（roundedCorners 仅对非分层窗生效）、
  // acrylic/mica backdrop 同样不支持分层窗、表面 alpha 还会禁掉 ClearType
  // （见 app-runtime-provider sync_webview_surface 注释）。圆角/阴影/材质
  // 全部交回 DWM：创建即实体窗，材质开启时由 appearance.ts 把背景色切成
  // 透明底色透出 backdrop。Linux 维持自绘透明路径不变。
  const isWin = process.platform === "win32";
  const win = new BrowserWindow({
    width: 1600,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    center: true,
    show: false, // visible:false：等首帧就绪再 show（对齐旧桌面壳 消闪烁策略）
    transparent: !isWin,
    backgroundColor: isWin ? "#ffffffff" : "#00000000",
    ...(isMac
      ? {
          title: "扣瓦",
          titleBarStyle: "hiddenInset" as const,
          // 红绿灯垂直居中于 48px 顶栏：Electron 的 y 是相对窗顶的按钮上沿，
          // 但 hiddenInset 下实际落点还要多 2px，故 y = 24 - 12/2 - 2
          trafficLightPosition: { x: 20, y: 16 },
          vibrancy: "under-window" as const,
          visualEffectState: "active" as const,
        }
      : {
          frame: false, // Windows/Linux：无边框 + 前端自绘控制（window-controls.tsx）
          title: "扣瓦",
        }),
    icon: join(here, "..", "icons", "icon.png"), // Windows/Linux 窗口图标
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // 二次启动复用 V8 代码缓存：首屏 50+ 个 chunk 每次重新编译是冷启动
      // app-shell 的固定成本；Electron 默认不把 Bytecode 落盘。
      v8CacheOptions: "code",
      // 面板内置浏览器走 <webview>（DOM 嵌入渲染）：层级/圆角/遮罩/裁剪随主
      // webview 的 DOM 合成自然成立，对齐 X 的内置浏览器架构；guest 由
      // 主进程 browser.ts 经 did-attach 上报的 webContentsId 绑定驱动
      webviewTag: true,
    },
  });
  mainWindow = win;
  trackWindow("main", win);
  // 卡死/渲染进程崩溃/生产环境加载失败：给用户「等待 / 重新加载 / 重启」而不是空白窗
  watchWindow(win, "main");
  // macOS dev（未打包）时 Dock 显示 Electron 默认图标：手动换成应用图标；
  // 打包版由 bundle 的 icon.icns 生效，无需干预（启动期崩溃路径也会调用）
  applyDevDockIcon();

  // 首帧显示 + 5s 兜底：等 ready-to-show（首帧已绘制）再 show，而不是
  // dom-ready/did-finish-load——后两者只表示 DOM/导航完成，首次合成帧可能
  // 还没出，Windows 非透明窗会先露出 backgroundColor 的白色底（冷启动/慢磁盘
  // 下是肉眼可见的一段空白）。ready-to-show 正常一定会发（paintWhenInitiallyHidden
  // 默认 true）；5s 定时器只兜底加载失败/错误页，避免窗口永远不出现。
  let shown = false;
  const showOnce = () => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
  };
  win.once("ready-to-show", showOnce);
  setTimeout(showOnce, 5000).unref?.();

  win.on("resized", () => {
    if (!win.isDestroyed()) {
      const b = win.getContentBounds();
      win.webContents.send("kova-event", { event: "window-resized", payload: { width: b.width, height: b.height } });
    }
  });

  // 语音输入需要麦克风：只对应用自身页面放行 `media`（且仅 audio），
  // 其它权限维持默认放行（通知/全屏/剪贴板等不经过这里时行为不变）。
  // 面板内置浏览器走独立 partition（browser-permissions 另有一套站点策略），
  // 不会吃到这条规则。macOS 首次使用由系统 TCC 弹授权框。
  const ownOrigin = devUrl ? new URL(devUrl).origin : "kova://app";
  const isOwnPage = (url: string | undefined): boolean => {
    try {
      const parsed = new URL(url ?? "");
      return devUrl
        ? parsed.origin === ownOrigin
        : parsed.protocol === "kova:" && parsed.hostname === "app";
    } catch {
      return false;
    }
  };
  win.webContents.session.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      if (permission !== "media") {
        callback(true);
        return;
      }
      const mediaTypes =
        (details as { mediaTypes?: readonly string[] })?.mediaTypes ?? [];
      const wantsAudio = mediaTypes.length === 0 || mediaTypes.includes("audio");
      if (!wantsAudio) {
        // video-only：只有「面板刚申请过渲染端帧流」之后的短时间窗才放行。
        // 桌面直采（chromeMediaSource: "desktop"）是 video-only 的，以前被这条
        // 规则一直拒到现在只能走主进程 JPEG 回退；但无条件放行又等于连摄像头
        // 一起开了，所以用 capture-gate 的短时授权收口（见该文件注释）。
        callback(isOwnPage(details?.requestingUrl) && isRendererCaptureArmed());
        return;
      }
      const allowed = isOwnPage(details?.requestingUrl);
      if (!allowed) {
        callback(false);
        return;
      }
      if (process.platform === "darwin") {
        void systemPreferences
          .askForMediaAccess("microphone")
          .then((granted) => callback(granted))
          .catch(() => callback(false));
        return;
      }
      callback(true);
    },
  );
  win.webContents.session.setPermissionCheckHandler(
    (contents, permission, requestingOrigin) => {
      if (permission !== "media") return true;
      return isOwnPage(requestingOrigin);
    },
  );

  // Windows/macOS：关窗 = 收进托盘（Headless v1 统一语义，⌘Q/托盘退出走
  // __quitting）；macOS 保留 Dock 图标，点 Dock 经 activate → focusMainWindow 唤回。
  // Linux 保持系统行为（window-all-closed 退出）。
  if (process.platform === "win32" || process.platform === "darwin") {
    win.on("close", (e) => {
      if (!(win as any).__quitting) {
        e.preventDefault();
        win.hide();
        onHiddenToTray();
      }
    });
  }

  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadURL("kova://app/index.html");
  }

  // 外观 / 开发者模式恢复（setup 顺序：appearance.restore → about.restore）
  restoreAppearance(win);
  restoreDevMode(win);
  // 用户直接关 DevTools 窗口时把持久化开关一起关掉（否则下次启动又自动开）
  watchDevToolsClosed(win);
  return win;
}

/** 外链拦截：主窗口内点击 http(s) 链接一律走系统浏览器（旧桌面壳 同策） */
export function attachExternalLinkGuards(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
}

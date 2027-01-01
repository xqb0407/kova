/**
 * 面板内置浏览器（对齐 browser.rs + browser_scripts.rs）：
 * `<webview>` guest 绑定（DOM 嵌入渲染——层级/圆角/遮罩/裁剪全走主 webview 的
 * DOM 合成，浮层天然盖在它上面；因此不再需要原生子视图的 bounds 同步与
 * 「浮层出现即隐藏浏览器」的遮挡让位，对齐 X 的内置浏览器架构）、
 * 视口模式（fill/fixed）、agent 动作原语（导航/快照/点击/输入/滚动/后退）。
 *
 * guest 的 webContents 由渲染端 `<webview>` 在 did-attach 后上报 id + 属主会话
 * 绑定（browser_bind_guest），这里校验 getType()==="webview" 后持有；页面随元素
 * 走，主文档刷新即随 DOM 销毁（destroyed 监听清引用）。
 *
 * 控制通道（对齐 X 的 webview + CDP-on-guest）：
 * - 点击/输入/滚动/按键/拖拽/截图走 CDP（browser-cdp.ts + browser-input.ts），
 *   产生 isTrusted 输入，React/Vue 受控组件与内部滚动容器都能用；
 * - 快照是结构化 DOM（browser-snapshot.ts）：ref 存页面内 Map、每次重建，
 *   带 accessible name/value/checked/disabled/selector/rect；
 * - JS 弹窗：agent 动作期间 alert/confirm 由主进程代答（不弹任何原生框，confirm
 *   返回 false，note 进 state/快照）；prompt/beforeunload 仍由 CDP
 *   Page.javascriptDialogOpening 观察，browser_dialog 接受/拒绝；
 * - 权限走 browser-permissions.ts 的白名单 + 面板内询问 + 站点记录。
 */
import {
  WebContents,
  WebFrameMain,
  session,
  webContents,
  nativeImage,
  app,
  NativeImage,
} from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { emitToWindow, emitToWindows } from "./ipc";
import { logDebug, logInfo, logWarn } from "./logging";
import { appDataDir } from "./paths";
import { noteMainOp } from "./slow-ops";
import {
  base64DecodedBytes,
  deviceScaleFromDpr,
  imageSizeFromBuffer,
  screenshotScaleForMaxDim,
} from "./browser-image";
import {
  formatEvaluatedValue,
  MODEL_TITLE_MAX_CHARS,
  MODEL_URL_MAX_CHARS,
  truncateText,
  truncateUrl,
} from "./browser-format";
import { ConsoleMessageBudget } from "./browser-console-budget";
import { HOST_CONSOLE_NOISE_RE, earlyConsole } from "./browser-console-early";
import {
  clearNetworkEntries,
  networkEntries,
  NETWORK_URL_MAX_CHARS,
  truncateNetworkUrl,
} from "./browser-network";
import { buildLoginFillScript, normalizeOrigin } from "./browser-login-store";
import {
  diffSnapshots,
  formatSnapshotDelta,
  snapshotTextLines,
  type SnapshotElementLike,
  type SnapshotFrame,
} from "./browser-snapshot-diff";
import { parseBrowserUrl, isAllowedBrowserUrl } from "./browser-urls";
import { AGENT_CSS_MAX_SHEETS, agentCssRejection } from "./browser-css";
import { beginBrowserAutomation } from "./browser-automation";
import { resolveGuestOwner } from "./browser-owner";
import {
  browserTabUnknownMessage,
  resolveBrowserTabTarget,
  withBrowserTabFallbackNote,
} from "./browser-tab-target";
import {
  BROWSER_PARTITION,
  clearBrowserPermissions,
  requestBrowserPermissionPrompt,
  resolveBrowserPermissionPrompt,
} from "./browser-permissions";
import {
  agentDebugDeniedMessage,
  agentDebugGrantKey,
  agentDebugOrigin,
  AGENT_DEBUG_PERMISSION,
  isAgentDebugPermission,
  resolveAgentDebugDecision,
  type AgentDebugCapability,
} from "./browser-debug-policy";
import {
  ensureSitePermissionsReady,
  getBrowserSitePermission,
  getBrowserSitePermissionSnapshot,
  removeBrowserSitePermission,
  writeBrowserSitePermission,
} from "./browser-site-permissions";
import {
  bindBrowserDialogGuest,
  consumeBrowserDialogNotes,
  installBrowserDialogHandler,
  unbindBrowserDialogGuest,
} from "./browser-dialog";
import { classifyNavigation, isSamePage, navigationFailure } from "./browser-nav";
import {
  captureCdpScreenshot,
  cdpLayoutMetrics,
  ensureCdp,
  getPendingDialog,
  handlePendingDialog,
  releaseCdpForDevtools,
  sendCdp,
  sendCdpRacingDialog,
  setDeviceEmulation,
} from "./browser-cdp";
import {
  FRAME_OFFSET_JS,
  SNAPSHOT_JS,
  checkScript,
  clickScript,
  focusScript,
  formatSnapshot,
  probeScript,
  readValueScript,
  resolveScript,
  selectScript,
  selectTextScript,
  splitFrameRef,
  typeTextScript,
  type BrowserSnapshotData,
  type BrowserSnapshotFrameInfo,
} from "./browser-snapshot";
import {
  dispatchClick,
  dispatchDrag,
  dispatchHover,
  dispatchKey,
  dispatchWheel,
  insertText,
} from "./browser-input";

export const BROWSER_LABEL = "browser-panel";

const NAVIGATE_SETTLE_MS = 30_000;
const ACTION_SETTLE_MS = 10_000;
const EVAL_TIMEOUT_MS = 5_000;
/** browser_shot 内联给模型的载荷上限（与 browser-shot.ts 的 INLINE_BUDGET_BYTES
 *  同口径）：主进程要把 base64 拼进 host_result 经 stdio 交给 sidecar，全页
 *  16MP 的图能到几 MB；超预算按「降质 → 缩尺寸」用异步 CDP 重拍。仅当 clip
 *  不可用（layoutMetrics 失败）时 CDP 无 scale 可调，才退到主线程缩一次
 *  视口大小的图。 */
const SHOT_INLINE_BUDGET_BYTES = 1_800_000;
/** panelOpen 帧 → 渲染端挂载 <webview> → did-attach 上报之间隔着 IPC 竞态，
 *  工具侧等 guest 出现的窗口 */
const PANEL_WAIT_MS = 5_000;
/** 没有可驱动的页面时的统一口径：**不要求面板可见**（后台会话保活也有页），
 *  只说清缺什么、下一步怎么恢复 */
const PANEL_NOT_OPEN =
  "browser page is not attached for this conversation yet: no browser tab is mounted here. " +
  "Retry browser_navigate (it opens the browser tab); if it keeps failing, ask the user to open the browser panel in this conversation.";

type CancelGuardLike = { isCancelled?: () => boolean };

type ViewportMode = { mode: "fill" } | { mode: "fixed"; width: number; height: number };

const PANEL_PARTITION = BROWSER_PARTITION;

/** 清渲染缓存（HTTP 缓存 / Cache Storage / Service Worker），保留 Cookie 与登录态 */
async function browserClearCache(): Promise<null> {
  await session.fromPartition(PANEL_PARTITION).clearCache();
  return null;
}

/** 清全部站点数据（Cookie / localStorage / IndexedDB …）+ 缓存，不可撤销；
 *  清完顺手重载面板，让"已退出登录"立刻可见。存储页也复用这个入口，
 *  避免两处对"清数据"的语义理解分叉。 */
export async function browserClearData(): Promise<null> {
  const s = session.fromPartition(PANEL_PARTITION);
  await s.clearStorageData();
  await s.clearCache();
  // 网页权限记录与会话数据同生命周期：清数据即回到「每次询问」，避免已清空的
  // 站点仍凭旧记录继续拿到摄像头/定位。agent 能力的站点授权（agent.*）要保留：
  // 它的默认值已是放行，删掉用户显式写的 deny 等于静默解禁。
  await clearBrowserPermissions();
  // agent 能力的会话内临时授权一并作废（它只是本次运行期的放行，不是用户决策）
  agentDebugSessionGrants.clear();
  for (const { wc } of pages.values()) {
    try {
      wc.reload();
    } catch {
      /* 面板未就绪/正在导航：忽略 */
    }
  }
  return null;
}

/** 程序化打开浏览器面板（e2e 与未来“在面板中打开”入口）：
 *  渲染端按当前会话开一个浏览器标签；URL 走同一白名单。 */
function browserOpenPanel(args: { url?: unknown; threadId?: unknown }): null {
  const raw = typeof args?.url === "string" ? args.url.trim() : "";
  if (raw.length > 0 && !isAllowedBrowserUrl(raw)) {
    throw new Error(`browser_open_panel: blocked unsupported url: ${raw}`);
  }
  // 显式 threadId 是给 E2E 用的：沙箱实例没有真实会话，否则落桶键为空、绑不上 guest
  const threadId = typeof args?.threadId === "string" ? args.threadId.trim() : "";
  emitToWindow("main", "browser:open-panel", {
    ...(raw.length > 0 ? { url: raw } : {}),
    ...(threadId ? { threadId } : {}),
  });
  return null;
}

function sanitizeDownloadName(raw: string): string {
  const cleaned = (raw ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  return (cleaned.length > 0 ? cleaned : "download").slice(0, 120);
}

/* ------------------------- 控制台早采（attach → 绑定 之间） ------------------------- */

/** 已登记早采的 guest（attach 可能被多次上报，幂等保护）。 */
const earlyConsoleWired = new WeakSet<WebContents>();

/** 主进程拿到 guest 的第一时间登记早采（browser-guards 的 did-attach-webview 调用）：
 *  首屏日志打在 guest dom-ready 之前，等渲染端上报 browser_bind_guest 再挂监听已错过。
 *  攒下的日志在 wireConsole（页面绑定）时交给页面缓冲，再走批量推送补给面板。 */
export function watchGuestConsoleEarly(wc: WebContents): void {
  if (earlyConsoleWired.has(wc)) return;
  earlyConsoleWired.add(wc);
  const id = wc.id;
  earlyConsole.begin(id);
  wc.on("console-message", (details) => earlyConsole.push(id, details));
  wc.once("destroyed", () => earlyConsole.drop(id));
}

// Each page owns its navigation, console, viewport and in-flight action state.
function createBrowserPage(notify: (name: string, payload: Record<string, unknown>) => void) {
const state: { viewport: ViewportMode; displayScale: number | null } = {
  viewport: { mode: "fill" },
  /** 渲染端上报的显示缩放（设备框在面板里的 transform 比例 × 屏幕 DPR）；
   *  null = 还没上报，按不缩放处理 */
  displayScale: null,
};

let guest: WebContents | null = null;
/** 当前 guest 的属主会话（渲染端 bind 时上报）；agent 工具必须与之匹配。 */
let guestOwner: string | null = null;
/** 工具执行期间的调用方 owner；null = UI 命令（允许兜底发现 guest）。 */
let activeToolOwner: string | null = null;
/** 最近一次主框架 did-fail-load，用于把“错误页”讲清楚 */
let lastLoadError: { code: number; desc: string; url: string; ts: number } | null = null;
/** 单 webview 阶段的 popup：原地导航后在下一次快照头部标注 */
let popupNote: string | null = null;
/** 下载旁注（动作结果头部提示，模型能知道点了下载） */
const downloadNotes: string[] = [];
let actionBusy = false;

/**
 * guest 主框架导航在途追踪：did-start-loading/stop 记在途，did-start-navigation
 * （仅主框架）记目标。browser_navigate 靠它识别「渲染端 src 通道已在加载同一
 * URL」：data-panelOpen 帧与工具调用同轮前后脚，渲染端 `<webview src>` 的加载
 * 未提交时 pageState 只看得到 about:blank，此时再 loadURL 同一地址会把 src 那
 * 次顶掉——被顶掉的加载以 GUEST_VIEW_MANAGER_CALL + ERR_ABORTED (-3) 拒绝且
 * 无人接住，成为渲染进程 unhandledrejection（dev 浮层误报的另一个确定性来源；
 * https 页面提交慢，此赛跑近乎必现）。跳过让 src 那次自己落地。
 */
let guestNav: { loading: boolean; url: string } = { loading: false, url: "" };

/* ------------------------------ JS 原语（与 browser_scripts.rs 同源） ------------------------------ */

const STATE_JS = `(() => {
  try {
    return JSON.stringify({ ok: true, url: location.href, readyState: document.readyState, title: document.title || "" });
  } catch (err) {
    return JSON.stringify({ ok: false, error: String((err && err.message) || err) });
  }
})()`;

/* ------------------------------ 基础工具 ------------------------------ */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function evalJson(js: string): Promise<any> {
  const wc = ensureGuest();
  if (!wc) throw new Error(PANEL_NOT_OPEN);
  const timeout = new Promise<never>((_, rej) =>
    setTimeout(() => rej(new Error("browser eval timeout")), EVAL_TIMEOUT_MS),
  );
  let raw: unknown;
  try {
    raw = await Promise.race([wc.executeJavaScript(js, true), timeout]);
  } catch (e: any) {
    const hint = guest && !guest.isDestroyed() ? pendingDialogHint(guest) : null;
    if (hint) throw new Error(hint);
    const msg = String(e?.message ?? e);
    if (msg.includes("timeout")) throw e;
    throw new Error(
      "browser eval returned no result — the panel webview has no live page yet (load failed or still initializing)",
    );
  }
  return parseEvalResult(raw);
}

function parseEvalResult(raw: unknown): any {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    throw new Error(
      "browser eval returned no result — the panel webview has no live page yet (load failed or still initializing)",
    );
  }
  let v: any = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return v;
    }
    if (typeof v === "string") {
      try {
        const inner = JSON.parse(v);
        if (inner && typeof inner === "object") return inner;
      } catch {
        /* 原样返回 */
      }
    }
  }
  return v;
}

async function pageState(): Promise<any> {
  const v = await evalJson(STATE_JS);
  if (v?.ok === false) {
    throw new Error(
      `the panel webview did not answer (its page script failed: ${v.error ?? "unknown error"}). The panel is most likely stale or already torn down — reopen the browser panel, or pass an explicit url to browser_shot to photograph a specific page instead.`,
    );
  }
  return v;
}

async function evalAction(js: string, what: string): Promise<any> {
  const v = await evalJson(js);
  if (v?.ok === false) throw new Error(`${what} failed: ${v.error ?? "unknown error"}`);
  return v;
}

/* ------------------------------ 子框架（iframe） ------------------------------ */

/** 单次快照最多采集多少个 iframe：广告/挂件会堆出几十个 frame，逐帧注入脚本
 *  会让一次快照变成几十次跨进程 IPC。 */
const MAX_SNAPSHOT_FRAMES = 12;

interface SnapshotFrameTarget {
  /** ref 前缀（`f<n>`，n 取 frameTreeNodeId，跨快照稳定） */
  key: string;
  frame: WebFrameMain;
  url: string;
}

/** 最近一次快照里的子框架：动作按 ref 的 `f<n>:` 前缀反查到这里，才能把脚本
 *  送进元素真正所在的 frame（每个 frame 有自己的一份 window.__kovaRefs）。 */
let lastFrameTargets: SnapshotFrameTarget[] = [];

/** 该元素的位置算不出可信坐标（跨域 iframe）：坐标类动作要能区分它和
 *  "ref 过期"之类的真错误，只有它才允许退到页面内合成点击。 */
class CrossOriginFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrossOriginFrameError";
  }
}

function subFrames(wc: WebContents): WebFrameMain[] {
  try {
    const top = wc.mainFrame;
    return top.framesInSubtree.filter((f) => f !== top && f.detached !== true);
  } catch {
    // guest 正在销毁/换进程：这一轮没有可读的子框架
    return [];
  }
}

/** 在指定 frame 里执行脚本。跨域 iframe 同样可用——Electron 直接把脚本派发到
 *  该 frame 所在的渲染进程。userGesture 只在需要页面激活时打开：跨进程的
 *  dialog 事件到不了我们的 CDP 会话，拦不住的弹窗会卡住页面。 */
async function evalInFrame(
  frame: WebFrameMain,
  js: string,
  userGesture = false,
): Promise<any> {
  const timeout = new Promise<never>((_, rej) =>
    setTimeout(() => rej(new Error("browser eval timeout")), EVAL_TIMEOUT_MS),
  );
  try {
    return parseEvalResult(await Promise.race([frame.executeJavaScript(js, userGesture), timeout]));
  } catch (e: any) {
    if (String(e?.message ?? e).includes("timeout")) throw e;
    throw new Error(
      `browser iframe script failed (${frame.url || "unknown frame"}): ${String(e?.message ?? e)}`,
    );
  }
}

/** ref → 目标 frame（主框架返回 null）。帧已不在（导航/卸载）时报 stale。 */
function frameForRef(ref: string): { bare: string; frame: WebFrameMain | null } {
  const { frameKey, bare } = splitFrameRef(ref);
  if (!frameKey) return { bare, frame: null };
  const target = lastFrameTargets.find((t) => t.key === frameKey);
  if (!target || target.frame.detached) {
    throw new Error(
      `stale ref: iframe ${frameKey} is no longer mounted — take a new browser_snapshot`,
    );
  }
  return { bare, frame: target.frame };
}

/** 子框架内容框原点（顶层视口坐标）：逐层叠加每一级 iframe 在父文档里的位置。
 *  跨域那一级读不到 frameElement，抛 CrossOriginFrameError 交给调用方决定退路。 */
async function frameViewportOffset(frame: WebFrameMain): Promise<{ x: number; y: number }> {
  const offset = { x: 0, y: 0 };
  let node: WebFrameMain | null = frame;
  while (node) {
    const parent: WebFrameMain | null = node.parent;
    if (!parent) break;
    const rect = await evalInFrame(node, FRAME_OFFSET_JS);
    if (!rect || rect.ok === false || typeof rect.x !== "number" || typeof rect.y !== "number") {
      throw new CrossOriginFrameError(
        `this element lives inside a cross-origin iframe (${node.url || "unknown"}), so its ` +
          "position in the page cannot be computed from script. Only page-script actions work " +
          "there (browser_type / browser_select / browser_check / browser_click); for " +
          "coordinate-based actions pass explicit x/y.",
      );
    }
    offset.x += Number(rect.x) || 0;
    offset.y += Number(rect.y) || 0;
    node = parent;
  }
  return offset;
}

/** 顶层文档滚动（clip 坐标是页面坐标，要把它加回去）。 */
async function topScroll(): Promise<{ x: number; y: number }> {
  const v = await evalJson(`JSON.stringify({ x: window.scrollX || 0, y: window.scrollY || 0 })`).catch(
    () => null,
  );
  return { x: Number((v as any)?.x) || 0, y: Number((v as any)?.y) || 0 };
}

/** ref 脚本路由：主框架仍走 CDP（dialog 竞速在那边），子框架直接派发到该 frame。
 *  子框架一律**不带 userGesture**：跨进程 iframe 的 dialog 事件到不了我们的 CDP
 *  会话，拦不住的模态框会退回 Electron 原生对话框并阻塞主进程（就是历史上
 *  `UnknownVizError` 的成因）。这些动作本身也不需要页面激活。 */
async function evalRefGesture(
  ref: string,
  script: (bare: string) => string,
  what: string,
): Promise<any> {
  const { bare, frame } = frameForRef(ref);
  if (!frame) return await evalGestureAction(script(bare), what);
  const v = await evalInFrame(frame, script(bare));
  if (v?.ok === false) throw new Error(`${what} failed: ${v.error ?? "unknown error"}`);
  return v;
}

async function evalRefAction(
  ref: string,
  script: (bare: string) => string,
  what: string,
): Promise<any> {
  const { bare, frame } = frameForRef(ref);
  if (!frame) return await evalAction(script(bare), what);
  const v = await evalInFrame(frame, script(bare));
  if (v?.ok === false) throw new Error(`${what} failed: ${v.error ?? "unknown error"}`);
  return v;
}



function cancelled(guard?: CancelGuardLike): boolean {
  return guard?.isCancelled?.() === true;
}

function stopGuest(): void {
  try {
    if (guest && !guest.isDestroyed()) guest.stop();
  } catch {
    /* guest 已销毁/正在导航：忽略 */
  }
}

async function waitStable(
  maxMs: number,
  requireChange: boolean,
  beforeUrl: string,
  guard?: CancelGuardLike,
): Promise<{ url: string; readyState: string }> {
  const deadline = Date.now() + maxMs;
  const CHANGE_DEADLINE = Math.min(maxMs, 10_000);
  if (requireChange) {
    const changeDeadline = Date.now() + CHANGE_DEADLINE;
    while (Date.now() < changeDeadline) {
      if (cancelled(guard)) {
        stopGuest();
        throw new Error("browser action cancelled");
      }
      const openDialog = guest && !guest.isDestroyed() ? getPendingDialog(guest) : null;
      if (openDialog) {
        throw new Error(
          `a JavaScript ${openDialog.type} dialog is open: ${JSON.stringify(openDialog.message.slice(0, 200))}. ` +
            "Call browser_dialog with accept/dismiss first, then continue.",
        );
      }
      try {
        const v = await pageState();
        const url = String(v?.url ?? "");
        const ready = String(v?.readyState ?? "complete");
        if ((url.length > 0 && url !== beforeUrl) || ready !== "complete") break;
      } catch {
        /* 导航瞬间 eval 丢失：下一轮 */
      }
      await sleep(100);
    }
  }
  let lastUrl = "";
  let lastReady = "";
  let lastErr = "";
  let stable = 0;
  let sawPage = false;
  while (Date.now() < deadline) {
    if (cancelled(guard)) {
      stopGuest();
      throw new Error("browser action cancelled");
    }
    const openDialog = guest && !guest.isDestroyed() ? getPendingDialog(guest) : null;
    if (openDialog) {
      throw new Error(
        `a JavaScript ${openDialog.type} dialog is open: ${JSON.stringify(openDialog.message.slice(0, 200))}. ` +
          "Call browser_dialog with accept/dismiss first, then continue.",
      );
    }
    try {
      const v = await pageState();
      const url = String(v?.url ?? "");
      const ready = String(v?.readyState ?? "");
      lastErr = "";
      if (ready === "complete" && url.length > 0 && url !== "about:blank") sawPage = true;
      if (ready === "complete" && url.length > 0 && url === lastUrl) {
        stable += 1;
        if (stable >= 2) break;
      } else {
        stable = 0;
        lastUrl = url;
        lastReady = ready;
      }
    } catch (e: any) {
      stable = 0;
      lastErr = String(e?.message ?? e);
    }
    await sleep(250);
  }
  if (!sawPage) {
    const loadErr =
      lastLoadError && Date.now() - lastLoadError.ts < maxMs + 5_000
        ? ` (last did-fail-load: ${lastLoadError.code} ${lastLoadError.desc || "unknown"} ${lastLoadError.url})`
        : "";
    throw new Error(
      `browser navigation did not load: the panel webview stayed on ${lastUrl.length > 0 ? lastUrl : "<empty>"} (readyState=${JSON.stringify(lastReady)}, last eval error=${JSON.stringify(lastErr)})${loadErr}. The browser panel may not be open or attached yet — open it, or retry browser_navigate.`,
    );
  }
  await sleep(400);
  return { url: lastUrl, readyState: lastReady };
}

/* ------------------------------ 站点数据清理（设置页"浏览器数据"） ------------------------------ */

/** 面板 `<webview>` 的持久化分区（渲染端 partition 属性同值）：清除类操作
 *  落在它的 session 上。**不要用删磁盘目录的方式替代**——应用运行时目录
 *  被 session 占着句柄，删不干净、还会留下半截缓存。 */
/* ------------------------------ 控制台日志 ------------------------------ */

type ConsoleLevel = "error" | "warning" | "info" | "debug";
type ConsoleEntry = {
  id: number;
  level: ConsoleLevel;
  message: string;
  source: string;
  line: number;
  ts: number;
};

/** 环缓冲上限：页面控制台可能非常吵（三方 SDK 刷屏），只保留最近 N 条 */
const CONSOLE_MAX = 300;
/** 摄入预算：1s 最多 200 条真正进缓冲。console-message 事件在主进程派发，
 *  WebGL 调试页每帧打印 draw call 时能到上万条/秒——不封顶的话主进程要逐条
 *  建对象、攒 150ms 批量 IPC；主窗口渲染进程忙（流式更新/guest 合成）时发送
 *  队列还会在主进程里排队，内存和 CPU 一起涨。超出部分直接丢弃，flush 时补
 *  一条「已省略 N 条」让控制台面板仍能看出发生过刷屏。 */
const CONSOLE_MAX_PER_SEC = 200;
const consoleBudget = new ConsoleMessageBudget(CONSOLE_MAX_PER_SEC);
const consoleEntries: ConsoleEntry[] = [];
let consoleSeq = 0;
/** 已挂监听器的 guest（holdGuest 幂等重入保护） */
const consoleWired = new WeakSet<WebContents>();
/** 批量推送：高峰期逐条发 IPC 太吵，攒 150ms 一发 */
const consolePending: ConsoleEntry[] = [];
let consoleFlushTimer: NodeJS.Timeout | null = null;

function flushConsole(): void {
  consoleFlushTimer = null;
  const dropped = consoleBudget.takeDropped();
  if (dropped > 0) {
    const note: ConsoleEntry = {
      id: ++consoleSeq,
      level: "warning",
      message: `已省略 ${dropped} 条控制台消息（页面刷屏保护）`,
      source: "",
      line: 0,
      ts: Date.now(),
    };
    consoleEntries.push(note);
    if (consoleEntries.length > CONSOLE_MAX) {
      consoleEntries.splice(0, consoleEntries.length - CONSOLE_MAX);
    }
    consolePending.push(note);
  }
  if (consolePending.length === 0) return;
  const batch = consolePending.splice(0, consolePending.length);
  notify("browser:console", { entries: batch });
}

function clearConsole(): void {
  consoleEntries.length = 0;
  consolePending.length = 0;
  consoleBudget.reset();
  if (consoleFlushTimer !== null) {
    clearTimeout(consoleFlushTimer);
    consoleFlushTimer = null;
  }
  // 主进程清了、渲染端没清会让旧页日志一直挂在面板上（导航/面板重建后
  // 错误计数还是上一页的）。reset 帧让两侧同一时刻归零。
  notify("browser:console", { entries: [], reset: true });
}

/** 面板内页面统一用应用同款细滚动条：guest 页面默认滚动条是 Chromium 原生
 *  样式（宽、带轨道底色），与主界面的 6px 悬浮式滚动条不一致，观感很跳。
 *  用 insertCSS（cssOrigin:"user"）压过页面自身样式；导航会清掉注入，
 *  由 did-finish-load 重新注入（旧 key 先撤销，避免多层叠加）。 */
const PANEL_SCROLLBAR_CSS = `
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background-color: rgba(127,127,127,0.35); border-radius: 9999px; }
  ::-webkit-scrollbar-thumb:hover { background-color: rgba(127,127,127,0.55); }
  ::-webkit-scrollbar-corner { background: transparent; }
`;
const scrollbarCssKeys = new WeakMap<WebContents, string>();

function injectPanelScrollbars(wc: WebContents): void {
  if (wc.isDestroyed()) return;
  const prev = scrollbarCssKeys.get(wc);
  if (prev) {
    wc.removeInsertedCSS(prev).catch(() => {});
    scrollbarCssKeys.delete(wc);
  }
  wc.insertCSS(PANEL_SCROLLBAR_CSS, { cssOrigin: "user" })
    .then((key) => {
      if (!wc.isDestroyed()) scrollbarCssKeys.set(wc, key);
    })
    .catch(() => {
      /* 注入失败不拦浏览 */
    });
}

/** agent 注入的页面样式（browser_inject_css）。
 *
 *  单独开一条通道而不是复用 browser_evaluate：样式只改外观、读不到页面数据，
 *  所以不该背上 `agent.evaluate` 的按站授权（那会把"调个样式"变成一次打断）。
 *  用 insertCSS(cssOrigin:"user") 压过页面自身样式；导航会清掉注入，由
 *  did-finish-load 重放（与上面面板滚动条同一套机制）。
 *  能注入什么由 browser-css.ts 判定（禁 @import、url() 只认 data:/#片段）。
 */
type AgentCssSheet = { id: string; css: string; key?: string };
/** 样式表 id 的上限与允许字符：它会进工具结果，也是本页样式表的键 */
const AGENT_CSS_MAX_ID_CHARS = 64;
const AGENT_CSS_ID_RE = /^[A-Za-z0-9._-]+$/;
const agentCssSheets = new WeakMap<WebContents, Map<string, AgentCssSheet>>();

function agentCssMap(wc: WebContents): Map<string, AgentCssSheet> {
  let map = agentCssSheets.get(wc);
  if (!map) {
    map = new Map();
    agentCssSheets.set(wc, map);
  }
  return map;
}

function dropAgentCssSheet(wc: WebContents, sheet: AgentCssSheet): void {
  if (!sheet.key || wc.isDestroyed()) return;
  wc.removeInsertedCSS(sheet.key).catch(() => {
    /* 文档已经换掉：没什么可撤的 */
  });
}

/** 导航后重放（insertCSS 随文档走）：按注入顺序重放，key 一并更新。
 *  重放是异步的，期间用户可能已经 clear 掉这张表——回调里必须再确认它仍在
 *  当前页的表里，否则会拿到一个"已从记录中删除但样式确实生效"的孤儿表。 */
function reapplyAgentCss(wc: WebContents): void {
  const map = agentCssSheets.get(wc);
  if (!map || map.size === 0 || wc.isDestroyed()) return;
  for (const sheet of map.values()) {
    sheet.key = undefined;
    wc.insertCSS(sheet.css, { cssOrigin: "user" })
      .then((key) => {
        const current = agentCssSheets.get(wc);
        if (wc.isDestroyed() || current?.get(sheet.id) !== sheet) {
          // 页面已销毁，或这张表在重放期间被 clear/覆盖：撤销刚注入的样式
          wc.removeInsertedCSS(key).catch(() => {});
          return;
        }
        sheet.key = key;
      })
      .catch(() => {
        /* 注入失败不拦浏览 */
      });
  }
}

/** browser_inject_css 的实现：只接受 CSS 文本，永不执行脚本 */
async function injectAgentCss(wc: WebContents, params: any): Promise<{ output: string }> {
  const map = agentCssMap(wc);
  const rawId = typeof params?.id === "string" ? params.id.trim() : "";
  // id 会进工具结果、也是本页样式表的键：限长 + 限字符，避免模型用超长串撑大结果
  if (rawId.length > AGENT_CSS_MAX_ID_CHARS || (rawId && !AGENT_CSS_ID_RE.test(rawId))) {
    throw new Error(
      `browser_inject_css: invalid id (max ${AGENT_CSS_MAX_ID_CHARS} chars, ` +
        "letters/digits/._- only). Use a short name like \"dark\" or omit it.",
    );
  }
  if (params?.clear === true) {
    if (rawId) {
      const sheet = map.get(rawId);
      if (sheet) {
        dropAgentCssSheet(wc, sheet);
        map.delete(rawId);
      }
      return { output: `Cleared injected CSS "${rawId}" (${map.size} sheet(s) left in this tab).` };
    }
    for (const sheet of map.values()) dropAgentCssSheet(wc, sheet);
    map.clear();
    return { output: "Cleared all injected CSS in this tab." };
  }
  const css = typeof params?.css === "string" ? params.css : "";
  if (!css.trim()) throw new Error("missing param: css");
  const rejection = agentCssRejection(css);
  if (rejection) throw new Error(`browser_inject_css rejected: ${rejection}`);
  // 同一 id 覆盖（重注入先撤旧 key，避免多层叠加）；id 缺省就是 "default"
  const id = rawId || "default";
  const existing = map.get(id);
  if (!existing && map.size >= AGENT_CSS_MAX_SHEETS) {
    throw new Error(
      `too many injected stylesheets (${map.size}) in this tab; clear one first with ` +
        `browser_inject_css { clear: true, id: "…" }`,
    );
  }
  if (existing) dropAgentCssSheet(wc, existing);
  let key = "";
  try {
    key = await wc.insertCSS(css, { cssOrigin: "user" });
  } catch (err) {
    throw new Error(
      `browser_inject_css failed: ${String((err as Error)?.message ?? err)} — ` +
        "the page may be navigating; retry after it settles",
    );
  }
  map.set(id, { id, css, key });
  const url = safePageUrl(wc);
  return {
    output:
      `Injected CSS as "${id}" (${css.length} chars, user origin) into ${url || "the current page"}. ` +
      "It stays applied across navigations in this tab until you clear it or close the tab. " +
      "Use browser_shot to check how it looks; do not spend a browser_evaluate call on styling.",
  };
}

function wireConsole(wc: WebContents): void {
  if (consoleWired.has(wc)) return;
  consoleWired.add(wc);
  // 交接早采：attach→绑定之间攒下的首屏日志补进本页缓冲，随批量推送一并给面板
  // （面板挂载时那次全量拉取跑在页面存在之前，空手而归，这些日志它没见过）。
  const early = earlyConsole.take(wc.id);
  for (const item of early) {
    const entry: ConsoleEntry = { id: ++consoleSeq, ...item };
    consoleEntries.push(entry);
    consolePending.push(entry);
  }
  if (consoleEntries.length > CONSOLE_MAX) {
    consoleEntries.splice(0, consoleEntries.length - CONSOLE_MAX);
  }
  if (early.length > 0 && consoleFlushTimer === null) {
    consoleFlushTimer = setTimeout(flushConsole, 150);
  }
  wc.on("console-message", (details) => {
    const message = String(details?.message ?? "");
    if (!message || HOST_CONSOLE_NOISE_RE.test(message)) return;
    // 刷屏预算在入口扣：超额的连对象都不建，主进程摄入量有硬上界
    if (!consoleBudget.allow()) return;
    const level = (details?.level ?? "info") as ConsoleLevel;
    const entry: ConsoleEntry = {
      id: ++consoleSeq,
      level,
      message: message.length > 2000 ? `${message.slice(0, 2000)}…` : message,
      source: String(details?.sourceId ?? ""),
      line: Number(details?.lineNumber ?? 0),
      ts: Date.now(),
    };
    consoleEntries.push(entry);
    if (consoleEntries.length > CONSOLE_MAX) {
      consoleEntries.splice(0, consoleEntries.length - CONSOLE_MAX);
    }
    consolePending.push(entry);
    if (consoleFlushTimer === null) consoleFlushTimer = setTimeout(flushConsole, 150);
  });
  // DevTools 默认行为：主框架导航即清空（保留日志关）；否则错误会带着旧页的
  // 上下文一路累积，面板上的统计失去意义
  wc.on("did-start-navigation", (_e, _url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    clearConsole();
    // 网络摘要同口径：新文档的请求不该和上一页混在一张表里
    clearNetworkEntries(wc);
  });
  // 细滚动条：导航后重注入（insertCSS 随文档走），当前文档则立即注入一次
  wc.on("did-finish-load", () => {
    injectPanelScrollbars(wc);
    // agent 注入的样式同口径：导航换掉文档后重放，否则模型改过的外观会无声消失
    reapplyAgentCss(wc);
    // 渲染后端留痕：Windows 上 WebGPU（Dawn/D3D12）的 pipeline 编译会把共享
    // GPU 进程按住几秒，表现为整窗冻结后自愈；同一页面切 WebGL2 就正常。
    // 只记能力与 DPR，不碰页面内容。
    void wc
      .executeJavaScript("({ webgpu: 'gpu' in navigator, dpr: window.devicePixelRatio })")
      .then((v) =>
        logInfo(
          `[browser] page backend: webgpu=${v?.webgpu === true} dpr=${Number(v?.dpr) || "?"}`,
        ),
      )
      .catch(() => {
        /* 页面正在销毁/导航：忽略 */
      });
  });
  injectPanelScrollbars(wc);
}

/** 面板底部控制台：全量拉取（挂载/重连时对齐真相） */
function browserConsoleGet(): any {
  return { entries: consoleEntries.slice() };
}

/** 面板底部控制台：手动清空 */
function browserConsoleClear(): null {
  clearConsole();
  return null;
}

/** agent 侧的控制台读取（browser_console 工具）：只回最近的若干条，带级别过滤。
 *  与 UI 的全量拉取分开：模型不该被整页日志灌满上下文。 */
function browserConsoleRead(args: { level?: unknown; limit?: unknown; clear?: unknown }): { output: string } {
  const level = typeof args?.level === "string" ? args.level : "";
  let entries = consoleEntries.slice();
  if (level && level !== "all") entries = entries.filter((e) => e.level === level);
  const limit =
    typeof args?.limit === "number" && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(Math.trunc(args.limit), 200))
      : 40;
  const picked = entries.slice(-limit);
  // 来源（脚本 URL）是页面可控内容：同一段内联脚本可以被写成几十 KB 的 data:/带
  // 长 query 的 url，逐条铺进工具结果会直接吃掉预算，先截断再拼。
  let sourceClipped = false;
  const header =
    entries.length === 0
      ? `console: no${level && level !== "all" ? ` ${level}` : ""} messages captured yet. ` +
        "Messages appear only while this page is loaded (the buffer clears on navigation)."
      : `console: last ${picked.length} of ${entries.length}${level && level !== "all" ? ` ${level}` : ""} message(s):\n` +
        picked
          .map((e) => {
            const source = truncateUrl(e.source);
            if (source !== e.source) sourceClipped = true;
            const where = e.source ? ` (${source}:${e.line})` : "";
            return `- [${e.level}] ${e.message}${where}`;
          })
          .join("\n") +
        (sourceClipped ? `\n(已省略：来源 url 上限 ${MODEL_URL_MAX_CHARS} 字符)` : "");

  if (args?.clear === true) clearConsole();
  return { output: header };
}

/** agent 侧的网络摘要（browser_network 工具）：CDP Network 事件的有界缓冲，
 *  只给摘要。filter failed = 失败与 4xx/5xx，xhr = Fetch/XHR，all = 全部。 */
async function browserNetwork(args: {
  filter?: unknown;
  limit?: unknown;
  clear?: unknown;
}): Promise<{ output: string }> {
  const wc = ensureGuest();
  if (!wc) throw new Error(PANEL_NOT_OPEN);
  // 让 CDP 附着起来（缓冲在 attach 期间持续录入；重 attach 需要重新 enable）
  await sendCdp(wc, "Network.enable").catch(() => undefined);
  const filter = typeof args?.filter === "string" ? args.filter : "all";
  const limit =
    typeof args?.limit === "number" && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(Math.trunc(args.limit), 100))
      : 30;
  const all = networkEntries(wc);
  const matched = all.filter((entry) => {
    if (filter === "failed") {
      return Boolean(entry.failed) || (entry.status !== null && entry.status >= 400);
    }
    if (filter === "xhr") return /xhr|fetch/i.test(entry.resourceType);
    return true;
  });
  const picked = matched.slice(-limit);
  if (args?.clear === true) clearNetworkEntries(wc);
  if (picked.length === 0) {
    return {
      output:
        `network: no ${filter === "all" ? "" : `${filter} `}requests captured yet ` +
        `(${all.length} recorded). Recording starts when the page is driven or fetched — ` +
        "reload the page (browser_reload) to capture a full load.",
    };
  }
  const lines = picked.map((entry) => {
    const status = entry.failed ? `FAILED ${entry.failed}` : entry.status === null ? "pending" : String(entry.status);
    const ms = entry.durationMs === null ? "" : ` ${entry.durationMs}ms`;
    // 入库时已截断；这里再截一次是兜底（旧缓冲/别的写入路径），口径一致
    const url = truncateNetworkUrl(entry.url);
    return `- ${entry.method} ${url} → ${status}${ms}${entry.resourceType ? ` [${entry.resourceType}]` : ""}`;
  });
  const truncated = picked.some((entry) => entry.urlTruncated || truncateNetworkUrl(entry.url) !== entry.url);
  return {
    output:
      `network: last ${picked.length} of ${matched.length} ${filter === "all" ? "" : `${filter} `}request(s):\n` +
      (truncated ? `(urls truncated to ${NETWORK_URL_MAX_CHARS} chars)\n` : "") +
      lines.join("\n"),
  };
}

/* ------------------------------ guest 生命周期 ------------------------------ */

/** 导航日志脱敏：查询参数值打码（OAuth code / 临时票据不进 7 天日志），
 *  参数形态的 hash（`#access_token=…`，隐式 OAuth 流）整体打码；普通 SPA
 *  路由 hash（`#/sub-app`）保留，便于对照跳转链路。超长 URL 截断，防单行
 *  日志被 data:/超长 query 撑爆。 */
const LOG_URL_MAX_CHARS = 2_000;
function redactUrlForLog(raw: string): string {
  try {
    const u = new URL(raw);
    // basic-auth 凭据（https://user:pass@host）不进日志
    u.username = "";
    u.password = "";
    for (const key of new Set(u.searchParams.keys())) {
      u.searchParams.set(key, "***");
    }
    if (u.hash.includes("=")) u.hash = "#***";
    const out = u.toString();
    return out.length > LOG_URL_MAX_CHARS ? `${out.slice(0, LOG_URL_MAX_CHARS)}…` : out;
  } catch {
    return raw.length > LOG_URL_MAX_CHARS
      ? `${raw.slice(0, LOG_URL_MAX_CHARS)}…`
      : raw;
  }
}

/** 接受一个 guest 句柄（校验 fail closed：误绑主窗口 webContents 会让 agent 的
 *  eval 直接操作应用自己的 UI）。重复接受同一 guest 幂等。
 *  owner：渲染端当前会话 id。同一个 guest 的属主不可变更——切会话必须销毁
 *  旧 webview 再绑定新 guest（见 resolveGuestOwner）。 */
function holdGuest(wc: WebContents, owner: string | null): WebContents {
  if (guest !== wc) {
    guest = wc;
    guestOwner = owner;
    guestNav = { loading: false, url: "" };
    lastLoadError = null;
    // 导航在途追踪（见 guestNav 注释）：browser_navigate 判定「已在加载同
    // 一 URL」的依据。换 guest（面板重挂载）时整体复位
    wc.on("did-start-loading", () => {
      guestNav.loading = true;
    });
    wc.on("did-stop-loading", () => {
      guestNav.loading = false;
    });
    wc.on("did-start-navigation", (_e, url, isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      guestNav.url = String(url ?? "");
      // 跳转溯源：主框架跨文档导航留 info，SPA 的 pushState/replaceState
      // 只留 debug（hash 路由会频繁触发，info 级会把日志刷爆）。「打开
      // 微前端就跳走」时对照 did-redirect-navigation / popup 日志即可区分
      // 服务端 3xx、页面 JS 跳转（只有 start 没有 redirect）与 window.open
      // 原地导航。
      if (isInPlace) logDebug(`[browser] nav in-page: ${redactUrlForLog(guestNav.url)}`);
      else logInfo(`[browser] nav start: ${redactUrlForLog(guestNav.url)}`);
    });
    wc.on("did-redirect-navigation", (_e, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      logInfo(`[browser] nav redirect -> ${redactUrlForLog(String(url ?? ""))}`);
    });
    // 页内快捷键转发：焦点在 webview 里时键事件不会冒泡到宿主文档，渲染端的
    // ⌘F/⌘G 监听收不到。这一层拦下来转给渲染端（按 webContentsId 定靶），
    // 并 preventDefault 掉，避免同时触发页面自己的 Ctrl+F 处理。
    wc.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      const accel = process.platform === "darwin" ? input.meta : input.control;
      if (!accel) return;
      const key = String(input.key ?? "").toLowerCase();
      const kind = key === "f" ? "find" : key === "g" ? (input.shift ? "prev" : "next") : "";
      if (!kind) return;
      event.preventDefault();
      emitToWindows("browser:find-shortcut", { webContentsId: wc.id, kind });
    });
    wc.on("did-navigate", (_e, url, httpResponseCode) => {
      logInfo(
        `[browser] nav commit: ${redactUrlForLog(String(url ?? ""))} (${httpResponseCode})`,
      );
    });
    // 首次绑定时记一条 UA：部分内网门户会按 UA 把非 Chrome 客户端重定向到
    // 兼容/登录页，复现「一打开就跳」时先和普通浏览器对比这一行。
    // 首次绑定时记一条 UA：部分内网门户会按 UA 把非 Chrome 客户端重定向到
    // 兼容/登录页，复现「一打开就跳」时先和普通浏览器对比这一行。
    try {
      logInfo(`[browser] guest UA: ${wc.getUserAgent()}`);
    } catch {
      /* 绑定与销毁的极窄竞态：拿不到就算了，不能阻断 guest 绑定 */
    }
    // 主框架加载失败：错误页/断网/DNS 失败时给工具一个可读原因，而不是
    // 只看到“停在 chrome-error://”。
    wc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame) return;
      logWarn(
        `[browser] nav failed (${code}): ${String(desc ?? "")} ${redactUrlForLog(String(url ?? ""))}`,
      );
      lastLoadError = {
        code: Number(code) || 0,
        desc: String(desc ?? ""),
        url: String(url ?? ""),
        ts: Date.now(),
      };
    });
    // 元素卸载/主文档刷新 → guest 随 DOM 销毁：清引用与日志，工具侧回到「面板没开」口径。
    // 只有当前 guest 才重置全局状态：切会话时新 guest 可能先绑定，旧 guest
    // 的 destroyed 事件晚到，不能把新页面的导航/错误/控制台状态一起清掉。
    wc.once("destroyed", () => {
      unbindBrowserDialogGuest(wc);
      if (guest !== wc) return;
      guest = null;
      guestOwner = null;
      guestNav = { loading: false, url: "" };
      lastLoadError = null;
      clearConsole();
    });
    // 单 webview 阶段：window.open/target=_blank 原地导航（源页面留在引擎历史里，
    // 可后退）。多标签落地后再改为新标签；popup 的 URL 走同一白名单。
    try {
      wc.setWindowOpenHandler(({ url }) => {
        const raw = String(url ?? "");
        if (isAllowedBrowserUrl(raw) && raw !== "about:blank") {
          popupNote = raw;
          logInfo(`[browser] popup -> in-place: ${redactUrlForLog(raw)}`);
          void wc.loadURL(raw).catch((e: unknown) => {
            logWarn(`[browser] popup navigation failed: ${String((e as Error)?.message ?? e)}`);
          });
          return { action: "deny" };
        }
        logWarn(`[browser] blocked popup: ${redactUrlForLog(raw)}`);
        return { action: "deny" };
      });
    } catch {
      /* 绑定晚于销毁等边缘：忽略 */
    }
    // 主框架自导航也只放行白名单协议（拦 data:/javascript: 等）。
    wc.on("will-navigate", (event, navUrl) => {
      const raw = String(navUrl ?? "");
      if (raw === "about:blank" || isAllowedBrowserUrl(raw)) return;
      event.preventDefault();
      logWarn(`[browser] blocked navigation: ${raw}`);
    });
    bindBrowserDialogGuest(wc);
    // DevTools 开关留痕：调试 3D/WebGL 页时 DevTools 与页面共用 GPU 进程，
    // 冻结发生在「DevTools 打开期间」还是平时要靠这行对照。
    wc.on("devtools-opened", () => logInfo("[browser] devtools opened (detached)"));
    // 关掉 DevTools 时把设备度量覆盖补回来：打开前 releaseCdpForDevtools 已经把 CDP
    // 让出去了，覆盖随 session 失效；不补的话设备模式要等下一次视口/比例变化才恢复清晰。
    // 挂在这条常驻监听上（而不是 open 时 once）：不会因反复开关累加监听。
    wc.on("devtools-closed", () => {
      logInfo("[browser] devtools closed");
      // 只对本 page 的 guest 补覆盖：若用户已切去别的会话、这个 guest 不属于
      // 当前 activeToolOwner，也不该弹属主错误（applyEmulation 内部已 try）
      void applyEmulation(wc);
    });
    // 隔离自检：<webview> guest 必须独立于宿主渲染进程。正常是独立进程（同站点/
    // 同 partition 也不会合并），真有哪天被合并了——重页面 60fps + 大内存会直接
    // 压到主窗口 UI 上，日志里必须能第一时间看到，而不是靠猜。
    try {
      const hostPid = wc.hostWebContents?.getOSProcessId();
      const guestPid = wc.getOSProcessId();
      if (hostPid && guestPid) {
        if (hostPid === guestPid) {
          logWarn(
            `[browser] guest shares the host renderer process (pid=${guestPid}); ` +
              "a heavy page can starve the main window",
          );
        } else {
          logInfo(`[browser] guest isolated: pid=${guestPid} (host renderer pid=${hostPid})`);
        }
      }
    } catch {
      /* 进程信息不可用（销毁竞态）：忽略 */
    }
  } else if (owner !== null) {
    // 同一个 guest 不允许改属主：属主切换必须走「旧 webview 销毁 → 新 guest
    // 绑定」，否则切会话时复用的同一个 <webview> 会把页面直接交给新会话的
    // agent（跨会话串控）。渲染端已按会话 key 重挂载，这里再 fail closed。
    guestOwner = resolveGuestOwner(guestOwner, owner);
  }
  wireConsole(wc);
  return wc;
}

/** `<webview>` guest 显式绑定：渲染端（did-attach / dom-ready 后）上报 id 与属主。 */
function browserBindGuest(args: {
  webContentsId?: number | null;
  threadId?: unknown;
}): null {
  const id = Number(args?.webContentsId ?? 0);
  const wc = Number.isInteger(id) && id > 0 ? webContents.fromId(id) : undefined;
  if (!wc || wc.isDestroyed()) throw new Error("browser_bind_guest: webContents not found");
  if (wc.getType() !== "webview") {
    throw new Error(`browser_bind_guest: not a <webview> guest (type=${wc.getType()})`);
  }
  const threadId = typeof args?.threadId === "string" ? args.threadId.trim() : "";
  holdGuest(wc, threadId.length > 0 ? threadId : null);
  return null;
}

/** 属主校验：agent 工具只能驱动“本会话面板”的 guest。 */
function assertGuestOwner(owner: string): void {
  if (!guest || guest.isDestroyed()) throw new Error(PANEL_NOT_OPEN);
  if (!guestOwner) {
    throw new Error(
      "browser panel has no owning conversation yet: reopen the browser panel and retry",
    );
  }
  if (!owner) {
    throw new Error(
      "browser tool call has no conversation owner: reopen the browser panel and retry",
    );
  }
  if (guestOwner !== owner) {
    throw new Error(
      `browser panel belongs to another conversation (owner=${guestOwner}); this call is from ${owner}. ` +
        "Switch to that conversation to drive its browser, or stop using browser tools here.",
    );
  }
}

/** 取 guest：显式绑定优先；工具执行期间禁止兜底发现，并做属主校验。 */
function ensureGuest(): WebContents | null {
  const wc = guest && !guest.isDestroyed() ? guest : null;
  // guestOwner 为空说明渲染端的 bind 还没到：先返回 guest，让 waitForGuest
  // 继续等属主上报，而不是在这里误报“没有属主”。
  if (activeToolOwner !== null && wc && guestOwner !== null) {
    assertGuestOwner(activeToolOwner);
  }
  if (wc) return wc;
  return null;
}

/** 等 guest 就绪：同一轮里 data-panelOpen 帧与工具调用前后脚到达，渲染端挂载
 *  `<webview>` 到 dom-ready/did-attach 上报之间 guest 还不存在。
 *  requireOwner：工具调用为 true，等到属主上报后再放行（避免抢别的会话）。 */
async function waitForGuest(maxMs: number, requireOwner = false): Promise<WebContents | null> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const wc = ensureGuest();
    if (wc && (!requireOwner || (activeToolOwner !== null && guestOwner === activeToolOwner))) {
      return wc;
    }
    if (Date.now() >= deadline) return wc;
    await sleep(100);
  }
}

/** 工具动作期间登记调用方 owner：期间 ensureGuest 只认这个会话的 guest。
 *  用栈而不是计数：并发两个会话的工具调用交错时，后结束的调用不能把栈弹成
 *  一个仍在飞的别人的 owner（否则 ensureGuest 的属主检查会按错的 owner 判）。 */
const toolOwnerStack: string[] = [];
function withToolOwner<T>(owner: string, fn: () => Promise<T>): Promise<T> {
  const entry = owner ?? "";
  toolOwnerStack.push(entry);
  activeToolOwner = entry;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      const idx = toolOwnerStack.lastIndexOf(entry);
      if (idx !== -1) toolOwnerStack.splice(idx, 1);
      activeToolOwner = toolOwnerStack.length > 0 ? toolOwnerStack[toolOwnerStack.length - 1]! : null;
    });
}

/* ------------------------------ 视口 ------------------------------ */

function viewportPayload(vp: ViewportMode): any {
  return vp.mode === "fill"
    ? { mode: "fill", width: null, height: null }
    : { mode: "fixed", width: vp.width, height: vp.height };
}

/** 视口由渲染端按 CSS 尺寸落位（`<webview>` 元素本身就是视口）：这里存状态、广播，
 *  并同步设备模式的光栅比例（见 applyEmulation）；页面重排交给元素尺寸变化
 *  （fill=撑满面板 / fixed=居中固定尺寸） */
function setViewport(vp: ViewportMode): void {
  state.viewport = vp;
  notify("browser:viewport", viewportPayload(vp));
  void applyEmulation();
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function browserViewportSet(args: { mode?: string | null; width?: number | null; height?: number | null }): null {
  const vp: ViewportMode =
    args?.mode === "fixed" && args.width != null && args.height != null
      ? { mode: "fixed", width: clamp(Number(args.width), 200, 4000), height: clamp(Number(args.height), 200, 4000) }
      : { mode: "fill" };
  setViewport(vp);
  return null;
}

function browserViewportGet(): any {
  return viewportPayload(state.viewport);
}

/** 设备模式的显示比例（渲染端上报）：把 guest 的 deviceScaleFactor 压到「最终显示
 *  尺寸 / 逻辑尺寸」，页面就按屏幕像素光栅化，上层 CSS 缩放只搬像素、不再重采样。
 *  这是设备模式不糊的唯一办法——`<webview>` 是独立进程的 guest，光栅分辨率由它
 *  自己的 dsf 决定，宿主的 transform 改不了它（普通 iframe 会被 Blink 按合成比例
 *  重光栅化，所以同一个缩放写在 iframe 上看不出差别）。
 *
 *  参数**在 attach 之后**才读：两次并发调用（改尺寸 + 立刻切回自适应）都会按
 *  「此刻的状态」落，不会是慢的那次拿旧参数把新状态盖掉。 */
async function applyEmulation(targetWc?: WebContents | null): Promise<void> {
  try {
    // 显式给了 targetWc（devtools-closed / bindPage 回调）就只操作那一个 guest，
    // 不经 ensureGuest()——否则全局 guest 指针若正指向别的会话，会给别人的
    // 页面压光栅比例、挂 debugger。没传时才走带 activeToolOwner 校验的 ensureGuest。
    // 本函数处处是 void 调用（即发即忘），任何异常都不外泄成 unhandled rejection。
    const wc =
      targetWc !== undefined
        ? targetWc && !targetWc.isDestroyed()
          ? targetWc
          : null
        : ensureGuest();
    if (!wc) return;
    const before = state.viewport;
    const wantsOverride =
      before.mode === "fixed" && state.displayScale != null && Math.abs(state.displayScale - 1) > 0.02;
    if (wantsOverride) {
      // 这里会真的挂上 debugger（惰性 attach）：设备模式要即时清晰，不能等第一次
      // 动作。DevTools 占着 debugger 时 attach 会失败——那就保持原样，只是清晰度
      // 增益，不能因此把设备模式的尺寸切换弄成报错。
      await ensureCdp(wc);
    }
    // ⚠ 读状态必须在 await 之后：并发交错时让「最新状态」胜出（见函数注释）
    const vp = state.viewport;
    const scale = state.displayScale;
    if (vp.mode === "fixed" && scale != null && Math.abs(scale - 1) > 0.02) {
      await setDeviceEmulation(wc, {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: clamp(scale, 0.1, 4),
      });
    } else {
      // 自适应 / 比例≈1：清掉覆盖，视口继续由元素尺寸驱动
      await setDeviceEmulation(wc, null);
    }
  } catch {
    /* 见上：纯清晰度增强，失败不回滚功能 */
  }
}

/** 渲染端上报显示缩放：面板宽度变化只改显示比例、不改视口，所以单独一条命令，
 *  不走 setViewport 的广播（否则每次 resize 都会把各标签的 vp 重推一遍） */
function browserViewportScale(args: { displayScale?: number | null }): null {
  const raw = Number(args?.displayScale);
  state.displayScale = Number.isFinite(raw) && raw > 0 ? clamp(raw, 0.1, 8) : null;
  void applyEmulation();
  return null;
}

/** 取图期间把光栅比例抬到 2x：设备模式把 dsf 压到显示比例（常见 0.4~0.6）后，
 *  `Page.captureScreenshot` 的输出会跟着缩水（1280 宽 @0.54 → 691 像素宽），模型
 *  拿到的图就看不清字了。抬到 2x 而不是 1x：屏幕原生 DPR 普遍 1.25~1.5，1x 只能
 *  算「不糊」，小字笔画仍然脆；2x 留有重采样余量，最终边长由 `screenshotScaleForMaxDim`
 *  按 maxDim / 16MP 预算封顶，不会无限变大。拍完按**当前**状态恢复。
 *  抬分辨率只是清晰度增益：失败也不能把整次取图弄挂。 */
async function withCaptureRaster<T>(fn: () => Promise<T>): Promise<T> {
  const wc = ensureGuest();
  const vp = state.viewport;
  const scale = state.displayScale;
  if (!wc || vp.mode !== "fixed" || scale == null || scale >= 0.98) return await fn();
  const width = vp.width;
  const height = vp.height;
  try {
    await setDeviceEmulation(wc, { width, height, deviceScaleFactor: 2 });
  } catch {
    /* 抬不起来就按当前分辨率拍：图小一点，但别让取图失败 */
  }
  try {
    return await fn();
  } finally {
    // 直接按目标 guest 恢复（不依赖此刻 activeToolOwner 仍是本会话）：
    // 并发调用交错结束时，这里只还原自己刚改过的那个 wc，不碰别的会话
    await applyEmulation(wc);
  }
}

async function browserOpenDevtools(): Promise<null> {
  const wc = ensureGuest();
  if (!wc) throw new Error("browser panel not open");
  // 同一个 webContents 只能挂一个 debugger：先让出 CDP，DevTools 才能打开。
  // 覆盖随 session 失效，但关掉 DevTools 的恢复由绑定期就挂好的 devtools-closed
  // 监听负责（见 wireConsole 附近），这里不用再挂。
  await releaseCdpForDevtools(wc);
  wc.openDevTools({ mode: "detach" });
  return null;
}

/* ------------------------------ 页面元素拾取（"选择元素"） ------------------------------ */

/** 注入页面的拾取器：高亮悬停元素 + 左上角标签徽标（Chrome 元素拾取同款交互），
 *  点击即选中并回传元素信息；Esc 取消。整个脚本是"返回 Promise 的表达式"——
 *  executeJavaScript 会等这个 Promise 落定，所以一次调用就是一次完整拾取会话。
 *  重复调用先取消上一个（防叠加多套监听）。 */
const PICK_ELEMENT_JS = `(() => new Promise((resolve) => {
  try { if (window.__kovaPicker) window.__kovaPicker.cancel(); } catch (e) {}
  var box = document.createElement("div");
  var badge = document.createElement("div");
  var S = box.style, BS = badge.style;
  // 中性锌灰（与主界面同族）：不用绿/蓝；暗底页面靠角标的白描边保持可见
  S.position = "fixed"; S.zIndex = "2147483646"; S.pointerEvents = "none";
  S.border = "1.5px solid #52525b"; S.background = "rgba(82,82,91,0.14)";
  S.borderRadius = "2px"; S.transition = "all 40ms linear";
  BS.position = "fixed"; BS.zIndex = "2147483647"; BS.pointerEvents = "none";
  BS.background = "#27272a"; BS.color = "#fafafa"; BS.font = "11px/1.5 ui-monospace, monospace";
  BS.padding = "0 5px"; BS.borderRadius = "3px"; BS.maxWidth = "70vw";
  BS.boxShadow = "0 0 0 1px rgba(255,255,255,0.55)";
  BS.whiteSpace = "nowrap"; BS.overflow = "hidden"; BS.textOverflow = "ellipsis";
  document.documentElement.appendChild(box);
  document.documentElement.appendChild(badge);
  var done = false;
  function label(el) {
    var s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    else if (el.classList && el.classList.length) s += "." + el.classList[0];
    return s;
  }
  function selector(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      var s = node.tagName.toLowerCase();
      if (node.id) { parts.unshift("#" + node.id); break; }
      if (node.classList && node.classList.length) s += "." + node.classList[0];
      parts.unshift(s);
      node = node.parentElement;
      if (node === document.body || node === document.documentElement) break;
    }
    return parts.join(" > ");
  }
  function place(el) {
    var r = el.getBoundingClientRect();
    S.left = r.left + "px"; S.top = r.top + "px";
    S.width = r.width + "px"; S.height = r.height + "px";
    // 角标贴住高亮框左上角（底缘略压在框线上，读作"这个框的标签"）；
    // 顶部空间不够（元素贴着视口上缘）时落到框内侧
    BS.left = Math.max(0, r.left - 1) + "px";
    BS.top = (r.top > 22 ? r.top - 17 : r.top + 1) + "px";
    BS.textContent = label(el);
  }
  function cleanup() {
    try { document.removeEventListener("mousemove", onMove, true); } catch (e) {}
    try { document.removeEventListener("click", onClick, true); } catch (e) {}
    try { document.removeEventListener("keydown", onKey, true); } catch (e) {}
    try { box.remove(); } catch (e) {}
    try { badge.remove(); } catch (e) {}
    try { window.__kovaPicker = null; } catch (e) {}
  }
  function finish(payload) { if (done) return; done = true; cleanup(); resolve(payload); }
  function onMove(e) { var t = e.target; if (t && t.nodeType === 1) place(t); }
  function onClick(e) {
    var el = e.target;
    if (!el || el.nodeType !== 1) return;
    e.preventDefault(); e.stopPropagation();
    // 先把元素滚到视口中间再量 rect：否则部分在视口外的元素截图会被裁错。
    try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (err) {}
    var r = el.getBoundingClientRect();
    finish({
      ok: true,
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      classes: Array.prototype.slice.call(el.classList || []).slice(0, 5),
      selector: selector(el),
      text: String(el.innerText || el.textContent || "").trim().slice(0, 300),
      html: String(el.outerHTML || "").slice(0, 2000),
      url: location.href,
      title: document.title || "",
      rect: { x: r.left, y: r.top, width: r.width, height: r.height }
    });
  }
  function onKey(e) { if (e.key === "Escape") { e.preventDefault(); finish({ ok: false, cancelled: true }); } }
  window.__kovaPicker = { cancel: function () { finish({ ok: false, cancelled: true }); } };
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
}))()`;

/** 拾取会话上限：超时自动取消（注入脚本里没有计时器，超时由这里竞速兜住） */
const PICK_TIMEOUT_MS = 120_000;

/** 页面元素拾取：返回 {ok:false} 表示用户取消/超时；成功时附元素截图（尽力而为）。
 *  截图走 capturePage + rect 裁剪（CSS 像素 = DIP），面积过大时跳过（base64 太大没意义）。 */
async function browserPickElement(): Promise<any> {
  const wc = ensureGuest();
  if (!wc) throw new Error("browser panel not open");
  const timeout = new Promise<{ ok: false; timeout: true }>((resolve) =>
    setTimeout(() => resolve({ ok: false, timeout: true }), PICK_TIMEOUT_MS),
  );
  let raw: any;
  try {
    raw = await Promise.race([wc.executeJavaScript(PICK_ELEMENT_JS, true), timeout]);
  } catch (e: any) {
    throw new Error(`browser_pick_element: ${e?.message ?? e}`);
  }
  // 超时兜底：把页面里的拾取器收掉（否则监听器与高亮框一直挂着）
  if (raw?.ok === false && raw.timeout)
    void wc.executeJavaScript(`(() => { try { window.__kovaPicker && window.__kovaPicker.cancel(); } catch (e) {} })()`).catch(() => {});
  if (!raw?.ok) return raw ?? { ok: false, cancelled: true };
  let shot: string | null = null;
  const r = raw.rect;
  if (r && r.width >= 4 && r.height >= 4 && r.width * r.height <= 400_000) {
    try {
      // CSS px → DIP：页面 zoom 不是 1 时 capturePage 的 rect 需要按缩放换算。
      const zoom = typeof wc.getZoomFactor === "function" ? wc.getZoomFactor() || 1 : 1;
      const img = await wc.capturePage({
        x: Math.round(r.x * zoom),
        y: Math.round(r.y * zoom),
        width: Math.round(r.width * zoom),
        height: Math.round(r.height * zoom),
      });
      if (!img.isEmpty()) {
        // toDataURL 是同步编码；元素截图小，但同样留痕（重页面/高 DPI 时不是零成本）
        const t0 = Date.now();
        shot = img.toDataURL();
        noteMainOp("browser:pick-shot", Date.now() - t0);
      }
    } catch {
      /* 截图失败不拦拾取：对话框里退回纯文本信息 */
    }
  }
  return { ...raw, shot };
}

/** 取消进行中的拾取（面板上的"取消"按钮；Esc 也可以，在页面里生效） */
async function browserPickCancel(): Promise<null> {
  const wc = ensureGuest();
  if (!wc) return null;
  await wc
    .executeJavaScript(`(() => { try { window.__kovaPicker && window.__kovaPicker.cancel(); } catch (e) {} })()`)
    .catch(() => {});
  return null;
}

/** DevTools 定向命令（对齐 Trae 地址栏右侧下拉）：
 *  open=只打开；inspect=元素拾取；device=设备工具栏；console=控制台。
 *  拾取/设备/控制台没有对应 API，走 DevTools 前端自身的快捷键
 *  （Cmd/Ctrl+Shift+C / M / J），键发到 DevTools 自己的 webContents 上。
 *  DevTools 前端是异步加载的：opened 事件 ≠ 前端就绪，发键前留一小段
 *  加载窗口（轮询 dom-ready 拿不到 DevTools 的 WebContents 事件面，
 *  短延时是最稳的近似；按键失败不影响 DevTools 已打开这一事实）。 */
async function browserDevtoolsCommand(args: { command?: string | null }): Promise<null> {
  const wc = ensureGuest();
  if (!wc) throw new Error("browser panel not open");
  const cmd = String(args?.command ?? "open");
  const key = cmd === "inspect" ? "C" : cmd === "device" ? "M" : cmd === "console" ? "J" : null;
  if (!wc.isDevToolsOpened()) {
    await releaseCdpForDevtools(wc);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 3_000);
      wc.once("devtools-opened", () => {
        clearTimeout(timer);
        resolve();
      });
      wc.openDevTools({ mode: "detach" });
    });
  }
  if (!key) return null;
  const dt = wc.devToolsWebContents;
  if (dt && !dt.isDestroyed()) {
    await sleep(400);
    const modifiers: Array<"meta" | "control" | "shift"> =
      process.platform === "darwin" ? ["meta", "shift"] : ["control", "shift"];
    try {
      dt.sendInputEvent({ type: "keyDown", keyCode: key, modifiers });
      dt.sendInputEvent({ type: "keyUp", keyCode: key, modifiers });
    } catch (e: any) {
      logWarn(`[browser] devtools shortcut failed: ${e?.message ?? e}`);
    }
  }
  return null;
}

/* ------------------------------ 快照与 agent 动作 ------------------------------ */

/** 上一份快照（增量 diff 的对端）与序号：动作之间默认只回"变了什么"，
 *  显式 `full: true`、首次快照、页面导航之后才回全量（跨文档 ref 不可比） */
let lastSnapshotFrame: SnapshotFrame | null = null;
let snapshotSeq = 0;

/** 合并主框架 + 子框架的快照：每个 frame 跑同一份 SNAPSHOT_JS，子框架元素的
 *  ref 加 `f<n>:` 前缀（n = frameTreeNodeId，跨快照稳定）。读不到的 frame
 *  （跨域 + 尚未提交文档 + 已 detach）整帧跳过，不影响主框架结果。 */
async function collectSnapshot(wc: WebContents): Promise<BrowserSnapshotData> {
  const main = (await evalJson(SNAPSHOT_JS)) as BrowserSnapshotData;
  if (main?.ok === false) throw new Error(`snapshot failed: ${main.error ?? "unknown error"}`);
  const frames = subFrames(wc);
  const picked = frames.slice(0, MAX_SNAPSHOT_FRAMES);
  const merged: BrowserSnapshotData = {
    ...main,
    elements: [...(main.elements ?? [])],
    dom: [...(main.dom ?? [])],
  };
  if (picked.length === 0) {
    lastFrameTargets = [];
    return merged;
  }
  const results = await Promise.all(
    picked.map(async (frame) => {
      try {
        const data = (await evalInFrame(frame, SNAPSHOT_JS)) as BrowserSnapshotData;
        return data && data.ok !== false ? { frame, data } : null;
      } catch {
        // 单帧失败（跨域限制/正在导航/渲染进程忙）不拖累整份快照
        return null;
      }
    }),
  );
  const targets: SnapshotFrameTarget[] = [];
  const frameList: BrowserSnapshotFrameInfo[] = [];
  for (const entry of results) {
    if (!entry) continue;
    const { frame, data } = entry;
    const key = `f${frame.frameTreeNodeId}`;
    targets.push({ key, frame, url: String(data.url ?? frame.url ?? "") });
    frameList.push({ key, url: String(data.url ?? frame.url ?? "") });
    for (const el of data.elements ?? []) {
      merged.elements!.push({ ...el, ref: `${key}:${el.ref}`, frame: key });
    }
    for (const node of data.dom ?? []) {
      merged.dom!.push({
        ...node,
        ...(node.ref ? { ref: `${key}:${node.ref}` } : {}),
        frame: key,
      });
    }
    if (data.elementsTruncated) merged.elementsTruncated = true;
    if (data.domTruncated) merged.domTruncated = true;
  }
  lastFrameTargets = targets;
  if (frameList.length > 0) merged.frames = frameList;
  if (frames.length > picked.length) merged.framesSkipped = frames.length - picked.length;
  return merged;
}

async function snapshotOutput(options?: { full?: boolean }): Promise<any> {
  const wc = ensureGuest();
  if (!wc) throw new Error(PANEL_NOT_OPEN);
  const v = await collectSnapshot(wc);
  const formatted = formatSnapshot(v ?? {});
  const url = String(v?.url ?? "");
  const title = String(v?.title ?? "");
  const next: SnapshotFrame = {
    id: ++snapshotSeq,
    url,
    title,
    elements: (Array.isArray(v?.elements) ? v.elements : []) as SnapshotElementLike[],
    // 可见文本行也进 diff：纯文本/标题变化（例如点了"展开"只改正文）此前会被
    // 判成"页面没有变化"，把模型带偏。与 elements 一样是快照时算好的最小集合。
    text: snapshotTextLines(v?.dom as any),
  };
  const prev = lastSnapshotFrame;
  lastSnapshotFrame = next;
  // 空页面也走全量：增量说"没有变化"会让模型以为页面还有内容
  const full = options?.full === true || !prev || prev.url !== url || formatted.empty;
  let out = full
    ? formatted.output
    : formatSnapshotDelta(diffSnapshots(prev, next), {
        id: next.id,
        url,
        title,
        total: next.elements.length,
      });
  let truncated = full ? formatted.truncated : false;
  if (formatted.empty) {
    out +=
      url.length === 0 || url === "about:blank"
        ? "\n\n（面板还停在 about:blank，这一页根本没加载出来。别在这里重试快照：先确认浏览器面板已打开，或重新 browser_navigate）"
        : "\n\n（页面无可交互元素或文本，可能仍在加载；canvas/WebGL 页面请用 browser_shot 看图）";
  }
  // 动作副作用旁注（popup / 下载）：放在快照头部，模型能知道点出了什么。
  const notes: string[] = [];
  if (popupNote) {
    notes.push(`↪ popup opened: ${popupNote}`);
    popupNote = null;
  }
  while (downloadNotes.length > 0) {
    const note = downloadNotes.shift();
    if (note) notes.push(note);
  }
  // 自动化期间被主进程代答的弹窗（不弹原生框）：必须在模型看到的头部留痕，
  // 否则页面"什么都没发生"会被误读成页面没响应。
  if (!wc.isDestroyed()) {
    for (const note of consumeBrowserDialogNotes(wc)) notes.push(`⚠ ${note}`);
  }
  if (notes.length > 0) out = `${notes.join("\n")}\n\n${out}`;
  return { output: out, url, title, truncated, snapshotId: next.id };
}

async function currentUrl(): Promise<string> {
  if (!ensureGuest()) throw new Error(PANEL_NOT_OPEN);
  const v = await pageState();
  const url = String(v?.url ?? "").trim();
  if (url.length === 0) {
    throw new Error(
      "the panel webview has no loaded document yet (location.href is empty). Navigate it first, or pass an explicit url to browser_shot.",
    );
  }
  if (url === "about:blank") {
    throw new Error(
      "the browser panel is still on about:blank — it has not navigated anywhere yet. Pass an explicit url to browser_shot to photograph a specific page instead.",
    );
  }
  return url;
}

/* ------------------------------ 动作辅助 ------------------------------ */

const VIEWPORT_JS = `JSON.stringify({ w: window.innerWidth, h: window.innerHeight, sx: window.scrollX, sy: window.scrollY })`;

function numberParam(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function viewportSize(): Promise<{ w: number; h: number }> {
  const v = await evalJson(VIEWPORT_JS).catch(() => null);
  return {
    w: Number((v as any)?.w) || 0,
    h: Number((v as any)?.h) || 0,
  };
}

async function resolvePoint(
  ref: string,
  options?: { scroll?: boolean },
): Promise<{
  cx: number;
  cy: number;
  ax: number;
  ay: number;
  width: number;
  height: number;
}> {
  const { bare, frame } = frameForRef(ref);
  const script = resolveScript(bare, options?.scroll !== false);
  // 子框架不带 userGesture：只是 scrollIntoView + 量 rect，不需要页面激活；
  // 跨进程 dialog 我们拦不住（见 evalRefGesture 的注释）。
  const v = frame ? await evalInFrame(frame, script) : await evalJson(script);
  if (v?.ok === false) throw new Error(String(v.error ?? `stale ref: ${ref}`));
  const width = Number(v.width);
  const height = Number(v.height);
  // 主框架：脚本给的 ax/ay 已经是页面坐标，直接用。
  if (!frame) {
    return {
      cx: Number(v.cx),
      cy: Number(v.cy),
      ax: Number(v.ax),
      ay: Number(v.ay),
      width,
      height,
    };
  }
  // 子框架：rect 是 frame 内视口坐标，叠上 frame 偏移后才是顶层视口坐标；
  // clip 用的是顶层页面坐标，再加顶层滚动。
  const offset = await frameViewportOffset(frame);
  const scroll = await topScroll();
  const left = Number(v.left);
  const top = Number(v.top);
  return {
    cx: Math.round(offset.x + left + width / 2),
    cy: Math.round(offset.y + top + height / 2),
    ax: Math.round(offset.x + left + scroll.x),
    ay: Math.round(offset.y + top + scroll.y),
    width,
    height,
  };
}

/** 需要 user activation 的页面脚本（聚焦/全选/select/check）统一走这里：
 *  userGesture 下执行。注意 CDP 输入事件不产生 user activation——Chromium 会
 *  压掉无激活的 confirm/alert，所以 agent 的 click/press 不会弹出模态框；
 *  要驱动弹窗流程时由模型用 browser_evaluate 显式 el.click()（userGesture 会
 *  让弹窗真正打开），再用 browser_dialog 接受/拒绝。 */
async function evalGestureAction(js: string, what: string): Promise<any> {
  const wc = ensureGuest();
  if (!wc) throw new Error(PANEL_NOT_OPEN);
  let result: {
    result?: { value?: unknown };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  try {
    result = (await sendCdpRacingDialog(wc, "Runtime.evaluate", {
      expression: js,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })) as typeof result;
  } catch (err) {
    const hint = pendingDialogHint(wc);
    if (hint) throw new Error(hint);
    throw err;
  }
  if (result?.exceptionDetails) {
    throw new Error(
      `${what} failed: ${
        result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        "unknown error"
      }`,
    );
  }
  const v = result?.result?.value as
    | { ok?: boolean; error?: string; tag?: string; editable?: boolean; value?: string }
    | undefined;
  if (v?.ok === false) throw new Error(`${what} failed: ${v.error ?? "unknown error"}`);
  return v;
}

/**
 * 把键盘/文本输入的浏览器焦点移进 guest 页面。
 *
 * CDP 的 Input.insertText / Input.dispatchKeyEvent 对 <webview> 不是按目标页
 * 派发的，而是落到「浏览器进程当前聚焦的 RenderWidgetHost」上：宿主窗口里聊天
 * 输入框还握着焦点时，agent 打的字、按的 Enter 会写进聊天框（用户实测的
 * 「输入跑到对话框」）。鼠标事件不受影响——它们按坐标派发到 guest。
 *
 * 做法：在宿主文档里 focus 对应的 <webview> 元素（不触发页面内点击副作用），
 * 焦点回到 guest 后键盘事件才会进页面。实测 guest.focus()（WebContents 级）和
 * Page.bringToFront 都无效，只有聚焦宿主里的 <webview> 元素可靠。返回是否成功。
 */
async function focusGuestForKeyboard(guestWc: WebContents): Promise<boolean> {
  if (guestWc.isDestroyed()) return false;
  const embedder = guestWc.hostWebContents;
  if (!embedder || embedder.isDestroyed()) return false;
  try {
    const focused = await embedder.executeJavaScript(`(() => {
      var nodes = document.querySelectorAll("webview");
      for (var i = 0; i < nodes.length; i++) {
        var wv = nodes[i];
        var id = 0;
        try { id = wv.getWebContentsId(); } catch (e) { continue; }
        if (id !== ${guestWc.id}) continue;
        if (wv.closest("[inert]")) return false;
        try { wv.focus(); } catch (e) { return false; }
        return document.activeElement === wv;
      }
      return false;
    })()`);
    if (focused !== true) {
      logWarn("[browser] could not move keyboard focus into the browser guest");
      return false;
    }
    // 宿主 activeElement 指向 <webview> 只是必要条件：再从 guest 侧确认文档
    // 真的拿到了键盘焦点（CDP 键盘输入按这个焦点路由）。窗口退到后台时该信号
    // 依然成立，不会挡住后台自动化。
    if ((await guestWc.executeJavaScript("document.hasFocus() === true")) !== true) {
      logWarn("[browser] browser guest did not take keyboard focus");
      return false;
    }
    return true;
  } catch (e: any) {
    logWarn(`[browser] moving keyboard focus into guest failed: ${e?.message ?? e}`);
    return false;
  }
}

/** 输入是否真的落到元素上：精确等于目标文本，或内容已被改写（掩码/受控输入
 *  会规范化输入内容）。空白或与插入前完全一致都算没落上。 */
function typeLanded(after: string, before: string, text: string): boolean {
  if (after === text) return true;
  return after.length > 0 && after !== before;
}

/** ref 优先，其次显式坐标；都没有就报参数错误。 */
async function pointFromArgs(p: any): Promise<{ x: number; y: number }> {
  const ref = typeof p?.ref === "string" ? p.ref : "";
  if (ref) {
    const r = await resolvePoint(ref);
    return { x: r.cx, y: r.cy };
  }
  const x = numberParam(p?.x);
  const y = numberParam(p?.y);
  if (x != null && y != null) return { x, y };
  throw new Error("missing param: ref (or x+y)");
}

/** 点击落点：显式坐标 > ref；跨域 iframe 里 ref 算不出可信坐标，左键单击退到
 *  页面内合成点击（右键/双击没有等价的退路，如实报错）。 */
async function clickTarget(
  p: any,
): Promise<
  { kind: "point"; point: { x: number; y: number } } | { kind: "js"; ref: string; note: string }
> {
  const x = numberParam(p?.x);
  const y = numberParam(p?.y);
  if (x != null && y != null) return { kind: "point", point: { x, y } };
  const ref = typeof p?.ref === "string" ? p.ref : "";
  if (!ref) throw new Error("missing param: ref (or x+y)");
  try {
    const r = await resolvePoint(ref);
    return { kind: "point", point: { x: r.cx, y: r.cy } };
  } catch (err) {
    if (!(err instanceof CrossOriginFrameError)) throw err;
    const leftClick = p?.button !== "right" && p?.button !== "middle" && p?.doubleClick !== true;
    if (!leftClick) throw err;
    // ref 必须**保留 `f{n}:` 前缀**：evalRefAction 靠它把脚本派发进那个子框架。
    // 早先这里剥成 bare，脚本就落在顶层文档上——顶层没有这个 ref 会报 stale，
    // 若顶层恰好有同 role|name|selector 的元素则会点错元素。
    return {
      kind: "js",
      ref,
      note:
        "note: the target is inside a cross-origin iframe — it was clicked with a page-script " +
        "click inside that frame (synthetic, no user activation). If nothing changed, this page " +
        "may require a trusted click; take a snapshot and look for an equivalent control outside " +
        "the iframe.",
    };
  }
}

function pendingDialogHint(wc: WebContents): string | null {
  const dialog = getPendingDialog(wc);
  if (!dialog) return null;
  return (
    `JavaScript ${dialog.type} dialog opened: ${JSON.stringify(dialog.message.slice(0, 200))}. ` +
    "Call browser_dialog with accept/dismiss, then continue."
  );
}

/** 动作后的收敛：dialog 打开时不 waitStable（executeJavaScript 会被阻塞）。
 *  输入事件改为不等响应后，dialog 事件可能比 settle 晚几十毫秒，先短轮询。 */
async function settleAction(wc: WebContents, guard?: CancelGuardLike): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    if (getPendingDialog(wc)) return;
    await sleep(50);
  }
  if (getPendingDialog(wc)) return;
  await waitStable(ACTION_SETTLE_MS, false, "", guard);
}

/** 动作结果：有 dialog 就回可读提示（快照会挂），否则回新快照。 */
async function actionOutput(wc: WebContents, options?: { note?: string }): Promise<any> {
  const hint = pendingDialogHint(wc);
  if (hint) return { output: `${options?.note ? `${options.note}\n` : ""}${hint}` };
  const out = await snapshotOutput();
  if (options?.note) out.output = `${options.note}\n\n${out.output}`;
  return out;
}

/** CDP clip 的缩放只乘设备 scale factor，不乘页面 zoom（Electron 实测：
 *  DPR=4/zoom=2 时 clip 100×100 scale=1 仍输出 200×200）。window.devicePixelRatio
 *  包含 zoom，必须除掉 getZoomFactor。导航竞态/异常时按 1 算。 */
async function pageDeviceScaleFactor(wc: WebContents): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      wc.executeJavaScript("window.devicePixelRatio || 1"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("devicePixelRatio timed out")),
          2_000,
        );
        timer.unref?.();
      }),
    ]);
    const raw =
      typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : 1;
    const zoom =
      typeof wc.getZoomFactor === "function" ? wc.getZoomFactor() || 1 : 1;
    return deviceScaleFromDpr(raw, zoom);
  } catch {
    return 1;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 纯色帧判定（截图空白守卫）：缩到 32×32，数"与中心像素明显不同"的点占比。
 *
 * 整个视口/整页截图里，正常页面总有百分之几的像素与中心色不同（文字、边框、
 * 图片）；隐藏标签（面板切走时 `<webview>` 只是 visibility:hidden）或还没渲染
 * 完的页面拿到的是纯色帧，占比≈0。只看 32×32 是刻意的：判据只需要"有没有
 * 内容"，缩略图解码是这条路径的唯一新增成本。
 *
 * 只在用户没指定 clip/ref 时用——一块显式指定的区域本来就可能真是纯色。
 */
function looksBlankImage(base64: string): boolean {
  try {
    const image = nativeImage.createFromBuffer(Buffer.from(base64, "base64"));
    if (image.isEmpty()) return false;
    const size = image.getSize();
    if (size.width < 8 || size.height < 8) return false;
    const thumb = image.resize({ width: 32, height: 32, quality: "good" });
    const bitmap = thumb.toBitmap();
    const pixels = 32 * 32;
    if (bitmap.length < pixels * 4) return false;
    // 参考色取中心点而不是左上角：左上角常是圆角/边框/透明区域
    const mid = (16 * 32 + 16) * 4;
    let differing = 0;
    for (let i = 0; i < pixels; i++) {
      const o = i * 4;
      if (
        Math.abs(bitmap[o] - bitmap[mid]) +
          Math.abs(bitmap[o + 1] - bitmap[mid + 1]) +
          Math.abs(bitmap[o + 2] - bitmap[mid + 2]) >
        36
      ) {
        differing += 1;
      }
    }
    // 32×32 里不到 5 个点与中心色不同 = 纯色帧
    return differing / pixels < 0.005;
  } catch {
    return false;
  }
}

/** 面板活页面截图：Page.captureScreenshot（登录态/滚动位置都在），失败退回 capturePage。 */
async function captureLiveShot(wc: WebContents, p: any): Promise<any> {
  const maxDim = clamp(Number(p?.maxDim) || 1920, 320, 7680);
  const quality = clamp(Number(p?.quality) || 80, 30, 100);
  const format = p?.format === "png" ? "png" : "jpeg";
  // maxDim / 像素预算按物理像素算：CDP 输出会再乘一次设备 scale。
  const deviceScale = await pageDeviceScaleFactor(wc);

  let clip: { x: number; y: number; width: number; height: number; scale?: number } | null = null;
  if (p?.clip && typeof p.clip === "object") {
    const c = p.clip as Record<string, unknown>;
    const width = Number(c.width);
    const height = Number(c.height);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      clip = {
        x: Number(c.x) || 0,
        y: Number(c.y) || 0,
        width,
        height,
      };
    }
  } else if (typeof p?.ref === "string" && p.ref) {
    const r = await resolvePoint(p.ref);
    clip = { x: r.ax, y: r.ay, width: r.width, height: r.height };
  } else {
    const metrics = (await cdpLayoutMetrics(wc).catch(() => null)) as any;
    const content = metrics?.cssContentSize ?? metrics?.contentSize;
    const viewport = metrics?.cssVisualViewport ?? metrics?.visualViewport;
    if (p?.fullPage === true) {
      const width = Number(content?.width) || 0;
      const height = Number(content?.height) || 0;
      if (width > 0 && height > 0) clip = { x: 0, y: 0, width, height };
    } else {
      const width = Number(viewport?.clientWidth) || 0;
      const height = Number(viewport?.clientHeight) || 0;
      if (width > 0 && height > 0) {
        clip = {
          x: Number(viewport?.pageX) || 0,
          y: Number(viewport?.pageY) || 0,
          width,
          height,
        };
      }
    }
  }

  if (clip) {
    const scale = screenshotScaleForMaxDim(
      clip.width,
      clip.height,
      maxDim,
      deviceScale,
      16_000_000,
    );
    if (scale < 1) clip = { ...clip, scale };
  }

  // 重拍阶梯：先降质量，再缩尺寸；每一次都是异步 CDP 调用，主线程不缩图。
  // （显式 url 的 browser-shot.ts 会同步跑 resize/toJPEG 阶梯；活页面这里刻意
  //  不学它——全页 16MP 时那套在主线程上要几百毫秒。唯一的例外是超预算且
  //  clip 为 null 的死角，见下方 fitWithinBudget。）
  const tiers =
    format === "jpeg"
      ? [
          { shrink: 1, quality },
          { shrink: 0.75, quality: Math.max(35, quality - 15) },
          { shrink: 0.55, quality: Math.max(30, quality - 30) },
        ]
      : [
          { shrink: 1, quality },
          { shrink: 0.65, quality },
          { shrink: 0.45, quality },
        ];
  // clip 为 null 时 shrink 无处生效：PNG 三档的 CDP 参数完全相同（quality 只
  // 对 JPEG 有效），同一请求拍 3 次纯属浪费 → 只拍一张。JPEG 各档仍能降
  // quality，阶梯保留。
  const ladder = !clip && format === "png" ? tiers.slice(0, 1) : tiers;

  let base64 = "";
  let bytes = 0;
  let bestQuality = quality;
  const baseScale = clip?.scale ?? 1;
  const captureAt = async (shrink: number, tierQuality: number): Promise<string> => {
    const attemptClip = clip
      ? { ...clip, scale: Math.max(0.01, baseScale * shrink) }
      : null;
    const params: Record<string, unknown> = {
      format,
      ...(format === "jpeg" ? { quality: tierQuality } : {}),
      ...(attemptClip
        ? {
            clip: attemptClip,
            // clip 可能落在视口外（用户显式坐标/高于视口的元素）。实测
            // captureBeyondViewport=false 时 Chromium 直接给白图；ref 路径
            // 虽然 scrollIntoView 过，统一设 true 也不会改变视口内结果。
            captureBeyondViewport: true,
          }
        : {}),
    };
    const shot = await captureCdpScreenshot(wc, params);
    return typeof shot?.data === "string" ? shot.data : "";
  };

  for (const tier of ladder) {
    let candidate = "";
    try {
      candidate = await captureAt(tier.shrink, tier.quality);
    } catch {
      // DevTools 打开时 CDP 不可用。capturePage + toJPEG 在 Windows 的 WebGL 页上
      // 不仅慢，还会和 DevTools/主窗口抢同一个 GPU 进程（整窗冻住几秒）；没有可用
      // 图时直接给可执行的错误，不退回同步编码。已经拿到过图则保留它继续返回。
      if (wc.isDevToolsOpened() && !base64) {
        throw new Error(
          "DevTools is open for the browser page; close it to take screenshots " +
            "(the agent cannot drive the page while DevTools is attached).",
        );
      }
      // 其他 debugger 占用/瞬态失败：已成功的图比退回视口截图更有价值。
      break;
    }
    if (!candidate) continue;
    const candidateBytes = base64DecodedBytes(candidate);
    // 保留目前最小的一张：后续档位失败或反而更大时不能丢掉已成功的图
    if (!base64 || candidateBytes < bytes) {
      base64 = candidate;
      bytes = candidateBytes;
      bestQuality = tier.quality;
    }
    if (candidateBytes <= SHOT_INLINE_BUDGET_BYTES) break;
  }

  // 三档都超预算时按字节比例再缩一次（只改 CDP clip.scale，主线程不缩图）
  if (base64 && bytes > SHOT_INLINE_BUDGET_BYTES && clip) {
    const baseForFit = baseScale > 0 ? baseScale : 1;
    const fitScale = Math.max(
      0.01,
      Math.min(
        baseForFit,
        baseForFit * Math.sqrt(SHOT_INLINE_BUDGET_BYTES / bytes) * 0.95,
      ),
    );
    if (fitScale < baseForFit) {
      try {
        const candidate = await captureAt(fitScale / baseForFit, bestQuality);
        if (candidate) {
          const candidateBytes = base64DecodedBytes(candidate);
          if (candidateBytes < bytes) {
            base64 = candidate;
            bytes = candidateBytes;
          }
        }
      } catch {
        /* 保留已有最小图 */
      }
    }
  }

  // 主线程缩图兜底（两条路径共用）：按超预算比例缩一次再编码；失败保留
  // 原图，至少不要让截图工具整体失败。
  const fitWithinBudget = (
    image: NativeImage,
    encodedBytes: number,
    encodeQuality: number,
  ): { image: NativeImage; encoded: Buffer } | null => {
    try {
      const size = image.getSize();
      const ratio = Math.sqrt(SHOT_INLINE_BUDGET_BYTES / encodedBytes) * 0.95;
      const resized = image.resize({
        width: Math.max(1, Math.round(size.width * ratio)),
        height: Math.max(1, Math.round(size.height * ratio)),
        quality: "best",
      });
      const encoded =
        format === "png" ? resized.toPNG() : resized.toJPEG(encodeQuality);
      return encoded.length > 0 ? { image: resized, encoded } : null;
    } catch {
      return null;
    }
  };

  if (!base64) {
    let image = await wc.capturePage();
    if (!image.isEmpty()) {
      const t0 = Date.now();
      // capturePage 返回设备像素；maxDim 是物理像素口径，兜底也要遵守。
      const rawSize = image.getSize();
      const maxSide = Math.max(rawSize.width, rawSize.height);
      if (maxSide > maxDim) {
        const ratio = maxDim / maxSide;
        image = image.resize({
          width: Math.max(1, Math.round(rawSize.width * ratio)),
          height: Math.max(1, Math.round(rawSize.height * ratio)),
          quality: "good",
        });
      }
      let encoded = format === "png" ? image.toPNG() : image.toJPEG(quality);
      // 回退路径也受内联预算约束；仅超预算时在主线程缩一次图。
      if (encoded.length > SHOT_INLINE_BUDGET_BYTES) {
        const fit = fitWithinBudget(image, encoded.length, quality);
        if (fit) {
          image = fit.image;
          encoded = fit.encoded;
        }
      }
      noteMainOp("browser:shot-encode", Date.now() - t0);
      base64 = encoded.toString("base64");
      bytes = encoded.length;
    }
  } else if (bytes > SHOT_INLINE_BUDGET_BYTES && !clip) {
    // clip 为 null 时 CDP 阶梯与 fit-scale 兜底都无从生效（无 scale 可调、PNG
    // 无 quality）：此时 CDP 拍到的是视口大小的图，主线程缩一次的开销有界，
    // 与 capturePage 兜底共用同一缩图口径。
    const fit = fitWithinBudget(
      nativeImage.createFromBuffer(Buffer.from(base64, "base64")),
      bytes,
      bestQuality,
    );
    if (fit) {
      base64 = fit.encoded.toString("base64");
      bytes = fit.encoded.length;
    }
  }
  // 空白帧守卫：整页/视口截图拍到纯色帧，多半是该标签当前不可见（面板切走、
  // webview 只是 visibility:hidden）或页面还没渲染完。等一拍重拍一次；仍白就
  // 给结果打 blank 标记，工具层会明说"这张图不可信"，不把白图当成功交给模型。
  let blank = false;
  if (base64 && !p?.clip && !p?.ref && looksBlankImage(base64)) {
    await sleep(200);
    try {
      const retry = await captureAt(1, quality);
      if (retry && !looksBlankImage(retry)) {
        base64 = retry;
        bytes = base64DecodedBytes(retry);
      } else {
        blank = true;
      }
    } catch {
      blank = true;
    }
  }
  if (!base64) throw new Error("screenshot produced no output");
  if (bytes > SHOT_INLINE_BUDGET_BYTES) {
    logWarn(
      `[browser] screenshot still ${bytes} bytes after shrink (budget ${SHOT_INLINE_BUDGET_BYTES})`,
    );
  }

  // 宽高从图片头读（只看前 64KB），不再为两个整数在主线程把整图解码成位图；
  // 只有未知格式才回退 nativeImage。
  const measureStart = Date.now();
  const size =
    imageSizeFromBuffer(Buffer.from(base64.slice(0, 64 * 1024), "base64")) ??
    nativeImage.createFromBuffer(Buffer.from(base64, "base64")).getSize();
  noteMainOp("browser:shot-measure", Date.now() - measureStart);

  return {
    base64,
    mimeType: format === "png" ? "image/png" : "image/jpeg",
    bytes,
    width: size.width,
    height: size.height,
    url: wc.getURL(),
    // 重拍后仍是纯色帧：页面确实没内容（或该标签不可见），别让模型把白图当页面
    ...(blank ? { blank: true } : {}),
  };
}

async function waitViewportApplied(
  width: number | null,
  height: number | null,
  guard?: CancelGuardLike,
): Promise<void> {
  // fill 模式没有目标尺寸；给渲染端一拍完成重排即可。
  if (width == null || height == null) {
    await sleep(250);
    return;
  }
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (cancelled(guard)) throw new Error("browser action cancelled");
    try {
      const v = await evalJson(
        `JSON.stringify({ w: window.innerWidth, h: window.innerHeight })`,
      );
      if (
        v &&
        typeof v === "object" &&
        Math.abs(Number((v as any).w) - width) <= 1 &&
        Math.abs(Number((v as any).h) - height) <= 1
      ) {
        return;
      }
    } catch {
      /* 重排瞬间 eval 丢失：下一轮 */
    }
    await sleep(100);
  }
}

async function historyAction(
  direction: "back" | "forward",
  guard?: CancelGuardLike,
): Promise<any> {
  const wc = ensureGuest();
  if (!wc) throw new Error(PANEL_NOT_OPEN);
  const history = wc.navigationHistory;
  const canGo = direction === "back" ? history.canGoBack() : history.canGoForward();
  if (!canGo) {
    const out = await snapshotOutput();
    out.output = `历史里没有更${direction === "back" ? "早" : "晚"}的页面（url 未变化）\n\n${out.output}`;
    return out;
  }
  if (direction === "back") history.goBack();
  else history.goForward();
  await waitStable(ACTION_SETTLE_MS, false, "", guard);
  return await snapshotOutput();
}

async function reloadPage(guard?: CancelGuardLike): Promise<any> {
  const wc = ensureGuest();
  if (!wc) throw new Error(PANEL_NOT_OPEN);
  lastLoadError = null;
  wc.reload();
  await waitStable(ACTION_SETTLE_MS, false, "", guard);
  return await snapshotOutput();
}

/**
 * browser_shot 的入口：显式 url 走隐藏窗口（不碰面板）；无 url 拍面板当前页。
 * 无 url 必须在属主上下文里取 URL（currentUrl → ensureGuest 会校验 owner）。
 * 阶段 3 会把无 url 分支换成 CDP 活页面截图。
 */
async function captureLive(
  p: any,
  owner: string,
  guard?: CancelGuardLike,
): Promise<any> {
  const maxDim = typeof p?.maxDim === "number" ? p.maxDim : null;
  const quality = typeof p?.quality === "number" ? p.quality : null;
  const explicit = typeof p?.url === "string" && p.url.trim().length > 0;
  if (explicit) {
    const shot = await import("./browser-shot");
    return shot.capture(String(p.url).trim(), maxDim, quality, guard);
  }
  return withToolOwner(owner, async () => {
    const wc = ensureGuest();
    if (!wc) throw new Error(PANEL_NOT_OPEN);
    const hint = pendingDialogHint(wc);
    if (hint) throw new Error(hint);
    // URL 可用性校验（about:blank / 空文档给清晰错误）。dialog 刚被关闭的
    // 渲染器上 executeJavaScript 可能瞬态失败（UnknownVizError 一类）：
    // 重试一次再放弃。
    try {
      await currentUrl();
    } catch (err) {
      if (cancelled(guard) || String((err as Error)?.message ?? err).startsWith(PANEL_NOT_OPEN)) throw err;
      await sleep(250);
      await currentUrl();
    }
    return await withCaptureRaster(() => captureLiveShot(wc, p));
  });
}

async function runTool(
  name: string,
  p: any,
  owner = "",
  guard?: CancelGuardLike,
): Promise<any> {
  if (actionBusy) throw new Error("browser busy: another browser action is still in flight");
  actionBusy = true;
  // 自动化窗口：权限请求直接拒绝、弹窗交给 CDP 处理（见 browser-automation）。
  const endAutomation = beginBrowserAutomation();
  const previousOwner = activeToolOwner;
  activeToolOwner = owner ?? "";
  try {
    if (name === "browser_navigate") {
      // 面板 <webview> 由渲染端挂载，did-attach 上报后才可驱动：等 guest
      // 出现（data-panelOpen 帧与工具调用是同轮的前后脚）
      if (!(await waitForGuest(PANEL_WAIT_MS, true))) throw new Error(PANEL_NOT_OPEN);
      assertGuestOwner(owner);
      const url = parseBrowserUrl(String(p?.url ?? ""));
      let retried = false;
      for (;;) {
        if (cancelled(guard)) {
          stopGuest();
          throw new Error("browser action cancelled");
        }
        const wc = ensureGuest();
        if (!wc) throw new Error(PANEL_NOT_OPEN);
        const before = await pageState()
          .then((v) => String(v?.url ?? ""))
          .catch(() => "");
        if (before !== url) {
          // 渲染端 src 通道已在加载同一 URL 时不要再 loadURL（见 guestNav 注释）：
          // 跳过让 src 那次自己落地。若 src 加载失败，waitStable 报「did not
          // load」走下面的重试——届时 loading 已复位，这里照常 loadURL
          const srcInFlight = guestNav.loading && isSamePage(guestNav.url, url);
          if (!srcInFlight) {
            lastLoadError = null;
            try {
              await wc.loadURL(url);
            } catch (e: any) {
              const msg = `browser_navigate: navigate failed: ${e?.message ?? e}`;
              if (!retried) {
                logWarn(`[browser] ${msg}; retrying once`);
                retried = true;
                await sleep(300);
                continue;
              }
              throw new Error(msg);
            }
          }
        }
        try {
          const settled = await waitStable(NAVIGATE_SETTLE_MS, !retried, before, guard);
          const outcome = classifyNavigation({
            requested: url,
            landed: settled.url,
            readyState: settled.readyState,
            sawPage: true,
          });
          if (!outcome.ok) {
            if (!retried) {
              retried = true;
              continue;
            }
            throw new Error(navigationFailure(outcome.reason));
          }
          const out = await snapshotOutput();
          if (outcome.redirected) {
            // 重定向是正常结果（http→https、登录跳转），不再当错误；只标注落点。
            out.output = `↪ redirected to ${outcome.url}\n\n${out.output}`;
            out.redirected = true;
          }
          return out;
        } catch (e: any) {
          const msg = String(e?.message ?? e);
          if (!retried && msg.startsWith("browser navigation did not load")) {
            logWarn(`[browser] ${msg}; retrying once`);
            retried = true;
            continue;
          }
          throw e;
        }
      }
    }

    if (!(await waitForGuest(PANEL_WAIT_MS, true))) throw new Error(PANEL_NOT_OPEN);
    assertGuestOwner(owner);
    const activeGuest = ensureGuest();
    if (!activeGuest) throw new Error(PANEL_NOT_OPEN);
    // 有未决 JS dialog 时页面线程被阻塞：除 dialog/state 外的动作立即给出
    // 可执行的下一步，而不是等 10s eval 超时。
    if (name !== "browser_dialog" && name !== "browser_state") {
      const hint = pendingDialogHint(activeGuest);
      if (hint) throw new Error(hint);
    }

    switch (name) {
      case "browser_snapshot":
        // 默认增量（只列出变了什么）；full: true 才回完整结构
        return await snapshotOutput({ full: p?.full === true });
      case "browser_resize": {
        const fill = p?.fill === true;
        const w = p?.width;
        const h = p?.height;
        const vp: ViewportMode =
          fill || w == null || h == null
            ? { mode: "fill" }
            : { mode: "fixed", width: clamp(Number(w), 200, 4000), height: clamp(Number(h), 200, 4000) };
        setViewport(vp);
        await waitViewportApplied(
          vp.mode === "fixed" ? vp.width : null,
          vp.mode === "fixed" ? vp.height : null,
          guard,
        );
        return await snapshotOutput();
      }
      case "browser_click": {
        // 统一走 CDP 可信输入。不要改成 element.click()：CDP 输入不产生
        // user activation，Chromium 会压掉无激活的 confirm/alert——这反而是
        // 优点（agent 的点击不会弹一个没人点的模态框把主进程冻住）。
        // 需要触发弹窗流程时用 browser_evaluate 显式 el.click() + browser_dialog。
        // 唯一的例外是跨域 iframe：那里算不出可信坐标（见 clickTarget）。
        const target = await clickTarget(p);
        if (target.kind === "js") {
          await evalRefAction(target.ref, (bare) => clickScript(bare), "click");
        } else {
          const button =
            p?.button === "right" || p?.button === "middle" ? p.button : "left";
          await dispatchClick(activeGuest, target.point, {
            button,
            doubleClick: p?.doubleClick === true,
            modifiers: Array.isArray(p?.modifiers) ? p.modifiers : undefined,
          });
        }
        await settleAction(activeGuest, guard);
        return await actionOutput(
          activeGuest,
          target.kind === "js" ? { note: target.note } : undefined,
        );
      }
      case "browser_type": {
        const ref = p?.ref;
        const text = p?.text;
        if (typeof ref !== "string") throw new Error("missing param: ref");
        if (typeof text !== "string") throw new Error("missing param: text");
        // 主路径走页面内写入（execCommand）：CDP 的 Input.insertText 在
        // <webview> 上按浏览器焦点路由，宿主聊天框聚焦时字会写进聊天框
        // （见 focusGuestForKeyboard）。页面内写入不依赖焦点，也不会把用户
        // 正在输入的光标从聊天框抢走。
        const typed = await evalRefGesture(ref, (bare) => typeTextScript(bare, text), "type");
        const before = typeof typed?.before === "string" ? typed.before : "";
        let after = typeof typed?.value === "string" ? typed.value : "";
        if (!typeLanded(after, before, text)) {
          // execCommand 被页面拦掉（自定义编辑器常见）：退回 CDP insertText。
          // 这一步必须先聚焦 guest，否则字会落到宿主输入框。
          if (!(await focusGuestForKeyboard(activeGuest))) {
            throw new Error(
              "browser_type: the page refused in-page text insertion and the browser " +
                "panel could not take keyboard focus, so no text was sent. " +
                "Click the browser panel and retry, or use browser_evaluate.",
            );
          }
          await evalRefGesture(ref, (bare) => selectTextScript(bare), "focus");
          try {
            await insertText(activeGuest, text);
          } catch (err) {
            const hint = pendingDialogHint(activeGuest);
            if (hint) throw new Error(hint);
            throw err;
          }
          const read = await evalRefAction(ref, (bare) => readValueScript(bare), "type");
          after = typeof read?.value === "string" ? read.value : "";
          if (!typeLanded(after, before, text)) {
            throw new Error(
              "browser_type: the text did not land in the referenced element " +
                `(ref ${ref}, tag=${String(read?.tag ?? typed?.tag ?? "unknown")}, ` +
                "value unchanged, " +
                `focus=${read?.focused === true ? "on element" : "elsewhere"}). ` +
                "Take a new browser_snapshot, confirm the target, and retry once; " +
                "if it keeps happening, stop and tell the user.",
            );
          }
        }
        if (p?.submit === true) {
          // Enter 仍然走 CDP：先把键盘焦点移进 guest，别让它在聊天框里触发发送。
          if (!(await focusGuestForKeyboard(activeGuest))) {
            throw new Error(
              "browser_type: the text was entered, but Enter could not be sent because " +
                "the browser panel could not take keyboard focus. " +
                "Do not assume the form was submitted.",
            );
          }
          await dispatchKey(activeGuest, "Enter");
        }
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_press": {
        const key = typeof p?.key === "string" ? p.key : "";
        if (!key) throw new Error("missing param: key");
        // 键盘事件按浏览器焦点路由：不先把焦点移进 guest，Enter/Tab 会打进
        // 宿主输入框（聊天框里可能还有没发出去的草稿）。聚焦失败就一个键都不发。
        if (!(await focusGuestForKeyboard(activeGuest))) {
          throw new Error(
            "browser_press: keyboard input could not be routed to the browser page " +
              "(the panel could not take keyboard focus). No key was sent; " +
              "click the browser panel and retry.",
          );
        }
        if (typeof p?.ref === "string" && p.ref) {
          await evalRefGesture(p.ref, (bare) => focusScript(bare), "focus");
        }
        await dispatchKey(
          activeGuest,
          key,
          Array.isArray(p?.modifiers) ? p.modifiers : undefined,
        );
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_hover": {
        const point = await pointFromArgs(p);
        await dispatchHover(
          activeGuest,
          point,
          Array.isArray(p?.modifiers) ? p.modifiers : undefined,
        );
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_scroll": {
        const dir = String(p?.direction ?? "down").toLowerCase();
        let point: { x: number; y: number };
        if (typeof p?.ref === "string" && p.ref) {
          const r = await resolvePoint(p.ref);
          point = { x: r.cx, y: r.cy };
        } else if (numberParam(p?.x) != null && numberParam(p?.y) != null) {
          point = { x: Number(p.x), y: Number(p.y) };
        } else {
          const vp = await viewportSize();
          point = { x: Math.round(vp.w / 2), y: Math.round(vp.h / 2) };
        }

        const dx = numberParam(p?.deltaX);
        const dy = numberParam(p?.deltaY);
        if (dx != null || dy != null) {
          await dispatchWheel(activeGuest, point, dx ?? 0, dy ?? 0);
        } else if (dir === "top" || dir === "bottom") {
          const js =
            dir === "top"
              ? `(() => { window.scrollTo(0, 0); return { ok: true }; })()`
              : `(() => { window.scrollTo(0, document.documentElement.scrollHeight); return { ok: true }; })()`;
          await evalAction(js, "scroll");
        } else {
          if (!["up", "down"].includes(dir)) {
            throw new Error(`invalid direction: ${dir} (up|down|top|bottom)`);
          }
          const amount = Math.min(Number(p?.amount ?? 600) || 600, 100_000);
          await dispatchWheel(activeGuest, point, 0, dir === "up" ? -amount : amount);
        }
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_select": {
        const ref = typeof p?.ref === "string" ? p.ref : "";
        if (!ref) throw new Error("missing param: ref");
        const values = Array.isArray(p?.values)
          ? p.values.filter((v: unknown): v is string => typeof v === "string")
          : [];
        if (values.length === 0) throw new Error("missing param: values (non-empty string[])");
        await evalRefGesture(ref, (bare) => selectScript(bare, values), "select");
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_check": {
        const ref = typeof p?.ref === "string" ? p.ref : "";
        if (!ref) throw new Error("missing param: ref");
        const checked = p?.checked !== false;
        await evalRefGesture(ref, (bare) => checkScript(bare, checked), "check");
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_drag": {
        let from: { x: number; y: number } | null = null;
        let to: { x: number; y: number } | null = null;
        // 拖拽两端必须共享同一滚动状态：不能解析起点后再 scrollIntoView
        // 解析终点，否则起点坐标会被第二次滚动带偏。要求两端本来就在视口内。
        if (typeof p?.fromRef === "string" && p.fromRef) {
          const r = await resolvePoint(p.fromRef, { scroll: false });
          from = { x: r.cx, y: r.cy };
        } else if (p?.from && numberParam(p.from.x) != null && numberParam(p.from.y) != null) {
          from = { x: Number(p.from.x), y: Number(p.from.y) };
        }
        if (typeof p?.toRef === "string" && p.toRef) {
          const r = await resolvePoint(p.toRef, { scroll: false });
          to = { x: r.cx, y: r.cy };
        } else if (p?.to && numberParam(p.to.x) != null && numberParam(p.to.y) != null) {
          to = { x: Number(p.to.x), y: Number(p.to.y) };
        }
        if (!from || !to) throw new Error("missing param: fromRef/from and toRef/to");
        await dispatchDrag(
          activeGuest,
          from,
          to,
          Array.isArray(p?.modifiers) ? p.modifiers : undefined,
        );
        await settleAction(activeGuest, guard);
        return await actionOutput(activeGuest);
      }
      case "browser_evaluate": {
        const expression = typeof p?.expression === "string" ? p.expression : "";
        if (!expression.trim()) throw new Error("missing param: expression");
        let result: {
          result?: { value?: unknown; description?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        try {
          result = (await sendCdpRacingDialog(activeGuest, "Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
            userGesture: true,
          })) as typeof result;
        } catch (err) {
          // userGesture 下页面若弹 confirm/alert，evaluate 会被 Dialog 阻塞；
          // sendCdpRacingDialog 一看到 dialog 就返回，保留 CDP session 并告诉
          // 模型先处理 dialog。底层命令留在队列里，弹窗关闭后会自然落地。
          const hint = pendingDialogHint(activeGuest);
          if (hint) throw new Error(hint);
          throw err;
        }
        if (result?.exceptionDetails) {
          throw new Error(
            `evaluate failed: ${
              result.exceptionDetails.exception?.description ??
              result.exceptionDetails.text ??
              "unknown error"
            }`,
          );
        }
        const value =
          result?.result?.value !== undefined
            ? result.result.value
            : result?.result?.description;
        // 只回文本：原始 value 下游没人消费（sidecar 只取 output），但它会再走
        // 一遍 redact / JSON.stringify / stdio——页面上返回个大对象或 canvas
        // dataURL 就是主进程的一次无谓大拷贝与内存峰值。
        return { output: formatEvaluatedValue(value) };
      }
      case "browser_inject_css":
        // 样式通道：只收 CSS、不执行脚本，所以不受 agent.* 站点授权约束
        return await injectAgentCss(activeGuest, p ?? {});
      case "browser_wait_for": {
        const selector = typeof p?.selector === "string" ? p.selector : "";
        const text = typeof p?.text === "string" ? p.text : "";
        const textGone = typeof p?.textGone === "string" ? p.textGone : "";
        if (!selector && !text && !textGone) {
          throw new Error("missing param: selector, text, or textGone");
        }
        const timeout = clamp(Number(p?.timeoutMs) || 10_000, 500, 30_000);
        const script = probeScript({ selector, text, textGone });
        // 命中判定：主框架 + 子框架（iframe 里的表单/正文是真页面的一部分，
        // 只在顶层找会把"已经加载好了"误报成超时）。
        const hit = (v: any): boolean =>
          (selector.length > 0 && v?.selectorFound === true) ||
          (text.length > 0 && v?.textFound === true) ||
          (textGone.length > 0 && v?.textGone === true);
        const probeAnyFrame = async (): Promise<boolean> => {
          const main = await evalJson(script);
          if (main?.ok === false) {
            throw new Error(`wait_for probe failed: ${main.error ?? "unknown"}`);
          }
          if (hit(main)) return true;
          for (const frame of subFrames(activeGuest).slice(0, MAX_SNAPSHOT_FRAMES)) {
            try {
              if (hit(await evalInFrame(frame, script))) return true;
            } catch {
              /* 单帧读不到：继续看下一帧 */
            }
          }
          return false;
        };
        const deadline = Date.now() + timeout;
        for (;;) {
          if (cancelled(guard)) throw new Error("browser action cancelled");
          const hint = pendingDialogHint(activeGuest);
          if (hint) throw new Error(hint);
          if (await probeAnyFrame()) {
            await waitStable(ACTION_SETTLE_MS, false, "", guard);
            return await snapshotOutput();
          }
          if (Date.now() >= deadline) {
            throw new Error(
              `browser_wait_for timed out after ${timeout}ms ` +
                `(selector=${JSON.stringify(selector)}, text=${JSON.stringify(text)}, textGone=${JSON.stringify(textGone)})`,
            );
          }
          await sleep(200);
        }
      }
      case "browser_state": {
        const history = activeGuest.navigationHistory;
        const dialog = getPendingDialog(activeGuest);
        let scroll = { sx: 0, sy: 0 };
        let viewport = { w: 0, h: 0 };
        if (!dialog) {
          try {
            const v = await evalJson(VIEWPORT_JS);
            scroll = { sx: Number((v as any)?.sx) || 0, sy: Number((v as any)?.sy) || 0 };
            viewport = { w: Number((v as any)?.w) || 0, h: Number((v as any)?.h) || 0 };
          } catch {
            /* 页面正在导航：仅回 URL/历史/弹窗 */
          }
        }
        const frames = subFrames(activeGuest);
        // url/title 是站点可控内容（超长 query、堆词 title）：逐字段进模型上下文前先截断
        const rawUrl = activeGuest.getURL();
        const rawTitle = activeGuest.getTitle();
        const url = truncateUrl(rawUrl);
        const title = truncateText(rawTitle, MODEL_TITLE_MAX_CHARS);
        const topFrames = frames.slice(0, 3);
        const frameUrls = topFrames.map((f) => truncateUrl(f.url || "about:blank"));
        const clipped =
          url !== rawUrl ||
          title !== rawTitle ||
          topFrames.some((f, i) => frameUrls[i] !== (f.url || "about:blank"));
        return {
          output: [
            `url: ${url}`,
            `title: ${title}`,
            `canGoBack: ${history.canGoBack()}`,
            `canGoForward: ${history.canGoForward()}`,
            `scroll: ${scroll.sx},${scroll.sy}`,
            `viewport: ${viewport.w}x${viewport.h}`,
            `iframes: ${frames.length}${
              frames.length > 0
                ? ` (${frameUrls.join(", ")}${frames.length > 3 ? ", …" : ""})`
                : ""
            }`,
            `dialog: ${
              dialog
                ? `${dialog.type} ${JSON.stringify(dialog.message.slice(0, 200))}`
                : "none"
            }`,
            // 自动化期间 alert/confirm 由主进程代答、不弹原生框：把最近几条写进
            // state，模型才知道页面弹过什么（页面拿到的 confirm 结果是 false）。
            ...(activeGuest.isDestroyed()
              ? []
              : consumeBrowserDialogNotes(activeGuest).map((note) => `note: ${note}`)),
            ...(clipped
              ? [
                  `(已省略：url 上限 ${MODEL_URL_MAX_CHARS} 字符、title 上限 ${MODEL_TITLE_MAX_CHARS} 字符)`,
                ]
              : []),
          ].join("\n"),
        };
      }
      case "browser_dialog": {
        const accept = p?.accept === true;
        const promptText =
          typeof p?.promptText === "string" ? p.promptText : undefined;
        await handlePendingDialog(activeGuest, accept, promptText);
        await sleep(150);
        try {
          await waitStable(ACTION_SETTLE_MS, false, "", guard);
          return await actionOutput(activeGuest, {
            note: `dialog ${accept ? "accepted" : "dismissed"}`,
          });
        } catch {
          return {
            output:
              `dialog ${accept ? "accepted" : "dismissed"}; ` +
              "the page is still navigating/loading — call browser_state or browser_snapshot next.",
          };
        }
      }
      case "browser_back":
        return await historyAction("back", guard);
      case "browser_forward":
        return await historyAction("forward", guard);
      case "browser_reload":
        return await reloadPage(guard);
      default:
        throw new Error(`unknown browser tool: ${name}`);
    }
  } finally {
    activeToolOwner = previousOwner;
    endAutomation();
    actionBusy = false;
  }
}

/* ------------------------------ 命令注册 ------------------------------ */

function pushDownloadNote(note: string): void {
  downloadNotes.push(note);
  // 没有后续快照消费时不能无界增长（页面可以连续触发下载）。
  while (downloadNotes.length > 20) downloadNotes.shift();
}


function download(item: Electron.DownloadItem) {
    const dir = join(appDataDir(), "browser-downloads");
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      return; // 建目录失败：交给 Electron 默认保存流程
    }
    const name = sanitizeDownloadName(item.getFilename());
    const path = join(dir, `${Date.now()}-${name}`);
    try {
      item.setSavePath(path);
    } catch {
      return;
    }
    pushDownloadNote(`下载已开始: ${name} → ${path}`);
    notify("browser:download", { name, path, state: "started" });
    item.once("done", (_e, state) => {
      const label = state === "completed" ? "完成" : state === "cancelled" ? "取消" : "失败";
      pushDownloadNote(`下载${label}: ${name} → ${path}`);
      notify("browser:download", { name, path, state });
    });
}
  return { browserBindGuest, browserConsoleGet, browserConsoleClear, browserConsoleRead, browserNetwork,
    browserOpenDevtools, browserPickElement, browserPickCancel, browserDevtoolsCommand, browserViewportGet,
    browserViewportSet, browserViewportScale, applyEmulation, captureLive, runTool, download };
}

type Page = { owner: string; tabId: string; wc: WebContents; selected: boolean; visible: boolean; api: ReturnType<typeof createBrowserPage> };
const pages = new Map<number, Page>();

function bindPage(args: any, sender?: WebContents) {
  const wc = webContents.fromId(Number(args.webContentsId));
  if (!wc || wc.isDestroyed() || wc.getType() !== "webview" || !wc.hostWebContents ||
      (sender && wc.hostWebContents.id !== sender.id)) throw new Error("Invalid browser guest");
  const owner = String(args.threadId ?? "");
  const tabId = String(args.tabId ?? wc.id);
  let page = pages.get(wc.id);
  if (page && (page.owner !== owner || page.tabId !== tabId)) throw new Error("Browser guest already bound");
  if (!page) {
    const host = wc.hostWebContents;
    const api = createBrowserPage((event, payload) => {
      if (!host.isDestroyed()) host.send("kova-event", { event, payload: { ...payload, tabId, threadId: owner } });
    });
    api.browserBindGuest(args);
    page = { wc, tabId, owner, selected: false, visible: false, api };
    pages.set(wc.id, page);
    const id = wc.id;
    wc.once("destroyed", () => pages.delete(id));
  }
  page.selected = args.selected !== false;
  page.visible = args.visible !== false;
  // guest 换了（切标签/保活复活/导航重建）：把设备模式的显示比例补上，否则新 guest
  // 按原生 dsf 光栅化，缩进窄面板就糊了
  void page.api.applyEmulation(page.wc);
  return null;
}

/** 调试命令（browser_debug_*）的可用性：判据与 index.ts 的 DEV 一致。
 *  只看 `app.isPackaged` 会把"打包外壳里跑的 dev 实例"误判成发布版，让 E2E
 *  直接撞在"dev-only"上；反过来，发布版不带 `--dev`，仍然一律拒绝。 */
function browserDebugAllowed(): boolean {
  return !app.isPackaged || process.argv.includes("--dev");
}

/** 属主名下的可驱动页面：tabId 给定即按标签定靶（**必须同属主**，否则跨会话
 *  串控会从 tabId 漏出去）；否则优先 selected（渲染端把该会话当前激活的浏览器
 *  标签标成 selected），再退到该会话唯一的页——后台保活页在隐藏时可能既没有
 *  selected 也不可见，旧口径「恰好一个 selected」会把它误判成「面板没开」。 */
function targetPage(owner: string, tabId = "") {
  const owned = [...pages.values()].filter((p) => p.owner === owner && !p.wc.isDestroyed());
  if (tabId) return owned.find((p) => p.tabId === tabId);
  const selected = owned.filter((p) => p.selected);
  if (selected.length === 1) return selected[0];
  if (owned.length === 1) return owned[0];
  return undefined;
}

/** 该会话已知的标签（渲染端索引 + 已挂载页）。索引还没上报时返回 null：
 *  「不知道」与「确实没有」必须分开，否则首次驱动会被误判成未知 id。 */
function knownTabRows(owner: string) {
  const index = tabIndex.get(owner);
  const mounted = [...pages.values()].filter(
    (p) => p.owner === owner && !p.wc.isDestroyed(),
  );
  if (!index && mounted.length === 0) return null;
  return browserTabRows(owner).map((row) => ({
    tabId: row.tabId,
    active: row.active,
    mounted: row.mounted,
  }));
}

export async function runTool(name: string, params: any, owner = "", guard?: CancelGuardLike) {
  if (!owner) throw new Error("browser tool call has no conversation owner");
  const requestedTab = typeof params?.tabId === "string" ? params.tabId.trim() : "";
  // 先判 tabId 属于哪一类：不存在的 id 不该等满 5 秒，也不该逼模型再调一次
  // browser_tabs（现场：模型编出 mcp:2 / t2:13684，每次白等 5s + 多一轮往返）。
  const tabTarget = resolveBrowserTabTarget(requestedTab, knownTabRows(owner));
  if (tabTarget.kind === "unknown") {
    throw new Error(browserTabUnknownMessage(requestedTab, tabTarget.validIds));
  }
  const tabId = tabTarget.kind === "fallback" ? tabTarget.tabId : requestedTab;
  const fallbackNote =
    tabTarget.kind === "fallback"
      ? `note: browser tab "${requestedTab}" is not in this conversation; used "${tabTarget.tabId}" instead.`
      : "";
  // 页面由渲染端按会话保活挂载：任何动作都可能撞上「pane 刚被驱动、guest 还在
  // attach」的窗口（后台会话首次驱动、被 LRU 驱逐后重新唤起），统一等一段，
  // 而不是只对 browser_navigate 等（其余动作过去会直接报面板没开）
  const deadline = Date.now() + PANEL_WAIT_MS;
  let page = targetPage(owner, tabId);
  while (!page && Date.now() < deadline && !guard?.isCancelled?.()) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    page = targetPage(owner, tabId);
  }
  if (!page && tabId) {
    throw new Error(
      `browser tab ${tabId} is not available in this conversation: it is not mounted here. ` +
        "Call browser_tabs to list the tabs of this conversation, then retry with a valid tabId (or omit tabId to use the active tab).",
    );
  }
  if (!page) throw new Error(PANEL_NOT_OPEN);
  const finish = (value: any) => withBrowserTabFallbackNote(value, fallbackNote);
  // 站点级授权（P4）：默认全部放行，用户在设置页按站点可改判为「禁止 / 每次询问」
  if (name === "browser_evaluate") await ensureAgentDebugConsent(page, "evaluate");
  else if (name === "browser_console") await ensureAgentDebugConsent(page, "console");
  else if (name === "browser_network") await ensureAgentDebugConsent(page, "network");
  // 感知类工具（console / network）不是页面动作：直接读该页的缓冲
  if (name === "browser_console") return finish(page.api.browserConsoleRead(params ?? {}));
  if (name === "browser_network") return finish(page.api.browserNetwork(params ?? {}));
  // 登录填表（P3b）：密码只进页面，返回值只有"填了哪个账号"
  if (name === "browser_fill_login") return finish(fillSavedLogin(page, params ?? {}));
  return finish(await page.api.runTool(name, params, owner, guard));
}

export async function captureLive(params: any, owner: string, guard?: CancelGuardLike) {
  if (typeof params?.url === "string" && params.url.trim()) {
    const shot = await import("./browser-shot");
    return shot.capture(params.url.trim(), params.maxDim ?? null, params.quality ?? null, guard);
  }
  const requestedTab = typeof params?.tabId === "string" ? params.tabId.trim() : "";
  const target = resolveBrowserTabTarget(requestedTab, owner ? knownTabRows(owner) : null);
  if (target.kind === "unknown") {
    throw new Error(browserTabUnknownMessage(requestedTab, target.validIds));
  }
  const tabId = target.kind === "fallback" ? target.tabId : requestedTab;
  const page = owner ? targetPage(owner, tabId) : undefined;
  if (!page) throw new Error(PANEL_NOT_OPEN);
  return page.api.captureLive(params, owner, guard);
}

/* ------------------------------ 多标签（P1） ------------------------------ */

/** 渲染端上报的浏览器标签索引。pages 表只有已 attach 的 guest，而标签可能还没
 *  挂载（面板收起、恢复存档、被保活预算驱逐），browser_tabs 得能列出它们。 */
type BrowserTabRow = { tabId: string; url: string; title: string; active: boolean };
const tabIndex = new Map<string, { activeId: string | null; tabs: BrowserTabRow[] }>();

/** 渲染端标签集合/激活项变化的镜像（Base 常驻订阅，推的是全部会话桶） */
function browserSyncTabs(args: any): null {
  const threadId = typeof args?.threadId === "string" ? args.threadId.trim() : "";
  if (!threadId) throw new Error("browser_tab_sync: threadId is required");
  const activeId = typeof args?.activeId === "string" ? args.activeId : null;
  const tabs = Array.isArray(args?.tabs) ? args.tabs : [];
  tabIndex.set(threadId, {
    activeId,
    tabs: tabs.flatMap((raw: any): BrowserTabRow[] => {
      const tabId = typeof raw?.tabId === "string" ? raw.tabId : "";
      if (!tabId) return [];
      return [
        {
          tabId,
          url: typeof raw?.url === "string" ? raw.url : "",
          title: typeof raw?.title === "string" ? raw.title : "",
          active: tabId === activeId,
        },
      ];
    }),
  });
  return null;
}

/** 标签清单（agent 用）：索引为底，已 attach 的页补真实 URL 与 mounted 标记 */
function browserTabRows(owner: string) {
  const index = tabIndex.get(owner);
  const mounted = new Map(
    [...pages.values()]
      .filter((p) => p.owner === owner && !p.wc.isDestroyed())
      .map((p) => [p.tabId, p] as const),
  );
  const rows = (index?.tabs ?? []).map((tab) => {
    const page = mounted.get(tab.tabId);
    let url = tab.url;
    if (page) {
      try {
        url = page.wc.getURL() || url;
      } catch {
        /* 正在销毁：沿用索引里的 URL */
      }
    }
    return {
      tabId: tab.tabId,
      url,
      title: tab.title,
      active: tab.tabId === (index?.activeId ?? ""),
      mounted: Boolean(page),
    };
  });
  // 索引还没上报（刚开面板、渲染端 sync 未到）：退到已挂载的页
  if (rows.length === 0) {
    for (const page of mounted.values()) {
      let url = "";
      try {
        url = page.wc.getURL();
      } catch {
        /* ignore */
      }
      rows.push({ tabId: page.tabId, url, title: "", active: page.selected, mounted: true });
    }
  }
  return rows;
}

function formatTabRows(rows: ReturnType<typeof browserTabRows>, note: string): string {
  if (rows.length === 0) {
    return (
      "No browser tabs in this conversation yet. Call browser_open_tab to open one " +
      "(or browser_navigate, which opens a tab if needed). " +
      "If you just re-opened the browser panel, its tab index can lag a moment — " +
      "call browser_navigate first, then re-list."
    );
  }
  const lines = rows.map((t) => {
    const flags = [t.active ? "active" : "", t.mounted ? "mounted" : "not mounted"]
      .filter(Boolean)
      .join(", ");
    // 标签标题/URL 都是站点可控内容：一屏标签全带上超长 url 会白吃上下文
    const title = t.title ? `"${truncateText(t.title, MODEL_TITLE_MAX_CHARS)}" ` : "";
    return `- ${t.tabId} ${title}${truncateUrl(t.url) || "(blank)"} [${flags}]`;
  });
  const clipped = rows.some(
    (t) =>
      t.title.length > MODEL_TITLE_MAX_CHARS || truncateUrl(t.url) !== (t.url || ""),
  );
  return (
    `${rows.length} browser tab(s) in this conversation (actions default to the active tab; ` +
    `refs are derived per tab, so the same ref in another tab may point at a different element):\n` +
    lines.join("\n") +
    (clipped
      ? `\n(已省略：url 上限 ${MODEL_URL_MAX_CHARS} 字符、title 上限 ${MODEL_TITLE_MAX_CHARS} 字符)`
      : "") +
    (note ? `\n${note}` : "")
  );
}

/** 让渲染端执行标签操作（建/关/激活），主进程不做 DOM 侧决定 */
function emitBrowserTabOp(payload: Record<string, unknown>): void {
  emitToWindow("main", "browser:tab-op", payload);
}

/** 等渲染端把索引更新到满足 condition（建/关/激活都是异步的 IPC 往返） */
async function waitForTabs(
  owner: string,
  condition: (index: { activeId: string | null; tabs: BrowserTabRow[] }) => boolean,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const index = tabIndex.get(owner) ?? { activeId: null, tabs: [] };
    if (condition(index)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * agent 浏览器能力的站点级授权（P4）：三类能力**默认放行**，只有用户在设置页
 * 显式改成 ask 的站点才会在这里弹一次气泡（复用网页权限气泡，20s 未答按拒绝）。
 *
 * 这里**不认自动化标记**：`beginBrowserAutomation()` 是每个普通动作都会打的
 * 运行时标记（结束后还留 3 秒），拿它当"免询问"等于同一轮相邻调用或并发动作
 * 都能把显式 ask 的站点放行，并把临时授权写进整个应用会话。E2E 需要固定结果时走
 * `browser_debug_consent_set` 显式写入站点记录。
 */
const agentDebugSessionGrants = new Set<string>();

async function ensureAgentDebugConsent(page: Page, capability: AgentDebugCapability): Promise<void> {
  // 弹窗可能挂 20 秒，期间页面可以导航走：origin 必须在放行**之前**重读一次，
  // 否则批准的是 A 站、脚本却跑在 B 站（TOCTOU）。
  const origin = agentDebugOrigin(safePageUrl(page.wc));
  const grantKey = agentDebugGrantKey(origin, capability);
  const decision = resolveAgentDebugDecision({
    capability,
    recorded: origin ? getBrowserSitePermission(origin, AGENT_DEBUG_PERMISSION[capability]) : undefined,
    sessionGranted: origin ? agentDebugSessionGrants.has(grantKey) : false,
  });
  if (decision === "allow") return;
  if (decision === "deny") throw new Error(agentDebugDeniedMessage(origin, capability));
  // 走到这里只可能是"用户显式要求每次询问"（ask 记录）——记录按 origin 存，
  // 能读到 ask 就一定拿得到 origin，所以不再有"无站点"这条分支。
  const action = await requestBrowserPermissionPrompt({
    origin,
    permission: AGENT_DEBUG_PERMISSION[capability],
  });
  // 用户答话期间页面可能已经换站：origin 变了就作废这次授权，要求重新询问
  const after = agentDebugOrigin(safePageUrl(page.wc));
  if (after !== origin) {
    throw new Error(
      `browser ${capability}: the page navigated to ${after ?? "another document"} while the ` +
        `permission prompt for ${origin} was open — the grant was for ${origin}, so it was not ` +
        "applied. Retry on the current page.",
    );
  }
  if (action === "allow-always") {
    await writeBrowserSitePermission(origin, AGENT_DEBUG_PERMISSION[capability], "allow");
    return;
  }
  if (action === "allow-session") {
    agentDebugSessionGrants.add(grantKey);
    return;
  }
  if (action === "block-always") {
    await writeBrowserSitePermission(origin, AGENT_DEBUG_PERMISSION[capability], "deny");
  }
  throw new Error(agentDebugDeniedMessage(origin, capability));
}

/** page 的当前 URL（取不到时返回空串） */
function safePageUrl(wc: WebContents): string {
  try {
    return wc.getURL() || "";
  } catch {
    return "";
  }
}

/** 站点授权清单（UI）：只列 agent 能力键，与网页权限分开呈现。
 *  `sessionGrants` 是本次会话内的临时允许（allow-session，只在内存里），
 *  必须单独给 UI 看——否则用户改了持久记录却发现"还是放行"，无从判断原因。 */
async function listAgentDebugConsents(): Promise<{
  grants: { origin: string; capability: string; state: "allow" | "deny" | "ask" }[];
  sessionGrants: { origin: string; capability: string }[];
}> {
  // 读之前等初始化完成：否则刚启动就读，会拿到空记录（真的记录还在磁盘上）
  await ensureSitePermissionsReady();
  const grants: { origin: string; capability: string; state: "allow" | "deny" | "ask" }[] = [];
  for (const [origin, permissions] of Object.entries(getBrowserSitePermissionSnapshot())) {
    for (const [permission, state] of Object.entries(permissions)) {
      if (isAgentDebugPermission(permission)) grants.push({ origin, capability: permission, state });
    }
  }
  return { grants, sessionGrants: listAgentDebugSessionGrants() };
}

/** 本次会话的临时授权（allow-session）：只读导出给渲染端展示，不含任何决策能力 */
export function listAgentDebugSessionGrants(): { origin: string; capability: string }[] {
  const rows: { origin: string; capability: string }[] = [];
  const capabilities = Object.keys(AGENT_DEBUG_PERMISSION) as AgentDebugCapability[];
  for (const key of agentDebugSessionGrants) {
    const at = key.lastIndexOf("|");
    if (at <= 0) continue;
    const origin = key.slice(0, at);
    const permission = key.slice(at + 1);
    const capability = capabilities.find((c) => AGENT_DEBUG_PERMISSION[c] === permission);
    if (capability) rows.push({ origin, capability });
  }
  return rows;
}

/** 站点授权改判（UI）：allow / deny / ask 三种都落盘（ask = 每次询问）；
 *  其它值（含旧的 clear）删除该记录，回到默认放行。
 *  三种改判都要连内存里的会话授权一起撤掉：只删持久记录的话，本会话里先前的
 *  allow-session 仍然放行，用户改了设置却被继续放行。 */
async function setAgentDebugConsent(args: {
  origin?: unknown;
  capability?: unknown;
  decision?: unknown;
}): Promise<null> {
  const origin = agentDebugOrigin(String(args?.origin ?? ""));
  // capability 可能是能力名（evaluate）或权限键（agent.evaluate）：两种入口都认，
  // 但撤销会话授权只认能力名（它才是 agentDebugGrantKey 的一段）。
  const rawCapability = String(args?.capability ?? "");
  const grantCapability = isAgentDebugPermission(rawCapability)
    ? (Object.keys(AGENT_DEBUG_PERMISSION) as AgentDebugCapability[]).find(
        (c) => AGENT_DEBUG_PERMISSION[c] === rawCapability,
      )
    : (rawCapability as AgentDebugCapability);
  const permission = grantCapability ? AGENT_DEBUG_PERMISSION[grantCapability] : undefined;
  if (!origin || !permission || !grantCapability) {
    throw new Error("browser_debug_consent_set: origin and capability are required");
  }
  const decision = args?.decision;
  if (decision === "allow" || decision === "deny" || decision === "ask") {
    await writeBrowserSitePermission(origin, permission, decision);
  } else {
    await removeBrowserSitePermission(origin, permission);
  }
  agentDebugSessionGrants.delete(agentDebugGrantKey(origin, grantCapability));
  return null;
}

/** 标签层工具名：这些不进 per-page runTool，统一走 runTabTool */
export const TAB_TOOL_NAMES = new Set([
  "browser_tabs",
  "browser_open_tab",
  "browser_close_tab",
  "browser_focus_tab",
]);

/** 标签类工具的入口（tool-exec 的 browser_tabs / browser_open_tab / ... 分支） */
export async function runTabTool(name: string, params: any, owner = "") {
  if (!owner) throw new Error("browser tab tool call has no conversation owner");
  if (name === "browser_tabs") {
    return { output: formatTabRows(browserTabRows(owner), "") };
  }
  if (name === "browser_open_tab") {
    const raw = typeof params?.url === "string" ? params.url.trim() : "";
    if (raw.length > 0 && !isAllowedBrowserUrl(raw)) {
      throw new Error(`browser_open_tab: blocked unsupported url: ${raw}`);
    }
    const before = new Set((tabIndex.get(owner)?.tabs ?? []).map((t) => t.tabId));
    emitBrowserTabOp({ action: "open", threadId: owner, ...(raw ? { url: raw } : {}) });
    const ok = await waitForTabs(
      owner,
      (index) => index.tabs.some((t) => !before.has(t.tabId)),
      Date.now() + PANEL_WAIT_MS,
    );
    if (!ok) {
      throw new Error(
        "browser_open_tab: the browser panel did not create a tab. " +
          "The panel must be mounted in this app window; ask the user to open it, then retry.",
      );
    }
    return { output: formatTabRows(browserTabRows(owner), "Opened a new tab.") };
  }
  const tabId = typeof params?.tabId === "string" ? params.tabId.trim() : "";
  if (!tabId) throw new Error(`${name}: tabId is required (call browser_tabs to list tabs)`);
  if (name === "browser_close_tab") {
    emitBrowserTabOp({ action: "close", threadId: owner, tabId });
    const ok = await waitForTabs(
      owner,
      (index) => !index.tabs.some((t) => t.tabId === tabId),
      Date.now() + PANEL_WAIT_MS,
    );
    if (!ok) throw new Error(`browser_close_tab: tab ${tabId} did not close (is it from another conversation?)`);
    return { output: formatTabRows(browserTabRows(owner), `Closed ${tabId}.`) };
  }
  if (name === "browser_focus_tab") {
    emitBrowserTabOp({ action: "focus", threadId: owner, tabId });
    const ok = await waitForTabs(owner, (index) => index.activeId === tabId, Date.now() + PANEL_WAIT_MS);
    if (!ok) throw new Error(`browser_focus_tab: tab ${tabId} is not in this conversation (call browser_tabs)`);
    return { output: formatTabRows(browserTabRows(owner), `Activated ${tabId}.`) };
  }
  throw new Error(`unknown browser tab tool: ${name}`);
}

/**
 * 登录填表（P3b,fill-only）：按**当前页 origin**取一条已存凭据，注入账号/密码框。
 * 凭据 origin 只认 `wc.getURL()`：早先允许 `params.url` 兜底，等于让调用方自选
 * 凭据——在 file:// 或任意受控页面上传 `url: "https://bank.com"` 就能把别的站
 * 密码注进当前文档，再随表单提交走。现在没有任何入口可以替换目标 origin。
 * **密码永不出现在返回值里**（工具结果会被写进转录交给模型），只回报"填了哪个
 * 账号、下一步做什么"。表单提交交给 browser_click / browser_press——填表不做提交，
 * 也不绕过任何验证码/二次验证。
 *
 * **有意的授权例外**：它用 CDP `Runtime.evaluate` 直接注入填表脚本，**不经过**
 * `agent.evaluate` 那条"首次在某 origin 使用要问一次"的按站授权（见
 * ensureAgentDebugConsent）。理由是这条路径能做的比 evaluate 窄得多：只填
 * "当前页 origin 精确匹配"的已存凭据（origin 只认 `wc.getURL()`，无可替换入口），
 * 只回布尔结论、密码永不返回，所以不再叠一层"填自己的密码"确认。
 * 残余风险说清楚：这是**软约束不是安全边界**——脚本注入之后页面文档里就有密码
 * 明文，agent 随后用 browser_evaluate 或任何能读 DOM 的工具都能读回密码框内容，
 * 这里不拦也拦不住。真正的边界是"用户有没有导入凭据"。
 */
async function fillSavedLogin(page: Page, params: any) {
  const { findSavedLogin } = await import("./browser-logins");
  let pageUrl = "";
  try {
    pageUrl = page.wc.getURL();
  } catch {
    /* 正在销毁 */
  }
  const origin = normalizeOrigin(pageUrl);
  if (!origin) {
    throw new Error(
      "browser_fill_login: the page has no http(s) origin yet (blank or still loading) — " +
        "navigate to the login page first; credentials are only filled on the origin they were saved for.",
    );
  }
  const username = typeof params?.username === "string" ? params.username : undefined;
  const saved = findSavedLogin(origin, username);
  if (!saved) {
    return {
      output:
        `No saved login for ${origin}. Ask the user to import passwords (设置 → 浏览器 → 已存密码) ` +
        "or sign in once inside the panel; then retry. Do not guess credentials.",
    };
  }
  const raw = (await sendCdp(page.wc, "Runtime.evaluate", {
    expression: buildLoginFillScript({ username: saved.username, password: saved.password }),
    returnByValue: true,
    awaitPromise: true,
    // 部分站点用 isTrusted/user activation 判断"是人在填"，没有它填了也不生效
    userGesture: true,
  })) as {
    result?: { value?: { ok?: boolean; step?: string; filledUsername?: boolean; error?: string } };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  };
  if (raw?.exceptionDetails) {
    throw new Error(
      `browser_fill_login failed: ${
        raw.exceptionDetails.exception?.description ??
        raw.exceptionDetails.text ??
        "unknown error"
      }`,
    );
  }
  const value = raw?.result?.value;
  if (!value?.ok) {
    return {
      output:
        `Could not fill the login form on ${origin}: ${value?.error ?? "no fillable field"} — ` +
        "this page does not look like a sign-in page. Take a browser_snapshot to see what the form " +
        "actually looks like; if it is an iframe or a different step, handle that step manually and retry.",
    };
  }
  if (value.step === "username") {
    return {
      output:
        `Filled the account field on ${origin} (username: ${saved.username}). Submit it, then call ` +
        "browser_fill_login again for the password step. The password is never returned.",
    };
  }
  return {
    output:
      `Filled the login form on ${origin} (username: ${saved.username}` +
      `${value.filledUsername === false ? "; the page has no separate account field" : ""}). ` +
      "Submit with browser_click or browser_press Enter. The password is never returned — do not try " +
      "to read it back with browser_evaluate.",
  };
}

export function setupBrowserCommands(register: (name: string, fn: (args: any, ctx: {sender?: WebContents}) => any) => void): void {
  installBrowserDialogHandler();
  session.fromPartition(BROWSER_PARTITION).on("will-download", (_event, item, wc) => pages.get(wc.id)?.api.download(item));
  register("browser_bind_guest", (a, ctx) => bindPage(a, ctx?.sender));
  register("browser_tab_sync", (a) => browserSyncTabs(a));
  // 登录态导入（P3a）：只做 UI 命令，不给 agent 工具——agent 不该能自己
  // 把真实身份搬进它可驱动的浏览器
  register("browser_import_cookies", async (a) => (await import("./browser-import")).browserImportCookies(a ?? {}));
  // 密码导入（P3b）：同口径只做 UI 命令；agent 侧只有 fill-only 的 browser_fill_login
  register("browser_import_logins", async (a) => (await import("./browser-logins")).browserImportLogins(a ?? {}));
  register("browser_logins_list", async () => (await import("./browser-logins")).listSavedLogins());
  register("browser_clear_logins", async () => (await import("./browser-logins")).clearSavedLogins());
  // 密码库健康状况（UI 命令，不需要 dev-only）：文件读不出来/JSON 损坏时
  // load() 按空库处理，设置页据此显式提示"已存密码按空库处理"，不再无声消失
  register("browser_logins_status", async () => (await import("./browser-logins")).savedLoginsStatus());
  // agent 浏览器能力的站点级授权（P4）：设置页读/改判；清站点数据时随之撤销
  register("browser_debug_consent_list", () => listAgentDebugConsents());
  register("browser_debug_consent_set", (a) => setAgentDebugConsent(a ?? {}));
  register("browser_open_panel", browserOpenPanel);
  register("browser_clear_cache", browserClearCache);
  register("browser_clear_data", browserClearData);
  register("browser_permission_resolve", (a) => resolveBrowserPermissionPrompt(a ?? {}));
  register("browser_permission_clear", () => clearBrowserPermissions());
  function uiPage(a: any, sender?: WebContents) {
    return [...pages.values()].find((p) => (!sender || p.wc.hostWebContents?.id === sender.id) &&
      (a?.tabId ? p.tabId === a.tabId && p.owner === a.threadId : p.visible));
  }
  const commands = {
    browser_console_get: "browserConsoleGet", browser_console_clear: "browserConsoleClear",
    browser_pick_element: "browserPickElement", browser_pick_cancel: "browserPickCancel",
    browser_viewport_get: "browserViewportGet", browser_viewport_set: "browserViewportSet",
    browser_viewport_scale: "browserViewportScale",
    browser_open_devtools: "browserOpenDevtools", browser_devtools_command: "browserDevtoolsCommand",
  } as const;
  for (const [name, method] of Object.entries(commands)) {
    register(name, (a, ctx) => {
      const page = uiPage(a, ctx?.sender);
      if (!page) throw new Error(PANEL_NOT_OPEN);
      return page.api[method](a ?? {});
    });
  }
  register("browser_debug_state", (a, ctx) => {
    if (!browserDebugAllowed()) throw new Error("browser_debug_state is dev-only");
    const page = uiPage(a, ctx?.sender);
    return { owner: page?.owner ?? null, guestId: page?.wc.id ?? null, url: page?.wc.getURL() ?? "" };
  });
  register("browser_debug_tool", (a, ctx) => {
    if (!browserDebugAllowed()) throw new Error("browser_debug_tool is dev-only");
    const owner = a.threadId ?? uiPage(a, ctx?.sender)?.owner ?? "";
    const name = String(a?.name ?? "");
    // 标签层工具走 runTabTool（与 tool-exec 的分支一致），per-page runTool 不认识它们
    if (TAB_TOOL_NAMES.has(name)) return runTabTool(name, a.params, owner);
    return name === "browser_shot" ? captureLive(a.params, owner) : runTool(name, a.params, owner);
  });
  // E2E（dev-only）：给 http(s) origin 灌一条测试凭据，让 browser_fill_login 可断言。
  // 走 browser-logins 的同一套 safeStorage 加密 + 原子写，只回 `{ ok: true }`——
  // 密码不进返回值、不写日志。`clear: true` 精确删掉这一条（E2E 收尾不能用
  // browser_clear_logins，那会清掉用户已导入的真实密码）。
  register("browser_debug_seed_login", async (a) => {
    if (!browserDebugAllowed()) throw new Error("browser_debug_seed_login is dev-only");
    return (await import("./browser-logins")).seedSavedLogin(a ?? {});
  });
}

/**
 * 内置浏览器 JavaScript Dialog（alert/confirm）的来源标识（对齐 X
 * embeddedBrowserJavaScriptDialog）：
 * - guest preload 在调用原生 API 之前同步问主进程；
 * - 用户手动浏览时用系统 MessageBox 展示「<host> says」，避免网页内容冒充
 *   应用提示；confirm 返回布尔值，alert 返回 undefined；
 * - agent 自动化期间（beginBrowserAutomation 的深度/grace）**不弹任何框**：
 *   系统 MessageBox 会把用户从"看 agent 干活"里拽出来，Chromium 自己的
 *   dialog 更是会把页面脚本和 CDP 会话一起卡在模态上（guest 重挂后还会变成
 *   UnknownVizError）。这里直接代答——alert 吞掉、confirm 按拒绝返回 false，
 *   并把这件事记成 note，由宿主并入 browser_state / 动作结果，模型不会误以为
 *   "页面没弹过窗"；
 * - prompt/beforeunload/HTTP 认证不在此接管（保持原生语义）。
 *
 * 只接受已绑定 guest 的请求；senderFrame URL 由 Electron 提供，不信任网页
 * 传入的 origin/标题。
 */
import {
  BrowserWindow,
  app,
  dialog,
  ipcMain,
  type IpcMainEvent,
  type WebContents,
} from "electron";
import { isBrowserAutomationActive } from "./browser-automation";
import {
  parseBrowserDialogRequest,
  resolveBrowserDialogButtons,
  resolveBrowserDialogSource,
  type BrowserDialogRequest,
} from "./browser-dialog-source";
import { logDebug, logWarn } from "./logging";

const CHANNEL = "kova:browser-dialog";
const LOG_TAG = "[browser-dialog]";

interface DialogResponse {
  handled: boolean;
  value?: boolean;
}

const guests = new Set<number>();
const openDialogs = new Set<number>();
/** 自动化期间被代答的弹窗：每个 guest 最多留几条，宿主读取即清空 */
const autoHandled = new Map<number, string[]>();
const MAX_AUTO_HANDLED = 5;
let installed = false;

function recordAutoHandled(guestId: number, note: string): void {
  const list = autoHandled.get(guestId) ?? [];
  list.push(note);
  while (list.length > MAX_AUTO_HANDLED) list.shift();
  autoHandled.set(guestId, list);
}

/** 取走该 guest 在自动化期间被代答的弹窗记录（alert 吞掉 / confirm 拒绝）。
 *  消费即清空：宿主把它们并入 browser_state 与动作结果，避免重复刷屏。 */
export function consumeBrowserDialogNotes(wc: WebContents): string[] {
  const list = autoHandled.get(wc.id) ?? [];
  autoHandled.delete(wc.id);
  return list;
}

export function bindBrowserDialogGuest(wc: WebContents): void {
  // 主进程 did-attach-webview 与渲染端 browser_bind_guest 会各绑一次：幂等，
  // 避免给同一个 guest 挂重复的 destroyed 监听。
  if (guests.has(wc.id)) return;
  guests.add(wc.id);
  wc.once("destroyed", () => {
    guests.delete(wc.id);
    openDialogs.delete(wc.id);
    autoHandled.delete(wc.id);
  });
}

export function unbindBrowserDialogGuest(wc: WebContents): void {
  guests.delete(wc.id);
  openDialogs.delete(wc.id);
  autoHandled.delete(wc.id);
}

function handleDialogRequest(event: IpcMainEvent, payload: unknown): DialogResponse {
  const sender = event.sender;
  if (!guests.has(sender.id)) return { handled: false };
  const request: BrowserDialogRequest | null = parseBrowserDialogRequest(payload);
  if (!request) return { handled: false };
  logDebug(
    `${LOG_TAG} request type=${request.type} automation=${isBrowserAutomationActive()} guestBound=${guests.has(sender.id)}`,
  );
  // 同一个 guest 已有系统框在展示：交给原生（避免重入叠加）。
  if (openDialogs.has(sender.id)) return { handled: false };
  // agent 动作期间**不弹任何原生框**：直接代答并留痕（见文件头）。
  if (isBrowserAutomationActive()) {
    const label = request.message.replace(/\s+/g, " ").trim().slice(0, 160);
    recordAutoHandled(sender.id, `auto-dismissed ${request.type} ${JSON.stringify(label)}`);
    return {
      handled: true,
      ...(request.type === "confirm" ? { value: false } : {}),
    };
  }

  const host = sender.hostWebContents ?? null;
  const parent = (host ? BrowserWindow.fromWebContents(host) : null) ?? undefined;
  if (parent?.isDestroyed()) return { handled: false };

  const frameUrl = event.senderFrame?.url;
  const guestUrl = (() => {
    try {
      return sender.getURL();
    } catch {
      return "";
    }
  })();
  const source = resolveBrowserDialogSource(frameUrl, guestUrl);
  const buttons = resolveBrowserDialogButtons(app.getLocale(), request.type);
  const options = {
    type: request.type === "alert" ? ("info" as const) : ("question" as const),
    buttons: buttons.buttons,
    defaultId: buttons.defaultId,
    cancelId: buttons.cancelId,
    message: source,
    detail: request.message,
    noLink: true,
    normalizeAccessKeys: true,
  };

  openDialogs.add(sender.id);
  // alert 不需要同步返回值：用异步弹窗，主进程不再进嵌套模态循环。
  // showMessageBoxSync 会把主进程事件循环整个按住（期间全部 IPC/工具调用排队，
  // 60fps 页面触发一次 alert 就足以让窗口"看起来卡死"）；页面在 alert 后继续
  // 执行也符合宿主内嵌浏览器的预期。confirm 必须同步返回布尔（页面语义），
  // 保留同步路径；agent 自动化期间已被上面的分支代答，不会走到这里。
  if (request.type === "alert") {
    try {
      const pending = parent
        ? dialog.showMessageBox(parent, options)
        : dialog.showMessageBox(options);
      void pending
        .catch(async (err) => {
          logWarn(`${LOG_TAG} async alert failed: ${String(err)}`);
          // 父窗口在弹窗创建前销毁等情况：无父窗口再试一次；仍失败才用
          // showErrorBox 兜底，避免 alert 完全静默消失（页面已经继续执行，
          // 无法像同步路径那样回退到 Chromium 原生 Dialog）。
          try {
            await dialog.showMessageBox(options);
          } catch (retryErr) {
            logWarn(`${LOG_TAG} async alert fallback failed: ${String(retryErr)}`);
            try {
              dialog.showErrorBox(source, request.message);
            } catch (fallbackErr) {
              logWarn(`${LOG_TAG} alert fallback failed: ${String(fallbackErr)}`);
            }
          }
        })
        .finally(() => openDialogs.delete(sender.id));
      return { handled: true };
    } catch (err) {
      openDialogs.delete(sender.id);
      logWarn(`${LOG_TAG} failed to show dialog: ${String(err)}`);
      return { handled: false };
    }
  }
  try {
    const selected = parent
      ? dialog.showMessageBoxSync(parent, options)
      : dialog.showMessageBoxSync(options);
    return {
      handled: true,
      ...(request.type === "confirm" ? { value: selected === 1 } : {}),
    };
  } catch (err) {
    // 系统框创建失败时不能伪造用户选择：通知 preload 调回网页原生 API。
    logWarn(`${LOG_TAG} failed to show dialog: ${String(err)}`);
    return { handled: false };
  } finally {
    openDialogs.delete(sender.id);
  }
}

export function installBrowserDialogHandler(): void {
  if (installed) return;
  installed = true;
  ipcMain.on(CHANNEL, (event, payload) => {
    let response: DialogResponse;
    try {
      response = handleDialogRequest(event, payload);
    } catch (err) {
      logWarn(`${LOG_TAG} handler failed: ${String(err)}`);
      response = { handled: false };
    }
    // sendSync 必须回填 returnValue，否则 guest 渲染线程会一直等。
    event.returnValue = response;
  });
}

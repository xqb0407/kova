/**
 * guest 绑定前的控制台早采（纯逻辑、无 electron 依赖）。
 *
 * `<webview>` 挂上 guest（主进程 `did-attach-webview`）到渲染端上报
 * `browser_bind_guest` 之间有一小段窗口：绑定要等 guest 的 dom-ready，而首屏的
 * console 日志大多打在它之前。控制台面板又在标签挂载的瞬间就拉过一次全量，那会儿
 * Page 还不存在（`browser_console_get` 直接抛 no browser tab is mounted）——首屏
 * 日志于是两头落空，面板永远看不到它们。
 *
 * 这里按 guest 分桶暂存这段窗口的日志，页面绑定时一次性交给页面缓冲（take），
 * 再由常规的 150ms 批量推送补给面板。早采只做最便宜的一步：过滤宿主噪声 +
 * 截断 + 限量，不占页面侧的刷屏预算。
 */

/** Electron 在未打包构建里给每个渲染进程打印的安全提示：guest 是三方页面，CSP 由
 *  站点自行决定、应用既无法也不该改，这类提示对页面调试纯属噪声。只折叠 CSP 这一条
 *  （与 frontend-logging.ts 的「窄匹配宿主噪声」同款），其余安全告警仍原样进控制台。 */
export const HOST_CONSOLE_NOISE_RE =
  /Electron Security Warning \(Insecure Content-Security-Policy\)/;

/** 早采上限：窗口只有几百毫秒，正常页面几十条封顶；留足余量又能挡住刷屏页。 */
const EARLY_MAX = 200;
/** 单条消息长度上限，与页面侧同值。 */
const MESSAGE_MAX = 2000;

export type EarlyConsoleEntry = {
  level: "error" | "warning" | "info" | "debug";
  message: string;
  source: string;
  line: number;
  ts: number;
};

/** `console-message` 事件里真正要用的那几个字段（WebContents 的 details 直接可传）。 */
export type EarlyConsoleDetail = {
  level?: unknown;
  message?: unknown;
  sourceId?: unknown;
  lineNumber?: unknown;
};

export class EarlyConsoleStore {
  private readonly buckets = new Map<number, EarlyConsoleEntry[]>();

  /** 开始攒某个 guest 的日志（attach 时调用）。 */
  begin(id: number): void {
    if (!this.buckets.has(id)) this.buckets.set(id, []);
  }

  /** 攒一条：宿主噪声丢掉、超长截断、到量封顶；桶已被取走（页面接管）则忽略。 */
  push(id: number, details: EarlyConsoleDetail, now: number = Date.now()): void {
    const bucket = this.buckets.get(id);
    if (!bucket || bucket.length >= EARLY_MAX) return;
    const message = String(details?.message ?? "");
    if (!message || HOST_CONSOLE_NOISE_RE.test(message)) return;
    bucket.push({
      level: (details?.level ?? "info") as EarlyConsoleEntry["level"],
      message: message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX)}…` : message,
      source: String(details?.sourceId ?? ""),
      line: Number(details?.lineNumber ?? 0),
      ts: now,
    });
  }

  /** 取走并结清（页面绑定时调用）：之后该 guest 不再早采，由页面自己的监听接管。 */
  take(id: number): EarlyConsoleEntry[] {
    const bucket = this.buckets.get(id);
    this.buckets.delete(id);
    return bucket ?? [];
  }

  /** guest 销毁：释放暂存。 */
  drop(id: number): void {
    this.buckets.delete(id);
  }
}

/** 进程内单例：attach 侧登记与页面绑定侧交接共用。 */
export const earlyConsole = new EarlyConsoleStore();

/**
 * 启动性能观测：FCP / LCP + app-shell 时间点，外加 CLS 与交互耗时（INP 口径）。
 *
 * 只做一次性记录，不改 UI、不阻塞启动：
 * - PerformanceObserver 收 paint / largest-contentful-paint / layout-shift /
 *   event（buffered，水合后安装也能拿到更早的条目）；
 * - 页面隐藏或启动后 5s 落一条 [perf] 到 web.log，避免每次加载刷屏；
 *   单次交互 ≥ SLOW_INTERACTION_LOG_MS 时当场补一条（最多 20 条）——这类事件
 *   稀少，正好用来定位「点一下卡 300ms」的归属；
 * - window.__kovaStartupPerf() 可现场取当前值。
 *
 * 桌面端 Chromium 支持这些 API；老 WebView 不支持时静默降级。
 */
import { reportFrontendWarning } from "@/lib/frontend-logging";

type LcpSnapshot = {
  t: number;
  size: number;
  tag?: string;
  text?: string;
};

type PaintSnapshot = { name: string; t: number };

/** 单次布局位移（CLS 的组成项；只算 hadRecentInput=false 的） */
type ShiftSnapshot = { value: number; target?: string };

/** 一次交互的 INP 三段：输入延迟 / 处理 / 呈现 */
type InteractionSnapshot = {
  name: string;
  t: number;
  duration: number;
  input: number;
  processing: number;
  presentation: number;
  target?: string;
};

/** Chromium 的 event timing 条目（TS 旧 lib.dom 没有完整定义） */
type EventTimingLike = PerformanceEntry & {
  processingStart?: number;
  processingEnd?: number;
  interactionId?: number;
  target?: Node | null;
};

/** 单次交互超过这个时长才单独记一条（平时的交互不落日志，避免刷屏） */
const SLOW_INTERACTION_LOG_MS = 150;
/** 慢交互最多记多少条（一次会话足够归因） */
const MAX_LOGGED_INTERACTIONS = 20;
/** CLS 越过这些档位时立刻记一条（只记首次越过） */
const CLS_REPORT_THRESHOLDS = [0.1, 0.25];

let installed = false;
let logged = false;
let appShellAt: number | null = null;
let lcp: LcpSnapshot | null = null;
let paints: PaintSnapshot[] = [];
/** 累计 CLS（排除输入后的位移）与最大单次位移 */
let clsTotal = 0;
let maxShift: ShiftSnapshot | null = null;
let reportedClsTier = -1;
/** 最差交互与已落日志的慢交互 */
let worstInteraction: InteractionSnapshot | null = null;
const slowInteractions: InteractionSnapshot[] = [];

function elementLabel(el: Element | null | undefined): string | undefined {
  if (!el) return undefined;
  const text = String(el.textContent ?? "").replace(/\s+/g, " ").trim();
  return `${el.tagName.toLowerCase()}${text ? ` "${text.slice(0, 60)}"` : ""}`;
}

/** 位移/交互目标的短标签：带 data-slot（本仓的语义槽位）与一段文本，便于定位 */
function nodeLabel(node: Node | null | undefined): string | undefined {
  if (!node) return undefined;
  const el = node instanceof Element ? node : node.parentElement;
  if (!el) return undefined;
  const slot = el.getAttribute("data-slot");
  const text = String(el.textContent ?? "").replace(/\s+/g, " ").trim();
  return `${el.tagName.toLowerCase()}${slot ? `[${slot}]` : ""}${text ? ` "${text.slice(0, 40)}"` : ""}`;
}


/** 错误消息可能比启动画面大，成为 LCP；启动指标不应把它当首屏内容 */
function isErrorLcp(el: Element | null | undefined): boolean {
  if (!el) return false;
  if (el.classList?.contains("aui-message-error-message")) return true;
  return /no_healthy_account|pi-agent request timed out|401 Authoriz/i.test(
    String(el.textContent ?? ""),
  );
}

function readPaint(): PaintSnapshot[] {
  try {
    return performance
      .getEntriesByType("paint")
      .map((e) => ({ name: e.name, t: Math.round(e.startTime) }));
  } catch {
    return [];
  }
}

function buildSnapshot() {
  const nav = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  return {
    fcp: paints.find((p) => p.name === "first-contentful-paint")?.t ?? null,
    lcp: lcp ? { ...lcp } : null,
    appShell: appShellAt === null ? null : Math.round(appShellAt),
    load: nav ? Math.round(nav.loadEventEnd) : null,
    domContentLoaded: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
    /** 累计 CLS（排除用户输入触发的位移）与最大单次位移 */
    cls: Number(clsTotal.toFixed(4)),
    maxShift: maxShift ? { ...maxShift } : null,
    /** 最差一次交互（INP 口径）；未发生后为 null */
    worstInteraction: worstInteraction ? { ...worstInteraction } : null,
    loggedInteractions: slowInteractions.length,
  };
}

function interactionText(s: InteractionSnapshot | null): string {
  if (!s) return "n/a";
  return `${s.name} ${s.duration}ms input=${s.input} processing=${s.processing} presentation=${s.presentation} ${s.target ?? ""}`;
}

function logOnce(): void {
  if (logged) return;
  logged = true;
  paints = readPaint();
  const s = buildSnapshot();
  reportFrontendWarning(
    `[perf] startup fcp=${s.fcp ?? "n/a"}ms lcp=${
      s.lcp ? `${s.lcp.t}ms size=${s.lcp.size} ${s.lcp.tag ?? ""} ${s.lcp.text ?? ""}` : "n/a"
    } appShell=${s.appShell ?? "n/a"}ms load=${s.load ?? "n/a"}ms cls=${s.cls} ${
      s.maxShift ? `maxShift=${s.maxShift.value.toFixed(3)} ${s.maxShift.target ?? ""}` : "maxShift=n/a"
    } inp=${interactionText(s.worstInteraction)}`,
  );
}

export function installStartupMetrics(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  paints = readPaint();

  const supported = (
    PerformanceObserver as unknown as { supportedEntryTypes?: string[] }
  ).supportedEntryTypes;

  try {
    if (supported?.includes("largest-contentful-paint")) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const e = entry as PerformanceEntry & {
            size?: number;
            element?: Element | null;
          };
          if (isErrorLcp(e.element)) continue;
          lcp = {
            t: Math.round(entry.startTime),
            size: Math.round(e.size ?? 0),
            tag: e.element?.tagName.toLowerCase(),
            text: e.element
              ? String(e.element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80)
              : undefined,
          };
        }
      });
      observer.observe({ type: "largest-contentful-paint", buffered: true });
      window.addEventListener("pagehide", () => logOnce(), { once: true });
    }
  } catch {
    /* 不支持就不测 */
  }

  // CLS：只累计非输入引起的位移（hadRecentInput=true 是用户刚滚动/点击后的
  // 重排，Chrome 的 CLS 口径同样排除）。越过档位时立刻记一条——这样能知道
  // 「哪次位移最大、移的是哪个节点」，而不是只有最终累计值。
  try {
    if (supported?.includes("layout-shift")) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const e = entry as PerformanceEntry & {
            value?: number;
            hadRecentInput?: boolean;
            sources?: Array<{ node?: Node | null }>;
          };
          if (e.hadRecentInput) continue;
          const value = e.value ?? 0;
          if (value <= 0) continue;
          clsTotal += value;
          const target = nodeLabel(e.sources?.[0]?.node);
          if (!maxShift || value > maxShift.value) maxShift = { value, target };
          const tier = CLS_REPORT_THRESHOLDS.findIndex((t) => clsTotal >= t);
          if (tier > reportedClsTier) {
            reportedClsTier = tier;
            reportFrontendWarning(
              `[perf] cls ${clsTotal.toFixed(3)} (shift +${value.toFixed(3)} ${target ?? ""})`,
            );
          }
        }
      });
      observer.observe({ type: "layout-shift", buffered: true });
    }
  } catch {
    /* 忽略 */
  }

  // 交互耗时（INP 口径）：event timing 把一次交互拆成输入延迟 / 处理 / 呈现。
  // 只认 interactionId 非 0 的条目（滚动、hover 不算交互）。慢交互当场落日志，
  // 条数有上限；平时交互只在启动汇总那一条里体现最差值。
  try {
    if (supported?.includes("event")) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const e = entry as EventTimingLike;
          if (!e.interactionId) continue;
          const start = entry.startTime;
          const processingStart = e.processingStart ?? start;
          const processingEnd = e.processingEnd ?? processingStart;
          const end = start + entry.duration;
          const snap: InteractionSnapshot = {
            name: entry.name,
            t: Math.round(start),
            duration: Math.round(entry.duration),
            input: Math.round(Math.max(0, processingStart - start)),
            processing: Math.round(Math.max(0, processingEnd - processingStart)),
            presentation: Math.round(Math.max(0, end - processingEnd)),
            target: nodeLabel(e.target),
          };
          if (!worstInteraction || snap.duration > worstInteraction.duration) {
            worstInteraction = snap;
          }
          if (
            snap.duration >= SLOW_INTERACTION_LOG_MS &&
            slowInteractions.length < MAX_LOGGED_INTERACTIONS
          ) {
            slowInteractions.push(snap);
            reportFrontendWarning(
              `[perf] interaction ${snap.name} ${snap.duration}ms input=${snap.input} processing=${snap.processing} presentation=${snap.presentation} ${snap.target ?? ""}`,
            );
          }
        }
      });
      observer.observe({
        type: "event",
        buffered: true,
        durationThreshold: 40,
      } as unknown as PerformanceObserverInit);
    }
  } catch {
    /* 忽略 */
  }

  window.setTimeout(logOnce, 5000);
  (window as unknown as { __kovaStartupPerf?: () => unknown }).__kovaStartupPerf =
    () => {
      paints = readPaint();
      return buildSnapshot();
    };
}

/** 应用壳提交后调用；effect 内执行，此时首屏已经落盘。 */
export function markAppShell(): void {
  if (appShellAt !== null) return;
  try {
    const at = performance.now();
    // dev HMR / 长时间保活的页面会留下 10 分钟级的旧时间点；生产启动不会到这个量级
    if (at > 120_000) return;
    appShellAt = at;
    performance.mark("kova:app-shell");
    console.warn(`[perf] app-shell ${Math.round(appShellAt)}ms`);
  } catch {
    /* 忽略 */
  }
}

/** 测试/调试用：当前快照 */
export function startupPerfSnapshot() {
  paints = readPaint();
  return buildSnapshot();
}

"use client";

import { listen } from "@/desktop-bridge/event";
import { useEffect, useSyncExternalStore } from "react";
import type { RecoverableSessionInfo } from "pi-protocol";
import {
  addPiChannelListener,
  peekPiChannel,
  type PiChannel,
} from "@/lib/pi/pi-channel";
import { piRequest, type PiResponse } from "@/lib/pi/pi-bridge";
import { subscribeWireFrames } from "@/lib/pi/wire-bus";
import { isSessionRunning } from "@/lib/pi/pi-running";

/**
 * 全局「有可恢复中断」集合（侧栏「可继续」徽标的数据源）。
 *
 * 事实源在 sidecar：list_recoverable_sessions 只读每个会话文件尾的
 * run_state + 末条消息，按 thread_snapshot.metadata.pendingRun 同一分类器
 * 算建议，不物化会话、不全文扫描。
 *
 * 为什么不做启动即恢复：恢复会真的发模型请求（花额度、可能产生工具副作用），
 * 不应在用户没看见时替所有历史会话自动开跑。这里只把「哪条会话可以继续」
 * 亮在侧栏；用户点进会话后仍走原有恢复链路（auto 自动续、manual 显示继续）。
 *
 * 增量维护：
 * - 首次 use 挂载时先订阅 thread_event（agent_start/agent_end）再拉种子；
 * - 会话开跑/收尾即从集合移除（它已不再是被中断的状态）；
 * - sidecar 原地换代（pi_restarted）或进程退出后清空，换代后重新拉种子。
 */

type RecoverableResponse = Extract<PiResponse, { type: "recoverable" }>;

type RunWireMsg = {
  type?: string;
  sessionId?: unknown;
  event?: { type?: string };
};

const recoverableSessions = new Map<string, RecoverableSessionInfo>();
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 会话活动代际：种子请求在飞时若某会话 start/end，响应回来不能把它复活 */
let activityEpoch = 0;
const touchedSince = new Map<string, number>();

function noteSessionActivity(sessionId: string): void {
  activityEpoch += 1;
  touchedSince.set(sessionId, activityEpoch);
  if (recoverableSessions.delete(sessionId)) notify();
}

let watchStarted = false;
/** 响应序号：并发种子只接受最后发起的那次（慢响应不能覆盖新快照） */
let seedSeq = 0;

/** 拉一次权威清单（失败静默：旧 sidecar/通道未就绪时侧栏不显示该徽标） */
export async function refreshRecoverableSessions(): Promise<void> {
  const seq = ++seedSeq;
  const startEpoch = activityEpoch;
  try {
    const res = await piRequest<RecoverableResponse>({
      type: "list_recoverable_sessions",
    });
    if (seq !== seedSeq) return;
    recoverableSessions.clear();
    for (const item of res.items) {
      // 种子返回时已经开跑的轮不再需要「继续」提示（事件可能先于响应到达）
      if (isSessionRunning(item.sessionId)) continue;
      // 请求在飞期间发生过 start/end（快速失败/极短轮）的会话也不能复活：
      // 它已经不是「被中断、等人继续」的状态，响应只是慢于事件。
      if ((touchedSince.get(item.sessionId) ?? 0) > startEpoch) continue;
      recoverableSessions.set(item.sessionId, item);
    }
    // 本轮种子之前的活动戳不再影响后续种子（后续 startEpoch 只会更大）
    for (const [sid, epoch] of touchedSince) {
      if (epoch <= startEpoch) touchedSince.delete(sid);
    }
    notify();
  } catch {
    // 通道能力缺失/请求失败：保留现状，等 pi_restarted 或下次刷新
  }
}

/** sidecar 原地换代：旧实例的 run 账本已不可信，清空后重新种子 */
function reseed(): void {
  recoverableSessions.clear();
  notify();
  void refreshRecoverableSessions();
}

/** 当前通道的订阅句柄（通道换代时先退旧再挂新） */
let channelUnsubs: (() => void)[] = [];
let channelListenerOff: (() => void) | null = null;

/** 通道代际：异步登记返回的退订句柄只在仍属于当前通道时入账 */
let channelGeneration = 0;

/** 订阅句柄可能是同步函数或异步登记返回的 Promise（通道契约两种都允许） */
function trackUnsub(off: (() => void) | Promise<() => void> | undefined): void {
  if (!off) return;
  const gen = channelGeneration;
  if (typeof off === "function") {
    channelUnsubs.push(off as () => void);
    return;
  }
  void (off as Promise<() => void>)
    .then((fn) => {
      // 通道已换代：旧通道的退订句柄不再收进新表的清理列表
      if (gen === channelGeneration) channelUnsubs.push(fn);
    })
    .catch(() => {});
}

/**
 * 随通道装配订阅：`setPiChannel` 注册即回调（含远程 provider 的 WsPiChannel；
 * 也免除首帧子组件 effect 早于父组件 setPiChannel 的时序竞态）。
 * 用 peek 而不是 get：不要在纯浏览器端惰性创建 DesktopPiChannel。
 */
function attachChannel(ch: PiChannel | null): void {
  channelGeneration += 1;
  for (const off of channelUnsubs) {
    try {
      off();
    } catch {
      // 退订失败不影响重挂
    }
  }
  channelUnsubs = [];
  if (!ch) {
    // 通道注销：作废在飞种子，避免旧通道的响应把集合重新填回来
    seedSeq += 1;
    recoverableSessions.clear();
    notify();
    return;
  }
  // 换代/重连：清空旧快照并按新实例重新种子
  trackUnsub(ch.subscribeSidecarRestart?.(reseed));
  // turn_changed 是 turn 起止的同事实广播（WS 端也转发）；sid=null 表示
  // 事件源失效/重连，按全量重置处理。桌面端 thread_event 可能先到，
  // 重复移除是幂等的。
  trackUnsub(
    ch.subscribeTurns?.((sessionId) => {
      if (sessionId === null) {
        reseed();
        return;
      }
      // start/end 都移除：会话已经不再是「被中断、等人继续」的状态
      noteSessionActivity(sessionId);
    }),
  );
  void refreshRecoverableSessions();
}

/** 幂等启动订阅 + 种子（首个侧栏行挂载时触发） */
export function startPiRecoverableWatch(): void {
  if (watchStarted) return;
  watchStarted = true;
  channelListenerOff = addPiChannelListener(attachChannel);
  attachChannel(peekPiChannel());
  void (async () => {
    try {
      // 先订阅后种子：订阅登记完成前的 agent_start 不能漏（漏了会在种子里
      // 看到已开跑的会话，refresh 里再用 isSessionRunning 兜一层）
      await subscribeWireFrames<RunWireMsg>(
        ["thread_event"],
        (frame) => {
          if (frame.type !== "thread_event") return;
          const kind = frame.event?.type;
          const sid = typeof frame.sessionId === "string" ? frame.sessionId : null;
          if (!sid) return;
          if (kind === "agent_start" || kind === "agent_end") noteSessionActivity(sid);
        },
        {
          accept: (raw) =>
            raw.includes('"agent_start"') || raw.includes('"agent_end"'),
        },
      );
      await subscribeWireFrames(["pi_restarted"], reseed);
      // 进程真退出：清空旧快照，等换代后的 pi_restarted 重播。纯浏览器端没有
      // 桌面桥，listen 会 reject；不能因此跳过种子。
      await listen<string>("pi-exit", () => {
        if (recoverableSessions.size === 0) return;
        recoverableSessions.clear();
        notify();
      }).catch(() => undefined);
    } catch {
      // 通道未就绪/旧 sidecar：静默降级（侧栏不显示徽标，不影响其它功能）
    }
  })();
}

/** 某会话（remoteId = pi sessionId）是否有可恢复的中断轮；无则 null */
export function recoverableInfoFor(
  sessionId: string | undefined,
): RecoverableSessionInfo | null {
  return sessionId ? (recoverableSessions.get(sessionId) ?? null) : null;
}

/** 批量快照（活动视图用）：返回可恢复会话 id 的只读集合（内容不变引用不变） */
let recoverableIdsCache: ReadonlySet<string> = new Set();

export function getRecoverableSessionIds(): ReadonlySet<string> {
  const next = new Set(recoverableSessions.keys());
  if (
    next.size === recoverableIdsCache.size &&
    [...next].every((id) => recoverableIdsCache.has(id))
  ) {
    return recoverableIdsCache;
  }
  recoverableIdsCache = next;
  return recoverableIdsCache;
}

export function subscribeRecoverableSessions(cb: () => void): () => void {
  return subscribe(cb);
}

/** 侧栏列表项 hook：幂等拉起订阅+种子，随集合变更重渲染 */
export function usePiSessionRecoverable(
  sessionId: string | undefined,
): RecoverableSessionInfo | null {
  useEffect(() => {
    startPiRecoverableWatch();
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => recoverableInfoFor(sessionId),
    () => null,
  );
}

/* ---------------- 测试缝 ---------------- */

/** 测试钩子：清空集合与启动位（wire-bus 订阅另用 resetWireBusForTests 收） */
export function resetPiRecoverableForTest(): void {
  channelGeneration += 1;
  channelListenerOff?.();
  channelListenerOff = null;
  for (const off of channelUnsubs) off();
  channelUnsubs = [];
  recoverableSessions.clear();
  listeners.clear();
  watchStarted = false;
  seedSeq = 0;
}

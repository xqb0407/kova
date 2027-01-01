/**
 * 全局模型请求并发闸门（默认关闭，仅作显式 opt-in 保护开关）。
 *
 * 历史背景：曾按逻辑 CPU 核数默认限制同时在飞的 provider 流（超出 FIFO 排队）。
 * 实测这不合理：模型请求是远程 I/O，不是本地 CPU 密集型工作，团队模式/子代理
 * 大量会话同时跑时把请求排到第 20+ 位只会白等几十秒、拉长 TTFT 且更容易让
 * prompt cache TTL 过期；provider 的限流/重试本就能处理并发。默认不排队，
 * 只有显式设置 `PI_MAX_ACTIVE_TURNS=<正整数>` 才启用闸门（用于压测/自建网关
 * 限流保护）；未设置、`0`、`off` 均不限制。
 *
 * 为什么（启用时）放在流请求边界而不是 turn 边界：turn 期间会等工具、审批、
 * 子代理收敛，若一个 turn 从头到尾占槽，「父轮占满槽等子代理」会直接死锁；
 * 而 provider 流是真正的限流压力源，流结束即释放，父子代理天然无环。
 */
/** null = 明确关闭（无上限）；undefined = 用环境变量/默认值 */
let override: number | null | undefined;

function parseLimit(raw: string | undefined): number | null | undefined {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text) return undefined;
  if (text === "off" || text === "0" || text === "false") return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 1) return undefined;
  return Math.min(256, Math.floor(n));
}

/** 当前生效上限；Infinity 表示关闭闸门 */
export function getMaxActiveModelRequests(): number {
  if (override === null) return Number.POSITIVE_INFINITY;
  if (typeof override === "number") return override;
  const env = parseLimit(process.env.PI_MAX_ACTIVE_TURNS);
  if (typeof env === "number") return env;
  // 默认（未设置 / off / 0 / 无法解析）不限制：远程模型请求应并发，不排队
  return Number.POSITIVE_INFINITY;
}

export type GateQueueInfo = {
  queued: boolean;
  position: number | null;
  active: number;
  queuedTotal: number;
  limit: number;
};

/**
 * 队列优先级：
 * - high：阻塞用户当前动作的辅助调用（压缩摘要、自动审查、看图、提示词优化、
 *   提交信息生成）——应插到普通排队者之前，避免用户盯着转圈等几十个会话；
 * - normal：主代理/子代理的对话流（默认）；
 * - low：可延迟的后台调用（会话标题总结）——插到普通请求之后，绝不抢用户的轮。
 * 缓存保活（cache-warmer）不进等待队列，用 tryAcquireModelRequestSlot 仅在
 * 闸门空闲时立即跑；忙就跳过，短暂保活不值得排队或抢占真实请求。
 */
export type GateRequestPriority = "high" | "normal" | "low";

export type GateRequestMeta = {
  /** 发起请求的会话（UI 排队状态按会话定位） */
  sessionId?: string;
  /** 队列优先级，缺省 normal */
  priority?: GateRequestPriority;
  /** 排队状态变化回调（入队/位置变化/放行/取消），只给主代理链路接 UI */
  onQueuedChange?: (info: GateQueueInfo) => void;
};

type Waiter = {
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
  meta: GateRequestMeta;
  /** 最近一次已通知给 UI 的排队读数键（去重 + 合并刷新） */
  lastInfoKey?: string;
};

let active = 0;
const waiters: Waiter[] = [];
/** 队列读数合并刷新：放行/取消/插队后位置变化在短窗口内只推一次，
 *  避免 50 会话逐位递减时每个事件都扇出 O(n) 条 data-modelGate（O(n²)）。 */
let queueRefreshTimer: ReturnType<typeof setTimeout> | null = null;
const QUEUE_REFRESH_MS = 20;
/** 最近一次排队状态（用于快照水合：请求可能早于窗口打开已入队） */
const lastQueuedInfoBySession = new Map<string, GateQueueInfo>();

function safeLimit(): number {
  const limit = getMaxActiveModelRequests();
  return Number.isFinite(limit) ? limit : 0;
}

function queueInfoForSession(sessionId: string | undefined): GateQueueInfo {
  const limit = safeLimit();
  if (!sessionId) {
    return {
      queued: false,
      position: null,
      active,
      queuedTotal: waiters.length,
      limit,
    };
  }
  const index = waiters.findIndex((w) => w.meta.sessionId === sessionId);
  return {
    queued: index >= 0,
    position: index >= 0 ? index + 1 : null,
    active,
    queuedTotal: waiters.length,
    limit,
  };
}

function notifyQueueChanged(waiter: Waiter, force = false): void {
  const cb = waiter.meta.onQueuedChange;
  if (!cb) return;
  const info = queueInfoForSession(waiter.meta.sessionId);
  const key = `${info.queued}|${info.position}|${info.active}|${info.queuedTotal}|${info.limit}`;
  if (!force && waiter.lastInfoKey === key) return;
  waiter.lastInfoKey = key;
  if (waiter.meta.sessionId) lastQueuedInfoBySession.set(waiter.meta.sessionId, info);
  try {
    cb(info);
  } catch {
    /* UI 回调失败不能影响调度 */
  }
}

/** 合并刷新队列中每个 waiter 的位置读数（当前队列排位/活跃数变化）。 */
function scheduleQueueRefresh(): void {
  if (queueRefreshTimer || waiters.length === 0) return;
  queueRefreshTimer = setTimeout(() => {
    queueRefreshTimer = null;
    for (const waiter of [...waiters]) notifyQueueChanged(waiter);
  }, QUEUE_REFRESH_MS);
  queueRefreshTimer.unref?.();
}

function clearQueueRefreshTimer(): void {
  if (!queueRefreshTimer) return;
  clearTimeout(queueRefreshTimer);
  queueRefreshTimer = null;
}

/** 快照水合用：该会话当前的闸门排队状态（无排队时 queued=false） */
export function modelRequestGateSnapshotForSession(sessionId?: string): GateQueueInfo {
  const live = queueInfoForSession(sessionId);
  if (live.queued || waiters.length === 0) {
    if (sessionId && !live.queued) lastQueuedInfoBySession.delete(sessionId);
    return live;
  }
  // 请求排队回调丢失（旧逻辑/重启）时退回最后已知状态没有意义；直接按活队列
  return live;
}

/** 清掉某会话缓存的排队读数（会话删除/退订时） */
export function forgetModelRequestGateSession(sessionId: string): void {
  lastQueuedInfoBySession.delete(sessionId);
}

function abortError(): Error {
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

const priorityRank = (priority: GateRequestPriority | undefined): number =>
  priority === "high" ? 0 : priority === "low" ? 2 : 1;

/** 按优先级插入等待队列：同优先级保持 FIFO，high 不越过已有 high，
 *  normal 不越过已有 high/normal，low 永远排最后 */
function enqueueWaiter(waiter: Waiter): void {
  const rank = priorityRank(waiter.meta.priority);
  let index = waiters.length;
  for (let i = 0; i < waiters.length; i += 1) {
    if (priorityRank(waiters[i]!.meta.priority) > rank) {
      index = i;
      break;
    }
  }
  waiters.splice(index, 0, waiter);
}

function makeRelease(): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active = Math.max(0, active - 1);
    drain();
  };
}

function drain(): void {
  const limit = getMaxActiveModelRequests();
  while (waiters.length > 0 && active < limit) {
    const waiter = waiters.shift()!;
    waiter.cleanup();
    active += 1;
    waiter.resolve(makeRelease());
    // 放行后该请求不再排队：只通知被放行的 waiter 发一次 queued=false 清 UI
    const cb = waiter.meta.onQueuedChange;
    if (cb) {
      const info: GateQueueInfo = {
        queued: false,
        position: null,
        active,
        limit: safeLimit(),
        queuedTotal: waiters.length,
      };
      if (waiter.meta.sessionId) lastQueuedInfoBySession.set(waiter.meta.sessionId, info);
      try {
        cb(info);
      } catch {
        /* ignore */
      }
    }
  }
  if (waiters.length > 0) scheduleQueueRefresh();
}

/** 申请一个模型请求槽；返回幂等的 release 函数。signal 中止时 reject AbortError */
export function acquireModelRequestSlot(
  signal?: AbortSignal,
  meta: GateRequestMeta = {},
): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(abortError());
  const limit = getMaxActiveModelRequests();
  // 闸门默认关闭：不做计数/排队/回调，函数调用方无感知（零开销）
  if (!Number.isFinite(limit)) return Promise.resolve(() => {});
  if (active < limit && waiters.length === 0) {
    active += 1;
    return Promise.resolve(makeRelease());
  }
  return new Promise<() => void>((resolve, reject) => {
    const waiter: Waiter = { resolve, reject, cleanup: () => {}, meta };
    const onAbort = () => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      cleanup();
      notifyQueueChanged(waiter);
      scheduleQueueRefresh();
      reject(abortError());
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    waiter.cleanup = cleanup;
    signal?.addEventListener("abort", onAbort, { once: true });
    enqueueWaiter(waiter);
    // 本 waiter 立即拿到入队读数；被插队/前移的其他 waiter 走 20ms 合并刷新，
    // 避免 50 会话排队时每次入队/放行都扇出 O(n) 条 data-modelGate（O(n²)）。
    notifyQueueChanged(waiter);
    scheduleQueueRefresh();
  });
}

/** 仅当闸门空闲（未满且无人排队）时立即占一个槽；否则返回 null，不排队。
 *  给 cache-warmer 这类「可跳过」的后台请求用：闸门忙时直接跳过，不把
 *  保活请求排到真实对话后面，也不越过等待中的高/普通优先级请求。 */
export function tryAcquireModelRequestSlot(
  signal?: AbortSignal,
  meta: GateRequestMeta = {},
): (() => void) | null {
  if (signal?.aborted) return null;
  const limit = getMaxActiveModelRequests();
  if (!Number.isFinite(limit)) return () => {};
  if (active < limit && waiters.length === 0) {
    active += 1;
    if (meta.sessionId) {
      const info: GateQueueInfo = {
        queued: false,
        position: null,
        active,
        limit: safeLimit(),
        queuedTotal: 0,
      };
      lastQueuedInfoBySession.set(meta.sessionId, info);
      try {
        meta.onQueuedChange?.(info);
      } catch {
        /* ignore */
      }
    }
    return makeRelease();
  }
  return null;
}

/** 诊断读数：当前占用 / 排队 / 上限 */
export function modelRequestConcurrencySnapshot(): {
  active: number;
  queued: number;
  limit: number;
} {
  return { active, queued: waiters.length, limit: getMaxActiveModelRequests() };
}

/** 测试缝：传数字固定上限，null 关闭，undefined 恢复环境/默认 */
export function setMaxActiveModelRequestsForTest(limit: number | null | undefined): void {
  override = limit;
  drain();
}

/** 测试缝：清空计数（仅在测试 afterEach 队列已清时调用） */
export function resetModelRequestGateForTest(): void {
  active = 0;
  override = undefined;
  clearQueueRefreshTimer();
  lastQueuedInfoBySession.clear();
  for (const waiter of waiters.splice(0)) {
    waiter.cleanup();
    waiter.reject(abortError());
  }
}

"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  getPendingInteractionKindSnapshot,
  subscribePendingInteractions,
  type PendingInteractionKind,
} from "@/lib/pi/pi-interactions";
import {
  getRecoverableSessionIds,
  startPiRecoverableWatch,
  subscribeRecoverableSessions,
} from "@/lib/pi/pi-recoverable";
import {
  getRunningSessionIds,
  startPiRunningWatch,
  subscribeRunningSessions,
} from "@/lib/pi/pi-running";
import {
  getUnreadSessions,
  subscribeUnreadSessions,
} from "@/lib/pi/pi-unread-sessions";
import { subscribeThreadActivity } from "@/lib/pi/pi-last-activity";

/**
 * 侧栏「活动视图」注意力状态派生（纯函数 + 批量快照订阅）。
 *
 * 与 Codex `GX41` 同构：
 * - input（挂起提问）/ approval（挂起审批）/ error（中断可继续/失败待处理）：权重 0
 * - unread（未读，仅覆盖非 0 权重状态）：权重 1
 * - active（运行中）：权重 2
 * - idle（其它）：权重 3
 *
 * 排序：权重升序 → 最近活动时间降序 → sessionId 字典序（稳定兜底）。
 */

export type SessionAttentionState =
  | "input"
  | "approval"
  | "error"
  | "unread"
  | "active"
  | "idle";

export type AttentionWeight = 0 | 1 | 2 | 3;

export const ATTENTION_WEIGHT: Record<SessionAttentionState, AttentionWeight> = {
  input: 0,
  approval: 0,
  error: 0,
  unread: 1,
  active: 2,
  idle: 3,
};

export type SessionAttentionSignals = {
  /** 挂起交互（审批优先于提问；无则 null） */
  pending: PendingInteractionKind | null;
  /** 有可恢复的中断轮（crash/重启中断待续） */
  recoverable: boolean;
  unread: boolean;
  running: boolean;
};

export type ActivitySessionEntry = SessionAttentionSignals & {
  sessionId: string;
  /** 最近活动时间（毫秒，已合并快照与本地活动时间） */
  lastActivityAt: number;
  /** 是否置顶 */
  pinned?: boolean;
};

/** 归一未读标记：只有权重为 0 的状态保留原语义，其余有未读就显示为 unread */
export function normalizeUnread(
  state: SessionAttentionState,
  unread: boolean,
): SessionAttentionState {
  return ATTENTION_WEIGHT[state] === 0 || !unread ? state : "unread";
}

export function attentionStateOf(s: SessionAttentionSignals): SessionAttentionState {
  if (s.pending === "approval") return "approval";
  if (s.pending === "question") return "input";
  if (s.recoverable) return "error";
  if (s.running) return normalizeUnread("active", s.unread);
  if (s.unread) return "unread";
  return "idle";
}

/** 是否属于「优先事项」分区（非 idle：未读 / 运行中 / 等输入 / 等审批 / 出错） */
export function isPriorityState(state: SessionAttentionState): boolean {
  return state !== "idle";
}

/** 是否属于「需要关注」（权重 0：等你输入/审批或出错/可继续）——切换按钮角标用 */
export function isNeedsAttentionState(state: SessionAttentionState): boolean {
  return ATTENTION_WEIGHT[state] === 0;
}

export function compareActivityEntries(
  a: { sessionId: string; lastActivityAt: number; state: SessionAttentionState },
  b: { sessionId: string; lastActivityAt: number; state: SessionAttentionState },
): number {
  const w = ATTENTION_WEIGHT[a.state] - ATTENTION_WEIGHT[b.state];
  if (w !== 0) return w;
  if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
  return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0;
}

export function sortActivityEntries<T extends ActivitySessionEntry>(
  entries: readonly T[],
): (T & { state: SessionAttentionState })[] {
  return entries
    .map((e) => ({ ...e, state: attentionStateOf(e) }))
    .sort(compareActivityEntries);
}

/* ---------------- 批量快照订阅（分组 hook 用，避免逐行调 hook） ---------------- */

export type SessionActivitySources = {
  pending: ReadonlyMap<string, PendingInteractionKind>;
  unread: ReadonlySet<string>;
  recoverable: ReadonlySet<string>;
  running: ReadonlySet<string>;
};

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_MAP: ReadonlyMap<string, PendingInteractionKind> = new Map();

let cachedUnreadSet: ReadonlySet<string> = EMPTY_SET;
let cachedUnreadIds: readonly string[] | null = null;

function getUnreadSet(): ReadonlySet<string> {
  const ids = getUnreadSessions();
  if (ids === cachedUnreadIds) return cachedUnreadSet;
  cachedUnreadIds = ids;
  cachedUnreadSet = new Set(ids);
  return cachedUnreadSet;
}

let cachedSources: SessionActivitySources | null = null;

function readSources(): SessionActivitySources {
  const pending = getPendingInteractionKindSnapshot() || EMPTY_MAP;
  const unread = getUnreadSet();
  const recoverable = getRecoverableSessionIds();
  const running = getRunningSessionIds();
  if (
    cachedSources &&
    cachedSources.pending === pending &&
    cachedSources.unread === unread &&
    cachedSources.recoverable === recoverable &&
    cachedSources.running === running
  ) {
    return cachedSources;
  }
  cachedSources = { pending, unread, recoverable, running };
  return cachedSources;
}

const EMPTY_SOURCES: SessionActivitySources = {
  pending: EMPTY_MAP,
  unread: EMPTY_SET,
  recoverable: EMPTY_SET,
  running: EMPTY_SET,
};

function subscribeAll(cb: () => void): () => void {
  const offs = [
    subscribePendingInteractions(cb),
    subscribeUnreadSessions(cb),
    subscribeRecoverableSessions(cb),
    subscribeRunningSessions(cb),
    subscribeThreadActivity(cb),
  ];
  return () => {
    for (const off of offs) off();
  };
}

export function useSessionActivitySources(): SessionActivitySources {
  useEffect(() => {
    startPiRunningWatch();
    startPiRecoverableWatch();
  }, []);
  return useSyncExternalStore(subscribeAll, readSources, () => EMPTY_SOURCES);
}

/** 求某会话的注意力状态（sources 来自 useSessionActivitySources） */
export function sessionAttentionFromSources(
  sessionId: string,
  sources: SessionActivitySources,
): SessionAttentionState {
  return attentionStateOf({
    pending: sources.pending.get(sessionId) ?? null,
    recoverable: sources.recoverable.has(sessionId),
    unread: sources.unread.has(sessionId),
    running: sources.running.has(sessionId),
  });
}

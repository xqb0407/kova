"use client";

import { useMemo, useSyncExternalStore } from "react";
import { piRequest, type PiSessionSummary } from "@/lib/pi/pi-bridge";

/**
 * 侧边栏会话未读集合。
 *
 * 主路径（后端摘要带 hasUnread 字段）：
 * - 事实源在 sidecar `sessions.unread`（跨窗口 / 远程网页端 / 移动端共用一份），
 *   由 list_sessions 快照经 applySessionSummaries 喂进 syncUnreadFromSummaries
 * - 菜单/切会话调 markSessionRead / markSessionUnread：先写本地乐观覆盖立即
 *   刷新 UI，再发 mark_session_read / mark_session_unread；写失败撤销乐观覆盖
 *   回到最近一次后端真值
 * - 首次切到后端模式时把旧 localStorage（pi.unread-sessions）里的未读一次性迁移
 *   到后端，迁移完成后清除旧键
 *
 * 兼容路径（旧 sidecar 摘要里没有 hasUnread 字段）：
 * - 退回原 localStorage 读写语义，行为与旧版完全一致
 *
 * 键空间：pi sessionId（= 侧栏行 remoteId）。调用方若持有草稿 mainThreadId，
 * 需先经 piSessionRegistry 换出 sessionId。
 */

const LEGACY_KEY = "pi.unread-sessions";
const EMPTY: readonly string[] = [];

const listeners = new Set<() => void>();

/** localStorage 回退模式的本地真值 */
let localSnapshot: string[] = loadLegacy();
/** 后端模式最近一次确认的真值 */
let serverSet = new Set<string>();
/** 后端模式下在途/乐观覆盖：id → 期望的 unread 状态 */
const overrides = new Map<string, boolean>();
let backendMode = false;
let migrationStarted = false;

let snapshot: readonly string[] = localSnapshot.length === 0 ? EMPTY : [...localSnapshot];

function loadLegacy(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(LEGACY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

function persistLegacy(ids: readonly string[]) {
  try {
    window.localStorage.setItem(LEGACY_KEY, JSON.stringify(ids));
  } catch {
    // 配额/隐私模式写失败：未读仍在本会话内生效，只是不跨启动
  }
}

function computeSnapshot(): readonly string[] {
  if (!backendMode) return localSnapshot.length === 0 ? EMPTY : [...localSnapshot];
  const next = new Set(serverSet);
  for (const [id, value] of overrides) {
    if (value) next.add(id);
    else next.delete(id);
  }
  if (next.size === 0) return EMPTY;
  // 与上一拍顺序一致；新出现的未读排前面（同旧版「新未读在前」）
  const ordered: string[] = [];
  for (const id of snapshot) if (next.delete(id)) ordered.push(id);
  for (const id of next) ordered.unshift(id);
  return ordered;
}

function publish() {
  const next = computeSnapshot();
  if (
    next.length === snapshot.length &&
    next.every((id, i) => id === snapshot[i])
  ) {
    return;
  }
  snapshot = next;
  for (const l of listeners) l();
}

function setLocalUnread(id: string, unread: boolean) {
  const has = localSnapshot.includes(id);
  if (has === unread) return;
  localSnapshot = unread
    ? [id, ...localSnapshot]
    : localSnapshot.filter((x) => x !== id);
  persistLegacy(localSnapshot);
  publish();
}

function sendUnreadRpc(id: string, unread: boolean): Promise<unknown> {
  return piRequest({
    type: unread ? "mark_session_unread" : "mark_session_read",
    sessionId: id,
  });
}


/** 当前正在查看的会话在轮末后的一段时间内忽略后端轮末 persist 回写的未读 */
const readGuardUntil = new Map<string, number>();

/** 轮末「正在看的会话保持已读」守卫：durationMs 内若后端快照把 id 标回未读，自动清回已读 */
export function guardSessionRead(id: string, durationMs: number): void {
  if (!id) return;
  readGuardUntil.set(id, Date.now() + durationMs);
}

/**
 * list_sessions / session_summary 摘要落库时同步未读真值。
 * - 只要见到任一摘要带 boolean hasUnread 字段即判定后端支持，并锁定后端模式
 * - 若传入数组均未带 hasUnread（旧 sidecar）且尚未进入后端模式，不切换模式
 */
export function syncUnreadFromSummaries(
  sessions: readonly PiSessionSummary[],
): void {
  const now = Date.now();
  // 先应用当前查看会话的「保持已读」守卫（轮末 persist 晚于 finish 到达）
  const guardAcks: string[] = [];
  for (const [id, until] of [...readGuardUntil]) {
    if (until <= now || overrides.get(id) === true) {
      // 已过期，或用户在守卫窗口内显式手动标了未读 → 立即丢弃守卫（用户意图优先）
      readGuardUntil.delete(id);
    }
  }
  for (const s of sessions) {
    if (typeof s.hasUnread !== "boolean") continue;
    if (
      readGuardUntil.has(s.sessionId) &&
      overrides.get(s.sessionId) !== true &&
      s.hasUnread
    ) {
      guardAcks.push(s.sessionId);
    }
  }
  for (const id of guardAcks) {
    serverSet.delete(id);
    overrides.set(id, false);
  }

  const hasField = sessions.some((s) => typeof s.hasUnread === "boolean");
  if (!backendMode) {
    if (!hasField) return;
    backendMode = true;
    for (const s of sessions) {
      if (typeof s.hasUnread === "boolean" && s.hasUnread) serverSet.add(s.sessionId);
    }
    maybeMigrateLegacy();
    publish();
    for (const id of guardAcks) forceMarkSessionRead(id);
    return;
  }

  for (const s of sessions) {
    if (typeof s.hasUnread !== "boolean") continue;
    const serverVal = s.hasUnread;
    // 本地已有乐观标记且与后端当前值一致：说明后端已跟上，清掉乐观覆盖
    if (overrides.get(s.sessionId) === serverVal) overrides.delete(s.sessionId);
    if (serverVal) serverSet.add(s.sessionId);
    else serverSet.delete(s.sessionId);
  }
  // 守卫清掉的条目节流写回后端已读（多次快照重复到达不会重复打 RPC）
  for (const id of guardAcks) {
    overrides.set(id, false);
  }
  for (const id of guardAcks) forceMarkSessionRead(id);
  publish();
}

function maybeMigrateLegacy(): void {
  if (migrationStarted) return;
  migrationStarted = true;
  if (typeof window === "undefined") return;
  const legacy = loadLegacy();
  if (legacy.length === 0) return;

  // 逐条迁移、逐条落账：成功一条就从 localStorage 键里移除该 id；
  // 失败的保留在键里（并撤销其乐观覆盖），重启后会自动重试未迁完的 id，
  // 既不丢未读，也不会把失败项永久卡在乐观态里。
  const pending = legacy.filter((id) => overrides.get(id) !== false);
  for (const id of pending) overrides.set(id, true);
  publish();

  void Promise.all(
    pending.map(async (id) => {
      try {
        await sendUnreadRpc(id, true);
        if (overrides.get(id) === true) {
          serverSet.add(id);
          overrides.delete(id);
          publish();
        }
        removeLegacyIds([id]);
      } catch {
        if (overrides.get(id) === true) {
          overrides.delete(id);
          publish();
        }
      }
    }),
  );
}

function removeLegacyIds(doneIds: string[]): void {
  if (typeof window === "undefined" || doneIds.length === 0) return;
  try {
    const done = new Set(doneIds);
    const remain = loadLegacy().filter((id) => !done.has(id));
    if (remain.length === 0) window.localStorage.removeItem(LEGACY_KEY);
    else persistLegacy(remain);
  } catch {
    /* ignore */
  }
}

/** 仅供测试重置模块级状态 */
export function __resetUnreadForTest(): void {
  localSnapshot = [];
  serverSet = new Set();
  overrides.clear();
  readGuardUntil.clear();
  lastForceReadAt.clear();
  backendMode = false;
  migrationStarted = false;
  snapshot = EMPTY;
  for (const l of listeners) l();
}

/** 置未读（幂等） */
export function markSessionUnread(threadId: string): void {
  if (!threadId) return;
  // 用户显式「标记为未读」优先于任何守卫窗口
  readGuardUntil.delete(threadId);
  if (!backendMode) {
    setLocalUnread(threadId, true);
    return;
  }
  if (overrides.get(threadId) === true) return;
  if (overrides.get(threadId) === undefined && serverSet.has(threadId)) return;
  overrides.set(threadId, true);
  publish();
  void sendUnreadRpc(threadId, true).then(
    () => {
      if (overrides.get(threadId) === true) {
        serverSet.add(threadId);
        overrides.delete(threadId);
        publish();
      }
    },
    () => {
      if (overrides.get(threadId) === true) {
        overrides.delete(threadId);
        publish();
      }
    },
  );
}

/** 置已读（幂等；未在集合里且无乐观未读时不发请求、不重排快照） */
export function markSessionRead(threadId: string): void {
  if (!threadId) return;
  if (!backendMode) {
    setLocalUnread(threadId, false);
    return;
  }
  if (overrides.get(threadId) === false) return;
  const wasUnread =
    overrides.get(threadId) === true || serverSet.has(threadId);
  if (!wasUnread) return;
  overrides.set(threadId, false);
  publish();
  void sendUnreadRpc(threadId, false).then(
    () => {
      if (overrides.get(threadId) === false) {
        serverSet.delete(threadId);
        overrides.delete(threadId);
        publish();
      }
    },
    () => {
      if (overrides.get(threadId) === false) {
        overrides.delete(threadId);
        publish();
      }
    },
  );
}

/** 强制把某个真实 sessionId 标为已读（带 600ms 节流与状态去重）。
 *  供「当前正在看的会话」清已读使用，防跨窗口/IM 推进轮次时本地尚未收到快照而漏清；
 *  多实例（桌面/移动两份 Tracker）同时调用也只发一次 RPC。 */
const lastForceReadAt = new Map<string, number>();
export function forceMarkSessionRead(threadId: string): void {
  if (!threadId) return;
  if (!backendMode) {
    markSessionRead(threadId);
    return;
  }
  const now = Date.now();
  const last = lastForceReadAt.get(threadId) ?? 0;
  const pendingFalse = overrides.get(threadId) === false && !serverSet.has(threadId);
  if (now - last < 600 && pendingFalse) return;
  lastForceReadAt.set(threadId, now);
  overrides.set(threadId, false);
  serverSet.delete(threadId);
  publish();
  void sendUnreadRpc(threadId, false).then(
    () => {
      if (overrides.get(threadId) === false) {
        overrides.delete(threadId);
        publish();
      }
    },
    () => {
      if (overrides.get(threadId) === false) {
        overrides.delete(threadId);
        publish();
      }
    },
  );
}

/** 菜单「标记为未读/已读」的幂等切换 */
export function toggleSessionUnread(threadId: string): void {
  if (isSessionUnread(threadId)) markSessionRead(threadId);
  else markSessionUnread(threadId);
}

export function subscribeUnreadSessions(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getUnreadSessions(): readonly string[] {
  return snapshot;
}

export function isSessionUnread(threadId: string | undefined): boolean {
  return threadId ? snapshot.includes(threadId) : false;
}

/** 会话行用：单个 thread id 的未读状态 */
export function useIsThreadUnread(threadId: string | undefined): boolean {
  return useSyncExternalStore(
    subscribeUnreadSessions,
    () => isSessionUnread(threadId),
    () => false,
  );
}

/** 分组（项目文件夹组头）用：未读 id 全集，快照不变则集合引用不变 */
export function useUnreadSessionIds(): ReadonlySet<string> {
  const ids = useSyncExternalStore(
    subscribeUnreadSessions,
    getUnreadSessions,
    () => EMPTY,
  );
  return useMemo(() => new Set(ids), [ids]);
}

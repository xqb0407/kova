"use client";

import { useSyncExternalStore } from "react";

/**
 * 侧边栏会话置顶集合（localStorage 持久化，键 pi.pinned-sessions）。
 * - 以 remoteId（pi sessionId）为键：未落盘会话没有 remoteId，不可置顶
 * - 模块级不可变数组快照 + 订阅（同 pi-running 的 store 模式），
 *   pin/unpin 后所有行与分组即时重渲染；跨窗口写入靠 storage 事件跟随
 * - 列表里已不存在的 id 惰性忽略：分组计算时自然过滤，不做主动清理
 */

const KEY = "pi.pinned-sessions";
const EMPTY: readonly string[] = [];

const listeners = new Set<() => void>();

function parseList(raw: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : EMPTY;
  } catch {
    return EMPTY;
  }
}

function load(): readonly string[] {
  if (typeof window === "undefined") return EMPTY;
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw ? parseList(raw) : EMPTY;
  } catch {
    return EMPTY;
  }
}

// 快照在模块初始化时同步读取：desktop 是纯客户端静态导出，首帧前已完成
let snapshot: readonly string[] = load();

// 跨窗口同步：置顶入口只在主窗口侧栏，但 ThreadAutoArchiver（自动归档扫描）
// 也挂在 clone-thread-shell 等独立窗口的 ThreadListRoot 里——那些窗口若不跟
// 随 storage 事件，就拿着启动时的旧快照扫描，主窗口刚置顶的会话会被判为
// 可归档（置顶保护失效）。同款兑底见 pet-prefs：优先用事件携带的新值
// （跨进程回读 localStorage 可能拿到写之前的旧值），窗口重新聚焦时重读
// 一次自愈。本窗自己的写入走 setSnapshot，不会触发 storage 事件。
if (typeof window !== "undefined") {
  const resync = () => {
    const next = load();
    if (
      next.length === snapshot.length &&
      next.every((id, i) => id === snapshot[i])
    )
      return;
    snapshot = next;
    for (const l of listeners) l();
  };
  window.addEventListener("storage", (event) => {
    if (event.key !== KEY && event.key !== null) return;
    snapshot = event.newValue !== null ? parseList(event.newValue) : load();
    for (const l of listeners) l();
  });
  window.addEventListener("focus", resync);
}

function persist() {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(snapshot));
  } catch {
    // 配额/隐私模式写失败：置顶仍在本会话内生效，只是不跨启动
  }
}

function setSnapshot(next: readonly string[]) {
  snapshot = next;
  persist();
  for (const l of listeners) l();
}

/** 置顶 / 取消置顶（幂等切换） */
export function togglePinSession(remoteId: string): void {
  setSnapshot(
    snapshot.includes(remoteId)
      ? snapshot.filter((id) => id !== remoteId)
      : [remoteId, ...snapshot],
  );
}

/** 只置顶、不反转：已在置顶集合里则原样不动（辅助会话「置顶到侧边栏」用） */
export function pinSession(remoteId: string): void {
  if (snapshot.includes(remoteId)) return;
  setSnapshot([remoteId, ...snapshot]);
}

export function subscribePinnedSessions(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getPinnedSessions(): readonly string[] {
  return snapshot;
}

export function isSessionPinned(remoteId: string | undefined): boolean {
  return remoteId ? snapshot.includes(remoteId) : false;
}

/** 分组计算用：整个置顶 id 快照，随集合变更重渲染 */
export function usePinnedSessionIds(): readonly string[] {
  return useSyncExternalStore(
    subscribePinnedSessions,
    getPinnedSessions,
    () => EMPTY,
  );
}

/** 会话行用：单个 remoteId 的置顶状态 */
export function useIsPinned(remoteId: string | undefined): boolean {
  return useSyncExternalStore(
    subscribePinnedSessions,
    () => isSessionPinned(remoteId),
    () => false,
  );
}

"use client";

import { useSyncExternalStore } from "react";

/**
 * 非 git 工作区轮文件增量台账（`data-turnFiles` 旁路帧落账；与 pi-checkpoints
 * / pi-turn-shots 同寿命语义）。
 *
 * 条目按 turnId（= prompt reqId）键入，带 anchorMessageId（`pi-msg:<seq>`，
 * 触发 user 行的稳定投影 id）：产物卡/产物页签优先按锚点匹配，跨刷新仍能
 * 定位到轮次；同轮多段 run（goal 续跑）后到者与已有条目并集合并。
 *
 * paths 是侧车按 cwd 扫描得到的**工作区相对路径**（posix）；产物卡消费时再
 * 走 isArtifactDeliverable + Host stat 过滤/校验，字节与是否源码不在这里判。
 * 会话删除时清台账；归档 GC 与检查点同规。
 */
export type TurnFiles = {
  /** 触发本轮的 prompt requestId；空串 = 无法配对 */
  turnId: string;
  /** 触发 user 行的稳定投影 id（`pi-msg:<seq>`）；老 sidecar 缺省 */
  anchorMessageId?: string;
  /** 本轮新增/修改且终态仍存在的工作区相对路径 */
  paths: string[];
  capturedAt: number;
};

const MAX_ENTRIES = 20;
const MAX_PATHS = 200;
const SLOT_CACHE_LIMIT = 64;
const ARCHIVED_KEEP_DAYS = 30;

const PREFIX = "pi-turn-files:";

/** 槽位直接存 Map：getSnapshot 恒定引用，无需每次渲染重建 */
const slots = new Map<string, Map<string, TurnFiles>>();
const listeners = new Set<() => void>();

function rememberSlot(threadId: string, map: Map<string, TurnFiles>): void {
  slots.delete(threadId);
  slots.set(threadId, map);
  while (slots.size > SLOT_CACHE_LIMIT) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined || oldest === threadId) break;
    slots.delete(oldest);
  }
}

function touchSlot(threadId: string): void {
  const map = slots.get(threadId);
  if (!map) return;
  slots.delete(threadId);
  slots.set(threadId, map);
}

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(threadId: string, list: TurnFiles[]): void {
  try {
    window.localStorage.setItem(PREFIX + threadId, JSON.stringify(list));
  } catch {
    /* 存储被禁用：静默降级为仅内存态 */
  }
}

function removeStored(threadId: string): void {
  try {
    window.localStorage.removeItem(PREFIX + threadId);
  } catch {
    /* 同上 */
  }
}

function cleanPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_PATHS) break;
  }
  return out;
}

function parseEntry(value: unknown): TurnFiles | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<TurnFiles>;
  if (typeof entry.turnId !== "string" || entry.turnId.length === 0) return null;
  const paths = cleanPaths(entry.paths);
  if (paths.length === 0) return null;
  return {
    turnId: entry.turnId,
    ...(typeof entry.anchorMessageId === "string" && entry.anchorMessageId
      ? { anchorMessageId: entry.anchorMessageId }
      : {}),
    paths,
    capturedAt: typeof entry.capturedAt === "number" ? entry.capturedAt : 0,
  };
}

function parseStored(raw: string | null): Map<string, TurnFiles> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return null;
    const map = new Map<string, TurnFiles>();
    for (const item of value) {
      const entry = parseEntry(item);
      if (entry) map.set(entry.turnId, entry);
    }
    return map.size > 0 ? map : null;
  } catch {
    return null;
  }
}

function getList(threadId: string): Map<string, TurnFiles> {
  const hit = slots.get(threadId);
  if (hit) {
    touchSlot(threadId);
    return hit;
  }
  const stored = parseStored(storageGet(PREFIX + threadId));
  if (stored) {
    rememberSlot(threadId, stored);
    return stored;
  }
  return EMPTY;
}

const EMPTY = new Map<string, TurnFiles>();

/** 落一条轮文件增量：同 turnId 路径并集合并（同轮续段多次上报），上限淘汰最旧 */
export function recordTurnFiles(threadId: string, input: TurnFiles): void {
  if (!threadId || !input.turnId) return;
  const incoming = cleanPaths(input.paths);
  if (incoming.length === 0) return;
  const existing = getList(threadId).get(input.turnId);
  const merged = existing ? cleanPaths([...existing.paths, ...incoming]) : incoming;
  const entry: TurnFiles = {
    turnId: input.turnId,
    ...(input.anchorMessageId
      ? { anchorMessageId: input.anchorMessageId }
      : existing?.anchorMessageId
        ? { anchorMessageId: existing.anchorMessageId }
        : {}),
    paths: merged,
    capturedAt: input.capturedAt || Date.now(),
  };
  const next = new Map(getList(threadId));
  next.delete(entry.turnId);
  next.set(entry.turnId, entry);
  const overflow = next.size - MAX_ENTRIES;
  if (overflow > 0) {
    let dropped = 0;
    for (const key of next.keys()) {
      if (dropped >= overflow) break;
      next.delete(key);
      dropped += 1;
    }
  }
  rememberSlot(threadId, next);
  writeStored(threadId, [...next.values()]);
  notify();
}

/** 订阅某会话的轮文件台账（turnId → 条目；引用稳定） */
export function useTurnFiles(threadId: string | undefined): Map<string, TurnFiles> {
  return useSyncExternalStore(
    subscribe,
    () => (threadId ? getList(threadId) : EMPTY),
    () => EMPTY,
  );
}

/* ------------------------------ 生命周期 ------------------------------ */

/** 会话删除：整条清掉（内存 + 持久层） */
export function clearTurnFilesForSession(threadId: string): void {
  if (!threadId) return;
  const had = slots.delete(threadId);
  removeStored(threadId);
  if (had) notify();
}

/** 归档 GC（会话列表快照后调用）：判据与 pruneRunCheckpoints 同规 */
export function pruneTurnFiles(
  sessions: ReadonlyArray<{
    sessionId: string;
    archived?: boolean;
    modified?: string;
    archivedAt?: string;
  }>,
  opts: { keepArchivedDays?: number; now?: number } = {},
): void {
  if (typeof window === "undefined") return;
  const keepDays = opts.keepArchivedDays ?? ARCHIVED_KEEP_DAYS;
  const cutoff = (opts.now ?? Date.now()) - keepDays * 24 * 60 * 60 * 1000;
  const byId = new Map<string, { archived: boolean; since: number }>();
  for (const session of sessions) {
    const modified = typeof session.modified === "string" ? Date.parse(session.modified) : NaN;
    const archivedAt =
      typeof session.archivedAt === "string" ? Date.parse(session.archivedAt) : NaN;
    byId.set(session.sessionId, {
      archived: session.archived === true,
      since: Number.isFinite(archivedAt)
        ? archivedAt
        : Number.isFinite(modified)
          ? modified
          : 0,
    });
  }
  const doomed: string[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      const sessionId = key.slice(PREFIX.length);
      if (!sessionId) continue;
      const info = byId.get(sessionId);
      if (!info) continue;
      if (info.archived && info.since > 0 && info.since < cutoff) doomed.push(sessionId);
    }
  } catch {
    return;
  }
  for (const sessionId of doomed) {
    removeStored(sessionId);
    slots.delete(sessionId);
  }
  if (doomed.length > 0) notify();
}

/** 测试钩子：清内存缓存 */
export function resetTurnFilesForTest(): void {
  slots.clear();
}

/** 测试钩子：直读某会话当前台账（绕开 React） */
export const turnFilesForTest = (threadId: string): Map<string, TurnFiles> =>
  getList(threadId);

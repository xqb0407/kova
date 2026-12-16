"use client";

import { useSyncExternalStore } from "react";
import { piRequest, type PiResponse } from "./pi-bridge";

/**
 * 浏览器轮尾截图台账（data-turnShot 帧落卡；与 pi-checkpoints 同寿命语义）。
 *
 * 条目按 turnId（= prompt reqId，与检查点条目同命名空间）键入：同轮多段 run
 * （goal 续跑）后到者覆盖，台账里永远是该轮「最终状态」的那张。渲染端轮尾卡
 * 按检查点条目的 anchorUserId 定位轮次、拿 entry.turnId 来这里查图——所以
 * 台账本身不存锚点，锚定职责归检查点台账。
 *
 * 字节不进台账（localStorage 只放 ref）：卡片挂载时经 turn_shot_read 命令按需
 * 取回，模块级按 ref 去重缓存。会话删除时清台账（turn-checkpoints forget 同点）；
 * 归档 GC 与检查点同规。
 */
export type TurnShot = {
  /** 触发本轮的 prompt requestId；空串 = 无法配对，渲染端丢弃 */
  turnId: string;
  /** 相对 sessions 根的路径：`turn-shots/<sessionId>/<file>`（帧透传） */
  ref: string;
  mimeType: string;
  bytes?: number;
  width?: number;
  height?: number;
  /** 截图时的页面地址（「在浏览器中打开」入口） */
  url?: string;
  capturedAt: number;
};

type TurnShotReadRes = Extract<PiResponse, { type: "turn_shot_read" }>;

const MAX_ENTRIES = 20;
const SLOT_CACHE_LIMIT = 64;
const ARCHIVED_KEEP_DAYS = 30;

const PREFIX = "pi-turn-shots:";

/** 槽位直接存 Map：getSnapshot 恒定引用，无需每次渲染重建 */
const slots = new Map<string, Map<string, TurnShot>>();
const listeners = new Set<() => void>();

function rememberSlot(threadId: string, map: Map<string, TurnShot>): void {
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

function writeStored(threadId: string, list: TurnShot[]): void {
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

function parseShot(value: unknown): TurnShot | null {
  if (!value || typeof value !== "object") return null;
  const shot = value as Partial<TurnShot>;
  if (
    typeof shot.turnId !== "string" ||
    shot.turnId.length === 0 ||
    typeof shot.ref !== "string" ||
    shot.ref.length === 0 ||
    typeof shot.mimeType !== "string" ||
    shot.mimeType.length === 0
  ) {
    return null;
  }
  return {
    turnId: shot.turnId,
    ref: shot.ref,
    mimeType: shot.mimeType,
    ...(typeof shot.bytes === "number" ? { bytes: shot.bytes } : {}),
    ...(typeof shot.width === "number" ? { width: shot.width } : {}),
    ...(typeof shot.height === "number" ? { height: shot.height } : {}),
    ...(typeof shot.url === "string" && shot.url ? { url: shot.url } : {}),
    capturedAt: typeof shot.capturedAt === "number" ? shot.capturedAt : 0,
  };
}

function parseStored(raw: string | null): Map<string, TurnShot> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return null;
    const map = new Map<string, TurnShot>();
    for (const entry of value) {
      const shot = parseShot(entry);
      if (shot) map.set(shot.turnId, shot);
    }
    return map.size > 0 ? map : null;
  } catch {
    return null;
  }
}

function getList(threadId: string): Map<string, TurnShot> {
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

const EMPTY = new Map<string, TurnShot>();

/** 落一条截图：同 turnId 覆盖（同轮多段 run，最后一张 = 最终状态） */
export function recordTurnShot(threadId: string, shot: TurnShot): void {
  if (!threadId || !shot.turnId || !shot.ref || !shot.mimeType) return;
  const next = new Map(getList(threadId));
  next.delete(shot.turnId);
  next.set(shot.turnId, shot);
  // 上限按插入序保留最新（Map 保序）：超限删最旧的条目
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

/** 订阅某会话的轮尾截图（turnId → 条目；引用稳定） */
export function useTurnShots(threadId: string | undefined): Map<string, TurnShot> {
  return useSyncExternalStore(
    subscribe,
    () => (threadId ? getList(threadId) : EMPTY),
    () => EMPTY,
  );
}

/* ------------------------------ 字节按需取回 ------------------------------ */

const imageDataCache = new Map<string, Promise<string | null>>();

/**
 * 按 ref 取图片 data URL（卡片挂载时调用）。失败不缓存：下次挂载还能重试。
 * 会话删除/归档后 read 报 no-shot，卡片自然不渲染。
 */
export function loadTurnShotImage(
  sessionId: string | null | undefined,
  ref: string,
): Promise<string | null> {
  const cached = imageDataCache.get(ref);
  if (cached) return cached;
  const promise = (async () => {
    if (!sessionId || !ref) return null;
    try {
      const res = await piRequest<TurnShotReadRes>({
        type: "turn_shot_read",
        sessionId,
        ref,
      });
      if (typeof res.base64 !== "string" || res.base64.length === 0) return null;
      return `data:${res.mimeType || "image/png"};base64,${res.base64}`;
    } catch {
      return null;
    }
  })();
  imageDataCache.set(ref, promise);
  void promise.then((dataUrl) => {
    if (!dataUrl) imageDataCache.delete(ref);
  });
  return promise;
}

/* ------------------------------ 生命周期 ------------------------------ */

/** 会话删除：整条清掉（内存 + 持久层） */
export function clearTurnShotsForSession(threadId: string): void {
  if (!threadId) return;
  const had = slots.delete(threadId);
  removeStored(threadId);
  if (had) notify();
}

/** 归档 GC（会话列表快照后调用）：判据与 pruneRunCheckpoints 同规 */
export function pruneTurnShots(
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
export function resetTurnShotsForTest(): void {
  slots.clear();
}

/** 测试钩子：直读某会话当前台账（绕开 React） */
export const turnShotsForTest = (threadId: string): Map<string, TurnShot> =>
  getList(threadId);

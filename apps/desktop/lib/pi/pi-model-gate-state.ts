"use client";

import { useSyncExternalStore } from "react";
import { piStoreKeyForThread } from "@/lib/pi/pi-thread-adapter";

/**
 * 全局模型并发闸门的排队状态镜像（data-modelGate chunk / 快照 metadata.modelQueue）。
 *
 * 与 provider 重试（pi-retry-state）同款：不走消息流 parts，per-thread store 直更。
 * 请求在全局并发闸门排队时会话已处于 running，但没有 token，UI 靠这份状态显示
 * 「等待模型槽位（第 N 位）」，而不是让用户误以为卡死。
 */
export type ModelGateData = {
  queued: boolean;
  position?: number | null;
  active?: number;
  queuedTotal?: number;
  limit?: number;
};

const states = new Map<string, ModelGateData | null>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function storeKey(threadId: string): string {
  return piStoreKeyForThread(threadId);
}

function normalizeModelGate(raw: unknown): ModelGateData | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<ModelGateData>;
  if (d.queued !== true) return null;
  return {
    queued: true,
    position: typeof d.position === "number" && Number.isFinite(d.position) ? d.position : null,
    ...(typeof d.active === "number" ? { active: d.active } : {}),
    ...(typeof d.queuedTotal === "number" ? { queuedTotal: d.queuedTotal } : {}),
    ...(typeof d.limit === "number" ? { limit: d.limit } : {}),
  };
}

/** 消费 data-modelGate chunk（pi-client-base 调用） */
export function applyModelGateChunk(threadId: string, data: unknown): void {
  const key = storeKey(threadId);
  const next = normalizeModelGate(data);
  if (next === null) {
    if (!states.has(key)) return;
    states.delete(key);
    notify();
    return;
  }
  states.set(key, next);
  notify();
}

/** 快照水合：metadata.modelQueue 缺省/非排队时清掉本地残留 */
export function syncModelGateSnapshot(threadId: string, raw: unknown): void {
  applyModelGateChunk(threadId, raw);
}

/** 清线程的队列态（start/finish/error 收尾帧、退订时调用） */
export function clearModelGateState(threadId: string): void {
  const key = storeKey(threadId);
  if (!states.has(key)) return;
  states.delete(key);
  notify();
}

/** 订阅当前线程的模型槽位排队态 */
export function useModelGateState(threadId: string | undefined): ModelGateData | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => (threadId ? (states.get(storeKey(threadId)) ?? null) : null),
    () => null,
  );
}

/* ---------------- 测试缝 ---------------- */

export const modelGateStateForTest = (threadId: string): ModelGateData | null =>
  states.get(storeKey(threadId)) ?? null;

export function resetModelGateStateForTest(): void {
  states.clear();
  listeners.clear();
}

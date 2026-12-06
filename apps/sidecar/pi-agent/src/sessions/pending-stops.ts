/**
 * 首次物化期间的 Stop 暂存：新会话的第一个 prompt 在 resolveSession 完成前
 * 还没有 running 记录，abort 处理器找不到 owner。这里按 threadId 记一个短时
 * pending stop，等 runTurnBody 拿到 run、走到轮首复位点时消费，避免 Stop 被
 * 后面的 `stopRequested = false` 吞掉。
 *
 * 只在内存中，进程重启自然清空；60s 过期防止误伤很久之后的新 prompt。
 */
const pending = new Map<string, number>();
const MAX_AGE_MS = 60_000;

export function requestPendingStop(threadId: string): void {
  if (threadId) pending.set(threadId, Date.now());
}

/** 消费一次；超时的条目视为不存在（并顺手删除）。 */
export function consumePendingStop(threadId: string): boolean {
  const at = pending.get(threadId);
  if (at === undefined) return false;
  pending.delete(threadId);
  return Date.now() - at <= MAX_AGE_MS;
}

export function clearPendingStop(threadId: string): void {
  pending.delete(threadId);
}

export function resetPendingStopsForTest(): void {
  pending.clear();
}

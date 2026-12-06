/**
 * 首次物化期间的 Stop 暂存：新会话的第一个 prompt 在 resolveSession 完成前
 * 还没有 running 记录，abort 处理器找不到 owner。这里按 threadId 记一个短时
 * pending stop，等 runTurnBody 拿到 run、走到轮首复位点时消费，避免 Stop 被
 * 后面的 `stopRequested = false` 吞掉。
 *
 * 关键约束：只有「当前确实有 prompt 在接棒开跑」的线程才接受 pending stop。
 * 否则上一轮结束后迟到的 Stop 会挂在这个 thread 上，把 60s 内用户新发的消息
 * 直接停掉。`starting` 由 runChainSlot 接棒时登记、turn 收尾时清除。
 *
 * 只在内存中，进程重启自然清空；60s 过期是第二道保险。
 */
const pending = new Map<string, number>();
const starting = new Set<string>();
const MAX_AGE_MS = 60_000;

/** runChainSlot 接棒、即将调 runPromptTurn 时调用（排队等待期间不算） */
export function notePromptStarting(threadId: string): void {
  if (threadId) starting.add(threadId);
}

/** turn 收尾：清「正在开跑」标记与未消费的 pending stop */
export function notePromptSettled(threadId: string): void {
  if (!threadId) return;
  starting.delete(threadId);
  pending.delete(threadId);
}

export function isPromptStarting(threadId: string): boolean {
  return starting.has(threadId);
}

/** 记录 Stop 暂存；当前没有 prompt 在开跑时返回 false（迟到 Stop，直接忽略） */
export function requestPendingStop(threadId: string): boolean {
  if (!threadId || !starting.has(threadId)) return false;
  pending.set(threadId, Date.now());
  return true;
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
  starting.clear();
}

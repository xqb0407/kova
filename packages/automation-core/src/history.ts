/**
 * VENDOR: split from the original vendored index.ts; see NOTICE.md.
 *
 * Run-history helpers shared by the scheduler and its stores.
 */
import { randomUUID } from 'node:crypto';
import type { ScheduledTaskRunHistoryEntry } from './types';

export function createTaskHistoryEntry(
  status: ScheduledTaskRunHistoryEntry['status'],
  message?: string,
  options: {
    createdAt?: string;
    finishedAt?: string;
    sessionId?: string;
    trigger?: ScheduledTaskRunHistoryEntry['trigger'];
  } = {},
): ScheduledTaskRunHistoryEntry {
  return {
    id: randomUUID(),
    status,
    createdAt: options.createdAt ?? new Date().toISOString(),
    ...(options.finishedAt ? { finishedAt: options.finishedAt } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.trigger ? { trigger: options.trigger } : {}),
    ...(message ? { message } : {}),
  };
}

export function appendTaskHistory(
  history: ScheduledTaskRunHistoryEntry[] | undefined,
  entry: ScheduledTaskRunHistoryEntry,
): ScheduledTaskRunHistoryEntry[] {
  return [...(history ?? []), entry].slice(-25);
}

export function updateTaskHistoryEntry(
  history: ScheduledTaskRunHistoryEntry[] | undefined,
  entryId: string,
  patch: Pick<ScheduledTaskRunHistoryEntry, 'status'> &
    // createdAt 可改写 = 本地扩展（M4.3）：queued 条目拿到槽位后刷新为真实开始时刻；
    // finishedAt 由成功/失败结算写入，供时间线展示耗时
    Pick<Partial<ScheduledTaskRunHistoryEntry>, 'message' | 'createdAt' | 'finishedAt'>,
): ScheduledTaskRunHistoryEntry[] {
  return (history ?? [])
    .map((entry) => (entry.id === entryId ? { ...entry, ...patch } : entry))
    .slice(-25);
}

export function findLastRunningEntryId(history: ScheduledTaskRunHistoryEntry[] | undefined): string {
  const entries = history ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.status === 'running') {
      return entry.id;
    }
  }
  return '';
}

export function createScheduledTaskRunSessionId(): string {
  return `scheduled-run-${randomUUID()}`;
}

"use client";

import { useSyncExternalStore } from "react";

/**
 * 自动归档旧任务（设置 → 归档）：偏好 store + 候选判定纯函数。
 * - 偏好持久化于 localStorage（键 pi.auto-archive），与置顶/未读同款模式：
 *   扫描器是渲染层常驻组件（ThreadAutoArchiver），而判定要读的置顶/未读
 *   本就是本地状态，sidecar 看不见它们——所以配置也留在本地，不占 kv。
 * - 归档动作复用既有链路 aui.threads.item({id}).archive()（→ sidecar
 *   archive_session），归档态跨端一致，可在设置 → 归档恢复。
 * - 恢复时刻（键 pi.auto-archive.restored，remoteId → 恢复时间戳）同样留
 *   本地：unarchive 不更新 lastMessageAt，被时间规则归档的会话恢复后仍
 *   满足超期条件，下一轮扫描会立刻收回（2026-10-28 用户报）。判定改为
 *   lastMessageAt 与 restoredAt 都超过保留期才入选——保留期从恢复时刻
 *   重新起算，恢复给一个完整宽限期。
 * - 三个键（偏好/置顶/恢复时刻）都带 storage + focus 跨窗口跟随：
 *   ThreadAutoArchiver 在每个有会话列表的窗口各挂一份，不跟随就会拿
 *   启动时的旧快照扫描（另一窗刚置顶的会被归档、关掉的开关还在生效）。
 * - collectAutoArchiveCandidates 不碰任何全局，时间注入便于单测。
 */

const KEY = "pi.auto-archive";
const RESTORED_KEY = "pi.auto-archive.restored";
const DAY_MS = 24 * 60 * 60 * 1000;

/** 可选保留期限（天） */
export const AUTO_ARCHIVE_RETENTION_OPTIONS = [
  { value: 3 },
  { value: 7 },
  { value: 14 },
  { value: 30 },
] as const;

export const AUTO_ARCHIVE_DEFAULT_RETENTION_DAYS = 7;
/** 档位上限：恢复时刻条目早于该期限即失去保护作用，记录时顺手清理 */
export const AUTO_ARCHIVE_MAX_RETENTION_DAYS = 30;

export type AutoArchivePrefs = {
  enabled: boolean;
  retentionDays: number;
};

const DEFAULTS: AutoArchivePrefs = {
  enabled: false,
  retentionDays: AUTO_ARCHIVE_DEFAULT_RETENTION_DAYS,
};

function normalizeDays(raw: unknown): number {
  return AUTO_ARCHIVE_RETENTION_OPTIONS.some((o) => o.value === raw)
    ? (raw as number)
    : AUTO_ARCHIVE_DEFAULT_RETENTION_DAYS;
}

function parsePrefs(parsed: unknown): AutoArchivePrefs {
  if (typeof parsed !== "object" || parsed === null) return DEFAULTS;
  const { enabled, retentionDays } = parsed as Partial<AutoArchivePrefs>;
  return {
    enabled: enabled === true,
    retentionDays: normalizeDays(retentionDays),
  };
}

function load(): AutoArchivePrefs {
  if (typeof window === "undefined") return DEFAULTS;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return DEFAULTS;
    return parsePrefs(JSON.parse(raw));
  } catch {
    return DEFAULTS;
  }
}

// 快照在模块初始化时同步读取（与 pi-pinned-sessions 同款）
let snapshot: AutoArchivePrefs = load();
const listeners = new Set<() => void>();

function persist() {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(snapshot));
  } catch {
    // 配额/隐私模式写失败：偏好仍在本会话内生效，只是不跨启动
  }
}

function setSnapshot(next: AutoArchivePrefs) {
  if (
    next.enabled === snapshot.enabled &&
    next.retentionDays === snapshot.retentionDays
  ) {
    return;
  }
  snapshot = next;
  persist();
  for (const l of listeners) l();
}

export function getAutoArchivePrefs(): AutoArchivePrefs {
  return snapshot;
}

export function subscribeAutoArchivePrefs(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function setAutoArchiveEnabled(enabled: boolean): void {
  setSnapshot({ ...snapshot, enabled });
}

/** 保留天数只接受档位内的值，脏输入回退默认 7 天 */
export function setAutoArchiveRetentionDays(days: number): void {
  setSnapshot({ ...snapshot, retentionDays: normalizeDays(days) });
}

export function useAutoArchivePrefs(): AutoArchivePrefs {
  return useSyncExternalStore(
    subscribeAutoArchivePrefs,
    getAutoArchivePrefs,
    () => DEFAULTS,
  );
}

/**
 * 恢复时刻表（remoteId → 恢复时间戳 ms，localStorage 持久化）。
 * 无订阅者：只有扫描器在扫描时读，不驱动渲染，不需要外部 store 模式。
 */
function parseRestored(parsed: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (typeof parsed !== "object" || parsed === null) return out;
  for (const [id, ts] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof ts === "number" && Number.isFinite(ts)) out.set(id, ts);
  }
  return out;
}

function loadRestored(): ReadonlyMap<string, number> {
  if (typeof window === "undefined") return new Map();
  try {
    const raw = window.localStorage.getItem(RESTORED_KEY);
    if (!raw) return new Map();
    return parseRestored(JSON.parse(raw));
  } catch {
    return new Map();
  }
}

let restoredSnapshot = loadRestored();

// 跨窗口同步（同 pi-pinned-sessions 的 storage + focus 兑底）：ThreadAutoArchiver
// 也挂在 clone-thread-shell 等独立窗口里，若不跟随 storage 事件——
// ① 偏好：本窗关掉开关/调大保留期后，另一窗拿旧快照继续归档；
// ② 恢复时刻表：A 窗恢复的会话在 B 窗没有宽限期记录，下一轮扫描会被
//    立刻收回（恢复保护失效）。
// 本窗自己的写入走 setSnapshot/persistRestored，不会触发 storage 事件。
if (typeof window !== "undefined") {
  const resyncPrefs = () => {
    const next = load();
    if (
      next.enabled === snapshot.enabled &&
      next.retentionDays === snapshot.retentionDays
    )
      return;
    snapshot = next;
    for (const l of listeners) l();
  };
  window.addEventListener("storage", (event) => {
    if (event.key === KEY) {
      if (typeof event.newValue === "string") {
        try {
          snapshot = parsePrefs(JSON.parse(event.newValue));
          for (const l of listeners) l();
        } catch {
          resyncPrefs(); // 落回重读
        }
      } else {
        resyncPrefs(); // 条目被删除/清空：重读兑底
      }
      return;
    }
    if (event.key === RESTORED_KEY) {
      if (typeof event.newValue === "string") {
        try {
          restoredSnapshot = parseRestored(JSON.parse(event.newValue));
        } catch {
          restoredSnapshot = loadRestored();
        }
      } else {
        restoredSnapshot = loadRestored();
      }
      return;
    }
    // key === null：localStorage 被整体 clear，两个键都重读
    resyncPrefs();
    restoredSnapshot = loadRestored();
  });
  window.addEventListener("focus", () => {
    resyncPrefs();
    restoredSnapshot = loadRestored();
  });
}

function persistRestored() {
  try {
    window.localStorage.setItem(
      RESTORED_KEY,
      JSON.stringify(Object.fromEntries(restoredSnapshot)),
    );
  } catch {
    // 配额/隐私模式写失败：保护仍在本会话内生效，只是不跨启动
  }
}

/** 恢复会话时登记时刻：保留期从这里重新起算；顺手清掉已无保护作用的旧条目 */
export function recordSessionRestored(
  remoteId: string,
  nowMs: number = Date.now(),
): void {
  const floor = nowMs - AUTO_ARCHIVE_MAX_RETENTION_DAYS * DAY_MS;
  const next = new Map<string, number>();
  for (const [id, ts] of restoredSnapshot) {
    if (ts > floor) next.set(id, ts);
  }
  next.set(remoteId, nowMs);
  restoredSnapshot = next;
  persistRestored();
}

export function getRestoredSessions(): ReadonlyMap<string, number> {
  return restoredSnapshot;
}

/** 候选判定的最小输入形状（侧栏 threadItems 的投影，避免耦合 aui 类型） */
export type AutoArchiveItemInput = {
  /** aui 线程 id（草稿线程为 __LOCALID_ 前缀，仅作 keep 比对与返回） */
  id: string;
  /** pi sessionId；未落盘会话没有 → 不可归档 */
  remoteId?: string | undefined;
  /** "new" | "regular" | "archived"（aui ThreadListItemView.status） */
  status: string;
  lastMessageAt?: Date | undefined;
};

export type AutoArchiveCandidateInput = {
  items: readonly AutoArchiveItemInput[];
  /** 置顶集合（remoteId 键） */
  pinnedIds: ReadonlySet<string>;
  /** 未读集合（remoteId 键） */
  unreadIds: ReadonlySet<string>;
  /** 恢复时刻表（remoteId 键 → 恢复时间戳 ms）：保留期自恢复起重新计满才可归档 */
  restoredAts: ReadonlyMap<string, number>;
  /** 运行中判定（sidecar activeTurns 投影） */
  isRunning: (remoteId: string) => boolean;
  /** 当前打开线程（mainThreadId + 其绑定的 sessionId），永不归档 */
  keepIds: ReadonlySet<string>;
  retentionDays: number;
  /** 当前时刻（ms），注入便于单测 */
  nowMs: number;
};

/**
 * 筛出可自动归档的线程 id：已落盘（regular）、未置顶、无未读、不在运行、
 * 非当前打开，且「最后消息时间」与「最近恢复时间」都已早于
 * 「now − 保留期」（恢复重置保留期：恢复后给一个完整宽限期）。
 * 返回的是 aui 线程 id（archive primitive 按 id 定位）。
 */
export function collectAutoArchiveCandidates(
  input: AutoArchiveCandidateInput,
): string[] {
  const cutoff = input.nowMs - input.retentionDays * DAY_MS;
  const out: string[] = [];
  for (const item of input.items) {
    if (item.status !== "regular") continue;
    const remoteId = item.remoteId;
    if (!remoteId) continue;
    if (input.keepIds.has(item.id) || input.keepIds.has(remoteId)) continue;
    if (input.pinnedIds.has(remoteId)) continue;
    if (input.unreadIds.has(remoteId)) continue;
    if (input.isRunning(remoteId)) continue;
    const ts = item.lastMessageAt?.getTime();
    if (!ts || ts > cutoff) continue;
    const restoredMs = input.restoredAts.get(remoteId);
    if (restoredMs !== undefined && restoredMs > cutoff) continue;
    out.push(item.id);
  }
  return out;
}

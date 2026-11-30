/**
 * 「清理旧会话」的候选筛选（纯函数，便于单测）。
 *
 * 只负责"该删哪些"，不碰删除链路：设置页拿到候选后仍逐条走
 * aui.threads.item().delete()，由 sidecar 的 delete_session 级联清理转录、
 * 轨迹、产物、检查点与隐藏子会话。
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** archived = 只清已归档；older = 按最后活动时间清 */
export type SessionCleanupScope = "archived" | "older";

/** 侧栏 threadItems 的最小投影（不直接耦合 assistant-ui 类型） */
export type SessionCleanupItemInput = {
  /** aui 线程 id（删除接口按它定位） */
  id: string;
  /** pi sessionId；草稿/未落盘会话没有 → 不可删 */
  remoteId?: string | undefined;
  /** "new" | "regular" | "archived" */
  status: string;
  lastMessageAt?: Date | undefined;
};

export type SessionCleanupCandidate = {
  id: string;
  remoteId: string;
};

export type CollectSessionCleanupInput = {
  items: readonly SessionCleanupItemInput[];
  scope: SessionCleanupScope;
  /** scope=older 时生效的保留天数 */
  retentionDays: number;
  nowMs: number;
  /** sidecar 在跑轮次投影 */
  isRunning: (remoteId: string) => boolean;
  /** 置顶集合（remoteId 键）：默认不删 */
  pinnedIds: ReadonlySet<string>;
  /** 当前打开会话（aui id 与 remoteId 都参与比对）：不删 */
  keepIds: ReadonlySet<string>;
};

/**
 * 筛出可清理的会话：
 * - 必须已落盘（remoteId）且不是草稿；
 * - 运行中、当前打开、置顶的永远跳过（避免把正在用的会话删掉）；
 * - archived 只看已归档；older 同时覆盖普通与已归档，按最后消息时间截止。
 */
export function collectSessionCleanupCandidates(
  input: CollectSessionCleanupInput,
): SessionCleanupCandidate[] {
  const cutoff = input.nowMs - Math.max(0, input.retentionDays) * DAY_MS;
  const out: SessionCleanupCandidate[] = [];
  for (const item of input.items) {
    if (item.status !== "regular" && item.status !== "archived") continue;
    const remoteId = item.remoteId;
    if (!remoteId) continue;
    if (input.keepIds.has(item.id) || input.keepIds.has(remoteId)) continue;
    if (input.pinnedIds.has(remoteId)) continue;
    if (input.isRunning(remoteId)) continue;
    if (input.scope === "archived") {
      if (item.status !== "archived") continue;
    } else {
      const ts = item.lastMessageAt?.getTime();
      // 没有活动时间就无从判断"多久没动"，保守跳过
      if (!ts || ts > cutoff) continue;
    }
    out.push({ id: item.id, remoteId });
  }
  return out;
}

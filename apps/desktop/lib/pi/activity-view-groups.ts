import {
  compareActivityEntries,
  isPriorityState,
  sessionAttentionFromSources,
  type SessionActivitySources,
  type SessionAttentionState,
} from "@/lib/pi/pi-session-activity";

/**
 * 活动视图分组纯函数（Priority / Recent 结构）：
 * - priority（优先事项）：置顶会话（排最前，按最近活跃倒序）+ 非 idle 会话
 *   （未读 / 运行中 / 等输入 / 等审批 / 出错可继续，按权重+时间排），去重合并。
 *   不再单独拆「置顶」分区。
 * - recent：按自然日分组（今天/昨天/星期X…）的其余全部会话（不设时间窗口，
 *   所有未进优先事项的可见会话都完整列出，按最近活跃时间倒序）。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type ActivityGroupItem = {
  /** 在列表源数组（threadIds）中的下标，供 ItemByIndex 复用行 primitive */
  index: number;
  threadId: string;
  sessionId: string;
  state: SessionAttentionState;
  lastActivityAt: number;
  isPinned: boolean;
  /** 是否出自定时任务（「定时任务」勾选未开时在源头排除） */
  isScheduled?: boolean;
};

export type ActivityRecentDayGroup = {
  key: string;
  /** 本地当天 0 点毫秒时间戳 */
  dayStart: number;
  relativeDay: "today" | "yesterday" | "weekday";
  items: ActivityGroupItem[];
};

export type ActivityViewGroupsInput = {
  items: readonly Omit<ActivityGroupItem, "state">[];
  sources: SessionActivitySources;
  activatedAt: number | null;
  showPriority: boolean;
  showPinned: boolean;
  showScheduled?: boolean;
  nowMs?: number;
};

export type ActivityViewGroupsResult = {
  priority: ActivityGroupItem[];
  pinned: ActivityGroupItem[];
  recent: ActivityRecentDayGroup[];
  visibleCount: number;
};

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function buildActivityViewGroups(
  input: ActivityViewGroupsInput,
): ActivityViewGroupsResult {
  const nowMs = input.nowMs ?? Date.now();
  const showPriority = input.showPriority;

  // 定时任务显隐：showScheduled=false 时在源头排除定时会话（同 Codex `tf`），
  // 优先区、最近区都不会出现定时跑批产生的会话。
  const showScheduled = input.showScheduled === true;
  const withState: ActivityGroupItem[] = input.items
    .filter((it) => showScheduled || !it.isScheduled)
    .map((it) => ({
      ...it,
      state: sessionAttentionFromSources(it.sessionId, input.sources),
    }));

  // 置顶也算优先事项：置顶会话排在优先事项最前；其余非 idle（未读/运行/待输入/审批/出错）按权重排。
  // showPriority 关闭（用户在选项里关掉「优先事项部分」）时，优先事项整体隐藏，全部进最近列表。
  const priority = showPriority
    ? [
        ...withState
          .filter((it) => it.isPinned)
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
        ...withState
          .filter((it) => !it.isPinned && isPriorityState(it.state))
          .sort(compareActivityEntries),
      ]
    : [];
  const priorityIds = new Set(priority.map((it) => it.sessionId));
  // 置顶已并入优先事项，不再单独渲染置顶分区（字段保留兼容旧结构，恒为空数组）
  const pinned: ActivityGroupItem[] = [];

  // 最近区承接所有未进优先事项的其余可见会话（不限时间窗口，保证全部可见且不重复）
  const recentItems = withState
    .filter((it) => !priorityIds.has(it.sessionId))
    .filter((it) => !(showPriority && (it.isPinned || isPriorityState(it.state))))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));

  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - DAY_MS;
  const recent: ActivityRecentDayGroup[] = [];
  for (const item of recentItems) {
    const dayStart = startOfLocalDay(item.lastActivityAt);
    const last = recent.at(-1);
    if (last && last.dayStart === dayStart) {
      last.items.push(item);
    } else {
      recent.push({
        key: `${dayStart}`,
        dayStart,
        relativeDay:
          dayStart === todayStart
            ? "today"
            : dayStart === yesterdayStart
              ? "yesterday"
              : "weekday",
        items: [item],
      });
    }
  }

  const visibleCount =
    (showPriority ? priority.length : 0) +
    pinned.length +
    recent.reduce((acc, g) => acc + g.items.length, 0);

  return { priority, pinned, recent, visibleCount };
}

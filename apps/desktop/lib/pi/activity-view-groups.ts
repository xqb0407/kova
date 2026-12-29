import {
  compareActivityEntries,
  isPriorityState,
  sessionAttentionFromSources,
  type SessionAttentionState,
} from "@/lib/pi/pi-session-activity";
import type { SessionActivitySources } from "@/lib/pi/pi-session-activity";

/**
 * 活动视图分组纯函数（按类别分区：优先事项 / 置顶 / 定时任务，可选最近日期）：
 * - priority（优先事项）：非 idle（未读 / 运行中 / 等输入 / 等审批 / 出错可继续）会话，按权重+时间排；
 * - pinned（置顶）：showPinned 开启时，未进优先事项的其余置顶会话（按最近活跃倒序）；
 * - scheduled（定时任务）：showScheduled 开启时，未进前两个分区的定时任务会话（按最近活跃倒序）；
 * - recent：仅 showRecent === true（或搜索态）时，把未进以上分区的其余会话按自然日分组展示。
 * 三个主分区默认全部开启、互斥去重，不重复占行。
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
  /** 是否出自定时任务（由 showScheduled 决定是否单独成区展示） */
  isScheduled?: boolean;
};

export type ActivityRecentDayGroup = {
  key: string;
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
  /** 是否显示最近日期分区（默认 false：只看优先事项/置顶/定时任务） */
  showRecent?: boolean;
  /** 搜索态：最近分区不受近 3 天窗口限制，确保老会话也能按标题搜到 */
  searching?: boolean;
  nowMs?: number;
};

export type ActivityViewGroupsResult = {
  priority: ActivityGroupItem[];
  pinned: ActivityGroupItem[];
  scheduled: ActivityGroupItem[];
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
  const showPinned = input.showPinned !== false;
  const showScheduled = input.showScheduled !== false;

  const withState: ActivityGroupItem[] = input.items.map((it) => ({
    ...it,
    state: sessionAttentionFromSources(it.sessionId, input.sources),
  }));

  const byRecent = (a: ActivityGroupItem, b: ActivityGroupItem) =>
    b.lastActivityAt - a.lastActivityAt ||
    (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);

  // 1. 优先事项：非 idle（未读/运行/等输入/审批/出错）会话
  const priority = showPriority
    ? withState.filter((it) => isPriorityState(it.state)).sort(compareActivityEntries)
    : [];
  const priorityIds = new Set(priority.map((it) => it.sessionId));

  // 2. 置顶：未进优先事项的置顶会话
  const pinned = showPinned
    ? withState.filter((it) => it.isPinned && !priorityIds.has(it.sessionId)).sort(byRecent)
    : [];
  const pinnedIds = new Set(pinned.map((it) => it.sessionId));

  // 3. 定时任务：未进前两区的定时任务会话
  const scheduled = showScheduled
    ? withState.filter((it) => it.isScheduled === true && !priorityIds.has(it.sessionId) && !pinnedIds.has(it.sessionId)).sort(byRecent)
    : [];
  const scheduledIds = new Set(scheduled.map((it) => it.sessionId));

  // 4. 最近（默认关闭）：仅近 3 个自然日（今天 0 点往前推 2 天，即今天/昨天/前天），
  //    且未进上述所有已开启分类分区的其余会话
  const recentWindowStart = startOfLocalDay(nowMs) - 2 * DAY_MS;
  const recent: ActivityRecentDayGroup[] = [];
  if (input.showRecent === true) {
    const recentItems = withState
      .filter((it) => !priorityIds.has(it.sessionId) && !pinnedIds.has(it.sessionId) && !scheduledIds.has(it.sessionId))
      .filter((it) => !(!showScheduled && it.isScheduled))
      .filter((it) => input.searching === true || it.lastActivityAt >= recentWindowStart)
      .sort(byRecent);

    const todayStart = startOfLocalDay(nowMs);
    const yesterdayStart = todayStart - DAY_MS;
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
  }

  const visibleCount =
    priority.length +
    pinned.length +
    scheduled.length +
    recent.reduce((acc, g) => acc + g.items.length, 0);

  return { priority, pinned, scheduled, recent, visibleCount };
}

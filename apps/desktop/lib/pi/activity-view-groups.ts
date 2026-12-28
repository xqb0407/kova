import {
  compareActivityEntries,
  isPriorityState,
  sessionAttentionFromSources,
  type SessionActivitySources,
  type SessionAttentionState,
} from "@/lib/pi/pi-session-activity";

/**
 * 活动视图分组纯函数（对齐 Codex `Pe47` 的 Priority / Pinned / Recent 结构）：
 * - priority：非 idle（未读 / 运行中 / 等输入 / 等审批 / 出错可继续）的会话，按权重+时间排
 * - pinned：showPinned 开启时，未进优先区的置顶会话（Codex `eK`：排除已被优先区占用的项）
 * - recent：按自然日分组（今天/昨天/星期X）的其余会话；窗口对齐 Codex `tn`：
 *   startOfDay(activatedAt) − 6 天（近 7 个自然日），或激活之后新建/新活动的会话
 */

/** 近 7 个自然日（今天 0 点起往前 6 天） */
export const ACTIVITY_RECENT_DAYS = 6;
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
  const activatedAt = input.activatedAt ?? nowMs;
  // Codex `tt(n)`：startOfDay(activatedAt) − 6 天（按自然日对齐，不按小时偏移）
  const windowStart =
    startOfLocalDay(activatedAt) - ACTIVITY_RECENT_DAYS * DAY_MS;

  // 定时任务显隐：showScheduled=false 时在源头排除定时会话（同 Codex `tf`），
  // 优先区、最近区都不会出现定时跑批产生的会话。
  const showScheduled = input.showScheduled === true;
  const withState: ActivityGroupItem[] = input.items
    .filter((it) => showScheduled || !it.isScheduled)
    .map((it) => ({
      ...it,
      state: sessionAttentionFromSources(it.sessionId, input.sources),
    }));

  const priority = showPriority
    ? withState.filter((it) => isPriorityState(it.state)).sort(compareActivityEntries)
    : [];
  const priorityKeys = new Set(priority.map((it) => it.sessionId));

  // 置顶区：与优先区去重（Codex eK：!ta(e,t,y.sidebarMode) 才进 pinned）
  const pinned =
    input.showPinned
      ? withState
          .filter(
            (it) =>
              it.isPinned &&
              !(showPriority && isPriorityState(it.state)) &&
              !(showPriority && priorityKeys.has(it.sessionId)),
          )
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      : [];

  // 对齐 Codex `tn`：showPriority 开启时最近区只收窗口内（避免与优先区重叠、保持精简）；
  // showPriority 关闭（!u）时最近区承接全部可见会话（不受窗口限制），让用户能看全列表。
  const recentItems = withState
    .filter((it) => {
      if (showPriority && isPriorityState(it.state)) return false;
      if (input.showPinned && it.isPinned) return false;
      return showPriority ? it.lastActivityAt >= windowStart : true;
    })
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

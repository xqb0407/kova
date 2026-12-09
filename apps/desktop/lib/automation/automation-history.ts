/**
 * 自动化「运行记录」全局视图的数据层（纯函数，无 React/桌面桥依赖）：
 * 把各任务记录里的 runHistory 摊平成全局时间线、按天分组，并提供
 * 任务/记录两处搜索过滤。事实源仍在 sidecar 任务表（automation_list
 * 应答自带 runHistory），这里只做展示变换。
 */

import { t as tFn } from "@/lib/i18n";

export type RunHistoryEntry = {
  id: string;
  status: string;
  createdAt: string;
  /** 成功/失败结算时刻（旧记录没有）；时间线用它算耗时 */
  finishedAt?: string;
  /** 触发来源（旧记录没有）；时间线用它显示触发胶囊 */
  trigger?: RunHistoryTrigger;
  sessionId?: string;
  message?: string;
};

export type RunHistoryTrigger =
  | "schedule"
  | "manual"
  | "webhook"
  | "file"
  | "git"
  | "im"
  | "connector";

export type HistoryTaskLike = {
  id: string;
  name?: string;
  runHistory?: RunHistoryEntry[];
};

/** 摊平后的一条全局记录：带上归属任务，供跨任务时间线渲染 */
export type HistoryItem = {
  /** entry.id 即 run→session 映射的键（automation-run-map） */
  runId: string;
  taskId: string;
  taskName: string;
  status: string;
  createdAt: string;
  finishedAt?: string;
  trigger?: RunHistoryTrigger;
  message?: string;
};

const HISTORY_STATUS_KEY: Record<string, string> = {
  success: "automation.view.status.success",
  error: "automation.view.status.error",
  running: "automation.view.status.running",
  queued: "automation.view.status.queued",
  paused: "automation.view.status.paused",
  resumed: "automation.view.status.resumed",
  stopped: "automation.history.stopped",
};

export function historyStatusLabel(status: string): string {
  const key = HISTORY_STATUS_KEY[status];
  return key ? tFn(key) : status;
}

/** 全部任务的运行记录摊平 + 按 createdAt 倒序（非法时间自然沉底 NaN 比较） */
export function flattenRunHistory(tasks: HistoryTaskLike[]): HistoryItem[] {
  const items: HistoryItem[] = [];
  for (const t of tasks) {
    for (const e of t.runHistory ?? []) {
      items.push({
        runId: e.id,
        taskId: t.id,
        taskName: t.name || tFn("automation.view.unnamedTask"),
        status: e.status,
        createdAt: e.createdAt,
        finishedAt: e.finishedAt,
        trigger: e.trigger,
        message: e.message,
      });
    }
  }
  return items.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}

const STOPPED_MESSAGE_RE = /aborted by stop request|aborted by user|stopped by user/i;

/** 用户主动 Stop 的内部错误文案：已处理动作，不该当失败展示 */
export function isStoppedMessage(message?: string): boolean {
  return !!message && STOPPED_MESSAGE_RE.test(message);
}

/** 用户主动 Stop 的运行：调度器把它记成 error + 内部英文文案，时间线改显示「已停止」 */
export function isStoppedRun(item: Pick<HistoryItem, "status" | "message">): boolean {
  return item.status === "error" && isStoppedMessage(item.message);
}

/** 运行耗时（开始 → 结算）：1s / 3m 36s / 1h 2m；缺结束时刻回 "" */
export function formatRunDuration(startIso: string, endIso?: string): string {
  if (!endIso) return "";
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 本地日历日 key（YYYY-MM-DD）；非法时间归入 "invalid" 组 */
export function localDayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "invalid";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export type HistoryGroupMode = "day" | "week" | "month";

export type HistoryDayGroup = { key: string; label: string; items: HistoryItem[] };

/** 本地周一 00:00 的时刻（周分组用） */
function startOfWeekMs(ms: number): number {
  const d = new Date(ms);
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const offset = (day.getDay() + 6) % 7; // 周一 = 0
  day.setDate(day.getDate() - offset);
  return day.getTime();
}

/** 本地日期短标签：同年 M月D日，跨年带年份 */
function shortDate(ms: number, nowYear: number): string {
  const d = new Date(ms);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  return d.getFullYear() === nowYear
    ? tFn("automation.format.dateMonthDay", { month, day })
    : tFn("automation.format.dateYearMonthDay", {
        year: d.getFullYear(),
        month,
        day,
      });
}

/** 运行记录分组键与标签（天 / 周 / 月） */
function historyBucket(
  createdAt: string,
  mode: HistoryGroupMode,
  nowMs: number,
): { key: string; label: string } {
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) {
    return { key: "invalid", label: tFn("automation.history.unknownTime") };
  }
  const now = new Date(nowMs);
  const nowYear = now.getFullYear();
  if (mode === "month") {
    const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
    let label: string;
    if (monthStart === thisMonth) label = tFn("automation.history.thisMonth");
    else if (monthStart === lastMonth) label = tFn("automation.history.lastMonth");
    else if (d.getFullYear() === nowYear) {
      label = tFn("automation.history.monthLabel", { month: d.getMonth() + 1 });
    } else {
      label = tFn("automation.history.yearMonthLabel", {
        year: d.getFullYear(),
        month: d.getMonth() + 1,
      });
    }
    return { key: `${d.getFullYear()}-${pad(d.getMonth() + 1)}`, label };
  }
  if (mode === "week") {
    const weekStart = startOfWeekMs(d.getTime());
    const thisWeek = startOfWeekMs(nowMs);
    const lastWeek = startOfWeekMs(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7).getTime());
    let label: string;
    if (weekStart === thisWeek) label = tFn("automation.history.thisWeek");
    else if (weekStart === lastWeek) label = tFn("automation.history.lastWeek");
    else {
      label = tFn("automation.history.weekRange", {
        start: shortDate(weekStart, nowYear),
        end: shortDate(weekStart + 6 * 86_400_000, nowYear),
      });
    }
    return { key: localDayKey(new Date(weekStart).toISOString()), label };
  }
  const key = localDayKey(createdAt);
  const todayKey = localDayKey(new Date(nowMs).toISOString());
  const yesterdayKey = localDayKey(new Date(nowMs - 86_400_000).toISOString());
  let label: string;
  if (key === todayKey) label = tFn("automation.history.today");
  else if (key === yesterdayKey) label = tFn("automation.history.yesterday");
  else label = shortDate(d.getTime(), nowYear);
  return { key, label };
}

/**
 * 按天/周/月分组（保持入参的倒序）。同一分组键的条目合并到一组，
 * 顺序按首次出现的位置；非法时间统一沉到「时间未知」组。
 */
export function groupHistory(
  items: HistoryItem[],
  mode: HistoryGroupMode = "day",
  nowMs = Date.now(),
): HistoryDayGroup[] {
  const groups: HistoryDayGroup[] = [];
  const index = new Map<string, HistoryDayGroup>();
  for (const item of items) {
    const { key, label } = historyBucket(item.createdAt, mode, nowMs);
    const existing = index.get(key);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    const group = { key, label, items: [item] };
    index.set(key, group);
    groups.push(group);
  }
  return groups;
}

/** 按本地日分组（保留旧导出：任务详情页固定按天） */
export function groupHistoryByDay(items: HistoryItem[], nowMs = Date.now()): HistoryDayGroup[] {
  return groupHistory(items, "day", nowMs);
}

// —— 搜索 / 筛选 ——

export type TaskFilter = "all" | "enabled" | "paused" | "error";

export const TASK_FILTER_LABEL: Record<TaskFilter, string> = {
  all: "全部状态",
  enabled: "启用中",
  paused: "已暂停",
  error: "最近失败",
};

export type FilterableTask = {
  id: string;
  name?: string;
  prompt: string;
  enabled: boolean;
  lastStatus?: string;
};

/** 任务清单过滤：关键词命中名称或指令（不区分大小写），状态按启用/暂停/最近失败 */
export function filterTasks<T extends FilterableTask>(
  tasks: T[],
  query: string,
  status: TaskFilter,
): T[] {
  const q = query.trim().toLowerCase();
  return tasks.filter((t) => {
    if (q && !`${t.name ?? ""} ${t.prompt}`.toLowerCase().includes(q)) return false;
    if (status === "enabled" && !t.enabled) return false;
    if (status === "paused" && t.enabled) return false;
    if (status === "error" && t.lastStatus !== "error") return false;
    return true;
  });
}

export type HistoryFilter = {
  /** "all" 或任务 id */
  taskId?: string;
  /** "all" 或运行状态（success/error/running/queued） */
  status?: string;
};

/** 运行记录过滤：关键词命中任务名或状态中文标签；任务/状态下拉再收窄 */
export function filterHistoryItems(
  items: HistoryItem[],
  query: string,
  filter: HistoryFilter = {},
): HistoryItem[] {
  const q = query.trim().toLowerCase();
  const taskId = filter.taskId && filter.taskId !== "all" ? filter.taskId : undefined;
  const status = filter.status && filter.status !== "all" ? filter.status : undefined;
  return items.filter((i) => {
    if (taskId && i.taskId !== taskId) return false;
    if (status === "stopped") {
      // 「已停止」是展示态（底层仍是 error），按界面语义单独成档
      if (!isStoppedRun(i)) return false;
    } else if (status === "error") {
      // 用户主动停止的 run 界面上显示「已停止」，不再混进「失败」
      if (i.status !== "error" || isStoppedRun(i)) return false;
    } else if (status && i.status !== status) {
      return false;
    }
    if (!q) return true;
    const statusLabel = isStoppedRun(i)
      ? tFn("automation.history.stopped")
      : historyStatusLabel(i.status);
    return `${i.taskName} ${statusLabel}`.toLowerCase().includes(q);
  });
}

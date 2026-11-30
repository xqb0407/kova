"use client";

import type { InboxItem, InboxPriority } from "pi-protocol";

/**
 * 「收件箱」按任务聚合的纯函数（Qoder 式注意力队列）。
 *
 * 后端仍按事件返回 InboxItem；这里把同属一个会话/自动化任务的条目收成一行，
 * 让页面回答的是「哪个任务需要我」而不是「哪条事件发生了」。
 */

export type InboxViewTab = "attention" | "history" | "archived";

export type InboxGroup = {
  key: string;
  /** 行标题：任务名/会话标题/自动化任务名 */
  title: string;
  /** 行首类型标签：任务 / 自动化 / 子代理 / 后台任务 */
  label: string;
  sessionId?: string;
  threadId?: string;
  /** 新→旧 */
  items: InboxItem[];
  latest: InboxItem;
  /** 组内最高优先级（数值最小） */
  priority: InboxPriority;
  hasUnread: boolean;
  needsAttention: boolean;
  updatedAt: string;
  /** 排序/展示用的最近活动时间（毫秒）；updatedAt 相同用 createdAt 兜底 */
  activityAt: number;
};

function isAttention(item: InboxItem): boolean {
  return !item.archivedAt && (item.requiresAction || !item.readAt);
}

export function filterByViewTab(items: InboxItem[], tab: InboxViewTab): InboxItem[] {
  if (tab === "archived") return items.filter((item) => Boolean(item.archivedAt));
  return items.filter((item) => {
    if (item.archivedAt) return false;
    return tab === "attention" ? isAttention(item) : !isAttention(item);
  });
}

function groupKey(item: InboxItem): string {
  // 外部工作项按 provider + key 聚合（同一个 Issue/PR/Ticket 的多条更新一行）
  if (item.kind === "external") {
    const provider =
      item.external?.provider ||
      (typeof item.meta?.provider === "string" ? item.meta.provider : "external");
    const key = item.external?.key || item.sourceId || item.id;
    return `external:${provider}:${key}`;
  }
  if (item.kind === "automation") {
    const taskId = typeof item.meta?.taskId === "string" ? item.meta.taskId : "";
    if (taskId) return `automation:${taskId}`;
  }
  const scope = item.sessionId || item.threadId;
  return scope ? `session:${scope}` : `item:${item.id}`;
}

function groupTitle(
  key: string,
  latest: InboxItem,
  sessionTitles: ReadonlyMap<string, string>,
  sessionId: string | undefined,
): string {
  if (key.startsWith("external:")) return latest.title;
  if (key.startsWith("automation:")) {
    const taskName = latest.meta?.taskName;
    if (typeof taskName === "string" && taskName.trim()) return taskName;
    return latest.title.replace(/^自动化(完成|失败|已停止)：/u, "");
  }
  const sessionTitle = sessionId ? sessionTitles.get(sessionId) : "";
  if (sessionTitle) return sessionTitle;
  return latest.title;
}

function groupLabel(key: string, latest: InboxItem): string {
  if (key.startsWith("external:")) {
    const provider = key.split(":")[1] || "external";
    return `external:${provider}`;
  }
  if (key.startsWith("automation:")) return "automation";
  // 会话内的事件按最新一条的类型展示（子代理/后台任务/审批…），不再统一
  // 压成「任务」——行首是用户判断这是什么事件的唯一文字线索。
  return latest.kind;
}

/** 最近活动时间：外部 issue 的新评论会刷新 updatedAt，不能再用 createdAt 排序 */
function activityMs(item: InboxItem): number {
  const updated = Date.parse(item.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(item.createdAt);
  return Number.isFinite(created) ? created : 0;
}

function createdMs(item: InboxItem): number {
  const created = Date.parse(item.createdAt);
  return Number.isFinite(created) ? created : 0;
}

/** 最新在前；同一批更新的 updatedAt 相同，用源创建时间兜底 */
function byNewest(a: InboxItem, b: InboxItem): number {
  return (
    activityMs(b) - activityMs(a) ||
    createdMs(b) - createdMs(a) ||
    b.id.localeCompare(a.id)
  );
}

function groupActivityAt(latest: InboxItem): number {
  return Math.max(activityMs(latest), createdMs(latest));
}

/**
 * 打开聚合行时要结算的未读条目：组内**全部**未读，而不只是最新一条。
 * 列表只展示每组最新一条，较早的未读事件没有单独入口；只标最新一条会让
 * 圆点永远清不掉（只能归档或「全部标为已读」）。
 * 已归档但从未读过的条目也算：它们在「已归档」Tab 同样有圆点，查看后应清掉。
 */
export function unreadItemIdsOfGroup(group: InboxGroup): string[] {
  return group.items
    .filter((item) => !item.readAt)
    .map((item) => item.id);
}

/** 行级归档/恢复的组内条目：跳过 open 阻塞项与没有 archive 动作的条目 */
export function archivableItemIdsOfGroup(
  group: InboxGroup,
  archived: boolean,
): string[] {
  return archivableItemIdsOfGroups([group], archived);
}

/** 多选批量：把若干行里满足条件的条目 id 去重展开 */
export function itemIdsOfGroups(
  groups: readonly InboxGroup[],
  pick: (item: InboxItem) => boolean,
): string[] {
  const ids = new Set<string>();
  for (const group of groups) {
    for (const item of group.items) {
      if (pick(item)) ids.add(item.id);
    }
  }
  return [...ids];
}

/** 批量归档/恢复：与行级 archivableItemIdsOfGroup 保持同一白名单口径 */
export function archivableItemIdsOfGroups(
  groups: readonly InboxGroup[],
  archived: boolean,
): string[] {
  return itemIdsOfGroups(groups, (item) =>
    archived
      ? !item.archivedAt &&
        item.actions.includes("archive") &&
        !(item.state === "open" && item.requiresAction)
      : Boolean(item.archivedAt),
  );
}

export function groupInboxItems(
  items: InboxItem[],
  opts: {
    tab: InboxViewTab;
    sessionTitles?: ReadonlyMap<string, string>;
  },
): InboxGroup[] {
  const titles = opts.sessionTitles ?? new Map<string, string>();
  const groups = new Map<string, InboxItem[]>();
  for (const item of filterByViewTab(items, opts.tab)) {
    const key = groupKey(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }

  const out: InboxGroup[] = [];
  for (const [key, list] of groups) {
    list.sort(byNewest);
    const latest = list[0]!;
    const sessionId = list.find((item) => item.sessionId)?.sessionId;
    const threadId = list.find((item) => item.threadId)?.threadId;
    const groupPriority = list.reduce<InboxPriority>(
      (min, item) => (item.priority < min ? item.priority : min),
      3,
    );
    out.push({
      key,
      title: groupTitle(key, latest, titles, sessionId),
      label: groupLabel(key, latest),
      ...(sessionId ? { sessionId } : {}),
      ...(threadId ? { threadId } : {}),
      items: list,
      latest,
      priority: groupPriority,
      hasUnread: list.some((item) => !item.readAt),
      needsAttention: list.some((item) => item.requiresAction),
      updatedAt: latest.updatedAt,
      activityAt: groupActivityAt(latest),
    });
  }

  out.sort((a, b) => {
    // 待关注排序（与 sidecar 分页口径一致）：
    // 1) 仍需处理的置顶；2) 未读优先（最新未读先看到）；
    // 3) 最近活动倒序。历史/归档纯按最近活动倒序。
    // 「已读」状态只影响未读分组，不会把整列按创建时间重新洗牌。
    if (opts.tab === "attention") {
      if (a.needsAttention !== b.needsAttention) {
        return a.needsAttention ? -1 : 1;
      }
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.hasUnread !== b.hasUnread) {
        return a.hasUnread ? -1 : 1;
      }
    }
    return b.activityAt - a.activityAt || a.key.localeCompare(b.key);
  });
  return out;
}

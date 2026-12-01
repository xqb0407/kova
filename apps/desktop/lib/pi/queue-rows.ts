/**
 * 队列条行合并：把「已并入」ghost 行按原队列下标插回真实队列行。
 *
 * 背景：并入受理后 sidecar 会立刻把条目从队列摘掉，但注入的 user 消息要等
 * 下一个模型边界才上屏。队列条用 ghost 行在这段空窗里保留确认。连续并入
 * 多条时每一条都有自己的 ghost（不能被后一条覆盖），所以这里按各自记录的
 * 原下标依次插回；条目已经回到队列（注入未被回应、被回收）时不重复插入。
 */
export type QueueGhost<T extends { id: string }> = {
  item: T;
  /** 点击并入时该条目在队列里的下标 */
  index: number;
};

export type QueueRowModel<T extends { id: string }> = {
  item: T;
  /** true = 已并入确认行（不在真实队列里，不可拖动/操作） */
  ghost: boolean;
};

export function mergeQueueRows<T extends { id: string }>(
  items: readonly T[],
  ghosts: readonly QueueGhost<T>[],
): QueueRowModel<T>[] {
  const rows: QueueRowModel<T>[] = items.map((item) => ({ item, ghost: false }));
  const live = new Set(items.map((item) => item.id));
  const pending = ghosts
    .filter((ghost) => !live.has(ghost.item.id))
    .slice()
    .sort((a, b) => a.index - b.index);
  for (const ghost of pending) {
    const at = Math.min(Math.max(ghost.index, 0), rows.length);
    rows.splice(at, 0, { item: ghost.item, ghost: true });
  }
  return rows;
}

/** 投递等待行优先：同 requestId 的普通队列行在等待行存在时隐藏，避免
 *  「正在提交 + 排队中」同一内容两行。等待行撤掉后队列行自然出现。 */
export function withoutSteerDeliveryIds<T extends { id: string }>(
  items: readonly T[],
  deliveryIds: ReadonlySet<string>,
): readonly T[] {
  if (deliveryIds.size === 0) return items;
  return items.filter((item) => !deliveryIds.has(item.id));
}

/** 可见队列里上移/下移的目标在完整队列中的下标。
 *  投递等待行会从可见队列隐藏，但 sidecar 的 queue_move 仍按完整 FIFO
 *  定位；直接用可见下标会把排在隐藏项之后的消息放错位置。 */
export function visibleMoveTargetIndex(
  all: readonly { id: string }[],
  visible: readonly { id: string }[],
  sourceId: string,
  direction: "up" | "down",
): number | undefined {
  const at = visible.findIndex((entry) => entry.id === sourceId);
  if (at < 0) return undefined;
  const target = visible[at + (direction === "up" ? -1 : 1)];
  if (!target) return undefined;
  const fullIndex = all.findIndex((entry) => entry.id === target.id);
  return fullIndex >= 0 ? fullIndex : undefined;
}

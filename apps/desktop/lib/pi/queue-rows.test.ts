import { describe, expect, test } from "bun:test";
import {
  isInternalReportEntry,
  isPausedHiddenInternalQueue,
  mergeQueueRows,
  pausedHiddenInternalLabel,
  visibleMoveTargetIndex,
  withoutInternalReportEntries,
  withoutSteerDeliveryIds,
} from "./queue-rows";

type Entry = { id: string; content: string };

const entry = (id: string): Entry => ({ id, content: id });

describe("mergeQueueRows", () => {
  test("无 ghost：原样返回，全部标记为真实行", () => {
    expect(mergeQueueRows([entry("a"), entry("b")], [])).toEqual([
      { item: entry("a"), ghost: false },
      { item: entry("b"), ghost: false },
    ]);
  });

  test("多条相邻 ghost 按原下标插回（连续并入不再互相覆盖）", () => {
    const rows = mergeQueueRows(
      [entry("c")],
      [
        { item: entry("b"), index: 1 },
        { item: entry("a"), index: 0 },
      ],
    );
    expect(rows.map((row) => `${row.ghost ? "ghost" : "real"}:${row.item.id}`)).toEqual([
      "ghost:a",
      "ghost:b",
      "real:c",
    ]);
  });

  test("ghost 条目已回到队列：不重复插入", () => {
    const rows = mergeQueueRows([entry("a")], [{ item: entry("a"), index: 0 }]);
    expect(rows).toEqual([{ item: entry("a"), ghost: false }]);
  });

  test("原下标越界时 clamp 到末尾", () => {
    const rows = mergeQueueRows([entry("a")], [{ item: entry("b"), index: 99 }]);
    expect(rows.map((row) => row.item.id)).toEqual(["a", "b"]);
  });
});

describe("withoutSteerDeliveryIds", () => {
  test("同 requestId 的普通队列行让位给投递等待行", () => {
    expect(
      withoutSteerDeliveryIds(
        [entry("a"), entry("b"), entry("c")],
        new Set(["b"]),
      ).map((item) => item.id),
    ).toEqual(["a", "c"]);
  });

  test("没有投递行时不复制数组", () => {
    const items = [entry("a")];
    expect(withoutSteerDeliveryIds(items, new Set())).toBe(items);
  });
});

describe("withoutInternalReportEntries", () => {
  test("隐藏 task / session-report 内部自动续轮报告，只保留用户消息", () => {
    const items = [
      { id: "u1", content: "用户", source: "user" as const },
      { id: "r1", content: "[[task-report]] x", source: "task" as const },
      { id: "s1", content: "[[subagent-report]] y", source: "session-report" as const },
    ];
    expect(withoutInternalReportEntries(items).map((item) => item.id)).toEqual(["u1"]);
    expect(isInternalReportEntry(items[0]!)).toBe(false);
    expect(isInternalReportEntry(items[1]!)).toBe(true);
    expect(isInternalReportEntry(items[2]!)).toBe(true);
  });

  test("没有内部报告时不复制数组", () => {
    const items = [{ id: "u1", content: "用户", source: "user" as const }];
    expect(withoutInternalReportEntries(items)).toBe(items);
  });
});

describe("暂停且只剩内部报告时的恢复入口", () => {
  const task = [{ id: "r1", source: "task" as const }];
  const session = [{ id: "s1", source: "session-report" as const }];

  test("暂停 + 0 可见行 + 只有内部报告 → 显示继续入口", () => {
    expect(isPausedHiddenInternalQueue(task, true, 0, 0)).toBe(true);
    expect(isPausedHiddenInternalQueue(session, true, 0, 0)).toBe(true);
    // 未暂停 / 有可见行 / 有投递等待行 / 空队列都不触发
    expect(isPausedHiddenInternalQueue(task, false, 0, 0)).toBe(false);
    expect(isPausedHiddenInternalQueue(task, true, 1, 0)).toBe(false);
    expect(isPausedHiddenInternalQueue(task, true, 0, 1)).toBe(false);
    expect(isPausedHiddenInternalQueue([], true, 0, 0)).toBe(false);
  });

  test("文案按来源区分，不把派发会话说成后台任务", () => {
    expect(pausedHiddenInternalLabel(task)).toBe("后台任务待继续 · 已暂停");
    expect(pausedHiddenInternalLabel(session)).toBe("派发会话待继续 · 已暂停");
  });
});

describe("visibleMoveTargetIndex", () => {
  test("隐藏投递行时，上下移动按完整队列定位", () => {
    const all = [entry("R"), entry("X"), entry("Y")];
    const visible = [entry("X"), entry("Y")];
    // X 下移到 Y：Y 在完整队列里的下标是 2（不是可见下标的 1）
    expect(visibleMoveTargetIndex(all, visible, "X", "down")).toBe(2);
    // Y 上移到 X：X 在完整队列里的下标是 1
    expect(visibleMoveTargetIndex(all, visible, "Y", "up")).toBe(1);
    expect(visibleMoveTargetIndex(all, visible, "X", "up")).toBeUndefined();
  });
});

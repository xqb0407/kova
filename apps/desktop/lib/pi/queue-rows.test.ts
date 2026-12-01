import { describe, expect, test } from "bun:test";
import {
  mergeQueueRows,
  visibleMoveTargetIndex,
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

import { describe, expect, test } from "bun:test";

import { reorderSkillKeys } from "./skill-order";

const live = (...keys: string[]) => new Set(keys);

describe("reorderSkillKeys", () => {
  test("空序列 + 首次拖拽也能排到目标前", () => {
    // 这是之前的 bug：只看持久化序列时，首次拖拽因序列为空而静默失效
    const next = reorderSkillKeys({
      order: [],
      tabKeys: ["a", "b", "c"],
      draggedKey: "c",
      targetKey: "a",
      before: true,
      liveKeys: live("a", "b", "c"),
    });
    expect(next).toEqual(["c", "a", "b"]);
  });

  test("插到目标后", () => {
    const next = reorderSkillKeys({
      order: ["a", "b", "c"],
      tabKeys: ["a", "b", "c"],
      draggedKey: "a",
      targetKey: "b",
      before: false,
      liveKeys: live("a", "b", "c"),
    });
    expect(next).toEqual(["b", "a", "c"]);
  });

  test("保留其他页签已持久化的 key，并把当前页签未排过的条目补进去", () => {
    const next = reorderSkillKeys({
      order: ["x-tab:one", "x-tab:two"],
      tabKeys: ["a", "b", "c"],
      draggedKey: "b",
      targetKey: "c",
      before: true,
      liveKeys: live("x-tab:one", "x-tab:two", "a", "b", "c"),
    });
    expect(next).toEqual(["x-tab:one", "x-tab:two", "a", "b", "c"]);
  });

  test("剔除已删除技能的死 key", () => {
    const next = reorderSkillKeys({
      order: ["gone", "a", "b"],
      tabKeys: ["a", "b"],
      draggedKey: "a",
      targetKey: "b",
      before: false,
      liveKeys: live("a", "b"),
    });
    expect(next).toEqual(["b", "a"]);
  });

  test("无效拖拽返回 null（同一张卡 / 目标缺失）", () => {
    const base = {
      order: ["a", "b"],
      tabKeys: ["a", "b"],
      liveKeys: live("a", "b"),
      before: true,
    };
    expect(
      reorderSkillKeys({ ...base, draggedKey: "a", targetKey: "a" }),
    ).toBeNull();
    expect(
      reorderSkillKeys({ ...base, draggedKey: "a", targetKey: "missing" }),
    ).toBeNull();
    expect(
      reorderSkillKeys({ ...base, draggedKey: "", targetKey: "b" }),
    ).toBeNull();
  });
});

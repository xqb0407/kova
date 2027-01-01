import { describe, expect, test } from "bun:test";
import { buildActivityViewGroups } from "./activity-view-groups";
import { __resetActivityViewForTest } from "./pi-activity-view";
import type { SessionActivitySources } from "./pi-session-activity";

function sources(
  over: Partial<SessionActivitySources> = {},
): SessionActivitySources {
  return {
    pending: over.pending ?? new Map(),
    unread: over.unread ?? new Set(),
    recoverable: over.recoverable ?? new Set(),
    running: over.running ?? new Set(),
  };
}

describe("buildActivityViewGroups（类别分区：优先事项 / 置顶 / 定时任务）", () => {
  test("默认只出类别分区：优先事项、置顶、定时任务互不重复；普通 idle 会话不进入日期列表", () => {
    const now = new Date("2026-12-28T12:00:00").getTime();
    const items = [
      { index: 0, threadId: "t0", sessionId: "idle-normal", lastActivityAt: now - 10 * 60_000, isPinned: false },
      { index: 1, threadId: "t1", sessionId: "idle-pinned", lastActivityAt: now - 20 * 60_000, isPinned: true },
      { index: 2, threadId: "t2", sessionId: "unread-normal", lastActivityAt: now - 30 * 60_000, isPinned: false },
      { index: 3, threadId: "t3", sessionId: "approval-sched", lastActivityAt: now - 5 * 60_000, isPinned: false, isScheduled: true },
      { index: 4, threadId: "t4", sessionId: "idle-sched", lastActivityAt: now - 40 * 60_000, isPinned: false, isScheduled: true },
      { index: 5, threadId: "t5", sessionId: "unread-pinned", lastActivityAt: now - 60 * 60_000, isPinned: true },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources({
        unread: new Set(["unread-normal", "unread-pinned"]),
        pending: new Map([["approval-sched", "approval" as const]]),
      }),
      activatedAt: now,
      showPriority: true,
      showPinned: true,
      showScheduled: true,
      nowMs: now,
    });

    expect(res.priority.map((i) => i.sessionId)).toEqual([
      "approval-sched",
      "unread-normal",
      "unread-pinned",
    ]);
    expect(res.pinned.map((i) => i.sessionId)).toEqual(["idle-pinned"]);
    expect(res.scheduled.map((i) => i.sessionId)).toEqual(["idle-sched"]);
    expect(res.recent).toEqual([]);
    // 普通 idle 且非置顶非定时的会话默认完全不出现
    expect(res.visibleCount).toBe(5);
  });

  test("菜单显隐开关各自独立：关掉定时任务分区后定时会话不进优先/置顶", () => {
    const now = Date.now();
    const items = [
      { index: 0, threadId: "t1", sessionId: "s1", lastActivityAt: now, isPinned: false, isScheduled: true },
      { index: 1, threadId: "t2", sessionId: "s2", lastActivityAt: now, isPinned: true, isScheduled: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources({ unread: new Set(["s1"]) }),
      activatedAt: now,
      showPriority: true,
      showPinned: true,
      showScheduled: false,
      nowMs: now,
    });
    // 未读的定时会话仍属「优先事项」注意力状态
    expect(res.priority.map((i) => i.sessionId)).toEqual(["s1"]);
    expect(res.scheduled).toEqual([]);
    expect(res.pinned.map((i) => i.sessionId)).toEqual(["s2"]);
  });

  test("showRecent 开启时，近 3 天（今天/昨天/前天）普通 idle 会话按自然日列在最近区，超 3 天不显示", () => {
    const now = new Date("2026-12-28T12:00:00").getTime();
    const yesterday = new Date("2026-12-27T20:00:00").getTime();
    const dayBeforeYesterday = new Date("2026-12-26T08:00:00").getTime();
    const tooOld = new Date("2026-12-25T23:59:00").getTime();
    const items = [
      { index: 0, threadId: "t0", sessionId: "s-today", lastActivityAt: now - 60_000, isPinned: false },
      { index: 1, threadId: "t1", sessionId: "s-yesterday", lastActivityAt: yesterday, isPinned: false },
      { index: 2, threadId: "t2", sessionId: "s-unread", lastActivityAt: now, isPinned: false },
      { index: 3, threadId: "t3", sessionId: "s-dby", lastActivityAt: dayBeforeYesterday, isPinned: false },
      { index: 4, threadId: "t4", sessionId: "s-old", lastActivityAt: tooOld, isPinned: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources({ unread: new Set(["s-unread"]) }),
      activatedAt: now,
      showPriority: true,
      showPinned: true,
      showScheduled: true,
      showRecent: true,
      nowMs: now,
    });
    expect(res.priority.map((i) => i.sessionId)).toEqual(["s-unread"]);
    expect(res.recent.map((g) => [g.relativeDay, g.items.map((i) => i.sessionId)])).toEqual([
      ["today", ["s-today"]],
      ["yesterday", ["s-yesterday"]],
      ["weekday", ["s-dby"]],
    ]);
  });

  test("定时任务未勾选 showScheduled 且 showRecent 开启时：idle 定时会话仍不混入最近区", () => {
    const now = Date.now();
    const items = [
      { index: 0, threadId: "t0", sessionId: "sched-idle", lastActivityAt: now, isPinned: false, isScheduled: true },
      { index: 1, threadId: "t1", sessionId: "human-idle", lastActivityAt: now - 1000, isPinned: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources(),
      activatedAt: now,
      showPriority: true,
      showPinned: true,
      showScheduled: false,
      showRecent: true,
      nowMs: now,
    });
    expect(res.scheduled).toEqual([]);
    expect(res.recent.flatMap((g) => g.items.map((i) => i.sessionId))).toEqual(["human-idle"]);
  });

  test("activity-view store：默认三项类别开、最近关；选项持久化接口可用", async () => {
    const mod = await import("./pi-activity-view");
    mod.__resetActivityViewForTest();
    expect(mod.getActivityViewState().showPriority).toBe(true);
    expect(mod.getActivityViewState().showPinned).toBe(true);
    expect(mod.getActivityViewState().showScheduled).toBe(true);
    expect(mod.getActivityViewState().showRecent).toBe(false);

    mod.setActivityViewEnabled(true, 12345);
    expect(mod.getActivityViewState().enabled).toBe(true);
    expect(mod.getActivityViewState().activatedAt).toBe(12345);
    mod.setActivityViewOption("showRecent", true);
    expect(mod.getActivityViewState().showRecent).toBe(true);
    expect(mod.isActivityViewPrefsDefault(mod.getActivityViewState())).toBe(false);
    mod.resetActivityViewDefaults();
    expect(mod.getActivityViewState().showRecent).toBe(false);
    expect(mod.getActivityViewState().enabled).toBe(true);
    __resetActivityViewForTest();
  });
});

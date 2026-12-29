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

describe("buildActivityViewGroups", () => {
  test("优先事项收非 idle 并按权重排；最近区承接其余全部会话（不限 7 天窗口）且不重复", () => {
    const now = new Date("2026-12-27T12:00:00").getTime();
    const items = [
      { index: 0, threadId: "t0", sessionId: "s-idle-recent", lastActivityAt: now - 10 * 60_000, isPinned: false },
      { index: 1, threadId: "t1", sessionId: "s-idle-old", lastActivityAt: now - 8 * 86400_000, isPinned: false },
      { index: 2, threadId: "t2", sessionId: "s-unread", lastActivityAt: now - 20 * 3600_000, isPinned: false },
      { index: 3, threadId: "t3", sessionId: "s-approval", lastActivityAt: now - 30 * 3600_000, isPinned: false },
      { index: 4, threadId: "t4", sessionId: "s-pinned", lastActivityAt: now - 60_000, isPinned: true },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources({
        unread: new Set(["s-unread"]),
        pending: new Map([["s-approval", "approval" as const]]),
      }),
      activatedAt: now,
      showPriority: true,
      showPinned: true,
      nowMs: now,
    });
    expect(res.priority.map((i) => i.sessionId)).toEqual([
      "s-pinned",
      "s-approval",
      "s-unread",
    ]);
    expect(res.pinned).toEqual([]);
    expect(res.recent.flatMap((g) => g.items.map((i) => i.sessionId))).toEqual([
      "s-idle-recent",
      "s-idle-old",
    ]);
  });

  test("置顶会话并入优先事项并排在最前，不产生单独置顶区", () => {
    const now = Date.now();
    const items = [
      { index: 0, threadId: "t0", sessionId: "s-pinned-idle", lastActivityAt: now - 600_000, isPinned: true },
      { index: 1, threadId: "t1", sessionId: "s-pinned-unread", lastActivityAt: now - 300_000, isPinned: true },
      { index: 2, threadId: "t2", sessionId: "s-approval", lastActivityAt: now - 500_000, isPinned: false },
      { index: 3, threadId: "t3", sessionId: "s-normal", lastActivityAt: now - 10_000, isPinned: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources({
        unread: new Set(["s-pinned-unread"]),
        pending: new Map([["s-approval", "approval" as const]]),
      }),
      activatedAt: now,
      showPriority: true,
      // 即使本地持久化了旧的 showPinned: false，置顶也并入优先事项
      showPinned: false,
      nowMs: now,
    });
    expect(res.priority.map((i) => i.sessionId)).toEqual([
      "s-pinned-unread",
      "s-pinned-idle",
      "s-approval",
    ]);
    expect(res.pinned).toEqual([]);
    expect(res.recent.flatMap((g) => g.items.map((i) => i.sessionId))).toEqual(["s-normal"]);
  });

  test("全部已读后优先区为空，最近区仍保留窗口内会话", () => {
    const now = Date.now();
    const items = [
      { index: 0, threadId: "t0", sessionId: "s1", lastActivityAt: now, isPinned: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources(),
      activatedAt: now,
      showPriority: true,
      showPinned: false,
      nowMs: now,
    });
    expect(res.priority).toEqual([]);
    expect(res.recent).toHaveLength(1);
  });

  test("关闭优先事项分区时，所有会话（含未读与超旧会话）都完整进入最近列表", () => {
    const now = Date.now();
    const items = [
      { index: 0, threadId: "t0", sessionId: "s1", lastActivityAt: now, isPinned: false },
      { index: 1, threadId: "t1", sessionId: "s2-old", lastActivityAt: now - 20 * 86400_000, isPinned: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources({ unread: new Set(["s1"]) }),
      activatedAt: now,
      showPriority: false,
      showPinned: false,
      nowMs: now,
    });
    expect(res.priority).toEqual([]);
    expect(res.recent.flatMap((g) => g.items.map((i) => i.sessionId))).toEqual([
      "s1",
      "s2-old",
    ]);
  });

  test("跨天会话按本地自然日拆成多个组（超过 7 天的会话同样保留在日期组内）", () => {
    // 今天是 2026-12-28（周一），12-20 距今 8 天也照常归入星期几分组
    const now = new Date("2026-12-28T12:00:00").getTime();
    const items = [
      { index: 0, threadId: "t0", sessionId: "today", lastActivityAt: new Date("2026-12-28T09:00:00").getTime(), isPinned: false },
      { index: 1, threadId: "t1", sessionId: "yesterday", lastActivityAt: new Date("2026-12-27T20:00:00").getTime(), isPinned: false },
      { index: 2, threadId: "t2", sessionId: "tuesday", lastActivityAt: new Date("2026-12-22T20:00:00").getTime(), isPinned: false },
      { index: 3, threadId: "t3", sessionId: "too-old", lastActivityAt: new Date("2026-12-20T20:00:00").getTime(), isPinned: false },
    ];
    const res = buildActivityViewGroups({
      items,
      sources: sources(),
      activatedAt: now,
      showPriority: true,
      showPinned: false,
      nowMs: now,
    });
    expect(res.recent.map((g) => g.relativeDay)).toEqual(["today", "yesterday", "weekday", "weekday"]);
    expect(res.recent[2]!.items.map((i) => i.sessionId)).toEqual(["tuesday"]);
    expect(res.recent[3]!.items.map((i) => i.sessionId)).toEqual(["too-old"]);
  });

  test("定时任务显隐：默认排除定时会话，勾选 showScheduled 后才进优先/最近", () => {
    const now = Date.now();
    const items = [
      { index: 0, threadId: "t0", sessionId: "sched-unread", lastActivityAt: now, isPinned: false, isScheduled: true },
      { index: 1, threadId: "t1", sessionId: "sched-idle", lastActivityAt: now - 60_000, isPinned: false, isScheduled: true },
      { index: 2, threadId: "t2", sessionId: "human-idle", lastActivityAt: now - 30_000, isPinned: false, isScheduled: false },
    ];
    const src = sources({ unread: new Set(["sched-unread"]) });
    const hidden = buildActivityViewGroups({
      items,
      sources: src,
      activatedAt: now,
      showPriority: true,
      showPinned: false,
      showScheduled: false,
      nowMs: now,
    });
    expect(hidden.priority).toEqual([]);
    expect(hidden.recent.flatMap((g) => g.items.map((i) => i.sessionId))).toEqual(["human-idle"]);

    const shown = buildActivityViewGroups({
      items,
      sources: src,
      activatedAt: now,
      showPriority: true,
      showPinned: false,
      showScheduled: true,
      nowMs: now,
    });
    expect(shown.priority.map((i) => i.sessionId)).toEqual(["sched-unread"]);
    expect(shown.recent.flatMap((g) => g.items.map((i) => i.sessionId)).sort()).toEqual([
      "human-idle",
      "sched-idle",
    ]);
  });

  test("activity-view store：开关记录 activatedAt，选项持久化接口可用", async () => {
    const mod = await import("./pi-activity-view");
    mod.__resetActivityViewForTest();
    mod.setActivityViewEnabled(true, 12345);
    expect(mod.getActivityViewState().enabled).toBe(true);
    expect(mod.getActivityViewState().activatedAt).toBe(12345);
    mod.setActivityViewOption("showPinned", true);
    expect(mod.getActivityViewState().showPinned).toBe(true);
    mod.resetActivityViewDefaults();
    expect(mod.getActivityViewState().showPinned).toBe(false);
    expect(mod.getActivityViewState().enabled).toBe(true);
    mod.setActivityViewEnabled(false);
    expect(mod.getActivityViewState().activatedAt).toBeNull();
    __resetActivityViewForTest();
  });
});

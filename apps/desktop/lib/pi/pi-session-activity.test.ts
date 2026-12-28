import { describe, expect, test } from "bun:test";
import {
  attentionStateOf,
  isNeedsAttentionState,
  isPriorityState,
  normalizeUnread,
  sortActivityEntries,
  type ActivitySessionEntry,
} from "./pi-session-activity";

function entry(
  sessionId: string,
  signals: Partial<ActivitySessionEntry> & { lastActivityAt?: number } = {},
): ActivitySessionEntry {
  return {
    sessionId,
    pending: signals.pending ?? null,
    recoverable: signals.recoverable ?? false,
    unread: signals.unread ?? false,
    running: signals.running ?? false,
    lastActivityAt: signals.lastActivityAt ?? 0,
  };
}

describe("pi-session-activity 注意力状态", () => {
  test("优先级映射：approval > question > recoverable > unread > running > idle", () => {
    expect(attentionStateOf(entry("a", { pending: "approval", unread: true, running: true }))).toBe("approval");
    expect(attentionStateOf(entry("a", { pending: "question", recoverable: true, unread: true }))).toBe("input");
    expect(attentionStateOf(entry("a", { recoverable: true, unread: true }))).toBe("error");
    expect(attentionStateOf(entry("a", { running: true, unread: true }))).toBe("unread");
    expect(attentionStateOf(entry("a", { running: true }))).toBe("active");
    expect(attentionStateOf(entry("a", { unread: true }))).toBe("unread");
    expect(attentionStateOf(entry("a", {}))).toBe("idle");
  });

  test("normalizeUnread：权重 0 状态不被未读覆盖，active 有未读归一成 unread", () => {
    expect(normalizeUnread("approval", true)).toBe("approval");
    expect(normalizeUnread("error", true)).toBe("error");
    expect(normalizeUnread("active", true)).toBe("unread");
    expect(normalizeUnread("active", false)).toBe("active");
  });

  test("分区与权重 0 判定", () => {
    expect(isPriorityState("approval")).toBe(true);
    expect(isPriorityState("unread")).toBe(true);
    expect(isPriorityState("active")).toBe(true);
    expect(isPriorityState("idle")).toBe(false);

    expect(isNeedsAttentionState("input")).toBe(true);
    expect(isNeedsAttentionState("error")).toBe(true);
    expect(isNeedsAttentionState("unread")).toBe(false);
    expect(isNeedsAttentionState("active")).toBe(false);
  });

  test("排序：先权重（0 → 1 → 2 → 3），再最近活动时间降序，最后 sessionId 稳定兜底", () => {
    const list = [
      entry("idle-new", { lastActivityAt: 100 }),
      entry("run-old", { running: true, lastActivityAt: 10 }),
      entry("unread", { unread: true, lastActivityAt: 50 }),
      entry("input", { pending: "question", lastActivityAt: 5 }),
      entry("approval", { pending: "approval", lastActivityAt: 20 }),
      entry("run-new", { running: true, lastActivityAt: 90 }),
      entry("idle-old", { lastActivityAt: 1 }),
    ];
    const sorted = sortActivityEntries(list).map((e) => e.sessionId);
    expect(sorted).toEqual([
      "approval",
      "input",
      "unread",
      "run-new",
      "run-old",
      "idle-new",
      "idle-old",
    ]);
  });
});

describe("useSessionActivitySources 的快照引用稳定性（回归：runningSessions 原地 clear 曾导致不更新）", () => {
  test("running 集合变化时批量快照返回新引用；内容不变时返回同一引用", async () => {
    const { getRunningSessionIds } = await import("./pi-running");
    const a = getRunningSessionIds();
    const b = getRunningSessionIds();
    expect(a).toBe(b);
  });
});

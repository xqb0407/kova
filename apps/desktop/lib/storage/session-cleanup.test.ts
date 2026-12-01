/**
 * 会话清理候选筛选：草稿/运行中/当前/置顶跳过，归档范围与时间边界。
 */
import { describe, expect, test } from "bun:test";
import {
  collectSessionCleanupCandidates,
  type CollectSessionCleanupInput,
  type SessionCleanupItemInput,
} from "./session-cleanup";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function item(over: Partial<SessionCleanupItemInput> = {}): SessionCleanupItemInput {
  return {
    id: "t1",
    remoteId: "s1",
    status: "regular",
    lastMessageAt: new Date(NOW - 100 * DAY),
    ...over,
  };
}

function collect(over: Partial<CollectSessionCleanupInput> = {}) {
  return collectSessionCleanupCandidates({
    items: [item()],
    scope: "archived",
    retentionDays: 30,
    nowMs: NOW,
    isRunning: () => false,
    pinnedIds: new Set(),
    keepIds: new Set(),
    ...over,
  });
}

describe("collectSessionCleanupCandidates", () => {
  test("归档范围只取已归档会话", () => {
    expect(collect().map((c) => c.id)).toEqual([]);
    expect(collect({ items: [item({ status: "archived" })] }).map((c) => c.id)).toEqual(["t1"]);
  });

  test("草稿/无 remoteId 不可删", () => {
    expect(collect({ items: [item({ status: "new" })] })).toEqual([]);
    expect(collect({ items: [item({ remoteId: undefined })] })).toEqual([]);
    expect(collect({ items: [item({ remoteId: "" })] })).toEqual([]);
  });

  test("运行中、当前打开、置顶都跳过", () => {
    const archived = item({ status: "archived" });
    expect(collect({ items: [archived], isRunning: () => true })).toEqual([]);
    expect(collect({ items: [archived], keepIds: new Set(["t1"]) })).toEqual([]);
    expect(collect({ items: [archived], keepIds: new Set(["s1"]) })).toEqual([]);
    expect(collect({ items: [archived], pinnedIds: new Set(["s1"]) })).toEqual([]);
  });

  test("older 范围包含普通与已归档，按最后活动时间截止", () => {
    const at30 = item({ id: "t30", remoteId: "s30", lastMessageAt: new Date(NOW - 30 * DAY) });
    const at31 = item({ id: "t31", remoteId: "s31", lastMessageAt: new Date(NOW - 31 * DAY) });
    const fresh = item({ id: "tf", remoteId: "sf", lastMessageAt: new Date(NOW - 29 * DAY) });
    const archived = item({
      id: "ta",
      remoteId: "sa",
      status: "archived",
      lastMessageAt: new Date(NOW - 90 * DAY),
    });
    const out = collect({ items: [at30, at31, fresh, archived], scope: "older" });
    expect(out.map((c) => c.id).sort()).toEqual(["t30", "t31", "ta"]);
  });

  test("没有最后活动时间的会话在 older 范围保守跳过", () => {
    expect(
      collect({ items: [item({ lastMessageAt: undefined })], scope: "older" }),
    ).toEqual([]);
  });
});

/**
 * 未读集合 store 测试：
 * - 旧 localStorage 兼容模式（未见到带 hasUnread 的快照前）
 * - 后端模式（摘要带 hasUnread）：快照同步、乐观更新、RPC 回执确认、失败回滚、
 *   guardSessionRead 吸收轮末 persist 回写
 * 使用 setPiChannel 假通道（不走 mock.module，避免跨文件进程级污染）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setPiChannel } from "./pi-channel";
import type { PiChannel } from "./pi-channel";
import type { PiResponse, PiSessionSummary } from "./pi-bridge";
import {
  __resetUnreadForTest,
  getUnreadSessions,
  guardSessionRead,
  isSessionUnread,
  markSessionRead,
  markSessionUnread,
  subscribeUnreadSessions,
  syncUnreadFromSummaries,
  toggleSessionUnread,
} from "./pi-unread-sessions";

const requests: Record<string, unknown>[] = [];
let rejectRpc = false;

const fakeChannel = {
  kind: "desktop" as const,
  abort: async () => {},
  async request(payload: Record<string, unknown>): Promise<PiResponse> {
    requests.push(payload);
    if (rejectRpc) throw new Error("rpc failed");
    return {
      type: "session_read_state",
      sessionId: String(payload.sessionId),
      hasUnread: payload.type === "mark_session_unread",
    } as unknown as PiResponse;
  },
};

function summary(id: string, hasUnread?: boolean): PiSessionSummary {
  return {
    sessionId: id,
    firstMessage: id,
    messageCount: 1,
    modified: new Date().toISOString(),
    cwd: "/tmp",
    ...(hasUnread !== undefined ? { hasUnread } : {}),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  requests.length = 0;
  rejectRpc = false;
  setPiChannel(fakeChannel);
  __resetUnreadForTest();
});

afterEach(() => {
  __resetUnreadForTest();
  setPiChannel(null);
});

describe("pi-unread-sessions（旧 localStorage 兼容模式）", () => {
  test("无 hasUnread 快照时不切换后端模式，保持幂等读写与 toggle", () => {
    syncUnreadFromSummaries([summary("s1")]);
    markSessionUnread("s1");
    markSessionUnread("s1");
    expect(getUnreadSessions()).toEqual(["s1"]);
    expect(requests).toEqual([]);

    toggleSessionUnread("s1");
    expect(isSessionUnread("s1")).toBe(false);

    markSessionUnread("s2");
    toggleSessionUnread("s2");
    expect(isSessionUnread("s2")).toBe(false);
  });

  test("undefined id 恒为已读，空字符串写入忽略", () => {
    expect(isSessionUnread(undefined)).toBe(false);
    markSessionUnread("");
    expect(getUnreadSessions()).toEqual([]);
  });
});

describe("pi-unread-sessions（后端模式）", () => {
  test("带 hasUnread 的快照触发后端模式，后续列表按后端真值收敛", () => {
    syncUnreadFromSummaries([summary("s1", true), summary("s2", false)]);
    expect(isSessionUnread("s1")).toBe(true);
    expect(isSessionUnread("s2")).toBe(false);

    markSessionUnread("s3");
    expect(isSessionUnread("s3")).toBe(true);
    expect(requests.at(-1)).toMatchObject({
      type: "mark_session_unread",
      sessionId: "s3",
    });

    syncUnreadFromSummaries([
      summary("s1", true),
      summary("s2", true),
      summary("s3", true),
    ]);
    expect([...getUnreadSessions()].sort()).toEqual(["s1", "s2", "s3"]);
  });

  test("markSessionRead 乐观清除并发 mark_session_read；写失败回滚", async () => {
    syncUnreadFromSummaries([summary("s1", true)]);
    markSessionRead("s1");
    expect(isSessionUnread("s1")).toBe(false);
    expect(requests.at(-1)).toMatchObject({
      type: "mark_session_read",
      sessionId: "s1",
    });
    await settle();
    expect(isSessionUnread("s1")).toBe(false);

    // 失败回滚
    rejectRpc = true;
    markSessionUnread("s2");
    expect(isSessionUnread("s2")).toBe(true);
    await settle();
    expect(isSessionUnread("s2")).toBe(false);
  });

  test("已读会话重复 markSessionRead 不发冗余 RPC", () => {
    syncUnreadFromSummaries([summary("s1", false)]);
    markSessionRead("s1");
    expect(requests).toEqual([]);
  });

  test("guardSessionRead 吸收后端轮末 persist 回写的未读，并向写一次已读", async () => {
    syncUnreadFromSummaries([summary("s1", false)]);
    guardSessionRead("s1", 1000);
    // 轮末 persist 把正在看的 s1 标成未读
    syncUnreadFromSummaries([summary("s1", true)]);
    expect(isSessionUnread("s1")).toBe(false);
    await settle();
    expect(requests.some((r) => r.type === "mark_session_read" && r.sessionId === "s1")).toBe(true);
    // 后端随后确认已读
    syncUnreadFromSummaries([summary("s1", false)]);
    expect(isSessionUnread("s1")).toBe(false);
  });

  test("订阅通知只在集合变化时触发", () => {
    let calls = 0;
    const unsub = subscribeUnreadSessions(() => {
      calls += 1;
    });
    markSessionUnread("s1");
    markSessionUnread("s1"); // 幂等，不重复通知
    expect(calls).toBe(1);
    markSessionRead("s1");
    expect(calls).toBe(2);
    markSessionRead("s1"); // 幂等
    expect(calls).toBe(2);
    unsub();
  });
});

describe("审查回归：守卫与用户意图优先级 / 迁移断点恢复", () => {
  test("守卫窗口内用户显式 markSessionUnread 不被守卫清掉", async () => {
    syncUnreadFromSummaries([summary("g1", false)]);
    guardSessionRead("g1", 2000);
    // 用户在守卫窗口内手动右键「标记为未读」
    markSessionUnread("g1");
    await settle();
    // 随后后端返回 hasUnread: true 快照：守卫不得把它改回 false
    syncUnreadFromSummaries([summary("g1", true)]);
    expect(isSessionUnread("g1")).toBe(true);
    const readCalls = requests.filter((r) => r.type === "mark_session_read" && r.sessionId === "g1");
    expect(readCalls.length).toBe(0);
  });

  test("后端未读但本地 serverSet 尚未收到快照时 forceMarkSessionRead 仍发 RPC 清后端", async () => {
    syncUnreadFromSummaries([summary("g2", false)]);
    // 模拟后端已落未读但快照还在路上：直接 forceMarkSessionRead
    const { forceMarkSessionRead } = await import("./pi-unread-sessions");
    forceMarkSessionRead("g2");
    await settle();
    expect(requests.some((r) => r.type === "mark_session_read" && r.sessionId === "g2")).toBe(true);
  });
});

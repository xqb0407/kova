/**
 * team-snapshot store 测试：快照拉取/缓存、并发合并、失败降级、写操作载荷。
 * mock pi-bridge / wire-bus（同 subagent-runs.test.ts 的桩风格）。
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Team } from "pi-protocol";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

const prevWindow = (globalThis as Record<string, unknown>).window;
afterAll(() => {
  restoreAllMocks();
  (globalThis as Record<string, unknown>).window = prevWindow;
});

const requests: Array<Record<string, unknown>> = [];
let responses = new Map<string, unknown>();
let nextError: Error | null = null;

mockModule("@/lib/pi/pi-bridge", () => ({
  piRequest: async (payload: Record<string, unknown>) => {
    requests.push(payload);
    if (nextError) throw nextError;
    const res = responses.get(String(payload.type));
    if (!res) throw new Error(`no mock response for ${String(payload.type)}`);
    return res;
  },
}));

// wire-bus 桩：记录订阅类型 + 保留 handler 供测试直接派帧
const subscribedTypes: string[] = [];
const frameHandlers = new Map<string, (frame: unknown) => void>();
mockModule("@/lib/pi/wire-bus", () => ({
  subscribeWireFrames: (types: string[], handle: (frame: unknown) => void) => {
    subscribedTypes.push(...types);
    for (const type of types) frameHandlers.set(type, handle);
    return () => {};
  },
}));

const {
  refreshTeamSnapshot,
  getTeamSnapshot,
  resetTeamStoreForTest,
  teamStopMember,
  teamMessage,
  getTeamMemberUsageForTest,
  ensureTeamSubscription,
} = await import("@/lib/teams/team-snapshot");

const TEAM: Team = {
  version: 1,
  teamId: "team-t-1",
  goal: "g",
  status: "active",
  leadSessionId: "s-lead",
  repoRoot: "/repo",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  members: [],
  tasks: [],
};

beforeEach(() => {
  resetTeamStoreForTest();
  requests.length = 0;
  subscribedTypes.length = 0;
  frameHandlers.clear();
  responses = new Map();
  nextError = null;
});

describe("team snapshot store", () => {
  test("context_changed frames feed per-member usage mirror", async () => {
    // ensureTeamSubscription 由 hook 触发；测试里显式装一次（幂等）
    ensureTeamSubscription();
    expect(subscribedTypes).toContain("context_changed");
    expect(subscribedTypes).toContain("team_changed");
    frameHandlers.get("context_changed")!({
      type: "context_changed",
      sessionId: "s-m1",
      usedTokens: 94_000,
      contextWindow: 200_000,
      cacheHitRatio: 0.75,
    });
    const usage = getTeamMemberUsageForTest("s-m1");
    expect(usage).toMatchObject({ usedTokens: 94_000, contextWindow: 200_000, cacheHitRatio: 0.75 });
  });
  test("refresh caches by sessionId; concurrent pulls merge into one request", async () => {
    responses.set("team_snapshot", { type: "team_snapshot", team: TEAM });
    await refreshTeamSnapshot("s-lead");
    const state = getTeamSnapshot("s-lead");
    expect(state.loaded).toBe(true);
    expect(state.failed).toBe(false);
    expect(state.team?.teamId).toBe("team-t-1");
    await Promise.all([refreshTeamSnapshot("s-lead"), refreshTeamSnapshot("s-lead")]);
    // 初始 1 条 + 合并后的一批 1 条 = 2（并发合并生效：不是 3）
    expect(requests.length).toBe(2);
    expect(requests[0]).toMatchObject({ type: "team_snapshot", sessionId: "s-lead" });
  });

  test("empty team is loaded (not failed); failure degrades separately", async () => {
    responses.set("team_snapshot", { type: "team_snapshot", team: null });
    await refreshTeamSnapshot("s-a");
    expect(getTeamSnapshot("s-a")).toMatchObject({ loaded: true, failed: false, team: null });

    nextError = new Error("unknown message type: team_snapshot");
    await refreshTeamSnapshot("s-b");
    expect(getTeamSnapshot("s-b")).toMatchObject({ loaded: true, failed: true, team: null });
  });

  test("write ops carry sessionId and refresh the snapshot", async () => {
    responses.set("team_snapshot", { type: "team_snapshot", team: TEAM });
    responses.set("team_stop", { type: "team_stop_result", stopped: ["api"] });
    responses.set("team_message", {
      type: "team_message_result",
      member: "api",
      requestId: "r1",
      delivery: "start_now",
    });
    const stopped = await teamStopMember("s-lead", "api");
    expect(stopped).toEqual(["api"]);
    await teamMessage("s-lead", "api", "hello");
    const kinds = requests.map((r) => r.type);
    expect(kinds).toContain("team_stop");
    expect(kinds).toContain("team_message");
    expect(requests.find((r) => r.type === "team_message")).toMatchObject({
      sessionId: "s-lead",
      member: "api",
      text: "hello",
    });
    // teamStopMember 触发了一次快照重拉
    expect(requests.some((r) => r.type === "team_snapshot")).toBe(true);
  });
});

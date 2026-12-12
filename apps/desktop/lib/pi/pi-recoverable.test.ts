import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { RecoverableSessionInfo } from "pi-protocol";
import type { PiChannel } from "@/lib/pi/pi-channel";
import type { PiResponse } from "@/lib/pi/pi-bridge";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

/**
 * 侧栏「可继续」徽标链路：
 * - 首次挂载：订阅登记完成后拉种子（list_recoverable_sessions）
 * - agent_start/agent_end 即从集合移除（会话已开跑/已收尾）
 * - pi_restarted 清空旧快照并按新实例重新种子
 * - 种子在飞期间的 start/end 不能被慢响应复活
 */

type WireLine = { i: number | null; l: string };
type EventLike = { payload: WireLine[] | string };
type ListenFn = (event: EventLike) => void;

const listenersByEvent = new Map<string, ListenFn>();

mockModule("@/desktop-bridge/core", () => ({
  invoke: () => Promise.reject(new Error("unexpected invoke")),
}));
mockModule("@/desktop-bridge/event", () => ({
  listen: (event: string, cb: ListenFn) => {
    listenersByEvent.set(event, cb);
    return Promise.resolve(() => {
      listenersByEvent.delete(event);
    });
  },
}));

const { setPiChannel } = await import("@/lib/pi/pi-channel");
const { resetWireBusForTests } = await import("@/lib/pi/wire-bus");
const {
  startPiRecoverableWatch,
  refreshRecoverableSessions,
  recoverableInfoFor,
  resetPiRecoverableForTest,
} = await import("@/lib/pi/pi-recoverable");

let seedItems: RecoverableSessionInfo[] = [];
let seedCalls = 0;
let deferNextSeed = false;
let deferredResolve: ((res: PiResponse) => void) | null = null;

const fake: PiChannel = {
  kind: "desktop",
  request: async (): Promise<PiResponse> => {
    seedCalls += 1;
    if (deferNextSeed) {
      deferNextSeed = false;
      return new Promise<PiResponse>((resolve) => {
        deferredResolve = resolve;
      });
    }
    return { type: "recoverable", items: seedItems };
  },
  abort: async () => {},
};

afterAll(() => {
  restoreAllMocks();
  setPiChannel(null);
  resetPiRecoverableForTest();
  resetWireBusForTests();
});

beforeAll(() => {
  resetWireBusForTests();
  resetPiRecoverableForTest();
  seedItems = [
    { sessionId: "a", runId: "r1", phase: "model_stream", recovery: "auto", restarts: 0 },
    { sessionId: "b", runId: "r2", phase: "tool_exec", recovery: "manual", restarts: 1 },
  ];
  setPiChannel(fake);
  startPiRecoverableWatch();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

const emit = (frame: Record<string, unknown>) => {
  listenersByEvent.get("pi-chunk-batch")!({
    payload: [{ i: null, l: JSON.stringify(frame) }],
  });
};

describe("pi-recoverable store", () => {
  test("种子 → 事件移除 → 换代重播", async () => {
    await flush();
    expect(seedCalls).toBe(1); // 订阅登记完成后即种子
    expect(recoverableInfoFor("a")?.recovery).toBe("auto");
    expect(recoverableInfoFor("b")?.recovery).toBe("manual");
    expect(recoverableInfoFor("c")).toBeNull();

    // a 开跑：不再是被中断的状态，徽标立即消失；b 不受影响
    emit({ type: "thread_event", sessionId: "a", event: { type: "agent_start" } });
    expect(recoverableInfoFor("a")).toBeNull();
    expect(recoverableInfoFor("b")?.runId).toBe("r2");

    // sidecar 原地换代：旧快照作废，清空后按新实例种子重播
    seedItems = [
      { sessionId: "c", runId: "r3", phase: "interrupted", recovery: "manual", restarts: 2 },
    ];
    listenersByEvent.get("pi-chunk-batch")!({
      payload: [{ i: null, l: '{"type":"pi_restarted"}' }],
    });
    expect(recoverableInfoFor("b")).toBeNull();
    await flush();
    expect(seedCalls).toBe(2);
    expect(recoverableInfoFor("c")?.runId).toBe("r3");
  });

  test("种子在飞期间 start/end 过的会话不会被慢响应复活", async () => {
    seedItems = [
      { sessionId: "d", runId: "r4", phase: "model_stream", recovery: "auto", restarts: 0 },
      { sessionId: "e", runId: "r5", phase: "model_stream", recovery: "auto", restarts: 0 },
    ];
    deferNextSeed = true;
    const pending = refreshRecoverableSessions();
    // 慢响应回来前，d 已经 start 并收尾（快速失败/极短轮的竞态）
    emit({ type: "thread_event", sessionId: "d", event: { type: "agent_start" } });
    emit({ type: "thread_event", sessionId: "d", event: { type: "agent_end" } });
    deferredResolve!({ type: "recoverable", items: seedItems });
    await pending;
    expect(recoverableInfoFor("d")).toBeNull();
    expect(recoverableInfoFor("e")?.runId).toBe("r5");
  });
});

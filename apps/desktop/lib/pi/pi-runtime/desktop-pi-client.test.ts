import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

afterAll(restoreAllMocks);

/**
 * DesktopPiClient 的事件路由核心语义测试（react-pi 迁移阶段 3b）：
 * mock 桌面壳 invoke/listen，验证 thread_event 分流、delta→partial 重建
 * （文本累积 / toolcall 参数缓冲与权威替换 / done 终态替换）、快照基底
 * 对齐（运行中线程中途打开）与收尾帧观察兜底。
 */

type WireLine = { i: number | null; l: string };
type EventLike = { payload: WireLine[] };
type ListenFn = (event: EventLike) => void;

/** 每次测试重置的假 桌面壳 状态。注意 listen 是多播：pi-channel 单例（首次
 *  piRequest 时构造）也会注册 pi-chunk-batch/pi-exit 监听，且每个用例都
 *  new 一个 client（各自注册一份监听）——不能像单回调那样互相覆盖，
 *  由 subscribeAndSettle 按注册下标精确喂给被测 client 的处理器 */
let chunkCbs: ListenFn[] = [];
let snapshotReply: unknown = null;
let snapshotCalls = 0;
/** thread_snapshot 请求载荷（增量 base 断言用） */
let snapshotPayloads: Record<string, unknown>[] = [];
/** 按请求载荷定制快照应答（增量测试用）；返回 undefined 时退回 snapshotReply */
let snapshotPlan: ((payload: Record<string, unknown>) => unknown) | null = null;
/** run_resume 请求计数与应答（崩溃恢复补快照回归用） */
let resumeCalls = 0;
let resumeReply: unknown = { type: "run_resume", result: "started" };
let promptArgs: Record<string, unknown> | null = null;
/** pi_watch_sessions 的上报历史（主进程按窗口裁剪增量用） */
let watchCalls: string[][] = [];

mockModule("@/desktop-bridge/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "pi_request") {
      const payload = (args?.payload ?? {}) as { type?: string };
      if (payload.type === "run_resume") {
        resumeCalls += 1;
        return Promise.resolve(JSON.stringify(resumeReply));
      }
      if (payload.type === "thread_snapshot") {
        snapshotCalls += 1;
        snapshotPayloads.push(payload as Record<string, unknown>);
        const planned = snapshotPlan?.(payload as Record<string, unknown>);
        const reply =
          planned !== undefined
            ? planned
            : typeof snapshotReply === "function"
              ? (snapshotReply as (call: number) => unknown)(snapshotCalls)
              : snapshotReply;
        return new Promise((resolve) =>
          setTimeout(() => resolve(JSON.stringify(reply)), 0),
        );
      }
      return Promise.resolve(JSON.stringify({ type: "sessions", sessions: [] }));
    }
    if (cmd === "pi_prompt") {
      promptArgs = args ?? null;
      return Promise.resolve();
    }
    if (cmd === "pi_abort") return Promise.resolve();
    if (cmd === "pi_watch_sessions") {
      watchCalls.push(((args?.sessions ?? []) as string[]).slice());
      return Promise.resolve(null);
    }
    return Promise.reject(new Error(`unexpected invoke ${cmd}`));
  },
}));

mockModule("@/desktop-bridge/event", () => ({
  listen: (event: string, cb: ListenFn) => {
    if (event === "pi-chunk-batch") {
      return Promise.resolve().then(() => {
        chunkCbs.push(cb);
        return () => {
          chunkCbs = chunkCbs.filter((f) => f !== cb);
        };
      });
    }
    return Promise.resolve(() => {});
  },
}));

// pi-bridge 边界自锚（lib/testing/mock-module.ts 的纪律）：别名模块的 mock
// 跨文件恢复不可靠——全量跑 lib/pi/ 时 pi-history-window/app-mode 等文件的
// piRequest 桩会泄漏进本文件，thread_snapshot 路径被毒化（3 个快照依赖用例
// 失败）。这里显式接管，语义与真实 pi-bridge 一致：委托当前注册通道 +
// error 应答抛错。
mockModule("@/lib/pi/pi-bridge", () => {
  const { getPiChannel } = require("@/lib/pi/pi-channel") as typeof import("@/lib/pi/pi-channel");
  return {
    piRequest: async <T>(
      payload: Record<string, unknown>,
      timeoutMs?: number,
    ): Promise<T> => {
      const response = await getPiChannel().request(payload, timeoutMs);
      if ((response as { type?: string }).type === "error") {
        throw new Error((response as { errorText?: string }).errorText);
      }
      return response as T;
    },
  };
});

const { DesktopPiClient } = await import("@/lib/pi/pi-runtime/desktop-pi-client");
const {
  pendingApprovalsForTest,
  pendingQuestionsForTest,
  resetInteractionsForTest,
} = await import("@/lib/pi/pi-interactions");
const { subscribeAgentEvents } = await import("@/lib/pi/agent-events");
const {
  getThreadTitle,
  subscribeThreadTitles,
} = await import("@/lib/pi/pi-thread-titles");
const { sessionModeSnapshot } = await import("@/lib/pi/pi-session-mode");
const { goalSnapshotForTest } = await import("@/lib/pi/pi-goal");
const {
  __resetTurnStoresForTests,
  getTurnTiming,
  noteTurnEnd,
  noteTurnStart,
  scopedTurnKey,
} = await import("@/lib/panels/turn-collapse");
type PiClientEvent = import("@/lib/pi/pi-runtime/types").PiClientEvent;

// ---------- 工具 ----------

const tick = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  snapshotPlan = null;
  snapshotPayloads = [];
});

/** 构造 thread_event 帧行 */
const threadEvent = (
  sessionId: string,
  seq: number,
  event: Record<string, unknown>,
): WireLine => ({
  i: null,
  l: JSON.stringify({ type: "thread_event", sessionId, eventSeq: seq, event }),
});

/** 运行中快照（末条 assistant = 在飞 partial） */
const runningSnapshot = (text: string) => ({
  metadata: { id: "s1", status: "running" },
  messages: [
    { role: "user", content: "hi", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text }],
      api: "x",
      provider: "p",
      model: "m",
      usage: {},
      stopReason: "stop",
      timestamp: 2,
    },
  ],
  seq: 5,
});

function subscribeAndSettle(): {
  events: PiClientEvent[];
  client: import("@/lib/pi/pi-runtime/desktop-pi-client").DesktopPiClient;
  feed: (lines: WireLine[]) => void;
} {
  const events: PiClientEvent[] = [];
  // 被测 client 的监听在 subscribe 里同步注册（先于首个用例里 pi-channel
  // 单例的注册），push 顺序 FIFO，记录下标即可精确定位本用例的处理器
  const cbIndex = chunkCbs.length;
  const client = new DesktopPiClient();
  client.subscribe("s1", (e) => events.push(e));
  const feed = (lines: WireLine[]) => chunkCbs[cbIndex]?.({ payload: lines });
  return { events, client, feed };
}

// ---------- 用例 ----------

describe("DesktopPiClient 事件路由", () => {
  test("快照基底 + delta 重建：中途打开线程后续 delta 续上", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("Hel") };
    const { events, feed } = subscribeAndSettle();
    await tick(); // 快照先行
    expect(snapshotCalls).toBe(1);
    expect(events[0]?.type).toBe("snapshot");

    feed([
      threadEvent("s1", 6, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
      }),
    ]);
    expect(events).toHaveLength(2);
    const update = events[1] as Extract<PiClientEvent, { type: "message_update" }>;
    expect(update.threadId).toBe("s1");
    expect(update.seq).toBe(6);
    const blocks = (update.message as { content: unknown[] }).content as {
      type: string;
      text: string;
    }[];
    expect(blocks[0]).toEqual({ type: "text", text: "Hello" });
  });

  test("同 tick 多次订阅只注册一份线监听（ensureEventWatcher 竞态回归）", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    // 热身：让 pi-channel 单例的线监听先注册完，避免混入本次计数
    const warm = new DesktopPiClient();
    warm.subscribe("warm-thread", () => {});
    await tick();
    const before = chunkCbs.length;
    const client = new DesktopPiClient();
    // 同一 tick 两次进入 ensureEventWatcher（多线程订阅/StrictMode 重挂同构）：
    // 旧实现 unlistenLines 要等 watchLines 的异步注册完成才有值，两次都过
    // 空值检查 → 双监听 → 每行喂两遍、流式 delta 应用两遍
    client.subscribe("s1", () => {});
    client.subscribe("s2", () => {});
    await tick();
    expect(chunkCbs.length).toBe(before + 1);
  });

  test("观看集合上报：订阅/退订同步给桌面壳，集合不变不重发", async () => {
    watchCalls = [];
    snapshotReply = { type: "thread_snapshot", snapshot: null };
    const client = new DesktopPiClient();
    const offA = client.subscribe("wa", () => {});
    const offB = client.subscribe("wb", () => {});
    expect(watchCalls.at(-1)).toEqual(["wa", "wb"]);
    expect(watchCalls.length).toBe(2);
    // 同一会话的第二个订阅者不改变集合，不应再发命令
    const offA2 = client.subscribe("wa", () => {});
    expect(watchCalls.at(-1)).toEqual(["wa", "wb"]);
    expect(watchCalls.length).toBe(2);
    offA();
    expect(watchCalls.at(-1)).toEqual(["wa", "wb"]);
    expect(watchCalls.length).toBe(2);
    offA2();
    expect(watchCalls.at(-1)).toEqual(["wb"]);
    expect(watchCalls.length).toBe(3);
    offB();
    expect(watchCalls.at(-1)).toEqual([]);
    expect(watchCalls.length).toBe(4);
    await tick();
  });

  test("重复 delta 帧（同 seq 双投递）只应用一次", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    feed([
      threadEvent("s1", 7, {
        type: "message_start",
        message: { role: "assistant", content: [], timestamp: 3 },
      }),
      threadEvent("s1", 8, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ab" },
      }),
      threadEvent("s1", 8, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ab" },
      }),
    ]);
    const updates = events.filter((e) => e.type === "message_update");
    expect(updates).toHaveLength(1);
    const last = updates[0] as Extract<PiClientEvent, { type: "message_update" }>;
    const blocks = (last.message as { content: unknown[] }).content as {
      type: string;
      text: string;
    }[];
    expect(blocks[0]?.text).toBe("ab");
  });

  test("快照基底已涵盖的在飞 delta（seq ≤ 快照水位）不重复应用", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("Hel") };
    const { events, feed } = subscribeAndSettle();
    await tick(); // 快照先行：基底 "Hel"（seq 5），"lo" 帧若已在水位内则重复
    events.length = 0;

    feed([
      threadEvent("s1", 5, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
      }),
    ]);
    expect(events).toHaveLength(0);
  });

  test("message_start 起基 + text/thinking 累积 + message_end 清台账", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    feed([
      threadEvent("s1", 7, {
        type: "message_start",
        message: { role: "assistant", content: [], timestamp: 3 },
      }),
      threadEvent("s1", 8, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
      }),
      threadEvent("s1", 9, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hm" },
      }),
      threadEvent("s1", 10, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "hmm" },
      }),
      threadEvent("s1", 11, {
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 1 },
      }),
      threadEvent("s1", 12, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "a" },
      }),
      threadEvent("s1", 13, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "b" },
      }),
      threadEvent("s1", 14, {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "ab" },
          ],
          timestamp: 4,
        },
      }),
    ]);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "message_start",
      "message_update",
      "message_update",
      "message_update",
      "message_update",
      "message_update",
      "message_update",
      "message_end",
    ]);
    const before = events[6] as Extract<PiClientEvent, { type: "message_update" }>;
    expect((before.message as { content: unknown[] }).content).toEqual([
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "ab" },
    ]);
  });

  test("toolcall：参数缓冲累积，toolcall_end 权威整体替换", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    feed([
      threadEvent("s1", 15, {
        type: "message_start",
        message: { role: "assistant", content: [], timestamp: 5 },
      }),
      threadEvent("s1", 16, {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 0,
          toolCall: { id: "t1", name: "bash" },
        },
      }),
      threadEvent("s1", 17, {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_delta",
          contentIndex: 0,
          delta: '{"command":"ls',
        },
      }),
      threadEvent("s1", 18, {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_delta",
          contentIndex: 0,
          delta: ' -la"}',
        },
      }),
    ]);

    // 参数流式期间、end 帧之前：已完整的顶层字段先落到 message 上，UI 才能
    // 在 toolcall_end 之前显示工具目标（这里 command 在第二段 delta 完整）。
    // 注意 accumulator 是就地复用：必须在这一步断言，end 帧会把块整体换掉。
    const partial = events.at(-1) as Extract<PiClientEvent, { type: "message_update" }>;
    expect((partial.message as { content: unknown[] }).content).toEqual([
      {
        type: "toolCall",
        id: "t1",
        name: "bash",
        arguments: { command: "ls -la" },
      },
    ]);

    feed([
      threadEvent("s1", 19, {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: { id: "t1", name: "bash", arguments: { command: "ls -la" } },
        },
      }),
    ]);
    const last = events.at(-1) as Extract<PiClientEvent, { type: "message_update" }>;
    expect((last.message as { content: unknown[] }).content).toEqual([
      { id: "t1", name: "bash", arguments: { command: "ls -la" } },
    ]);
  });

  test("done 终态整体替换 accumulator 消息", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("Hel") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    const finalMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Hello world" }],
      timestamp: 6,
    };
    feed([
      threadEvent("s1", 20, {
        type: "message_update",
        assistantMessageEvent: { type: "done", reason: "stop", message: finalMessage },
      }),
    ]);
    const update = events[0] as Extract<PiClientEvent, { type: "message_update" }>;
    expect(update.message).toEqual(finalMessage);
  });

  test("无订阅者的 sessionId 事件静默丢弃；收尾帧触发快照兜底", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, client, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    // 未知会话事件：不派发也不崩
    feed([threadEvent("other", 1, { type: "agent_start" })]);
    expect(events).toHaveLength(0);

    // sendMessage 登记在飞 → finish 行触发即时快照刷新
    await client.sendMessage("s1", { content: "hi" });
    expect(promptArgs).not.toBeNull();
    const requestId = String((promptArgs as { requestId: string }).requestId);
    feed([{ i: null, l: JSON.stringify({ id: requestId, chunk: { type: "finish" } }) }]);
    await tick();
    // 首帧快照(1) + 收尾帧兜底快照(2)
    expect(snapshotCalls).toBe(2);
  });

  test("agent_start 的检查点基线与刷新共用一份快照（同 tick 并发去重）", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { feed } = subscribeAndSettle();
    await tick();
    expect(snapshotCalls).toBe(1); // 订阅首帧

    snapshotCalls = 0;
    // 默认检查点 tracker 的 begin 与本轮 refreshNow 都在这一帧发起整份快照；
    // 合流后只应产生一次 sidecar/宿主往返（4 会话并发时的主要放大器）。
    feed([threadEvent("s1", 50, { type: "agent_start" })]);
    await tick();
    await tick();
    expect(snapshotCalls).toBe(1);
  });

  test("后台会话（无订阅者）的 agent_start/finish 不再拉整份快照", async () => {
    // 检查点 tracker 用假件、不读快照：隔离出 refreshNow 的后台早退行为
    const observer = { begin: () => {}, settle: () => {} };
    const client = new DesktopPiClient(observer);
    const cbIndex = chunkCbs.length;
    await client.sendMessage("bg", { content: "hi" });
    await tick();
    const cb = chunkCbs[cbIndex];
    expect(cb).toBeDefined();
    const requestId = String((promptArgs as { requestId: string }).requestId);

    snapshotCalls = 0;
    cb!({
      payload: [
        threadEvent("bg", 1, { type: "agent_start" }),
        { i: null, l: JSON.stringify({ id: requestId, chunk: { type: "finish" } }) },
      ],
    });
    await tick();
    await tick();
    // dispatch 在没有 listener 时本来就会早退；快照请求不应先发生
    expect(snapshotCalls).toBe(0);
  });

  test("有 base 的 agent_start 刷新走 afterSeq 增量", async () => {
    const full = {
      metadata: { id: "s1", status: "running" },
      messages: [
        { role: "user", content: "hi", __seq: 1, timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "a" }],
          api: "x",
          provider: "p",
          model: "m",
          usage: {},
          stopReason: "stop",
          __seq: 2,
          timestamp: 2,
        },
      ],
      lastSeq: 2,
      seq: 3,
    };
    const delta = {
      metadata: { id: "s1", status: "running" },
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "b" }],
          api: "x",
          provider: "p",
          model: "m",
          usage: {},
          stopReason: "toolUse",
          __seq: 3,
          timestamp: 3,
        },
      ],
      incremental: true,
      afterSeq: 2,
      baseSeq: 2,
      lastSeq: 3,
      seq: 4,
    };
    snapshotPlan = (payload) => ({
      type: "thread_snapshot",
      snapshot: payload.afterSeq === undefined ? full : delta,
    });
    const observer = { begin: () => {}, settle: () => {} };
    const client = new DesktopPiClient(observer);
    const cbIndex = chunkCbs.length;
    const events: PiClientEvent[] = [];
    client.subscribe("s1", (e) => events.push(e));
    await tick(); // 订阅首帧：全量，播种 base=2
    expect(snapshotCalls).toBe(1);
    expect(snapshotPayloads[0]?.afterSeq).toBeUndefined();

    chunkCbs[cbIndex]?.({
      payload: [threadEvent("s1", 10, { type: "agent_start" })],
    });
    await tick();
    await tick();
    expect(snapshotCalls).toBe(2);
    expect(snapshotPayloads[1]?.afterSeq).toBe(2);
    const snap = events.filter((e) => e.type === "snapshot").at(-1) as Extract<
      PiClientEvent,
      { type: "snapshot" }
    >;
    expect(snap.snapshot.incremental).toBe(true);
    expect(snap.snapshot.messages).toHaveLength(1);
    expect((snap.snapshot.messages[0] as { __seq?: number }).__seq).toBe(3);
  });

  test("末尾是压缩检查点行时，增量 base 取最大 seq（不能被 lastSeq 拖回消息 seq）", async () => {
    const full = {
      metadata: { id: "s1", status: "running" },
      messages: [
        { role: "user", content: "hi", __seq: 1, timestamp: 1 },
        {
          role: "assistant",
          content: [{ type: "text", text: "a" }],
          api: "x",
          provider: "p",
          model: "m",
          usage: {},
          stopReason: "stop",
          __seq: 2,
          timestamp: 2,
        },
        {
          role: "compactionSummary",
          summary: "s",
          tokensBefore: 10,
          timestamp: 3,
          __seq: 3,
        },
      ],
      lastSeq: 2,
      seq: 4,
    };
    snapshotPlan = (payload) => {
      if (payload.afterSeq === undefined) {
        return { type: "thread_snapshot", snapshot: full };
      }
      return {
        type: "thread_snapshot",
        snapshot: {
          metadata: { id: "s1", status: "running" },
          messages: [],
          incremental: true,
          afterSeq: 3,
          baseSeq: 3,
          lastSeq: 3,
          seq: 5,
        },
      };
    };
    const observer = { begin: () => {}, settle: () => {} };
    const client = new DesktopPiClient(observer);
    const cbIndex = chunkCbs.length;
    const events: PiClientEvent[] = [];
    client.subscribe("s1", (e) => events.push(e));
    await tick();
    expect(events.length).toBeGreaterThan(0);
    chunkCbs[cbIndex]?.({
      payload: [threadEvent("s1", 10, { type: "agent_start" })],
    });
    await tick();
    await tick();
    const after = snapshotPayloads.find((p) => p.afterSeq !== undefined);
    expect(after?.afterSeq).toBe(3);
  });

  test("分页会话的增量失配/全量刷新仍带 tail，不退回整份转录", async () => {
    const tailSnapshot = {
      metadata: { id: "s1", status: "idle" },
      messages: [{ role: "user", content: "tail", __seq: 10, timestamp: 1 }],
      firstSeq: 10,
      lastSeq: 10,
      hasMore: true,
      seq: 10,
    };
    snapshotPlan = (payload) => {
      // 增量请求 base 失效：服务端按 reset 回尾窗
      if (payload.afterSeq !== undefined) {
        return {
          type: "thread_snapshot",
          snapshot: {
            metadata: { id: "s1", status: "idle" },
            messages: [{ role: "user", content: "tail2", __seq: 11, timestamp: 2 }],
            firstSeq: 11,
            lastSeq: 11,
            hasMore: true,
            reset: true,
          },
        };
      }
      return { type: "thread_snapshot", snapshot: tailSnapshot };
    };
    const observer = { begin: () => {}, settle: () => {} };
    const client = new DesktopPiClient(observer);
    await client.getThread("s1", { tail: 24 });
    snapshotPayloads.length = 0;
    const cbIndex = chunkCbs.length;
    client.subscribe("s1", () => {}, { includeSnapshot: false });
    await tick();
    chunkCbs[cbIndex]?.({
      payload: [threadEvent("s1", 20, { type: "agent_start" })],
    });
    await tick();
    await tick();
    const deltaReq = snapshotPayloads.find((p) => p.afterSeq !== undefined);
    expect(deltaReq).toMatchObject({ afterSeq: 10, tail: 24, alignTurnStart: true });
    // 强制全量（换代/重置）也带 tail，不拉整份转录
    snapshotPayloads.length = 0;
    await (client as unknown as { refreshNow(id: string, opts: { force: boolean; full: boolean }): Promise<boolean> }).refreshNow(
      "s1",
      { force: true, full: true },
    );
    const fullReq = snapshotPayloads.find((p) => p.afterSeq === undefined);
    expect(fullReq).toMatchObject({ tail: 24, alignTurnStart: true });
  });

  test("getThread tail 分页载荷与 getThreadPage 不污染增量 base", async () => {
    const tailSnapshot = {
      metadata: { id: "s1", status: "idle" },
      messages: [
        { role: "user", content: "u100", __seq: 100, timestamp: 1 },
        { role: "assistant", content: [{ type: "text", text: "a101" }], __seq: 101, timestamp: 2 },
      ],
      firstSeq: 100,
      lastSeq: 101,
      hasMore: true,
      seq: 101,
    };
    const pageSnapshot = {
      metadata: { id: "s1", status: "idle" },
      messages: [{ role: "user", content: "u80", __seq: 80, timestamp: 0 }],
      firstSeq: 80,
      lastSeq: 80,
      hasMore: true,
    };
    snapshotPlan = (payload) => {
      if (payload.beforeSeq !== undefined) {
        return { type: "thread_snapshot", snapshot: pageSnapshot };
      }
      if (payload.afterSeq !== undefined) {
        return {
          type: "thread_snapshot",
          snapshot: {
            metadata: { id: "s1", status: "running" },
            messages: [{ role: "user", content: "u102", __seq: 102, timestamp: 3 }],
            incremental: true,
            afterSeq: 101,
            baseSeq: 101,
            lastSeq: 102,
          },
        };
      }
      return { type: "thread_snapshot", snapshot: tailSnapshot };
    };
    const observer = { begin: () => {}, settle: () => {} };
    const client = new DesktopPiClient(observer);
    await client.getThread("s1", { tail: 48 });
    expect(snapshotPayloads[0]).toMatchObject({ tail: 48, alignTurnStart: true });
    await client.getThreadPage("s1", { beforeSeq: 100, tail: 48 });
    expect(snapshotPayloads[1]).toMatchObject({
      beforeSeq: 100,
      tail: 48,
      alignTurnStart: true,
    });
    // 旧页 lastSeq=80 绝不能把增量 base 从 101 改回 80
    const cbIndex = chunkCbs.length;
    client.subscribe("s1", () => {}, { includeSnapshot: false });
    await tick();
    chunkCbs[cbIndex]?.({
      payload: [threadEvent("s1", 10, { type: "agent_start" })],
    });
    await tick();
    await tick();
    const afterIdx = snapshotPayloads.findIndex((p) => p.afterSeq !== undefined);
    expect(afterIdx).toBeGreaterThanOrEqual(0);
    expect(snapshotPayloads[afterIdx]?.afterSeq).toBe(101);
  });

  test("onPromptEnd：finish/error 按 reqId 通知一次（乐观镜像兜底清理）", async () => {
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { client, feed } = subscribeAndSettle();
    await tick();
    const ended: string[] = [];
    const unsubscribe = client.onPromptEnd("s1", (id) => ended.push(id));

    await client.sendMessage("s1", { content: "hi" });
    const requestId = String((promptArgs as { requestId: string }).requestId);
    feed([{ i: null, l: JSON.stringify({ id: requestId, chunk: { type: "finish" } }) }]);
    expect(ended).toEqual([requestId]);

    // inflight 已摘：同一 reqId 的后续帧不再重复通知
    feed([{ i: null, l: JSON.stringify({ id: requestId, chunk: { type: "error" } }) }]);
    expect(ended).toEqual([requestId]);
    unsubscribe();
  });

  test("agent_end 收口 inflight 时补发 onPromptEnd（正常轮也走兜底）", async () => {
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { client, feed } = subscribeAndSettle();
    await tick();
    const ended: string[] = [];
    const unsubscribe = client.onPromptEnd("s1", (id) => ended.push(id));

    await client.sendMessage("s1", { content: "hi" });
    const requestId = String((promptArgs as { requestId: string }).requestId);
    // agent_end 先把 inflight 收口掉；随后的 finish 帧不会再重复通知
    feed([threadEvent("s1", 10, { type: "agent_end" })]);
    expect(ended).toEqual([requestId]);

    // 但 finish 帧仍必须触发收尾快照刷新（否则快照重建行如验收分隔线不出现）
    snapshotCalls = 0;
    feed([{ i: null, l: JSON.stringify({ id: requestId, chunk: { type: "finish" } }) }]);
    await tick();
    expect(ended).toEqual([requestId]);
    expect(snapshotCalls).toBe(1);
    unsubscribe();
  });

  test("排队项派发：上一轮 agent_end 不误删在飞登记，start 仍能唤醒 onPromptStart", async () => {
    // 回归：queuedIds 若只从快照更新，轮中入队的 B 不在台账里 → 上一轮
    // agent_end 的 inflight 收口把 B 一起删掉 → B 派发时的 start 帧被忽略，
    // 排队消息起跑不上屏（压缩期间只有 marker、没有气泡）。
    snapshotReply = {
      type: "thread_snapshot",
      snapshot: {
        metadata: { id: "s1", status: "running", queuedMessages: [] },
        messages: [],
        seq: 5,
      },
    };
    const { client, feed } = subscribeAndSettle();
    await tick();
    const started: string[] = [];
    const unsubscribe = client.onPromptStart("s1", (id) => started.push(id));

    await client.sendMessage("s1", { content: "A" });
    const idA = String((promptArgs as { requestId: string }).requestId);
    await client.sendMessage("s1", { content: "B" });
    const idB = String((promptArgs as { requestId: string }).requestId);
    expect(idA).not.toBe(idB);

    // B 在 A 轮中入队：服务端只广播 queue_update，不发快照
    feed([
      threadEvent("s1", 10, {
        type: "queue_update",
        steering: [],
        followUp: [{ id: idB, content: "B" }],
      }),
    ]);
    // A 轮收尾：B 仍在队列，不得连它在飞登记一起收掉
    feed([threadEvent("s1", 11, { type: "agent_end" })]);
    // B 派发：队列清空快照在前、start 在后（与 sidecar 顺序一致）
    feed([
      threadEvent("s1", 12, {
        type: "queue_update",
        steering: [],
        followUp: [],
      }),
    ]);
    feed([{ i: null, l: JSON.stringify({ id: idB, chunk: { type: "start" } }) }]);
    expect(started).toEqual([idB]);
    unsubscribe();
  });
});

describe("DesktopPiClient 交互卡旁路（4b）", () => {
  beforeEach(() => resetInteractionsForTest());

  /** 构造旁路 chunk 行（带 sessionId：拦截按会话喂 pi-interactions 台账） */
  const chunkLine = (sessionId: string, type: string, data: unknown): WireLine => ({
    i: null,
    l: JSON.stringify({ id: "req-x", chunk: { type, data }, sessionId }),
  });

  test("data-toolApproval / data-question 进卡且不进消息流", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    feed([
      chunkLine("s1", "data-toolApproval", {
        approvalId: "ap1",
        toolCallId: "t1",
        toolName: "bash",
        input: { command: "ls" },
      }),
      chunkLine("s1", "data-question", {
        questionId: "q1",
        questions: [{ title: "用哪个方案?" }],
      }),
    ]);
    expect(pendingApprovalsForTest("s1")).toHaveLength(1);
    expect(pendingApprovalsForTest("s1")[0]?.toolName).toBe("bash");
    expect(pendingQuestionsForTest("s1")).toHaveLength(1);
    expect(pendingQuestionsForTest("s1")[0]?.questions[0]?.title).toBe("用哪个方案?");
    // 旁路 chunk 不产生 PiClientEvent（不进消息流）
    expect(events).toHaveLength(0);
  });

  test("data-interactionResolved 关单卡；agent_end 清空残留", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    feed([
      chunkLine("s1", "data-toolApproval", { approvalId: "ap1", toolName: "bash" }),
      chunkLine("s1", "data-toolApproval", { approvalId: "ap2", toolName: "edit" }),
    ]);
    expect(pendingApprovalsForTest("s1")).toHaveLength(2);

    feed([chunkLine("s1", "data-interactionResolved", { interactionId: "ap1" })]);
    const rest = pendingApprovalsForTest("s1");
    expect(rest).toHaveLength(1);
    expect(rest[0]?.approvalId).toBe("ap2");

    // agent_end 兜底出口：残留（abort/异常未结算的）整线程清空
    feed([threadEvent("s1", 30, { type: "agent_end" })]);
    expect(pendingApprovalsForTest("s1")).toHaveLength(0);
    expect(pendingQuestionsForTest("s1")).toHaveLength(0);
    expect(events.at(-1)?.type).toBe("agent_end");
  });

  test("data-planningState 进模式 store 且不进消息流（4d）", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    feed([
      chunkLine("s1", "data-planningState", {
        mode: "plan",
        planning: "inactive",
        approvalLevel: "ask",
      }),
    ]);
    expect(sessionModeSnapshot("s1").mode).toBe("plan");
    expect(events).toHaveLength(0);
  });

  test("data-goal-state 进目标 store 且不进消息流", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { events, feed } = subscribeAndSettle();
    await tick();
    events.length = 0;

    const goal = {
      id: "g1",
      objective: "把 README 补全",
      status: "active",
      statusLine: "第 3/300 轮",
      turnCount: 3,
      maxAutoTurns: 25,
      tokensUsed: 128_000,
      startedAt: 1,
      updatedAt: 2,
    };
    feed([chunkLine("s1", "data-goal-state", { goal })]);
    expect(goalSnapshotForTest("s1").goal?.objective).toBe("把 README 补全");
    expect(goalSnapshotForTest("s1").goal?.turnCount).toBe(3);
    expect(events).toHaveLength(0);

    // goal: null 是「清除」帧：条必须真的收起来，而不是留着上一次的旧目标
    feed([chunkLine("s1", "data-goal-state", { goal: null })]);
    expect(goalSnapshotForTest("s1").goal).toBeNull();

    // 形状不完整的目标整条丢弃（loose 协议的脏数据兜底）
    feed([chunkLine("s1", "data-goal-state", { goal: { id: "g2" } })]);
    expect(goalSnapshotForTest("s1").goal).toBeNull();
  });
});

describe("DesktopPiClient 完成提醒（缺口3）", () => {
  test("agent_end 收尾定调：completed/error 提醒，aborted 只发 stopped 状态信号", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const { client, feed } = subscribeAndSettle();
    await tick();

    const got: string[] = [];
    const un = subscribeAgentEvents((e) => {
      const d = (e.data ?? {}) as { prompt?: string; message?: string };
      got.push(`${e.name}:${d.prompt ?? d.message ?? ""}`);
    });

    // 本实例发起的会话：发送 → agent.turn.started（过程态，桌宠工作态信号）；
    // 完成 → agent.turn.completed 带最近 prompt 正文
    await client.sendMessage("s1", { content: "帮我跑个构建" });
    feed([threadEvent("s1", 40, { type: "agent_end", stopReason: "stop" })]);
    expect(got).toEqual(["agent.turn.started:", "agent.turn.completed:帮我跑个构建"]);

    // 用户主动停止（stopReason aborted）：不提醒（旧链路 sawAborted 语义），
    // 但发 agent.turn.stopped——"工作中"态的消费者（桌宠）要靠它退出忙碌
    feed([threadEvent("s1", 41, { type: "agent_end", stopReason: "aborted" })]);
    expect(got).toEqual(["agent.turn.started:", "agent.turn.completed:帮我跑个构建", "agent.turn.stopped:"]);

    // 出错收尾：agent.turn.error 带错误正文
    feed([
      threadEvent("s1", 42, {
        type: "agent_end",
        stopReason: "error",
        errorMessage: "boom",
      }),
    ]);
    expect(got).toEqual([
      "agent.turn.started:",
      "agent.turn.completed:帮我跑个构建",
      "agent.turn.stopped:",
      "agent.turn.error:boom",
    ]);

    // 外来会话（automation/他窗发起，本实例从未 sendMessage）：不提醒
    feed([threadEvent("sid-auto", 43, { type: "agent_end" })]);
    expect(got).toHaveLength(4);

    un();
  });
});

describe("DesktopPiClient 检查点卡观察（缺口2）", () => {
  test("agent_start→begin / agent_end→settle；旁路会话不跟踪", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const calls: string[] = [];
    const observer = {
      begin: (sid: string) => calls.push(`begin:${sid}`),
      settle: (sid: string) => calls.push(`settle:${sid}`),
    };
    const events: PiClientEvent[] = [];
    const cbIndex = chunkCbs.length;
    const client = new DesktopPiClient(observer);
    client.subscribe("s1", (e) => events.push(e));
    const feed = (lines: WireLine[]) => chunkCbs[cbIndex]?.({ payload: lines });
    await tick(); // 快照先行

    feed([
      threadEvent("s1", 50, { type: "agent_start" }),
      threadEvent("s1", 51, { type: "agent_end", stopReason: "stop" }),
      // 旁路会话（subagent/automation）：无订阅者、本实例也未发起过 prompt
      // → 不做影子仓库快照
      threadEvent("sid-subagent", 52, { type: "agent_start" }),
      threadEvent("sid-subagent", 53, { type: "agent_end", stopReason: "stop" }),
    ]);
    expect(calls).toEqual(["begin:s1", "settle:s1"]);
    // agent_start 拉快照（排队项派发即见）：订阅首帧 1 次 + agent_start 1 次；
    // 旁路会话的 agent_start 不拉
    await tick();
    expect(snapshotCalls).toBe(2);
  });

  test("agent_start 帧内 turnId 为权威值（本实例旧 sessionTurn 不串轮）", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const beginTurnIds: Array<string | null> = [];
    const observer = {
      begin: (_sid: string, turnId: string | null = null) =>
        beginTurnIds.push(turnId),
      settle: () => {},
    };
    const cbIndex = chunkCbs.length;
    const client = new DesktopPiClient(observer);
    client.subscribe("s1", () => {});
    const feed = (lines: WireLine[]) => chunkCbs[cbIndex]?.({ payload: lines });
    await tick();
    const { getLiveTurnId } = await import("@/lib/pi/pi-runtime/pi-client-base");

    // 旧轮（本实例最后发起的 prompt）残留：多窗口/HMR 残留实例的 sessionTurn
    await client.sendMessage("s1", { content: "old", requestId: "pi-old" });
    expect(getLiveTurnId("s1")).toBe("pi-old");

    // 新轮由别的实例/窗口发起：帧内 turnId 才是本轮真实 turnId
    feed([
      threadEvent("s1", 60, {
        type: "agent_start",
        turnId: "pi-wire-new",
      }),
    ]);
    expect(beginTurnIds).toEqual(["pi-wire-new"]);
    // 活跃轮台账同步纠偏（产物卡活跃轮回退同源）
    expect(getLiveTurnId("s1")).toBe("pi-wire-new");
  });

  test("agent_start 缺 turnId（旧 sidecar）回落本实例 sessionTurn", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("x") };
    const beginTurnIds: Array<string | null> = [];
    const observer = {
      begin: (_sid: string, turnId: string | null = null) =>
        beginTurnIds.push(turnId),
      settle: () => {},
    };
    const cbIndex = chunkCbs.length;
    const client = new DesktopPiClient(observer);
    client.subscribe("s1", () => {});
    const feed = (lines: WireLine[]) => chunkCbs[cbIndex]?.({ payload: lines });
    await tick();
    await client.sendMessage("s1", { content: "legacy", requestId: "pi-legacy" });
    feed([threadEvent("s1", 61, { type: "agent_start" })]);
    expect(beginTurnIds).toEqual(["pi-legacy"]);
  });
});

describe("DesktopPiClient worktree 执行目录", () => {
  test("会话绑定目录优先于当前界面选中的其他项目", async () => {
    const { piSessionCwdMap } = await import("@/lib/pi/pi-thread-adapter");
    const { setWorkspace, clearWorkspace } = await import("@/lib/workspace/workspace-store");
    const client = new DesktopPiClient();
    piSessionCwdMap.set("isolated-session", "/managed/wt-task");
    setWorkspace("/different-project");
    try {
      await client.sendMessage("isolated-session", { content: "continue" });
      expect(promptArgs?.cwd).toBe("/managed/wt-task");
    } finally {
      piSessionCwdMap.delete("isolated-session");
      clearWorkspace();
    }
  });
});

describe("DesktopPiClient composer file parts 附件透传（迁移缺口修复）", () => {
  type Att = { name: string; mimeType: string; data?: string; path?: string };
  const sentAttachments = (): Att[] =>
    (promptArgs as unknown as { attachments: Att[] }).attachments;

  test("file:// 对话框直选：文档/图片走 path 载荷零拷贝，与内联图片合并", async () => {
    promptArgs = null;
    const client = new DesktopPiClient();
    await client.sendMessage("s1", {
      content: "看下这份文档",
      attachments: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
      files: [
        {
          data: "file:///Users/demo/report.pdf",
          mimeType: "application/pdf",
          filename: "report.pdf",
        },
        {
          data: "file:///Users/demo/pic.png",
          mimeType: "image/png",
          filename: "pic.png",
        },
      ],
    });
    expect(promptArgs).not.toBeNull();
    expect(sentAttachments()).toEqual([
      // 内联图片（image part → data 载荷）在前
      { name: "image-0.png", mimeType: "image/png", data: "AAAA" },
      // file parts → path 载荷（旧链路 extractPromptAttachments 裁决）
      {
        name: "report.pdf",
        mimeType: "application/pdf",
        path: "/Users/demo/report.pdf",
      },
      { name: "pic.png", mimeType: "image/png", path: "/Users/demo/pic.png" },
    ]);
  });

  test("裸 base64（assistant-ui 非 url 约定）包成 data: URL 走内联载荷", async () => {
    promptArgs = null;
    const client = new DesktopPiClient();
    // bun 环境无 window → isDesktop()=false → 文档内联回退（data 载荷）
    await client.sendMessage("s1", {
      content: "数据在这",
      files: [
        { data: "aGVsbG8=", mimeType: "text/csv", filename: "rows.csv" },
      ],
    });
    expect(sentAttachments()).toEqual([
      { name: "rows.csv", mimeType: "text/csv", data: "aGVsbG8=" },
    ]);
  });

  test("无附件时 attachments 为 null（prompt 帧不带字段语义不变）", async () => {
    promptArgs = null;
    const client = new DesktopPiClient();
    await client.sendMessage("s1", { content: "纯文本" });
    expect(promptArgs).not.toBeNull();
    expect((promptArgs as unknown as Record<string, unknown>).attachments).toBeNull();
  });

  test("prompt 载荷带 nativeEvents=true（sidecar 据此跳过 legacy token chunk）", async () => {
    promptArgs = null;
    const client = new DesktopPiClient();
    await client.sendMessage("s1", { content: "纯文本" });
    expect((promptArgs as unknown as Record<string, unknown>).nativeEvents).toBe(true);
  });
});

describe("DesktopPiClient 快照装载耗时播种（症状1）", () => {
  /** 两轮历史转录：行带 __seq + timestamp（sidecar thread_snapshot 透传形状） */
  const historySnapshot = () => ({
    metadata: { id: "s1", status: "idle" },
    messages: [
      { role: "user", content: "第一问", __seq: 3, timestamp: 1_000 },
      {
        role: "assistant",
        content: [{ type: "text", text: "答一" }],
        api: "x",
        provider: "p",
        model: "m",
        usage: {},
        stopReason: "stop",
        __seq: 4,
        timestamp: 6_000,
      },
      { role: "user", content: "第二问", __seq: 7, timestamp: 20_000 },
      {
        role: "assistant",
        content: [{ type: "text", text: "答二" }],
        api: "x",
        provider: "p",
        model: "m",
        usage: {},
        stopReason: "stop",
        __seq: 8,
        timestamp: 23_000,
      },
    ],
    seq: 9,
  });

  beforeEach(() => __resetTurnStoresForTests());

  test("订阅首帧快照把每轮 user→末条时间戳播种进台账", async () => {
    snapshotReply = { type: "thread_snapshot", snapshot: historySnapshot() };
    subscribeAndSettle();
    await tick();
    // 轮次键 = 投影稳定 id pi-msg:${user行seq}，与 turnKey 同值
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toEqual({
      start: 1_000,
      end: 6_000,
    });
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:7"))).toEqual({
      start: 20_000,
      end: 23_000,
    });
  });

  test("冷读 getThread 也播种（空闲线程从不 connect/派发——刷新后时长缺失根因）", async () => {
    // 刷新/切会话后线程是空闲态：usePiRuntime 只走 controller.load()→getThread
    // 冷读，不 connect→不订阅→dispatch 永不执行。播种必须发生在 fetchSnapshot
    // 汇聚点，否则台账全空、摘要行退回「X 条较早消息」。
    __resetTurnStoresForTests();
    snapshotReply = { type: "thread_snapshot", snapshot: historySnapshot() };
    const client = new DesktopPiClient();
    await client.getThread("s1");
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toEqual({
      start: 1_000,
      end: 6_000,
    });
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:7"))).toEqual({
      start: 20_000,
      end: 23_000,
    });
  });

  test("live:true 轮（本窗口计时中）不被播种覆盖", async () => {
    __resetTurnStoresForTests();
    const key = scopedTurnKey("s1", "pi-msg:3");
    noteTurnStart(key, 88_000); // 本窗口盯着跑：live:true + Date.now 起点
    snapshotReply = { type: "thread_snapshot", snapshot: historySnapshot() };
    subscribeAndSettle();
    await tick();
    expect(getTurnTiming(key)).toEqual({ start: 88_000, live: true });
    // 同快照里的另一轮（无 live 标记）正常播种
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:7"))).toEqual({
      start: 20_000,
      end: 23_000,
    });
  });

  test("无 __seq 的 user 行跳过播种，且不污染后续有 seq 轮", async () => {
    const snap = historySnapshot();
    // 模拟旧 sidecar 未透传 seq：首轮锚缺失
    delete (snap.messages[0] as Record<string, unknown>).__seq;
    snapshotReply = { type: "thread_snapshot", snapshot: snap };
    subscribeAndSettle();
    await tick();
    // 缺失锚的轮不写台账（pi-msg:undefined 不是合法键，等价于无任何播种）
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toBeUndefined();
    // 后续带 seq 的轮不受影响，起点仍是它自己的 user 行
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:7"))).toEqual({
      start: 20_000,
      end: 23_000,
    });
  });

  test("重复派发同一快照不产生新写入（等值跳过防 notify 风暴）", async () => {
    snapshotReply = { type: "thread_snapshot", snapshot: historySnapshot() };
    const { client } = subscribeAndSettle();
    await tick();
    const first = getTurnTiming(scopedTurnKey("s1", "pi-msg:3"));
    expect(first).toEqual({ start: 1_000, end: 6_000 });
    // 二次订阅强制重拉快照 → 同一数据再次播种：等值跳过不 set，
    // 台账条目保持原对象引用（若被覆盖会换成新对象）
    client.subscribe("s1", () => {});
    await tick();
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toBe(first);
  });

  test("权威 turnTimings 覆盖时间戳推导（中止轮也能拿到耗时）", async () => {
    const snap = historySnapshot();
    Object.assign(snap.metadata, {
      turnTimings: [
        { anchorSeq: 3, startedAt: 500, endedAt: 9_000 },
        { anchorSeq: 7, startedAt: 19_000, endedAt: 21_000, interrupted: true },
      ],
    });
    snapshotReply = { type: "thread_snapshot", snapshot: snap };
    subscribeAndSettle();
    await tick();
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toEqual({
      start: 500,
      end: 9_000,
      authoritative: true,
    });
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:7"))).toEqual({
      start: 19_000,
      end: 21_000,
      authoritative: true,
      interrupted: true,
    });
  });

  test("权威 firstResponseAt 优先作为耗时起点（不含连接中等待）", async () => {
    const snap = historySnapshot();
    Object.assign(snap.metadata, {
      turnTimings: [
        { anchorSeq: 3, startedAt: 500, firstResponseAt: 6_500, endedAt: 9_000 },
      ],
    });
    snapshotReply = { type: "thread_snapshot", snapshot: snap };
    subscribeAndSettle();
    await tick();
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toEqual({
      start: 6_500,
      end: 9_000,
      authoritative: true,
    });
  });

  test("在飞轮只有 user 行时不预记开始（等首条 AI 内容打点）", async () => {
    snapshotReply = {
      type: "thread_snapshot",
      snapshot: {
        metadata: { id: "s1", status: "running" },
        messages: [{ role: "user", content: "hi", __seq: 3, timestamp: 1_000 }],
        seq: 9,
      },
    };
    subscribeAndSettle();
    await tick();
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toBeUndefined();
  });

  test("在飞轮已出现内容时起点取首条 assistant 时间戳", async () => {
    snapshotReply = {
      type: "thread_snapshot",
      snapshot: {
        metadata: { id: "s1", status: "running" },
        messages: [
          { role: "user", content: "hi", __seq: 3, timestamp: 1_000 },
          {
            role: "assistant",
            content: [{ type: "text", text: "Hel" }],
            api: "x",
            provider: "p",
            model: "m",
            usage: {},
            stopReason: "stop",
            __seq: 4,
            timestamp: 4_000,
          },
        ],
        seq: 9,
      },
    };
    subscribeAndSettle();
    await tick();
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:3"))).toEqual({
      start: 4_000,
      end: 4_000,
    });
  });

  test("旧形状快照（无 turnTimings）不把权威工时改回时间戳推导值", async () => {
    const snap = historySnapshot();
    Object.assign(snap.metadata, {
      turnTimings: [{ anchorSeq: 3, startedAt: 500, endedAt: 9_000 }],
    });
    snapshotReply = { type: "thread_snapshot", snapshot: snap };
    const { client } = subscribeAndSettle();
    await tick();
    const key = scopedTurnKey("s1", "pi-msg:3");
    expect(getTurnTiming(key)).toEqual({
      start: 500,
      end: 9_000,
      authoritative: true,
    });

    // 旧 sidecar/分页窗不带 turnTimings：时间戳兜底必须让位给权威值
    snapshotReply = { type: "thread_snapshot", snapshot: historySnapshot() };
    client.subscribe("s1", () => {});
    await tick();
    expect(getTurnTiming(key)).toEqual({
      start: 500,
      end: 9_000,
      authoritative: true,
    });
  });

  test("运行中的权威条目只校正开始，不清本地已补记的结束", async () => {
    const key = scopedTurnKey("s1", "pi-msg:7");
    noteTurnStart(key, 1_000);
    noteTurnEnd(key, 6_000);
    const snap = historySnapshot();
    Object.assign(snap.metadata, {
      status: "running",
      turnTimings: [{ anchorSeq: 7, startedAt: 500 }],
    });
    snapshotReply = { type: "thread_snapshot", snapshot: snap };
    subscribeAndSettle();
    await tick();
    expect(getTurnTiming(key)).toEqual({ start: 500, end: 6_000, live: true });
  });

  test("运行中且尚无助手行：权威开始优先于 user 行时间戳", async () => {
    const snap = {
      metadata: {
        id: "s1",
        status: "running",
        turnTimings: [{ anchorSeq: 1, startedAt: 900 }],
      },
      messages: [{ role: "user", content: "hi", __seq: 1, timestamp: 1_000 }],
      seq: 1,
    };
    snapshotReply = { type: "thread_snapshot", snapshot: snap };
    const client = new DesktopPiClient();
    await client.getThread("s1");
    expect(getTurnTiming(scopedTurnKey("s1", "pi-msg:1"))).toEqual({
      start: 900,
      live: true,
      authoritative: true,
    });
  });
});

describe("DesktopPiClient 会话标题实时回流（session_info_changed）", () => {
  test("智能标题/改名落到本地标题表，顶栏与侧边栏不必等整表 reload", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("hi") };
    const { feed } = subscribeAndSettle();
    await tick();

    const seen: (string | undefined)[] = [];
    const un = subscribeThreadTitles(() => {
      seen.push(getThreadTitle("sid-title"));
    });
    feed([
      threadEvent("sid-title", 90, {
        type: "session_info_changed",
        name: "日常问候",
      }),
    ]);
    expect(getThreadTitle("sid-title")).toBe("日常问候");
    expect(seen).toEqual(["日常问候"]);

    // 无 name = 该会话回到无标题（清表项，渲染回落列表快照）
    feed([threadEvent("sid-title", 91, { type: "session_info_changed" })]);
    expect(getThreadTitle("sid-title")).toBeUndefined();
    un();
  });

  test("本窗口无订阅者的会话同样生效（后台定时任务改名）", async () => {
    snapshotCalls = 0;
    snapshotReply = { type: "thread_snapshot", snapshot: runningSnapshot("hi") };
    const { feed } = subscribeAndSettle(); // 只订阅 s1
    await tick();

    feed([
      threadEvent("sid-auto", 92, {
        type: "session_info_changed",
        name: "夜间巡检",
      }),
    ]);
    expect(getThreadTitle("sid-auto")).toBe("夜间巡检");
  });
});

describe("DesktopPiClient deleteThread 启动回切指针清扫", () => {
  test("删除即作废该会话的在飞登记（防重启回切复活幽灵「新对话」）", async () => {
    const { piResumableStorage } = await import("@/lib/pi/pi-resume-storage");
    piResumableStorage.setStreamId("req-del", "__LOCALID_draft", "sess-del");
    expect(piResumableStorage.getStreamId("sess-del")).toBe("req-del");

    const client = new DesktopPiClient();
    await client.deleteThread("sess-del");

    expect(piResumableStorage.getStreamId("sess-del")).toBeNull();
    expect(piResumableStorage.peekEntries()).toEqual([]);
  });
});

describe("DesktopPiClient 崩溃恢复的补快照", () => {
  test("run_resume 受理后补播权威快照：运行态不停在 idle（重启回切回归）", async () => {
    // 复现时序：冷读快照 = idle + pendingRun(auto) → maybeAutoResume 发出
    // run_resume → 受理后 agent_start 可能先于本端订阅建立而丢失 → 若不补拉
    // 快照，runStatus 永远停在 idle（侧边栏在转、输入框却是「发送」）。
    snapshotCalls = 0;
    resumeCalls = 0;
    snapshotReply = (call: number) =>
      call === 1
        ? {
            type: "thread_snapshot",
            snapshot: {
              metadata: {
                id: "s1",
                status: "idle",
                pendingRun: { runId: "run-1", recovery: "auto" },
              },
              messages: [],
              seq: 1,
            },
          }
        : call === 2
          ? // 应答早于派发：这一次快照可能仍是 idle，必须继续重试
            {
              type: "thread_snapshot",
              snapshot: {
                metadata: { id: "s1", status: "idle" },
                messages: [],
                seq: 2,
              },
            }
          : // 派发已生效：sidecar 在跑
            { type: "thread_snapshot", snapshot: runningSnapshot("recovered") };

    const events: PiClientEvent[] = [];
    const cbIndex = chunkCbs.length;
    void cbIndex;
    const client = new DesktopPiClient();
    client.subscribe("s1", (e) => events.push(e));

    // 等第一份快照 → run_resume → 有界重试（0/100/300ms）直到快照 running
    await new Promise((r) => setTimeout(r, 600));

    expect(resumeCalls).toBe(1);
    expect(snapshotCalls).toBeGreaterThanOrEqual(3);
    const snapshots = events.filter(
      (e): e is Extract<PiClientEvent, { type: "snapshot" }> => e.type === "snapshot",
    );
    expect(snapshots.at(-1)?.snapshot.metadata.status).toBe("running");
  });
});

describe("DesktopPiClient 崩溃恢复拒绝路径", () => {
  test("恢复被拒绝时不补快照，避免与同一 pendingRun 形成循环", async () => {
    snapshotCalls = 0;
    resumeCalls = 0;
    snapshotReply = () => ({
      type: "thread_snapshot",
      snapshot: {
        metadata: {
          id: "s1",
          status: "idle",
          pendingRun: { runId: "run-1", recovery: "auto" },
        },
        messages: [],
        seq: 1,
      },
    });
    resumeReply = { type: "run_resume", result: "not_recoverable" };

    const client = new DesktopPiClient();
    client.subscribe("s1", () => {});
    for (let i = 0; i < 6; i += 1) await tick();

    // 拒绝后去重键被删（允许将来重试），但这一次不能补快照形成循环
    expect(resumeCalls).toBe(1);
    expect(snapshotCalls).toBe(1);
  });
});

describe("DesktopPiClient 补快照的水位保护", () => {
  test("running 但 seq 落后的快照不派发，避免回退已流式的内容", async () => {
    snapshotCalls = 0;
    resumeCalls = 0;
    resumeReply = { type: "run_resume", result: "started" };
    snapshotReply = (call: number) =>
      call === 1
        ? {
            type: "thread_snapshot",
            snapshot: {
              metadata: {
                id: "s1",
                status: "idle",
                pendingRun: { runId: "run-1", recovery: "auto" },
              },
              messages: [],
              seq: 1,
            },
          }
        : {
            type: "thread_snapshot",
            snapshot: {
              ...runningSnapshot("stale"),
              seq: 0,
            },
          };

    const events: PiClientEvent[] = [];
    const client = new DesktopPiClient();
    client.subscribe("s1", (e) => events.push(e));
    await new Promise((r) => setTimeout(r, 600));

    expect(resumeCalls).toBe(1);
    // 只有最初那份 idle 快照被派发；running 但 seq=0 的陈旧快照不能覆盖
    const snapshots = events.filter((e) => e.type === "snapshot");
    expect(snapshots).toHaveLength(1);
  });
});

describe("DesktopPiClient 补快照的无 seq 快照", () => {
  test("无 seq 的 running 快照视为新鲜（冷读语义），照常派发", async () => {
    // 协议语义（event-seq.ts）：快照不带 seq = 冷读未盖章，前端应跳过去重。
    // 水位保护若把 undefined 当 0，会把新鲜快照误判为陈旧而永远不派发。
    snapshotCalls = 0;
    resumeCalls = 0;
    resumeReply = { type: "run_resume", result: "started" };
    snapshotReply = (call: number) =>
      call === 1
        ? {
            type: "thread_snapshot",
            snapshot: {
              metadata: {
                id: "s1",
                status: "idle",
                pendingRun: { runId: "run-1", recovery: "auto" },
              },
              messages: [],
              seq: 1,
            },
          }
        : {
            type: "thread_snapshot",
            snapshot: {
              metadata: { id: "s1", status: "running" },
              messages: [
                { role: "user", content: "hi", timestamp: 1 },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "rec" }],
                  api: "x",
                  provider: "p",
                  model: "m",
                  usage: {},
                  stopReason: "stop",
                  timestamp: 2,
                },
              ],
              // 刻意不带 seq：冷读/未盖章形态
            },
          };

    const events: PiClientEvent[] = [];
    const client = new DesktopPiClient();
    client.subscribe("s1", (e) => events.push(e));
    await new Promise((r) => setTimeout(r, 600));

    const snapshots = events.filter((e) => e.type === "snapshot");
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    const last = snapshots.at(-1) as Extract<
      PiClientEvent,
      { type: "snapshot" }
    >;
    expect(last.snapshot.metadata.status).toBe("running");
  });
});

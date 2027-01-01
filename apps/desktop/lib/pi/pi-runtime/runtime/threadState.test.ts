import { describe, expect, it } from "bun:test";
import {
  createPiThreadState,
  prependOlderHistory,
  pruneSteerDeliveries,
  reducePiThreadState,
  type PiThreadState,
} from "./threadState";
import type {
  PiAssistantMessage,
  PiClientEvent,
  PiClientEventBody,
  PiThreadMetadata,
  PiThreadSnapshot,
  PiUserMessage,
} from "../types";

let seq = 0;
const ev = (body: PiClientEventBody, threadId = "t1"): PiClientEvent =>
  ({ ...body, threadId, seq: ++seq }) as PiClientEvent;

const assistant = (
  content: PiAssistantMessage["content"],
  overrides: Partial<PiAssistantMessage> = {},
): PiAssistantMessage => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 1,
  ...overrides,
});

const user = (text: string): PiUserMessage => ({
  role: "user",
  content: text,
  timestamp: 0,
});

const apply = (state: PiThreadState, ...events: PiClientEvent[]) =>
  events.reduce(reducePiThreadState, state);

describe("threadState", () => {
  it("starts empty/pending", () => {
    const s = createPiThreadState("t1");
    expect(s.messages).toEqual([]);
    expect(s.loadState).toBe("pending");
    expect(s.runStatus).toBe("idle");
  });

  it("applies a snapshot wholesale and marks loaded", () => {
    const snapshot: PiThreadSnapshot = {
      metadata: { id: "t1", title: "Hi", status: "idle" },
      messages: [user("hello"), assistant([{ type: "text", text: "hi" }])],
    };
    const s = apply(
      createPiThreadState("t1"),
      ev({ type: "snapshot", snapshot }),
    );
    expect(s.messages).toHaveLength(2);
    expect(s.metadata.title).toBe("Hi");
    expect(s.loadState).toBe("loaded");
  });

  it("incremental snapshot appends rows and keeps prefix object identity", () => {
    const u1 = { ...user("a"), __seq: 1 } as PiUserMessage;
    const a2 = {
      ...assistant([{ type: "text", text: "one" }]),
      __seq: 2,
    } as PiAssistantMessage;
    const s0 = apply(
      createPiThreadState("t1"),
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [u1, a2],
        },
      }),
    );
    const u3 = { ...user("b"), __seq: 3 } as PiUserMessage;
    const s1 = apply(
      s0,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [u3],
          incremental: true,
          afterSeq: 2,
          baseSeq: 2,
        },
      }),
    );
    expect(s1.messages).toHaveLength(3);
    // 前缀必须复用原对象：投影缓存的增量命中全靠这个身份
    expect(s1.messages[0]).toBe(s0.messages[0]);
    expect(s1.messages[1]).toBe(s0.messages[1]);
    expect((s1.messages[2] as { __seq?: number }).__seq).toBe(3);
  });

  it("incremental snapshot replaces a rewritten tail row", () => {
    const u1 = { ...user("a"), __seq: 1 } as PiUserMessage;
    const a2 = {
      ...assistant([{ type: "text", text: "old" }]),
      __seq: 2,
    } as PiAssistantMessage;
    const s0 = apply(
      createPiThreadState("t1"),
      ev({
        type: "snapshot",
        snapshot: { metadata: { id: "t1", status: "idle" }, messages: [u1, a2] },
      }),
    );
    const a2New = {
      ...assistant([{ type: "text", text: "new" }]),
      __seq: 2,
    } as PiAssistantMessage;
    const s1 = apply(
      s0,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [a2New],
          incremental: true,
          afterSeq: 1,
          baseSeq: 1,
        },
      }),
    );
    expect(s1.messages).toHaveLength(2);
    expect(s1.messages[0]).toBe(s0.messages[0]);
    expect((s1.messages[1] as PiAssistantMessage).content).toEqual([
      { type: "text", text: "new" },
    ]);
  });

  it("incremental snapshot rejects a discontinuous base without corrupting state", () => {
    const u1 = { ...user("a"), __seq: 1 } as PiUserMessage;
    const s0 = apply(
      createPiThreadState("t1"),
      ev({
        type: "snapshot",
        snapshot: { metadata: { id: "t1", status: "idle" }, messages: [u1] },
      }),
    );
    const u9 = { ...user("gap"), __seq: 9 } as PiUserMessage;
    const s1 = apply(
      s0,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "running" },
          messages: [u9],
          incremental: true,
          afterSeq: 5,
          baseSeq: 5,
        },
      }),
    );
    // reducer 拒绝错误合并（控制器层会 load(true) 全量自愈）：消息与运行态
    // 都不采用这份 delta，只推进事件水位
    expect(s1.messages).toBe(s0.messages);
    expect(s1.runStatus).toBe("idle");
  });

  it("incremental snapshot drops the unsequenced streaming tail only when rows arrive", () => {
    const u1 = { ...user("a"), __seq: 1 } as PiUserMessage;
    const partial = assistant([{ type: "text", text: "stream" }]);
    const s0 = apply(
      createPiThreadState("t1"),
      ev({
        type: "snapshot",
        snapshot: { metadata: { id: "t1", status: "running" }, messages: [u1] },
      }),
      ev({ type: "message_start", message: partial }),
    );
    const a2 = {
      ...assistant([{ type: "text", text: "final" }]),
      __seq: 2,
    } as PiAssistantMessage;
    const withRows = apply(
      s0,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "running" },
          messages: [a2],
          incremental: true,
          afterSeq: 1,
          baseSeq: 1,
        },
      }),
    );
    expect(withRows.messages).toHaveLength(2);
    expect((withRows.messages[1] as PiAssistantMessage).content).toEqual([
      { type: "text", text: "final" },
    ]);

    const empty = apply(
      s0,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "running" },
          messages: [],
          incremental: true,
          afterSeq: 1,
          baseSeq: 1,
        },
      }),
    );
    // 只更新 metadata 的空 delta 不清流式尾巴，避免画面闪断
    expect(empty.messages).toHaveLength(2);
    expect(empty.messages[1]).toBe(s0.messages[1]);
  });

  it("reset snapshot is treated as full replacement", () => {
    const u1 = { ...user("a"), __seq: 1 } as PiUserMessage;
    const s0 = apply(
      createPiThreadState("t1"),
      ev({
        type: "snapshot",
        snapshot: { metadata: { id: "t1", status: "idle" }, messages: [u1] },
      }),
    );
    const u9 = { ...user("reset"), __seq: 9 } as PiUserMessage;
    const s1 = apply(
      s0,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [u9],
          incremental: true,
          afterSeq: 5,
          baseSeq: 5,
          reset: true,
        },
      }),
    );
    expect(s1.messages).toHaveLength(1);
    expect((s1.messages[0] as { __seq?: number }).__seq).toBe(9);
  });

  it("streams an assistant message: start → update → end (in-place)", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({ type: "agent_start" }),
      ev({ type: "message_start", message: assistant([]) }),
    );
    expect(s.runStatus).toBe("running");
    expect(s.streamingMessageIndex).toBe(0);

    const partial = assistant([{ type: "text", text: "hel" }]);
    s = apply(
      s,
      ev({
        type: "message_update",
        message: partial,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "hel",
          partial,
        },
      }),
    );
    // replaced in place, not appended
    expect(s.messages).toHaveLength(1);
    expect((s.messages[0] as PiAssistantMessage).content).toEqual([
      { type: "text", text: "hel" },
    ]);

    const final = assistant([{ type: "text", text: "hello" }]);
    s = apply(s, ev({ type: "message_end", message: final }));
    expect(s.messages).toHaveLength(1);
    expect(s.streamingMessageIndex).toBeUndefined();
    expect((s.messages[0] as PiAssistantMessage).content).toEqual([
      { type: "text", text: "hello" },
    ]);
  });

  it("resumes the streaming pointer over a running snapshot that carries the in-flight partial", () => {
    // sidecar thread_snapshot 会把流式中的 partial（peekPartial）并成快照
    // 尾巴；若指针不复原，后续同一条消息的直播 update 会走无指针分支
    // append 第二份，投影并组后同 toolCallId 出现两份 part → 崩溃。
    const partial = assistant([
      { type: "toolCall", id: "call-1", name: "bash", arguments: {} },
    ]);
    let s = apply(
      createPiThreadState("t1"),
      ev({ type: "agent_start" }),
      ev({ type: "message_start", message: partial }),
    );
    expect(s.streamingMessageIndex).toBe(0);

    const snapshot: PiThreadSnapshot = {
      metadata: { id: "t1", status: "running" },
      messages: [user("hi"), partial],
    };
    s = apply(s, ev({ type: "snapshot", snapshot }));
    expect(s.streamingMessageIndex).toBe(1);

    const grown = assistant([
      {
        type: "toolCall",
        id: "call-1",
        name: "bash",
        arguments: { command: "ls" },
      },
    ]);
    s = apply(
      s,
      ev({
        type: "message_update",
        message: grown,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "",
          partial: grown,
        },
      }),
    );
    // 就地写回尾巴，不产生第二份同一 assistant
    expect(s.messages).toHaveLength(2);
    expect(s.messages[1]).toBe(grown);

    s = apply(s, ev({ type: "message_end", message: grown }));
    expect(s.messages).toHaveLength(2);
    expect(s.streamingMessageIndex).toBeUndefined();

    // 空闲快照没有流在飞：尾巴虽是 assistant 也不复原指针
    const settled: PiThreadSnapshot = {
      metadata: { id: "t1", status: "idle" },
      messages: [user("hi"), grown],
    };
    s = apply(s, ev({ type: "snapshot", snapshot: settled }));
    expect(s.streamingMessageIndex).toBeUndefined();
  });

  it("appends non-assistant messages without taking the streaming slot", () => {
    const s = apply(
      createPiThreadState("t1"),
      ev({ type: "message_start", message: user("hello") }),
    );
    expect(s.messages).toHaveLength(1);
    expect(s.streamingMessageIndex).toBeUndefined();
  });

  it("tracks tool execution lifecycle by toolCallId", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "tool_execution_start",
        toolCallId: "tc1",
        toolName: "bash",
        args: { command: "ls" },
      }),
    );
    expect(s.toolExecutions["tc1"]).toMatchObject({
      toolName: "bash",
      status: "running",
    });

    s = apply(
      s,
      ev({
        type: "tool_execution_update",
        toolCallId: "tc1",
        partialResult: { content: [{ type: "text", text: "file1\n" }] },
      }),
    );
    expect(s.toolExecutions["tc1"]?.partialResult).toEqual({
      content: [{ type: "text", text: "file1\n" }],
    });

    const usage = {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 30,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    s = apply(
      s,
      ev({
        type: "tool_execution_end",
        toolCallId: "tc1",
        result: {
          content: [{ type: "text", text: "file1\nfile2\n" }],
          usage,
          structuredContent: { ok: true },
        },
        isError: false,
        durationMs: 1234,
      }),
    );
    expect(s.toolExecutions["tc1"]).toMatchObject({
      status: "complete",
      durationMs: 1234,
      usage,
      structuredContent: { ok: true },
      completedAt: expect.any(Number),
    });
  });

  it("interleaves parallel tool executions independently", () => {
    const s = apply(
      createPiThreadState("t1"),
      ev({
        type: "tool_execution_start",
        toolCallId: "a",
        toolName: "bash",
        args: {},
      }),
      ev({
        type: "tool_execution_start",
        toolCallId: "b",
        toolName: "read",
        args: {},
      }),
      ev({
        type: "tool_execution_end",
        toolCallId: "b",
        result: {},
        isError: false,
      }),
    );
    expect(s.toolExecutions["a"]?.status).toBe("running");
    expect(s.toolExecutions["b"]?.status).toBe("complete");
  });

  it("clears the queue when a snapshot omits queuedMessages", () => {
    // Snapshots omit the field when nothing is queued, so missing ≠ "keep" —
    // otherwise a queue drained while disconnected would survive reconnect.
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "queue_update",
        steering: [{ id: "s1", content: "s1" }],
        followUp: [{ id: "f1", content: "f1" }],
      }),
    );
    expect(s.queue).toEqual({
      steering: [{ id: "s1", content: "s1" }],
      followUp: [{ id: "f1", content: "f1" }],
      paused: false,
    });
    s = apply(s, {
      type: "snapshot",
      snapshot: { metadata: { id: "t1", status: "idle" }, messages: [] },
      threadId: "t1",
      seq: 0,
    } as PiClientEvent);
    expect(s.queue).toEqual({ steering: [], followUp: [], paused: false });
  });

  it("keeps task-report source across a snapshot rebuild (queued rows stay tagged)", () => {
    // thread_snapshot 的 queuedMessages 是刷新/重连后的队列权威：报告条的
    // source 丢了，队列条会退回显示 [[task-report]] 哨兵正文
    const s = apply(createPiThreadState("t1"), {
      type: "snapshot",
      snapshot: {
        metadata: {
          id: "t1",
          status: "idle",
          queuedMessages: [
            {
              id: "task-report:abc:1",
              mode: "followUp",
              content: "[[task-report]] …",
              source: "task",
              taskCount: 1,
            },
            { id: "u1", mode: "followUp", content: "普通消息" },
          ],
        },
        messages: [],
      },
      threadId: "t1",
      seq: 0,
    } as unknown as PiClientEvent);
    expect(s.queue.followUp).toEqual([
      {
        id: "task-report:abc:1",
        content: "[[task-report]] …",
        source: "task",
        taskCount: 1,
      },
      { id: "u1", content: "普通消息" },
    ]);
  });

  it("keeps session-report source across a snapshot rebuild", () => {
    // 派发会话终态回投：source 丢了队列条会把 [[subagent-report]] 哨兵正文
    // 当普通排队消息展示（2026-12 实测反馈）
    const s = apply(createPiThreadState("t1"), {
      type: "snapshot",
      snapshot: {
        metadata: {
          id: "t1",
          status: "idle",
          queuedMessages: [
            {
              id: "session-report:parent:call-1",
              mode: "followUp",
              content: "[[subagent-report]] …",
              source: "session-report",
            },
          ],
        },
        messages: [],
      },
      threadId: "t1",
      seq: 0,
    } as unknown as PiClientEvent);
    expect(s.queue.followUp).toEqual([
      {
        id: "session-report:parent:call-1",
        content: "[[subagent-report]] …",
        source: "session-report",
      },
    ]);
  });

  it("updates queue from queue_update", () => {
    const s = apply(
      createPiThreadState("t1"),
      ev({
        type: "queue_update",
        steering: [{ id: "s1", content: "s1" }],
        followUp: [
          { id: "f1", content: "f1" },
          { id: "f2", content: "f2" },
        ],
      }),
    );
    expect(s.queue).toEqual({
      steering: [{ id: "s1", content: "s1" }],
      followUp: [
        { id: "f1", content: "f1" },
        { id: "f2", content: "f2" },
      ],
      paused: false,
    });
  });

  it("keeps task-report queue entries' source/taskCount pass-through", () => {
    // 后台任务报告条：source=task 让队列条渲染「后台任务已完成」而不是正文
    const s = apply(
      createPiThreadState("t1"),
      ev({
        type: "queue_update",
        steering: [],
        followUp: [
          {
            id: "task-report:abc:1",
            content: "[[task-report]] …",
            source: "task",
            taskCount: 1,
          },
          { id: "u1", content: "普通消息" },
        ],
      } as never),
    );
    expect(s.queue.followUp).toEqual([
      {
        id: "task-report:abc:1",
        content: "[[task-report]] …",
        source: "task",
        taskCount: 1,
      },
      { id: "u1", content: "普通消息" },
    ]);
  });

  it("keeps steer deliveries independent from the queue lanes", () => {
    const s = apply(
      createPiThreadState("t1"),
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", text: "wait", phase: "accepted" },
        ],
      }),
    );
    expect(s.steerDeliveries).toEqual([
      { requestId: "pi-1", text: "wait", phase: "accepted" },
    ]);
    expect(s.queue.steering).toEqual([]);
    expect(s.queue.followUp).toEqual([]);
  });

  it("settles recorded/requeued without dropping the waiting row before evidence", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", text: "wait", phase: "recorded" },
        ],
      }),
    );
    s = apply(
      s,
      ev({
        type: "steer_delivery_update",
        deliveries: [],
        settled: [{ requestId: "pi-1", outcome: "requeued" }],
      }),
    );
    // 队列行还没到：等待行保留，不能两边同时消失
    expect(s.steerDeliveries[0]?.phase).toBe("requeued");
    s = apply(
      s,
      ev({
        type: "queue_update",
        steering: [],
        followUp: [{ id: "pi-1", content: "wait" }],
      }),
    );
    expect(pruneSteerDeliveries(s).steerDeliveries).toEqual([]);
  });

  it("drops a waiting row once the real steered bubble is projected", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", text: "wait", phase: "recorded" },
        ],
      }),
    );
    s = {
      ...s,
      messages: [{ ...user("wait"), steerRequestId: "pi-1" }],
    };
    expect(pruneSteerDeliveries(s).steerDeliveries).toEqual([]);
  });

  it("snapshot with steerDeliveries restores accepted rows; missing field preserves local", () => {
    const snapshot = (
      metadata: Pick<PiThreadMetadata, "steerDeliveries">,
    ): PiThreadSnapshot => ({
      metadata: { id: "t1", status: "running", ...metadata },
      messages: [],
    });
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", text: "wait", phase: "accepted" },
        ],
      }),
    );
    s = apply(s, {
      type: "snapshot",
      // 旧端快照没有该字段：不能把它当作“全部已结束”
      snapshot: snapshot({}),
      threadId: "t1",
      seq: 1,
    } as PiClientEvent);
    expect(s.steerDeliveries).toHaveLength(1);

    s = apply(s, {
      type: "snapshot",
      snapshot: snapshot({
        steerDeliveries: [
          { requestId: "pi-2", text: "wait-2", phase: "accepted" },
        ],
      }),
      threadId: "t1",
      seq: 2,
    } as PiClientEvent);
    // 服务端 active 集合里没有 pi-1，但前端还没有气泡/回队证据：
    // 快照不能提前撤掉它。
    expect(s.steerDeliveries.map((d) => d.requestId).sort()).toEqual([
      "pi-1",
      "pi-2",
    ]);

    // 气泡出现后才允许撤掉 pi-1；pi-2 仍无证据，继续保留
    s = {
      ...s,
      messages: [{ ...user("wait"), steerRequestId: "pi-1" }],
    };
    expect(pruneSteerDeliveries(s).steerDeliveries.map((d) => d.requestId)).toEqual([
      "pi-2",
    ]);
  });

  it("旧轮事件不能覆盖同 requestId 的新尝试", () => {
    const base = {
      ...createPiThreadState("t1"),
      metadata: { id: "t1", status: "running" as const, activeTurnId: "T2" },
    };
    let s = apply(
      base,
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", turnId: "T2", text: "new", phase: "submitting" },
        ],
      }),
    );
    s = apply(
      s,
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", turnId: "T1", text: "old", phase: "accepted" },
        ],
      }),
    );
    expect(s.steerDeliveries[0]).toMatchObject({
      phase: "submitting",
      turnId: "T2",
    });
  });

  it("当前轮的新事件可以推进旧轮留下的 requeued 阶段", () => {
    const base = {
      ...createPiThreadState("t1"),
      metadata: { id: "t1", status: "running" as const, activeTurnId: "T2" },
    };
    let s = apply(
      base,
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", turnId: "T1", text: "old", phase: "requeued" },
        ],
      }),
    );
    s = apply(
      s,
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", turnId: "T2", text: "new", phase: "accepted" },
        ],
      }),
    );
    expect(s.steerDeliveries[0]).toMatchObject({
      phase: "accepted",
      turnId: "T2",
    });
  });

  it("旧轮结算不能覆盖当前轮的新等待项", () => {
    const base = {
      ...createPiThreadState("t1"),
      metadata: { id: "t1", status: "running" as const, activeTurnId: "T2" },
    };
    let s = apply(
      base,
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", turnId: "T2", text: "new", phase: "submitting" },
        ],
      }),
    );
    s = apply(
      s,
      ev({
        type: "steer_delivery_update",
        deliveries: [],
        settled: [{ requestId: "pi-1", turnId: "T1", outcome: "requeued" }],
      }),
    );
    expect(s.steerDeliveries[0]).toMatchObject({
      phase: "submitting",
      turnId: "T2",
    });
  });

  it("idle 快照且服务端无 active：清理没有证据的旧等待项，保留在途 submitting", () => {
    const idleSnapshot = (deliveries: PiThreadMetadata["steerDeliveries"]) =>
      ({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle", steerDeliveries: deliveries },
          messages: [],
        },
        threadId: "t1",
        seq: 2,
      }) as PiClientEvent;

    let accepted = apply(
      createPiThreadState("t1"),
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-1", text: "old", phase: "accepted" },
        ],
      }),
    );
    accepted = apply(accepted, idleSnapshot([]));
    expect(accepted.steerDeliveries).toEqual([]);

    let submitting = apply(
      createPiThreadState("t1"),
      ev({
        type: "steer_delivery_update",
        deliveries: [
          { requestId: "pi-2", text: "in flight", phase: "submitting" },
        ],
      }),
    );
    submitting = apply(submitting, idleSnapshot([]));
    expect(submitting.steerDeliveries.map((d) => d.requestId)).toEqual([
      "pi-2",
    ]);
  });

  it("tracks compaction and retry flags", () => {    let s = apply(
      createPiThreadState("t1"),
      ev({ type: "compaction_start", reason: "threshold" }),
    );
    expect(s.compaction).toEqual({ active: true, reason: "threshold" });
    s = apply(
      s,
      ev({ type: "compaction_end", aborted: false, willRetry: false }),
    );
    expect(s.compaction.active).toBe(false);

    s = apply(s, ev({ type: "auto_retry_start", attempt: 2, delayMs: 500 }));
    expect(s.retry).toEqual({ active: true, attempt: 2 });
    s = apply(s, ev({ type: "auto_retry_end", success: true }));
    expect(s.retry.active).toBe(false);
  });

  it.each([
    { status: "idle", metadata: {}, clear: true },
    { status: "failed", metadata: {}, clear: true },
    {
      status: "running",
      metadata: { compactionActive: false, retryActive: false },
      clear: true,
    },
    { status: "running", metadata: {}, clear: false },
  ] as const)(
    "reconciles compaction and retry flags with a $status snapshot",
    ({ status, metadata, clear }) => {
      const before = apply(
        createPiThreadState("t1"),
        ev({ type: "compaction_start", reason: "threshold" }),
        ev({ type: "auto_retry_start", attempt: 2, delayMs: 500 }),
      );
      const after = apply(
        before,
        ev({
          type: "snapshot",
          snapshot: {
            metadata: { id: "t1", status, ...metadata },
            messages: [],
          },
        }),
      );
      expect(after.compaction).toEqual(
        clear ? { active: false } : before.compaction,
      );
      expect(after.retry).toEqual(
        clear ? { active: false, attempt: 0 } : before.retry,
      );
    },
  );

  it("keeps metadata activity in step with the live events", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "snapshot",
        snapshot: {
          metadata: {
            id: "t1",
            status: "running",
            compactionActive: true,
            retryActive: true,
            retryAttempt: 2,
          },
          messages: [],
        },
      }),
    );
    expect(s.metadata).toMatchObject({
      compactionActive: true,
      retryActive: true,
      retryAttempt: 2,
    });

    s = apply(
      s,
      ev({ type: "compaction_end", aborted: false, willRetry: false }),
      ev({ type: "auto_retry_end", success: true }),
    );
    expect(s.metadata).toMatchObject({
      compactionActive: false,
      retryActive: false,
      retryAttempt: 0,
    });
    expect(s.compaction.active).toBe(false);
    expect(s.retry).toEqual({ active: false, attempt: 0 });
  });

  it("rebases live state when a stream snapshot resets its sequence", () => {
    const before = apply(
      createPiThreadState("t1"),
      ev({ type: "compaction_start", reason: "threshold" }),
      ev({ type: "auto_retry_start", attempt: 2, delayMs: 500 }),
    );
    const after = reducePiThreadState(before, {
      type: "snapshot",
      threadId: "t1",
      seq: before.lastSeq - 1,
      snapshot: {
        metadata: {
          id: "t1",
          status: "running",
          compactionActive: false,
          retryActive: false,
        },
        seq: before.lastSeq - 1,
        messages: [],
      },
    } as PiClientEvent);
    expect(after.compaction).toEqual({ active: false });
    expect(after.retry).toEqual({ active: false, attempt: 0 });
    expect(after.lastSeq).toBe(before.lastSeq - 1);
  });

  it("advances the watermark to a current snapshot sequence", () => {
    const before = apply(
      createPiThreadState("t1"),
      ev({
        type: "message_start",
        message: assistant([{ type: "text", text: "live" }]),
      }),
    );
    const after = apply(
      { ...before, loadState: "loading" },
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [user("snapshot")],
          seq: before.lastSeq + 3,
        },
      }),
    );

    expect(after.messages).toEqual([user("snapshot")]);
    expect(after.runStatus).toBe("idle");
    expect(after.loadState).toBe("loaded");
    expect(after.lastSeq).toBe(before.lastSeq + 3);
  });

  it("keeps the event watermark when a snapshot is stamped one event behind", () => {
    const before = apply(
      createPiThreadState("t1"),
      ev({ type: "agent_start" }),
    );
    const event = {
      type: "snapshot",
      threadId: "t1",
      seq: before.lastSeq + 1,
      snapshot: {
        metadata: { id: "t1", status: "idle" },
        messages: [user("snapshot")],
        seq: before.lastSeq,
      },
    } as PiClientEvent;

    const after = reducePiThreadState(before, event);

    expect(after.messages).toEqual([user("snapshot")]);
    expect(after.lastSeq).toBe(event.seq);
  });

  it("restores the retry attempt from a current snapshot", () => {
    const before = apply(
      createPiThreadState("t1"),
      ev({ type: "agent_start" }),
    );
    const after = apply(
      before,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: {
            id: "t1",
            status: "running",
            compactionActive: false,
            retryActive: true,
            retryAttempt: 3,
          },
          seq: before.lastSeq + 1,
          messages: [],
        },
      }),
    );
    expect(after.retry).toEqual({ active: true, attempt: 3 });
  });

  it("agent_end with willRetry keeps running", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({ type: "agent_start" }),
      ev({ type: "agent_end", willRetry: true }),
    );
    expect(s.runStatus).toBe("running");
    s = apply(s, ev({ type: "agent_end", willRetry: false }));
    expect(s.runStatus).toBe("idle");
  });

  it("records errors and marks failed", () => {
    const s = apply(
      createPiThreadState("t1"),
      ev({ type: "error", error: "boom" }),
    );
    expect(s.lastError).toBe("boom");
    expect(s.runStatus).toBe("failed");
    expect(s.metadata.status).toBe("failed");
  });

  it("updates metadata config from thinking_level_changed", () => {
    const s = apply(
      createPiThreadState("t1"),
      ev({ type: "thinking_level_changed", level: "high" }),
    );
    expect(s.metadata.config?.thinkingLevel).toBe("high");
  });

  it("adds and resolves host-ui requests", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({
        type: "extension_ui_request",
        request: { id: "r1", kind: "confirm", title: "Run?", message: "ok?" },
      }),
    );
    expect(s.hostUiRequests).toHaveLength(1);
    // duplicate id is ignored
    s = apply(
      s,
      ev({
        type: "extension_ui_request",
        request: { id: "r1", kind: "confirm", title: "Run?", message: "ok?" },
      }),
    );
    expect(s.hostUiRequests).toHaveLength(1);
    s = apply(s, ev({ type: "extension_ui_resolved", requestId: "r1" }));
    expect(s.hostUiRequests).toHaveLength(0);
  });

  it("ignores stale non-snapshot events by seq but always applies snapshots", () => {
    const base = createPiThreadState("t1");
    const e1 = ev({ type: "agent_start" }); // seq N
    let s = reducePiThreadState(base, e1);
    const stale: PiClientEvent = {
      ...e1,
      type: "queue_update",
      steering: [{ id: "old", content: "old" }],
      followUp: [],
    } as PiClientEvent;
    // stale.seq === e1.seq <= lastSeq → ignored
    s = reducePiThreadState(s, stale);
    expect(s.queue.steering).toHaveLength(0);

    // a snapshot with a low seq still applies
    const snapshot: PiThreadSnapshot = {
      metadata: { id: "t1", status: "idle" },
      messages: [user("x")],
    };
    s = reducePiThreadState(s, {
      type: "snapshot",
      snapshot,
      threadId: "t1",
      seq: 0,
    });
    expect(s.messages).toHaveLength(1);
  });

  it("applies error events even below the current seq (out-of-band errors)", () => {
    // A failed `subscribe` is reported at seq 0 — below any live seq. It must
    // still surface instead of being dropped by the dedup guard.
    let s = apply(createPiThreadState("t1"), ev({ type: "agent_start" }));
    const lastSeq = s.lastSeq;
    s = reducePiThreadState(s, {
      type: "error",
      error: "unknown thread",
      threadId: "t1",
      seq: 0,
    });
    expect(s.lastError).toBe("unknown thread");
    expect(s.runStatus).toBe("failed");
    expect(s.lastSeq).toBe(lastSeq);
  });

  it("tolerates unknown event types", () => {
    const before = apply(
      createPiThreadState("t1"),
      ev({ type: "agent_start" }),
    );
    const after = reducePiThreadState(before, {
      type: "totally_new_event",
      threadId: "t1",
      seq: ++seq,
      payload: 42,
    } as unknown as PiClientEvent);
    expect(after.runStatus).toBe(before.runStatus);
    expect(after.lastSeq).toBeGreaterThan(before.lastSeq);
  });

  it("absorbs settled and appended events while advancing the sequence", () => {
    const before = createPiThreadState("t1");
    const after = apply(
      before,
      ev({ type: "agent_settled" }),
      ev({
        type: "entry_appended",
        entry: {
          type: "custom",
          id: "entry-1",
          parentId: null,
          timestamp: "2026-07-18T00:00:00.000Z",
          customType: "extension-state",
          data: { enabled: true },
        },
      }),
    );

    expect(after.lastSeq).toBeGreaterThan(before.lastSeq);
    expect(after.messages).toEqual(before.messages);
    expect(after.metadata).toEqual(before.metadata);
  });

  it("reconnect snapshot clears tool buffers and rebases the streaming pointer", () => {
    let s = apply(
      createPiThreadState("t1"),
      ev({ type: "message_start", message: assistant([]) }),
      ev({
        type: "tool_execution_start",
        toolCallId: "tc1",
        toolName: "bash",
        args: {},
      }),
    );
    expect(s.streamingMessageIndex).toBe(0);
    expect(Object.keys(s.toolExecutions)).toHaveLength(1);

    const snapshot: PiThreadSnapshot = {
      metadata: { id: "t1", status: "running" },
      messages: [assistant([{ type: "text", text: "done" }])],
    };
    s = apply(s, ev({ type: "snapshot", snapshot }));
    // 运行中快照的尾巴 assistant 即在飞 partial（peekPartial 并入）：指针
    // 复原到它（而非清空），后续直播 update 就地写回，不 append 第二份
    expect(s.streamingMessageIndex).toBe(0);
    expect(Object.keys(s.toolExecutions)).toHaveLength(0);
    expect(s.runStatus).toBe("running");

    // 尾巴是 user（无流在飞/流不是 assistant）→ 指针保持清空
    const idleTail: PiThreadSnapshot = {
      metadata: { id: "t1", status: "running" },
      messages: [assistant([{ type: "text", text: "a" }]), user("next")],
    };
    s = apply(s, ev({ type: "snapshot", snapshot: idleTail }));
    expect(s.streamingMessageIndex).toBeUndefined();
  });
});

describe("分页尾窗：前导 model_change 不重复搬进 older", () => {
  it("新快照开头就是 model_change 时，older 不保留同一 stableId", () => {
    const change = {
      role: "modelChange",
      provider: "p",
      modelId: "m",
      timestamp: 5,
      __stableId: "pi-model-change:0",
    } as unknown as PiUserMessage;
    const base: PiThreadState = {
      ...createPiThreadState("t1"),
      messages: [
        change,
        { ...user("tail"), __seq: 10 } as PiUserMessage,
      ],
      olderMessages: [],
      historyHasMore: true,
      loadState: "loaded",
    };
    // 新窗首 seq=10（同一窗口刷新）：前导 change 不应搬进 older，也不应重复
    const next = reducePiThreadState(
      base,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [
            change,
            { ...user("tail"), __seq: 10 } as PiUserMessage,
          ],
          firstSeq: 10,
          lastSeq: 10,
          hasMore: true,
        },
      }),
    );
    expect(next.olderMessages).toEqual([]);
    expect(next.messages.filter((m) => (m as { __stableId?: string }).__stableId)).toHaveLength(1);
  });
});

describe("分页旧页：model_change 合成行不丢失", () => {
  it("prependOlderHistory 保留无 seq 的 __stableId 行并按 stableId 去重", () => {
    const tailUser = { ...user("tail"), __seq: 10 } as PiUserMessage;
    const oldUser = { ...user("old"), __seq: 1 } as PiUserMessage;
    const oldAssistant = {
      ...assistant([{ type: "text", text: "a" }]),
      __seq: 2,
    } as PiAssistantMessage;
    const change = {
      role: "modelChange",
      provider: "p",
      modelId: "m",
      timestamp: 5,
      __stableId: "pi-model-change:0",
    } as unknown as PiUserMessage;
    const base: PiThreadState = {
      ...createPiThreadState("t1"),
      messages: [tailUser],
      olderMessages: [],
      historyHasMore: true,
      loadState: "loaded",
    };
    const next = prependOlderHistory(base, [oldUser, change, oldAssistant], false);
    expect(next.olderMessages).toEqual([oldUser, change, oldAssistant]);
    // 重复 prepend 同一页：stableId 去重，不产生重复分隔线
    const again = prependOlderHistory(next, [oldUser, change, oldAssistant], false);
    expect(again).toBe(next);

    // 再上翻更早一页（seq 更小）：必须排到已有旧页之前，且分隔线保持锚定位置
    const earlierUser = { ...user("earlier"), __seq: 0 } as PiUserMessage;
    const earlierChange = {
      role: "modelChange",
      provider: "p",
      modelId: "m0",
      timestamp: 1,
      __stableId: "pi-model-change:0-older",
    } as unknown as PiUserMessage;
    const twoPages = prependOlderHistory(
      next,
      [earlierUser, earlierChange],
      true,
    );
    expect(
      twoPages.olderMessages.map((m) =>
        (m as { __stableId?: string }).__stableId ?? (m as { __seq?: number }).__seq,
      ),
    ).toEqual([0, "pi-model-change:0-older", 1, "pi-model-change:0", 2]);

    // 尾窗滑动刷新时，previous 里落在新窗首之前的 model_change 也要搬进 older
    const refreshed = reducePiThreadState(
      next,
      ev({
        type: "snapshot",
        snapshot: {
          metadata: { id: "t1", status: "idle" },
          messages: [{ ...user("new"), __seq: 20 } as PiUserMessage],
          firstSeq: 20,
          lastSeq: 20,
          hasMore: true,
        },
      }),
    );
    expect(
      refreshed.olderMessages.map((m) => (m as { __stableId?: string }).__stableId ?? (m as { __seq?: number }).__seq),
    ).toEqual([1, "pi-model-change:0", 2, 10]);
  });
});

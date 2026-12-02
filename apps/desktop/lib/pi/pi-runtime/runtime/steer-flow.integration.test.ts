/**
 * 并入（steer）用户可见契约的集成回归：真实 ThreadController + 真实 reducer
 * + 真实投影，回放 sidecar 实际发出的帧序列（形状取自 sidecar e2e-behavior 的
 * 抓包），断言用户看到的结果：
 *
 * - 点击并入后：队列行消失、投递等待行出现（phase accepted）；
 * - 注入行落盘/上屏后：等待行让位、投影出 `steeredNote` 徽标 part；
 * - 切换到别的会话再切回（快照恢复）：等待行不再出现、徽标仍在；
 * - 普通排队消息（没有并入）绝不出现徽标——防误报。
 *
 * 覆盖不到的部分只剩真实 DOM/像素（Electron 渲染），判定面（数据 → 投影）
 * 全部在这里。
 */
import { describe, expect, it } from "bun:test";
import { PiThreadController } from "./ThreadController";
import type {
  PiClient,
  PiClientEvent,
  PiClientEventBody,
  PiQueueEntry,
  PiThreadSnapshot,
} from "../types";

const STEER_PREFIX = "[[queued-steer]] ";

let seq = 0;
const frame = (body: PiClientEventBody): PiClientEvent =>
  ({ ...body, threadId: "thread-1", seq: ++seq }) as PiClientEvent;

const snapshotOf = (input: {
  status?: "idle" | "running";
  messages?: unknown[];
  deliveries?: unknown[];
  queued?: { id: string; content: string }[];
}): PiThreadSnapshot =>
  ({
    metadata: {
      id: "thread-1",
      status: input.status ?? "idle",
      ...(input.queued && input.queued.length > 0
        ? {
            queuedMessages: input.queued.map((item) => ({
              ...item,
              mode: "followUp" as const,
            })),
          }
        : {}),
      ...(input.deliveries ? { steerDeliveries: input.deliveries } : {}),
    },
    messages: input.messages ?? [],
    seq: 0,
  }) as unknown as PiThreadSnapshot;

/** 注入行在转录/快照里的形状（sidecar persist 原样落盘） */
const injectedRow = {
  role: "user",
  content: `${STEER_PREFIX}并入我`,
  timestamp: 1_000,
  steerRequestId: "pi-b",
};

type Fixture = {
  controller: PiThreadController;
  emit: (body: PiClientEventBody) => void;
  setSnapshot: (snapshot: PiThreadSnapshot) => void;
  steerArgs: (string | null | undefined)[];
  /** 手工断开事件订阅（模拟切到别的会话） */
  disconnect: () => void;
};

const makeFixture = (initial: PiThreadSnapshot): Fixture => {
  const listeners = new Set<(event: PiClientEvent) => void>();
  let snapshot = initial;
  const steerArgs: (string | null | undefined)[] = [];
  const client = {
    getThread: async () => snapshot,
    subscribe: (_threadId: string, cb: (event: PiClientEvent) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    sendMessage: async () => {},
    clearQueue: async () => ({ steering: [], followUp: [], items: [] }),
    queueCancel: async () => {},
    queuePromote: async () => {},
    queueSteer: async (
      _threadId: string,
      id: string,
      expectedTurnId?: string | null,
    ) => {
      steerArgs.push(expectedTurnId);
      // sidecar 顺序：先注入并广播投递状态/队列快照，再回 RPC
      emit({
        type: "steer_delivery_update",
        deliveries: [
          {
            requestId: id,
            turnId: "turn-1",
            text: "并入我",
            phase: "accepted",
          },
        ],
      });
      emit({ type: "queue_update", steering: [], followUp: [], paused: false });
    },
    queuePop: async () => null,
    queuePause: async () => {},
    queueResume: async () => {},
    queueMove: async () => {},
  } as unknown as PiClient;
  const emit = (body: PiClientEventBody) => {
    const event = frame(body);
    for (const listener of listeners) listener(event);
  };
  const controller = new PiThreadController(client, "thread-1");
  controller.connect();
  return {
    controller,
    emit,
    setSnapshot: (next) => {
      snapshot = next;
    },
    steerArgs,
    disconnect: () => controller.dispose(),
  };
};

const projectedUser = (controller: PiThreadController) =>
  controller
    .getProjectedMessages()
    .find((message) => message.role === "user") as
    | { content: readonly Record<string, unknown>[] }
    | undefined;

const steeredNoteOf = (controller: PiThreadController) =>
  projectedUser(controller)?.content.find(
    (part) => part.type === "data" && part.name === "steeredNote",
  );

const entry: PiQueueEntry = { id: "pi-b", content: "并入我" };

describe("并入流程的用户可见契约", () => {
  it("点击并入 → 队列行消失、等待行出现；气泡上屏后等待行让位并投影出徽标", async () => {
    seq = 0;
    const fixture = makeFixture(
      snapshotOf({ status: "running", queued: [{ id: "pi-b", content: "并入我" }] }),
    );
    const { controller } = fixture;

    // 本轮开跑（agent_start 带轮号）→ 并入必须下发可信轮号
    fixture.emit({ type: "agent_start", turnId: "turn-1" });
    expect(controller.getState().runStatus).toBe("running");

    await controller.queueSteer("pi-b", entry);
    expect(fixture.steerArgs.at(-1)).toBe("turn-1");
    // 队列行已被服务端摘掉；等待行接管展示
    expect(controller.getState().queue.followUp).toEqual([]);
    expect(controller.getState().steerDeliveries.map((d) => d.phase)).toEqual([
      "accepted",
    ]);
    // 气泡还没上屏：投影里没有并入标记
    expect(controller.getProjectedMessages()).toHaveLength(0);

    // 模型边界消费注入 → user 行上屏（带并入标记来源）
    fixture.emit({ type: "message_start", message: injectedRow as never });
    fixture.emit({ type: "message_end", message: injectedRow as never });

    // 等待行让位（气泡接管）
    expect(controller.getState().steerDeliveries).toEqual([]);
    // 投影剥掉哨兵并补徽标 part（user-message.tsx 据此渲染「已并入当前回复」）
    const user = projectedUser(controller);
    expect(user?.content).toEqual([
      { type: "data", name: "steeredNote", data: { requestId: "pi-b" } },
      { type: "text", text: "并入我" },
    ]);
    expect(JSON.stringify(user)).not.toContain("queued-steer");

    // 轮末结算 recorded（sidecar 的 settle 形状）不影响已撤掉的等待行
    fixture.emit({
      type: "steer_delivery_update",
      deliveries: [],
      settled: [
        {
          requestId: "pi-b",
          turnId: "turn-1",
          outcome: "recorded",
          messageSeq: 1,
        },
      ],
    });
    expect(controller.getState().steerDeliveries).toEqual([]);
    expect(steeredNoteOf(controller)).toMatchObject({
      data: { requestId: "pi-b" },
    });
    controller.dispose();
  });

  it("并入后立刻切会话再切回：等待行不再出现、徽标仍在（快照恢复路径）", async () => {
    seq = 0;
    const fixture = makeFixture(
      snapshotOf({ status: "running", queued: [{ id: "pi-b", content: "并入我" }] }),
    );
    const { controller } = fixture;
    fixture.emit({ type: "agent_start", turnId: "turn-1" });
    await controller.queueSteer("pi-b", entry);
    expect(controller.getState().steerDeliveries).toHaveLength(1);

    // 切走：事件订阅断开（用户看别的会话时这段是收不到的）
    fixture.disconnect();
    // 切回：sidecar 快照已带入注入行，投递集合为空（轮末已结算）
    fixture.setSnapshot(
      snapshotOf({ status: "running", messages: [injectedRow], deliveries: [] }),
    );
    await controller.load(true);

    // 等待行不能借着快照“复活”，徽标必须已经在
    expect(controller.getState().steerDeliveries).toEqual([]);
    expect(steeredNoteOf(controller)).toMatchObject({
      data: { requestId: "pi-b" },
    });
    expect(JSON.stringify(projectedUser(controller))).not.toContain(
      "queued-steer",
    );
    controller.dispose();
  });

  it("普通排队的消息（未并入）绝不出现并入徽标", async () => {
    seq = 0;
    const fixture = makeFixture(snapshotOf({ status: "running" }));
    const { controller } = fixture;
    fixture.emit({ type: "agent_start", turnId: "turn-1" });

    const plainRow = { role: "user", content: "普通排队消息", timestamp: 1_000 };
    fixture.emit({ type: "message_start", message: plainRow as never });
    fixture.emit({ type: "message_end", message: plainRow as never });

    expect(steeredNoteOf(controller)).toBeUndefined();
    expect(projectedUser(controller)?.content).toEqual([
      { type: "text", text: "普通排队消息" },
    ]);
    controller.dispose();
  });
});

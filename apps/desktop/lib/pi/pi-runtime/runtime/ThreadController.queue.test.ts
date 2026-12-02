// 排队消息渲染与队列条目一致性回归（2026-10-05 修复）：
// - 乐观条目 id = 真实 reqId（撤销/并入/立即发送要能命中服务端条目）
// - prompt 起跑（start 帧）→ 本地残留条目摘除（服务端没排过队就没有 queue_update，
//   否则「气泡已渲染 + 队列条还挂着」的幽灵行永久留存）
// - ✕ 删除本地立即消失
// - queueResend 绕开排队车道（本地队列残留不得把直发重发误判成排队，压出幽灵）

import { describe, expect, it } from "bun:test";
import { PiThreadController } from "./ThreadController";
import type { AppendMessage } from "@assistant-ui/react";
import type { PiClient, PiClientEvent, PiThreadSnapshot } from "../types";

type SentInput = {
  content?: string;
  requestId?: string;
  attachments?: { type?: string; mimeType?: string; data?: string }[];
  files?: unknown[];
  streamingBehavior?: string;
};

const IMAGE_DATA_URL = "data:image/png;base64,AAAA";

const appendUserWithImage = (text: string): AppendMessage =>
  ({
    role: "user",
    content: [
      { type: "text", text },
      { type: "image", image: IMAGE_DATA_URL },
    ],
    createdAt: new Date(0),
    metadata: {},
  }) as unknown as AppendMessage;

const appendUser = (text: string): AppendMessage =>
  ({
    role: "user",
    content: [{ type: "text", text }],
    createdAt: new Date(0),
    metadata: {},
  }) as unknown as AppendMessage;

const appendImageOnly = (): AppendMessage =>
  ({
    role: "user",
    content: [{ type: "image", image: IMAGE_DATA_URL }],
    createdAt: new Date(0),
    metadata: {},
  }) as unknown as AppendMessage;

const appendDocOnly = (): AppendMessage =>
  ({
    role: "user",
    content: [
      {
        type: "file",
        data: "JVBERi0=",
        mimeType: "application/pdf",
        filename: "a.pdf",
      },
    ],
    createdAt: new Date(0),
    metadata: {},
  }) as unknown as AppendMessage;

const makeQueueFixture = (options?: {
  clearedItems?: { id: string; content: string; attachments?: unknown[] }[];
}) => {
  const sent: SentInput[] = [];
  const cancelled: string[] = [];
  const promoted: string[] = [];
  const steered: string[] = [];
  const cleared: string[] = [];
  const pausedCalls: string[] = [];
  const resumedCalls: string[] = [];
  const moved: { id: string; toIndex: number }[] = [];
  const listeners = new Set<(event: PiClientEvent) => void>();
  const startListeners = new Set<(requestId: string) => void>();
  const endListeners = new Set<(requestId: string) => void>();

  const client = {
    getThread: async () =>
      ({
        metadata: { id: "thread-1", status: "idle" },
        messages: [],
        seq: 99,
      }) as unknown as PiThreadSnapshot,
    subscribe: (_threadId: string, cb: (event: PiClientEvent) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onPromptStart: (_threadId: string, cb: (requestId: string) => void) => {
      startListeners.add(cb);
      return () => startListeners.delete(cb);
    },
    onPromptEnd: (_threadId: string, cb: (requestId: string) => void) => {
      endListeners.add(cb);
      return () => endListeners.delete(cb);
    },
    sendMessage: async (_threadId: string, input: SentInput) => {
      sent.push(input);
    },
    queueCancel: async (_threadId: string, id: string) => {
      cancelled.push(id);
    },
    queuePromote: async (_threadId: string, id: string) => {
      promoted.push(id);
    },
    queueSteer: async (_threadId: string, id: string) => {
      steered.push(id);
    },
    queuePop: async () => null,
    queuePause: async () => {
      pausedCalls.push("thread-1");
    },
    queueResume: async () => {
      resumedCalls.push("thread-1");
    },
    queueMove: async (_threadId: string, id: string, toIndex: number) => {
      moved.push({ id, toIndex });
    },
    clearQueue: async () => {
      cleared.push("clear");
      const items = options?.clearedItems ?? [];
      return { steering: [], followUp: items.map((i) => i.content), items };
    },
  } as unknown as PiClient;

  const controller = new PiThreadController(client, "thread-1");
  return {
    controller,
    sent,
    cancelled,
    promoted,
    steered,
    cleared,
    pausedCalls,
    resumedCalls,
    moved,
    emit: (event: Record<string, unknown>) => {
      for (const listener of listeners) {
        listener({ threadId: "thread-1", ...event } as PiClientEvent);
      }
    },
    startPrompt: (requestId: string) => {
      for (const listener of startListeners) listener(requestId);
    },
    endPrompt: (requestId: string) => {
      for (const listener of endListeners) listener(requestId);
    },
  };
};

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("排队发送：条目 id = 真实 reqId（乐观镜像可被逐项操作命中）", () => {
  it("忙时发送带图消息：帧与乐观条目同 id，条目带上附件（队列条出缩略图）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    // 线程在跑 → isQueuedSend 走排队车道
    fixture.emit({ type: "agent_start", seq: 1 });

    await fixture.controller.sendMessage(appendUserWithImage("带图消息"));
    await flush();

    const input = fixture.sent.at(-1) ?? {};
    const requestId = input.requestId ?? "";
    expect(input.content).toBe("带图消息");
    expect(requestId).toMatch(/^pi-/);
    expect(input.attachments).toEqual([
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);

    const queue = fixture.controller.getState().queue.followUp;
    expect(queue.length).toBe(1);
    expect(queue[0]?.id).toBe(requestId);
    expect(queue[0]?.content).toBe("带图消息");
    expect(queue[0]?.attachments).toEqual([
      { name: "image-1.png", mimeType: "image/png", data: "AAAA" },
    ]);
    // 排队中的消息不进消息列表（线程只由服务端回显填充）
    expect(
      fixture.controller.getProjectedMessages().filter((m) => m.role === "user"),
    ).toEqual([]);
  });

  it("prompt 起跑（start 帧）→ 本地条目摘除：气泡与队列行不再并存", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });
    await fixture.controller.sendMessage(appendUserWithImage("带图消息"));
    await flush();

    const requestId = fixture.sent.at(-1)?.requestId!;
    expect(fixture.controller.getState().queue.followUp.length).toBe(1);

    // 服务端空闲直接执行了这条（本地曾经误判成排队）→ 只会来 start 帧，
    // 永远没有 queue_update 来清本地条目
    fixture.startPrompt(requestId);
    expect(fixture.controller.getState().queue.followUp).toEqual([]);
  });

  it("start 帧不再清理并入投递等待行（服务端权威）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.queueSteer("pi-steer", {
      id: "pi-steer",
      content: "并入",
    });
    expect(fixture.controller.getState().steerDeliveries).toEqual([
      { requestId: "pi-steer", text: "并入", phase: "accepted" },
    ]);
    // start 只承担队列对账；投递等待行等气泡/回队行接管
    fixture.startPrompt("pi-steer");
    expect(fixture.controller.getState().steerDeliveries).toHaveLength(1);
  });

  it("并入只下发可信的当前轮号：未知轮/已收尾一律不约束", async () => {
    const expectedTurnIds: (string | null | undefined)[] = [];
    let emitEvent: ((event: PiClientEvent) => void) | undefined;
    const client = {
      getThread: async () =>
        ({
          metadata: { id: "thread-1", status: "idle" },
          messages: [],
          seq: 0,
        }) as unknown as PiThreadSnapshot,
      subscribe: (_threadId: string, cb: (event: PiClientEvent) => void) => {
        emitEvent = cb;
        return () => {};
      },
      queueSteer: async (
        _threadId: string,
        _id: string,
        expectedTurnId?: string | null,
      ) => {
        expectedTurnIds.push(expectedTurnId);
      },
    } as unknown as PiClient;
    const controller = new PiThreadController(client, "thread-1");
    controller.connect();

    // 1) 换轮空窗/刚挂载：没有任何轮信息 → 不约束。发 null 会被 sidecar 按
    //    字面比对轮号而恒不等，并入被静默拒绝、条目留在队列。
    await controller.queueSteer("pi-a", { id: "pi-a", content: "a" });
    expect(expectedTurnIds.at(-1)).toBeUndefined();

    // 2) 本轮 agent_start 之后：下发该轮号，让 sidecar 拦「换轮后才到的并入」
    emitEvent?.({
      type: "agent_start",
      turnId: "turn-1",
      threadId: "thread-1",
      seq: 1,
    } as PiClientEvent);
    await controller.queueSteer("pi-b", { id: "pi-b", content: "b" });
    expect(expectedTurnIds.at(-1)).toBe("turn-1");

    // 3) 本轮已收尾（agent_end）但 metadata 还留着上一轮号：不能当约束下发，
    //    否则下一轮起来之前点击并入会被误拒（「注入了却还在队列」的另一半来源）
    emitEvent?.({
      type: "agent_end",
      threadId: "thread-1",
      seq: 2,
    } as PiClientEvent);
    await controller.queueSteer("pi-c", { id: "pi-c", content: "c" });
    expect(expectedTurnIds.at(-1)).toBeUndefined();
    // metadata 里的旧轮号仍在（reducer 不清）——下发侧才是判据
    expect(controller.getState().metadata.activeTurnId).toBe("turn-1");
    controller.dispose();
  });

  it("queueSteer 明确拒绝：移除本地 submitting 等待行", async () => {
    const client = {
      queueSteer: async () => {
        throw new Error("no active turn to steer into: pi-x");
      },
    } as unknown as PiClient;
    const controller = new PiThreadController(client, "thread-1");
    await expect(
      controller.queueSteer("pi-x", { id: "pi-x", content: "x" }),
    ).rejects.toThrow("no active turn");
    expect(controller.getState().steerDeliveries).toEqual([]);
  });

  it("queueSteer 超时：保留等待行并对目标会话对账", async () => {
    let reads = 0;
    const client = {
      queueSteer: async () => {
        throw new Error("request timed out");
      },
      getThread: async () => {
        reads += 1;
        return {
          metadata: {
            id: "thread-1",
            status: "running",
            steerDeliveries: [
              { requestId: "pi-x", text: "x", phase: "accepted" },
            ],
          },
          messages: [],
        };
      },
    } as unknown as PiClient;
    const controller = new PiThreadController(client, "thread-1");
    await expect(
      controller.queueSteer("pi-x", { id: "pi-x", content: "x" }),
    ).rejects.toThrow("timed out");
    // 传输超时不等于未受理：不能直接撤条
    expect(controller.getState().steerDeliveries[0]?.phase).toBe("submitting");
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(reads).toBeGreaterThan(0);
    // 对账快照带回 accepted，等待行继续存在
    expect(controller.getState().steerDeliveries[0]?.phase).toBe("accepted");
    controller.dispose();
  });

  it("旧并入请求回调不清理同 ID 的新尝试", async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: () => void;
    let calls = 0;
    const client = {
      queueSteer: async () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<void>((_, reject) => {
            rejectOld = reject;
          });
        }
        return new Promise<void>((resolve) => {
          resolveNew = resolve;
        });
      },
    } as unknown as PiClient;
    const controller = new PiThreadController(client, "thread-1");
    const entry = { id: "pi-1", content: "same" };
    const first = controller.queueSteer("pi-1", entry).catch(() => {});
    const second = controller.queueSteer("pi-1", entry);
    expect(controller.getState().steerDeliveries[0]?.phase).toBe("submitting");

    rejectOld(new Error("no active turn to steer into: pi-1"));
    await first;
    // 旧回调只属于自己的 attempt，不能删掉第二次的 submitting
    expect(controller.getState().steerDeliveries).toHaveLength(1);
    expect(controller.getState().steerDeliveries[0]?.phase).toBe("submitting");

    resolveNew();
    await second;
    expect(controller.getState().steerDeliveries[0]?.phase).toBe("accepted");
    controller.dispose();
  });

  it("✕ 删除：本地条目立即消失，且按真实 reqId 通知服务端", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });
    await fixture.controller.sendMessage(appendUserWithImage("带图消息"));

    const requestId = fixture.sent.at(-1)?.requestId!;
    await fixture.controller.queueCancel(requestId);
    expect(fixture.controller.getState().queue.followUp).toEqual([]);
    expect(fixture.cancelled).toEqual([requestId]);
  });

  it("服务端条目权威覆盖本地镜像（queue_update 整字段替换）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });
    await fixture.controller.sendMessage(appendUserWithImage("带图消息"));
    await flush();

    fixture.emit({
      type: "queue_update",
      seq: 2,
      steering: [],
      followUp: [{ id: "pi-real-1", content: "服务端条目" }],
    });
    expect(fixture.controller.getState().queue.followUp).toEqual([
      { id: "pi-real-1", content: "服务端条目" },
    ]);
  });

  it("willQueueSend 与排队判定同口径（runtime 新线程乐观气泡据此让位）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    expect(fixture.controller.willQueueSend()).toBe(false); // 空闲且队列空

    // seq 用快照水位（99）之上的号：事件去重按 lastSeq 拦截，低号会被丢弃
    fixture.emit({ type: "agent_start", seq: 100 });
    expect(fixture.controller.willQueueSend()).toBe(true); // 运行中

    fixture.emit({ type: "agent_end", seq: 101 });
    expect(fixture.controller.willQueueSend()).toBe(false);

    // 队列非空（含乐观条目）：即使 runStatus 回 idle 也按排队算
    fixture.emit({
      type: "queue_update",
      seq: 102,
      steering: [],
      followUp: [{ id: "pi-q1", content: "排队中" }],
    });
    expect(fixture.controller.willQueueSend()).toBe(true);
  });
});

describe("接力泵直发重发：绕开排队车道（本地队列残留不再压幽灵）", () => {
  it("本地队列非空时重发：不新增本地条目，沿用原条目 id，图片原样带出", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    // 本地队列有残留（快照在途），线程已空闲
    fixture.emit({
      type: "queue_update",
      seq: 1,
      steering: [],
      followUp: [{ id: "pi-old", content: "重发内容" }],
    });

    await fixture.controller.queueResend({
      id: "pi-old",
      content: "重发内容",
      attachments: [{ name: "image-1.png", mimeType: "image/png", data: "BBBB" }],
    });

    const input = fixture.sent.at(-1);
    expect(input?.requestId).toBe("pi-old");
    // 直发不带车道提示（streamingBehavior 只用于把发送升级成 steer；排队与否
    // 由 sidecar 自己的 shouldQueue 决定，链路不带行为标记即为普通发送）
    expect(input?.streamingBehavior).toBeUndefined();
    expect(input?.content).toBe("重发内容");
    // data → data URL 还原（buildPiSendInput 的 image 分支原样收回）
    expect(input?.attachments).toEqual([
      { type: "image", mimeType: "image/png", data: "BBBB" },
    ]);
    // 直发不写本地队列镜像：残留条目由权威快照清，不额外长出一条 pending 幽灵
    expect(fixture.controller.getState().queue.followUp).toEqual([
      { id: "pi-old", content: "重发内容" },
    ]);
  });

  it("文档附件：path 原样、data 还原 data URL，都进 files 载荷", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();

    await fixture.controller.queueResend({
      id: "pi-doc",
      content: "带文档",
      attachments: [
        { name: "notes.md", mimeType: "text/markdown", path: "/tmp/notes.md" },
        { name: "config.json", mimeType: "application/json", data: "e30=" },
      ],
    });

    const input = fixture.sent.at(-1);
    expect(input?.requestId).toBe("pi-doc");
    // 文档不吃 image 分支：file part 进 files，下游 extractPromptAttachments
    // 再按 path / data URL 还原成协议附件（与 composer 直选文档同一条链路）
    expect(input?.attachments).toBeUndefined();
    expect(input?.files).toEqual([
      { data: "/tmp/notes.md", mimeType: "text/markdown", filename: "notes.md" },
      {
        data: "data:application/json;base64,e30=",
        mimeType: "application/json",
        filename: "config.json",
      },
    ]);
  });

  it("纯图条目（无文本 + 无附件）静默跳过，不发空帧", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.queueResend({ id: "pi-empty", content: "" });
    expect(fixture.sent).toEqual([]);
  });
});

describe("起跑上屏：压缩期间发出的消息不再等到回显", () => {
  const userMessages = (controller: PiThreadController) =>
    controller.getProjectedMessages().filter((m) => m.role === "user");

  it("直发：send 时不上屏，start 帧到就上屏，回显后去重只剩一条", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();

    await fixture.controller.sendMessage(appendUser("压缩前的消息"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    // 发送瞬间不压气泡（服务端可能仍排队，见 sendUserAppend 注释）
    expect(userMessages(fixture.controller)).toHaveLength(0);

    fixture.startPrompt(requestId);
    expect(userMessages(fixture.controller)).toHaveLength(1);

    // agent.prompt 的 user 行回显：镜像被确认摘除，只留真实消息
    fixture.emit({
      type: "message_start",
      seq: 1,
      message: { role: "user", content: "压缩前的消息", timestamp: 0 },
    });
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });

  it("压缩空窗：start 后 compaction_start/end（无回显）气泡保持一条", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();

    await fixture.controller.sendMessage(appendUser("压缩期间可见"));
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);

    fixture.emit({ type: "compaction_start", seq: 1, reason: "threshold" });
    expect(userMessages(fixture.controller)).toHaveLength(1);
    fixture.emit({ type: "compaction_end", seq: 2, aborted: false, willRetry: false });
    expect(userMessages(fixture.controller)).toHaveLength(1);

    fixture.emit({
      type: "message_start",
      seq: 3,
      message: { role: "user", content: "压缩期间可见", timestamp: 0 },
    });
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });

  it("start 后 prompt 失败/被停止（无回显）：宽限后撤掉气泡", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();

    await fixture.controller.sendMessage(appendUser("没跑起来"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    fixture.startPrompt(requestId);
    expect(userMessages(fixture.controller)).toHaveLength(1);

    fixture.endPrompt(requestId);
    // 终帧先于强制快照：Stop 期间立即落盘的用户行要等快照回显接管，
    // 不能同步撤镜像（否则已保存的消息会闪一下再回来）
    expect(userMessages(fixture.controller)).toHaveLength(1);
    await Bun.sleep(900);
    expect(userMessages(fixture.controller)).toHaveLength(0);
  });

  it("排队派发：队列条清空与气泡上屏同一次通知", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });

    await fixture.controller.sendMessage(appendUser("排队后再上屏"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    expect(fixture.controller.getState().queue.followUp).toHaveLength(1);
    expect(userMessages(fixture.controller)).toHaveLength(0);

    fixture.startPrompt(requestId);
    expect(fixture.controller.getState().queue.followUp).toEqual([]);
    expect(userMessages(fixture.controller)).toHaveLength(1);

    fixture.emit({
      type: "message_start",
      seq: 2,
      message: { role: "user", content: "排队后再上屏", timestamp: 0 },
    });
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });

  it("steer 并入保持无感：start 帧不压独立气泡", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });

    await fixture.controller.sendMessage(appendUser("并入当前轮"), {
      streamingBehavior: "steer",
    });
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    expect(userMessages(fixture.controller)).toHaveLength(0);
  });

  it("sidecar 换代：撤掉起跑上屏但未回显的镜像", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.sendMessage(appendUser("换代前发送"));
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    expect(userMessages(fixture.controller)).toHaveLength(1);

    fixture.controller.discardLostPrompts();
    expect(userMessages(fixture.controller)).toHaveLength(0);
  });

  it("sidecar 换代：已回显的消息不受清理影响", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.sendMessage(appendUser("已落盘"));
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    fixture.emit({
      type: "message_start",
      seq: 1,
      message: { role: "user", content: "已落盘", timestamp: 0 },
    });
    expect(userMessages(fixture.controller)).toHaveLength(1);

    fixture.controller.discardLostPrompts();
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });

  it("sidecar 换代：尚未起跑的登记保留（恢复排队后仍能上屏）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });
    await fixture.controller.sendMessage(appendUser("换代后派发"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    // 排队中：只登记未上屏
    expect(userMessages(fixture.controller)).toHaveLength(0);

    fixture.controller.discardLostPrompts();
    // 恢复后的队列项带原 reqId 重新派发：起跑帧仍能唤起上屏
    fixture.startPrompt(requestId);
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });

  it("快照先带回回显、start 后到：不再压重复镜像", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();

    await fixture.controller.sendMessage(appendUser("你好"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    expect(userMessages(fixture.controller)).toHaveLength(0);

    // 快照应答与 start 帧无顺序保证：回显行可能先随快照落地
    fixture.emit({
      type: "snapshot",
      seq: 1,
      snapshot: {
        metadata: { id: "thread-1", status: "idle" },
        messages: [{ role: "user", content: "你好", timestamp: 0 }],
        seq: 1,
      },
    });
    expect(userMessages(fixture.controller)).toHaveLength(1);

    fixture.startPrompt(requestId);
    // 真实气泡已在屏上：不得再追加一条镜像（否则会出现在列表末尾）
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });

  it("历史里有同文消息：起跑仍上屏本次镜像，回显后摘除", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    // 更早一轮也说过「你好」——不能拿它当本次回显
    fixture.emit({
      type: "snapshot",
      seq: 1,
      snapshot: {
        metadata: { id: "thread-1", status: "idle" },
        messages: [{ role: "user", content: "你好", timestamp: 0 }],
        seq: 1,
      },
    });

    await fixture.controller.sendMessage(appendUser("你好"));
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    const optimistic = () =>
      userMessages(fixture.controller).filter((m) =>
        m.id?.startsWith("pi-optimistic:"),
      );
    expect(optimistic()).toHaveLength(1);

    // 本次回显到达：新增一条 user 行，镜像被摘除
    fixture.emit({
      type: "message_start",
      seq: 2,
      message: { role: "user", content: "你好", timestamp: 0 },
    });
    expect(optimistic()).toHaveLength(0);
  });

  it("并入回显带哨兵前缀：镜像仍被回显确认摘除（不重复）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();

    await fixture.controller.sendMessage(appendUser("并入的内容"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    fixture.startPrompt(requestId);
    // 起跑上屏：一条无前缀镜像
    expect(userMessages(fixture.controller)).toHaveLength(1);

    // 并入注入行的落盘回显带 [[queued-steer]] 前缀——比对必须剥哨兵后确认，
    // 否则镜像永久滞留（同一内容两条气泡，2026-10-27 报障）
    fixture.emit({
      type: "message_start",
      seq: 1,
      message: {
        role: "user",
        content: "[[queued-steer]] 并入的内容",
        timestamp: 0,
      },
    });
    const users = userMessages(fixture.controller);
    expect(users).toHaveLength(1);
    expect(users[0]?.id?.startsWith("pi-optimistic:")).toBe(false);
  });

  it("队列条目并入：start 帧不再推出镜像（登记随并入撤销）", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({ type: "agent_start", seq: 1 });

    await fixture.controller.sendMessage(appendUser("排队后并入"));
    const requestId = fixture.sent.at(-1)?.requestId!;
    expect(fixture.controller.getState().queue.followUp).toHaveLength(1);

    await fixture.controller.queueSteer(requestId);
    expect(fixture.steered).toEqual([requestId]);

    // sidecar 注入时会为该 reqId 发 start：登记已撤销，不得推出无前缀镜像
    //（并入回显带 [[queued-steer]] 前缀，镜像与回显会并存成两条）
    fixture.startPrompt(requestId);
    expect(userMessages(fixture.controller)).toHaveLength(0);
  });

  it("纯图消息：auto-continue 等无关 user 行不算回显", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.sendMessage(appendImageOnly());
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    const optimistic = () =>
      userMessages(fixture.controller).filter((m) =>
        m.id?.startsWith("pi-optimistic:"),
      );
    expect(optimistic()).toHaveLength(1);

    // 自动续跑行也占 user 行，但文本键非空——不能当成本次回显
    fixture.emit({
      type: "message_start",
      seq: 1,
      message: {
        role: "user",
        content: "[[auto-continue]] 请继续",
        timestamp: 0,
      },
    });
    expect(optimistic()).toHaveLength(1);

    // 真实回显：纯图，文本键为空
    fixture.emit({
      type: "message_start",
      seq: 2,
      message: {
        role: "user",
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        timestamp: 0,
      },
    });
    expect(optimistic()).toHaveLength(0);
  });

  it("纯图消息：图片处理说明行（非空文本）也能确认镜像", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.sendMessage(appendImageOnly());
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    const optimistic = () =>
      userMessages(fixture.controller).filter((m) =>
        m.id?.startsWith("pi-optimistic:"),
      );
    expect(optimistic()).toHaveLength(1);

    // 图片被压缩/降采样时 sidecar 会在正文追加 [图片…] 说明行：文本键非空，
    // 但仍是本条回显（空键的纯图镜像要认这种单方括号说明）
    fixture.emit({
      type: "message_start",
      seq: 1,
      message: {
        role: "user",
        content: [
          { type: "text", text: "\n[图片已压缩至 1MB 内联上限]" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
        timestamp: 0,
      },
    });
    expect(optimistic()).toHaveLength(0);
  });

  it("纯文档消息：不压空气泡，等回显的附件说明行", async () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    await fixture.controller.sendMessage(appendDocOnly());
    fixture.startPrompt(fixture.sent.at(-1)?.requestId!);
    // 文档不在乐观投影里（附件卡只认 image part）：不登记上屏，避免空气泡
    expect(userMessages(fixture.controller)).toHaveLength(0);

    // 回显 = 空正文 + 附件说明行
    fixture.emit({
      type: "message_start",
      seq: 1,
      message: {
        role: "user",
        content:
          "\n[用户附件：a.pdf（PDF，1KB）位于 /tmp/a.pdf，请用文件工具读取处理]",
        timestamp: 0,
      },
    });
    expect(userMessages(fixture.controller)).toHaveLength(1);
  });
});

describe("队列暂停/排序（v3.1）", () => {
  it("queuePause/queueResume 直通 sidecar（按 threadId 寻址）", async () => {
    const fixture = makeQueueFixture();
    await fixture.controller.queuePause();
    await fixture.controller.queueResume();
    expect(fixture.pausedCalls).toEqual(["thread-1"]);
    expect(fixture.resumedCalls).toEqual(["thread-1"]);
  });

  it("queueMove 按 toIndex 重排", async () => {
    const fixture = makeQueueFixture();
    await fixture.controller.queueMove("pi-2", 0);
    expect(fixture.moved).toEqual([{ id: "pi-2", toIndex: 0 }]);
  });

  it("queue_update 携带 paused：state.queue.paused 跟随（暂停/恢复都靠它回流）", () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({
      type: "queue_update",
      seq: 1,
      paused: true,
      steering: [],
      followUp: [{ id: "pi-1", content: "queued" }],
    });
    expect(fixture.controller.getState().queue.paused).toBe(true);
    expect(fixture.controller.getState().queue.followUp).toHaveLength(1);

    fixture.emit({
      type: "queue_update",
      seq: 2,
      paused: false,
      steering: [],
      followUp: [{ id: "pi-1", content: "queued" }],
    });
    expect(fixture.controller.getState().queue.paused).toBe(false);
  });

  it("queue_update 不带 paused（旧 sidecar）：视为未暂停", () => {
    const fixture = makeQueueFixture();
    fixture.controller.connect();
    fixture.emit({
      type: "queue_update",
      seq: 1,
      steering: [],
      followUp: [],
    });
    expect(fixture.controller.getState().queue.paused).toBe(false);
  });

  it("客户端不支持暂停/排序时抛错（no-op 会静默吞掉用户操作）", async () => {
    const bare = {
      getThread: async () =>
        ({ metadata: { id: "thread-1", status: "idle" }, messages: [] }) as unknown as PiThreadSnapshot,
      subscribe: () => () => {},
      onPromptStart: () => () => {},
      onPromptEnd: () => () => {},
      sendMessage: async () => {},
      clearQueue: async () => ({ steering: [], followUp: [], items: [] }),
    } as unknown as PiClient;
    const controller = new PiThreadController(bare, "thread-1");
    await expect(controller.queuePause()).rejects.toThrow("queue pause");
    await expect(controller.queueResume()).rejects.toThrow("queue resume");
    await expect(controller.queueMove("pi-1", 0)).rejects.toThrow("queue move");
  });
});

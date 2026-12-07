/**
 * 后台任务完成报告投递通道（delivery.ts）单元测试：
 * 入队 + kick、队列满回退 Inbox、manual 暂停不入队、回投开关、标记文件幂等。
 * 存储用临时目录（同 prompt-queue.test.ts 的 bootstrap）；kick 派发是异步的，
 * 入队断言以捕获到的 queue_update 帧 + delivery 状态为准，不和派发竞速。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage } from "../../src/storage/storage";
import { sessionInsert } from "../../src/storage/hostdb";
import {
  enqueueTurn,
  pauseQueue,
  PROMPT_QUEUE_LIMIT,
  resetQueueForTests,
  snapshotOf,
} from "../../src/sessions/prompt-queue";
import { enqueueDetachedReport } from "../../src/subagent/delivery";
import { setBackgroundTaskSettings } from "../../src/subagent/settings";
import { TASK_REPORT_PREFIX } from "pi-protocol";
import type { DelegationRecord } from "../../src/types";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-bg-delivery-"));
const THREAD = "t-delivery";
const SESSION = "s-delivery";

/** 捕获协议流（send/emitThreadEvent 写 process.stdout），供入队帧断言 */
const frames: Record<string, unknown>[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array) => {
  const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      frames.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      realWrite(chunk as string); // 非 JSON 行照常输出
    }
  }
  return true;
}) as typeof process.stdout.write;
afterAll(() => {
  process.stdout.write = realWrite;
});

/** 捕获到的 queue_update 帧里，是否出现过本委派的报告条目 */
function sawTaskQueueItem(delegationId: string): boolean {
  return frames.some((frame) => {
    if (frame.type !== "thread_event") return false;
    const event = frame.event as { type?: string; followUp?: Array<Record<string, unknown>> } | undefined;
    if (event?.type !== "queue_update") return false;
    return (event.followUp ?? []).some(
      (item) => typeof item.id === "string" && item.id.startsWith(`task-report:${delegationId}:`),
    );
  });
}

beforeAll(async () => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  // 会话行存在 = sessionGet 命中，投递通道走到入队分支
  await sessionInsert(SESSION, tmp);
});

/** 构造一条 detached 委派（终态，owner 指向测试会话） */
function makeDetached(
  delegationId: string,
  overrides: Partial<DelegationRecord> = {},
): DelegationRecord {
  return {
    delegationId,
    agentName: "explorer",
    modelId: "test/model",
    status: "completed",
    activity: [],
    stopRequested: false,
    startedAt: Date.now(),
    completedAt: Date.now(),
    turns: 1,
    toolCalls: 0,
    reportedToParent: false,
    mode: "detached",
    notify: true,
    delivery: "pending",
    result: {
      agentName: "explorer",
      modelId: "test/model",
      status: "completed",
      report: "the background task report",
      turns: 1,
      toolCalls: 0,
    },
    ownerSession: { sessionId: SESSION, threadId: THREAD, cwd: tmp },
    completion: Promise.resolve(),
    resolveCompletion: () => {},
    abort: () => {},
    ...overrides,
  };
}

describe("enqueueDetachedReport", () => {
  test("空闲线程：内部消息入队并 kick（哨兵 + source=task）", async () => {
    resetQueueForTests();
    const record = makeDetached("dlv-1");
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("delivered");
    // 入队事实以 queue_update 帧为准（kick 派发是异步的，快照可能已被链节取走）
    expect(sawTaskQueueItem("dlv-1")).toBe(true);
    const item = frames
      .flatMap((frame) => {
        const event = frame.event as
          | { type?: string; followUp?: Array<Record<string, unknown>> }
          | undefined;
        return event?.type === "queue_update" ? (event.followUp ?? []) : [];
      })
      .find((item) => String(item.id).startsWith("task-report:dlv-1:"));
    expect(String(item?.content).startsWith(TASK_REPORT_PREFIX)).toBe(true);
    expect(String(item?.content)).toContain("the background task report");
    expect(item?.source).toBe("task");
  });

  test("报告正文超限保头尾（哨兵仍在首行）", async () => {
    resetQueueForTests();
    const long = `${"a".repeat(9000)}${"b".repeat(9000)}`;
    const record = makeDetached("dlv-long", {
      result: {
        agentName: "explorer",
        modelId: "test/model",
        status: "completed",
        report: long,
        turns: 1,
        toolCalls: 0,
      },
    });
    await enqueueDetachedReport(record);
    const item = frames
      .flatMap((frame) => {
        const event = frame.event as
          | { type?: string; followUp?: Array<Record<string, unknown>> }
          | undefined;
        return event?.type === "queue_update" ? (event.followUp ?? []) : [];
      })
      .find((entry) => String(entry.id).startsWith("task-report:dlv-long:"));
    expect(String(item?.content).startsWith(TASK_REPORT_PREFIX)).toBe(true);
    expect(String(item?.content)).toContain("[task report truncated]");
    expect(String(item?.content).length).toBeLessThanOrEqual(12_400);
  });

  test("队列满（PROMPT_QUEUE_LIMIT）回退 Inbox（delivery=inbox，不入队）", async () => {
    resetQueueForTests();
    for (let i = 0; i < PROMPT_QUEUE_LIMIT; i++) {
      const res = enqueueTurn(`fill-${i}`, THREAD, { type: "prompt", text: `fill ${i}` });
      expect(res.ok).toBe(true);
    }
    const record = makeDetached("dlv-full");
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("inbox");
    expect(sawTaskQueueItem("dlv-full")).toBe(false);
    expect(snapshotOf(THREAD).items.every((item) => item.source !== "task")).toBe(true);
  });

  test("用户手动暂停队列（manual）：不入队，只留 Inbox", async () => {
    resetQueueForTests();
    // 空引擎没有暂停对象（sidecar 语义）：先放一条占位消息再暂停
    enqueueTurn("pause-filler", THREAD, { type: "prompt", text: "filler" });
    pauseQueue(THREAD, "manual");
    const record = makeDetached("dlv-paused");
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("inbox");
    expect(sawTaskQueueItem("dlv-paused")).toBe(false);
    expect(snapshotOf(THREAD).items.some((item) => item.source === "task")).toBe(false);
  });

  test("任务参数 notify=false：只写 Inbox，不唤醒会话", async () => {
    resetQueueForTests();
    const record = makeDetached("dlv-notify-off", { notify: false });
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("inbox");
    expect(sawTaskQueueItem("dlv-notify-off")).toBe(false);
  });

  test("全局回投方式 inbox：只写 Inbox；恢复 auto 后照常入队", async () => {
    resetQueueForTests();
    await setBackgroundTaskSettings({ report: "inbox" });
    const record = makeDetached("dlv-global-inbox");
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("inbox");
    expect(sawTaskQueueItem("dlv-global-inbox")).toBe(false);

    await setBackgroundTaskSettings({ report: "auto" });
    const record2 = makeDetached("dlv-global-auto");
    await enqueueDetachedReport(record2);
    expect(record2.delivery).toBe("delivered");
    expect(sawTaskQueueItem("dlv-global-auto")).toBe(true);
  });

  test("owner 会话不存在：停留在 inbox，不抛错", async () => {
    resetQueueForTests();
    const record = makeDetached("dlv-missing", {
      ownerSession: { sessionId: "no-such-session", threadId: "t-none", cwd: tmp },
    });
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("inbox");
    expect(sawTaskQueueItem("dlv-missing")).toBe(false);
  });

  test("同进程二次投递（delivery 已非 pending）：幂等退出", async () => {
    resetQueueForTests();
    const record = makeDetached("dlv-idem");
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("delivered");
    // 二次 settle 竞态（状态已离开 pending）：不重复入队
    await enqueueDetachedReport(record);
    const taskItems = [
      ...new Set(
        frames.flatMap((frame) => {
          const event = frame.event as
            | { type?: string; followUp?: Array<Record<string, unknown>> }
            | undefined;
          return event?.type === "queue_update"
            ? (event.followUp ?? [])
                .filter((entry) =>
                  String(entry.id).startsWith("task-report:dlv-idem:"),
                )
                .map((entry) => String(entry.id))
            : [];
        }),
      ),
    ];
    expect(taskItems).toHaveLength(1);
  });

  test("无 ownerSession：无法寻址，直接退出", async () => {
    resetQueueForTests();
    const record = makeDetached("dlv-no-owner", { ownerSession: undefined });
    await enqueueDetachedReport(record);
    expect(record.delivery).toBe("pending");
  });

  test("await 期间 TaskWait 消费了报告（reportedToParent）：不再自动开一轮", async () => {
    resetQueueForTests();
    const record = makeDetached("dlv-taskwait-race");
    const delivery = enqueueDetachedReport(record);
    // settle 后 TaskWait 的 completion 微任务会先把报告交给父代理：
    // 模拟同窗口置位，投递在 sessionGet 之后必须看见并退出
    record.reportedToParent = true;
    await delivery;
    expect(record.delivery).toBe("inbox");
    expect(sawTaskQueueItem("dlv-taskwait-race")).toBe(false);
  });

  test("reqId 带 completedAt（resume 后二次投递不撞号）", async () => {
    resetQueueForTests();
    const at1 = Date.now() - 5_000;
    const first = makeDetached("dlv-req", { completedAt: at1 });
    await enqueueDetachedReport(first);
    const second = makeDetached("dlv-req", { completedAt: at1 + 1_000 });
    await enqueueDetachedReport(second);
    // queue_update 会随入队/派发多次广播同一 id：按去重后的条目 id 对账
    const ids = [
      ...new Set(
        frames
          .flatMap((frame) => {
            const event = frame.event as
              | { type?: string; followUp?: Array<Record<string, unknown>> }
              | undefined;
            return event?.type === "queue_update" ? (event.followUp ?? []) : [];
          })
          .filter((item) => String(item.id).startsWith("task-report:dlv-req:"))
          .map((item) => String(item.id)),
      ),
    ];
    // 两次投递各一个 id，且带不同 completedAt（不撞号）
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.startsWith("task-report:dlv-req:"))).toBe(true);
  });
});

describe("队列快照携带 source", () => {
  test("snapshotOf 携带 source=task（重启后队列条仍按后台任务渲染）", () => {
    resetQueueForTests();
    enqueueTurn("task-report:x:1", THREAD, {
      type: "prompt",
      text: `${TASK_REPORT_PREFIX}x`,
      source: "task",
    });
    const item = snapshotOf(THREAD).items.at(-1)!;
    expect(item.source).toBe("task");
  });
});

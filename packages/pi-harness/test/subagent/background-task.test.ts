/**
 * 后台任务（Task runInBackground / detached 委派）生命周期单元测试：
 * attached/detached 过滤、超时结算、心跳标记、快照 mode、恢复 prompt 过滤。
 * 不触碰 Agent/模型目录（同 subagent.test.ts 的 makeRecord/makeRun 模式）。
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  attachedDelegations,
  delegationHeartbeat,
  delegationResumeText,
  getDelegationSnapshot,
  markOwnerSessionClosed,
  registerDelegation,
  runningDelegations,
  settleDelegation,
} from "../../src/subagent/subagent";
import { createRetryBudget } from "../../src/model/provider-retry";
import type {
  DelegationRecord,
  Running,
  SubagentRunResult,
} from "../../src/types";

/** 构造最小可用的委派登记项（同 subagent.test.ts；不触碰 Agent/模型） */
function makeRecord(
  delegationId: string,
  overrides: Partial<DelegationRecord> = {},
): DelegationRecord {
  let resolveCompletion: () => void = () => {};
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  return {
    delegationId,
    agentName: "explorer",
    modelId: "test/model",
    status: "running",
    activity: [],
    stopRequested: false,
    startedAt: Date.now(),
    turns: 0,
    toolCalls: 0,
    reportedToParent: false,
    completion,
    resolveCompletion,
    abort: () => {},
    ...overrides,
  };
}

function makeRun(records: DelegationRecord[] = []): Running {
  return {
    agent: { state: { messages: [] } } as unknown as Running["agent"],
    threadId: "t-bg",
    appMode: "code",
    sessionId: "s-bg",
    cwd: ".",
    externalDirs: [],
    persistedSeq: 0,
    jsonlSeq: 0,
    compactionGeneration: 0,
    pendingOverflowRecovery: false,
    providerRetry: createRetryBudget(),
    retryCapture: {},
    providerRetryChunkId: "retry-1",
    providerRetryActive: false,
    providerRetryTurnSeq: 1,
    delegations: new Map(records.map((r) => [r.delegationId, r])),
    stopRequested: false,
    mode: "agent",
    approvalLevel: "auto",
    planning: "inactive",
    baseTools: [],
    subagentTools: [],
    pendingToolApprovals: new Map(),
    lastSeenAt: Date.now(),
    usagePending: 0,
  };
}

function settledResult(
  status: SubagentRunResult["status"] = "completed",
): SubagentRunResult {
  return {
    agentName: "explorer",
    modelId: "test/model",
    status,
    report: `report-${status}`,
    turns: 1,
    toolCalls: 2,
  };
}

describe("attachedDelegations", () => {
  test("只返回 attached 的运行中委派（收敛循环等它）", () => {
    const attached = makeRecord("a-attached");
    const detached = makeRecord("a-detached", { mode: "detached" });
    const done = makeRecord("a-done", { status: "completed" });
    const run = makeRun([attached, detached, done]);
    expect(attachedDelegations(run).map((r) => r.delegationId)).toEqual([
      "a-attached",
    ]);
    // runningDelegations 不区分模式（并发名额两者共用）
    expect(runningDelegations(run).length).toBe(2);
  });

  test("缺省 mode 视为 attached（老记录不迁移）", () => {
    const run = makeRun([makeRecord("a-legacy")]);
    expect(attachedDelegations(run).length).toBe(1);
  });
});

describe("settleDelegation 后台超时", () => {
  test("stopReason=timeout 的 aborted 结果结算为 failed + TASK_TIMEOUT", () => {
    const record = makeRecord("bg-timeout", {
      mode: "detached",
      stopRequested: true,
      stopReason: "timeout",
      timeoutMs: 30_000,
    });
    const run = makeRun([record]);
    settleDelegation(run, record, {
      ...settledResult("aborted"),
      report: "was aborted",
    });
    expect(record.status).toBe("failed");
    expect(record.result?.status).toBe("failed");
    expect(record.result?.error?.code).toBe("TASK_TIMEOUT");
    expect(record.result?.error?.message).toContain("30s");
    // 活动流的终态 status 同步为 failed（面板/Inbox 不显示「已停止」）
    expect(record.activity.at(-1)).toMatchObject({ kind: "status", status: "failed" });
  });

  test("用户主动停止（无 stopReason）仍是 stopped，不走超时分支", () => {
    const record = makeRecord("bg-stop", {
      mode: "detached",
      stopRequested: true,
    });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("aborted"));
    expect(record.status).toBe("stopped");
  });

  test("超时标记在窗口内置位但任务已完成：按 completed 结算（不算超时）", () => {
    // 定时器 fire 与 settle 之间的竞态：子代理恰好做完了，超时标记作废
    const record = makeRecord("bg-race", {
      mode: "detached",
      stopRequested: true,
      stopReason: "timeout",
    });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("completed"));
    expect(record.status).toBe("completed");
    expect(record.result?.error).toBeUndefined();
  });

  test("结算时清掉超时定时器", () => {
    let cleared = false;
    const record = makeRecord("bg-clear", {
      mode: "detached",
      clearTimer: () => {
        cleared = true;
      },
    });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult());
    expect(cleared).toBe(true);
    expect(record.clearTimer).toBeUndefined();
  });

  test("detached 且未被父代理消费时触发投递（delivery 离开 pending）", async () => {
    const record = makeRecord("bg-deliver", {
      mode: "detached",
      ownerSession: { sessionId: "missing-session", threadId: "t-x", cwd: "." },
    });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult());
    // 单元环境无该会话行：投递通道会话不存在 → 停留在 inbox（不抛错）
    await new Promise((r) => setTimeout(r, 20));
    expect(record.delivery).toBe("inbox");
  });

  test("detached 且已 reportedToParent（TaskWait 消费过）不触发投递", async () => {
    const record = makeRecord("bg-consumed", {
      mode: "detached",
      reportedToParent: true,
      ownerSession: { sessionId: "s", threadId: "t", cwd: "." },
    });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult());
    await new Promise((r) => setTimeout(r, 10));
    expect(record.delivery).toBeUndefined();
  });

  test("attached 结算不触发投递（报告归收敛循环/TaskWait）", async () => {
    const record = makeRecord("bg-attached", {
      ownerSession: { sessionId: "s", threadId: "t", cwd: "." },
    });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult());
    await new Promise((r) => setTimeout(r, 10));
    expect(record.delivery).toBeUndefined();
  });
});

describe("后台墓碑（已删除会话）", () => {
  test("markOwnerSessionClosed 后 settle 不写 Inbox、不触发投递", async () => {
    const record = makeRecord("bg-tomb", {
      mode: "detached",
      ownerSession: { sessionId: "deleted-session", threadId: "t-tomb", cwd: "." },
    });
    const run = makeRun([record]);
    markOwnerSessionClosed("deleted-session");
    const inboxBefore = record.activity.length;
    settleDelegation(run, record, settledResult());
    await new Promise((r) => setTimeout(r, 20));
    // delivery 保持未投递（settle 的投递分支被墓碑拦下）
    expect(record.delivery).toBeUndefined();
    // 活动流照常写终态（回放不受墓碑影响）
    expect(record.activity.length).toBeGreaterThan(inboxBefore);
  });
});

describe("detached 心跳与恢复 prompt", () => {
  test("心跳带 [background] 标记（模型据此区分本轮是否等待）", () => {
    const line = delegationHeartbeat(
      makeRecord("bg-hb", { mode: "detached", startedAt: Date.now() - 5000 }),
    );
    expect(line).toContain("[background]");
    expect(line).toContain("running");
    const attachedLine = delegationHeartbeat(makeRecord("hb-attached"));
    expect(attachedLine).not.toContain("[background]");
  });

  test("delegationResumeText 不收敛 detached 的已结算报告（归投递通道）", () => {
    const detached = makeRecord("bg-resume", {
      mode: "detached",
      status: "completed",
    });
    detached.result = settledResult();
    const attached = makeRecord("at-resume", { status: "completed" });
    attached.result = settledResult();
    const text = delegationResumeText(makeRun([detached, attached]));
    // 报告正文里的委派 id 是 8 位短前缀（与 Task 工具结果同口径）
    expect(text).toContain("at-resum");
    expect(text).not.toContain("bg-resum");
    // detached 记录不被标记（投递通道仍可认领）
    expect(detached.reportedToParent).toBe(false);
    expect(attached.reportedToParent).toBe(true);
  });
});

describe("快照带 mode", () => {
  test("detached 记录快照 mode=detached；缺省记录 attached", () => {
    const detached = makeRecord("snap-detached-full", { mode: "detached" });
    registerDelegation(detached);
    const legacy = makeRecord("snap-legacy-full");
    registerDelegation(legacy);
    expect(getDelegationSnapshot("snap-detached-full")?.record.mode).toBe("detached");
    expect(getDelegationSnapshot("snap-legacy-full")?.record.mode).toBe("attached");
  });
});

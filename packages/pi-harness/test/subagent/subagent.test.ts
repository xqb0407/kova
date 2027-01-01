import { afterAll, describe, expect, test } from "bun:test";
import {
  MAX_ACTIVITY_ITEMS,
  MAX_SUBAGENT_REPORT_CHARS,
  applyActivityToProgress,
  boundedReport,
  delegationAlertRequestMessage,
  delegationAlertText,
  delegationHeartbeat,
  delegationResumeText,
  getDelegationSnapshot,
  normalizeSubagentName,
  parseModelKey,
  pushActivity,
  flushPendingActivityDeltas,
  raiseDelegationAlert,
  registerDelegation,
  runningDelegations,
  settleDelegation,
  summarizeToolArgs,
  waitForDelegations,
} from "../../src/subagent/subagent";
import { createRetryBudget } from "../../src/model/provider-retry";
import { SubagentRun } from "../../src/subagent/run";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  DelegationRecord,
  Running,
  SubagentAlert,
  SubagentRunResult,
} from "../../src/types";

/** 捕获 pushActivity/settleDelegation 的自发通知行（避免污染测试输出，并可断言） */
const broadcastLines: Record<string, unknown>[] = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array) => {
  const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      broadcastLines.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      realWrite(chunk as string); // 非 JSON 行照常输出
    }
  }
  return true;
}) as typeof process.stdout.write;
afterAll(() => {
  process.stdout.write = realWrite;
});

/** 构造最小可用的委派登记项（不触碰 Agent / 模型目录） */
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
    // 提醒注入会写 Agent 消息历史（持久化转录），测试给一个最小 state
    agent: { state: { messages: [] } } as unknown as Running["agent"],
    threadId: "t-subagent",
    appMode: "code",
    sessionId: "s",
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
    approvalLevel: "ask",
    planning: "inactive",
    baseTools: [],
    subagentTools: [],
    pendingToolApprovals: new Map(),
    lastSeenAt: Date.now(),
    usagePending: 0,
  };
}

function settledResult(status: SubagentRunResult["status"] = "completed"): SubagentRunResult {
  return {
    agentName: "explorer",
    modelId: "test/model",
    status,
    report: `report-${status}`,
    turns: 1,
    toolCalls: 2,
  };
}

describe("normalizeSubagentName", () => {
  test("去空白并小写", () => {
    expect(normalizeSubagentName("  Explorer ")).toBe("explorer");
  });
});

describe("parseModelKey", () => {
  test("标准 provider/modelId", () => {
    expect(parseModelKey("anthropic/claude-sonnet-4")).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-4",
    });
  });

  test("modelId 本身可以含斜杠（首个 / 分隔）", () => {
    expect(parseModelKey("custom-x/deepseek/r1")).toEqual({
      provider: "custom-x",
      modelId: "deepseek/r1",
    });
  });

  test("非法输入返回 undefined", () => {
    expect(parseModelKey("no-slash")).toBeUndefined();
    expect(parseModelKey("/leading")).toBeUndefined();
    expect(parseModelKey("trailing/")).toBeUndefined();
  });
});

describe("boundedReport", () => {
  test("短报告原样返回（trim）", () => {
    expect(boundedReport("  hello  ")).toBe("hello");
  });

  test("超长报告保留头尾并受上限约束", () => {
    const long = `${"a".repeat(9000)}${"b".repeat(9000)}`;
    const out = boundedReport(long);
    expect(out.length).toBeLessThanOrEqual(MAX_SUBAGENT_REPORT_CHARS);
    expect(out).toContain("[subagent report truncated]");
    expect(out.startsWith("a")).toBe(true);
    expect(out.endsWith("b")).toBe(true);
  });
});

describe("delegationHeartbeat", () => {
  test("running 记录显示已运行秒数", () => {
    const line = delegationHeartbeat(
      makeRecord("abcdef123456", { status: "running", startedAt: Date.now() - 5000 }),
    );
    expect(line).toContain("explorer (abcdef12)");
    expect(line).toContain("running");
  });

  test("已结算记录显示状态与耗时", () => {
    const startedAt = Date.now() - 10_000;
    const line = delegationHeartbeat(
      makeRecord("abcdef123456", {
        status: "completed",
        startedAt,
        completedAt: startedAt + 2000,
      }),
    );
    expect(line).toContain("completed after 2s");
  });
});

describe("settleDelegation", () => {
  test("结算写入结果并唤醒 completion", async () => {
    const record = makeRecord("r1");
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("completed"));
    expect(record.status).toBe("completed");
    expect(record.result?.report).toBe("report-completed");
    await record.completion; // 不挂起即通过
  });

  test("stopRequested + aborted 归类为 stopped", () => {
    const record = makeRecord("r2", { stopRequested: true });
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("aborted"));
    expect(record.status).toBe("stopped");
  });

  test("子代理的 token 记账汇给父 run（它的用量不进父转录，不在这里收就永远看不到）", () => {
    const record = makeRecord("r-tokens");
    const run = makeRun([record]);
    expect(run.usagePending).toBe(0);
    settleDelegation(run, record, { ...settledResult("completed"), tokens: 12_345 });
    expect(run.usagePending).toBe(12_345);
  });

  test("重复结算不重复记账（同一笔 token 只汇一次）", () => {
    const record = makeRecord("r-tokens-dup");
    const run = makeRun([record]);
    settleDelegation(run, record, { ...settledResult("completed"), tokens: 100 });
    settleDelegation(run, record, { ...settledResult("failed"), tokens: 999 });
    expect(run.usagePending).toBe(100);
  });

  test("老结果没有 tokens 字段时按 0 处理（不产生 NaN）", () => {
    const record = makeRecord("r-tokens-legacy");
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("completed"));
    expect(run.usagePending).toBe(0);
  });

  test("重复结算被忽略", () => {
    const record = makeRecord("r3");
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("completed"));
    settleDelegation(run, record, settledResult("failed"));
    expect(record.status).toBe("completed");
  });

  test("已完成记录超过保留上限时丢弃最旧的", () => {
    const records = Array.from({ length: 55 }, (_, i) =>
      makeRecord(`cap-${String(i).padStart(2, "0")}`, { completedAt: i }),
    );
    const run = makeRun(records);
    for (const r of records) settleDelegation(run, r, settledResult());
    // 上限 50：最旧的 5 条被丢弃，running 永不丢弃
    expect(runningDelegations(run)).toEqual([]);
    expect(run.delegations.size).toBe(50);
    expect(run.delegations.has("cap-00")).toBe(false);
    expect(run.delegations.has("cap-54")).toBe(true);
  });
});

describe("runningDelegations", () => {
  test("只返回 running 状态的记录", () => {
    const run = makeRun([
      makeRecord("a"),
      makeRecord("b", { status: "completed" }),
      makeRecord("c"),
    ]);
    expect(runningDelegations(run).map((r) => r.delegationId)).toEqual(["a", "c"]);
  });
});

describe("delegationResumeText", () => {
  test("未投递的已结算报告进入恢复 prompt 并被标记", () => {
    const record = makeRecord("11111111aaaa", { status: "completed" });
    const run = makeRun([record]);
    record.result = settledResult();
    const text = delegationResumeText(run);
    expect(text).toContain("explorer");
    expect(text).toContain("report-completed");
    expect(text).toContain("delegation 11111111, completed");
    // 哨兵前缀（pi-protocol 单源判定）：UI 各路径按它隐藏这条 user 注入，
    // 不带哨兵会在刷新后渲染成用户气泡
    expect(text.startsWith("[[subagent-report]] ")).toBe(true);
    expect(record.reportedToParent).toBe(true);
    // 第二次没有可投递内容
    expect(delegationResumeText(run)).toBe("");
  });

  test("TaskWait 已投递的报告不重复投递", () => {
    const record = makeRecord("22222222bbbb", { status: "completed", reportedToParent: true });
    const run = makeRun([record]);
    record.result = settledResult();
    expect(delegationResumeText(run)).toBe("");
  });

  test("仍有运行中的委派时附上心跳行", () => {
    const done = makeRecord("33333333cccc", { status: "completed" });
    done.result = settledResult();
    const running = makeRecord("44444444dddd", { agentName: "fixer" });
    const text = delegationResumeText(makeRun([done, running]));
    expect(text).toContain("Still running:");
    expect(text).toContain("fixer (44444444)");
  });
});

describe("pushActivity", () => {
  test("条目入缓冲并广播 subagent_activity 通知行", () => {
    const record = makeRecord("act-1");
    pushActivity(record, { kind: "turn", n: 1, at: 1000 });
    expect(record.activity).toEqual([{ kind: "turn", n: 1, at: 1000 }]);
    const line = broadcastLines.at(-1);
    expect(line).toMatchObject({
      type: "subagent_activity",
      delegationId: "act-1",
      item: { kind: "turn", n: 1 },
    });
    // 通知行没有 id 字段（自发广播，不进请求配对）
    expect(line && "id" in line).toBe(false);
  });

  test("缓冲超限先丢最旧的增量项、结构事件保留", () => {
    const record = makeRecord("act-2");
    pushActivity(record, { kind: "turn", n: 1, at: 1 });
    for (let i = 0; i < MAX_ACTIVITY_ITEMS; i++) {
      pushActivity(record, { kind: "text", op: "delta", id: "c0", delta: "x", at: i });
      flushPendingActivityDeltas(record.delegationId);
    }
    expect(record.activity.length).toBe(MAX_ACTIVITY_ITEMS);
    // 结构事件（turn）仍在，且是最旧增量被丢弃换来的
    expect(record.activity[0]).toMatchObject({ kind: "turn" });
    expect(record.activity.some((x) => x.kind === "turn")).toBe(true);
  });

  test("文本/思考增量按窗口合并：同 id 增量拼成一条，结构事件前冲刷", () => {
    const record = makeRecord("act-coalesce");
    pushActivity(record, { kind: "text", op: "delta", id: "c0", delta: "a", at: 1 });
    pushActivity(record, { kind: "text", op: "delta", id: "c0", delta: "b", at: 2 });
    // 窗口内挂起，不逐条进缓冲/广播
    expect(record.activity).toHaveLength(0);
    pushActivity(record, { kind: "text", op: "end", id: "c0", at: 3 });
    expect(record.activity).toEqual([
      { kind: "text", op: "delta", id: "c0", delta: "ab", at: 2 },
      { kind: "text", op: "end", id: "c0", at: 3 },
    ]);
  });

  test("无增量可丢时丢弃最旧一项（缓冲不超上限）", () => {
    const record = makeRecord("act-3");
    for (let i = 0; i < MAX_ACTIVITY_ITEMS; i++) {
      pushActivity(record, { kind: "turn", n: i, at: i });
    }
    pushActivity(record, { kind: "turn", n: 999, at: 999 });
    expect(record.activity.length).toBe(MAX_ACTIVITY_ITEMS);
    expect(record.activity[0]).toMatchObject({ n: 1 });
  });
});

describe("settleDelegation 活动流", () => {
  test("结算追加 status 条目（带报告）", () => {
    const record = makeRecord("settle-act");
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult("completed"));
    const last = record.activity.at(-1);
    expect(last).toMatchObject({
      kind: "status",
      status: "completed",
      turns: 1,
      toolCalls: 2,
      report: "report-completed",
    });
  });
});

describe("summarizeToolArgs", () => {
  test("取首个有值的常见目标字段", () => {
    expect(summarizeToolArgs({ command: "ls -la" })).toBe("ls -la");
    // 字段优先级 command > file_path > path > pattern > query > url > description
    expect(summarizeToolArgs({ file_path: "/tmp/a.ts" })).toBe("/tmp/a.ts");
    expect(summarizeToolArgs({ command: "git status", file_path: "ignored" })).toBe("git status");
    expect(summarizeToolArgs({ pattern: "foo" })).toBe("foo");
  });

  test("多行取首行、超长截断、无值返回 undefined", () => {
    expect(summarizeToolArgs({ command: "first\nsecond" })).toBe("first");
    expect((summarizeToolArgs({ query: "q".repeat(150) }) ?? "").length).toBeLessThanOrEqual(101);
    expect(summarizeToolArgs({})).toBeUndefined();
    expect(summarizeToolArgs(null)).toBeUndefined();
  });
});

describe("getDelegationSnapshot", () => {
  test("完整 id 与 ≥4 位前缀均可查，返回 record 元信息与活动副本", () => {
    const record = makeRecord("1a2b3c4d-full-id", {
      description: "探索管线",
      status: "completed",
      completedAt: 2000,
      turns: 3,
      toolCalls: 5,
    });
    record.result = settledResult();
    pushActivity(record, { kind: "turn", n: 1, at: 1 });
    registerDelegation(record);
    const snap = getDelegationSnapshot("1a2b3c4d-full-id");
    expect(snap).toBeDefined();
    expect(snap!.record).toMatchObject({
      agentName: "explorer",
      modelId: "test/model",
      description: "探索管线",
      status: "completed",
      turns: 3,
      toolCalls: 5,
      report: "report-completed",
    });
    expect(snap!.items).toEqual([{ kind: "turn", n: 1, at: 1 }]);
    // 前缀查询（Task 结果文本里的 8 位短 id 语义）
    expect(getDelegationSnapshot("1a2b3c4d")).toBeDefined();
    // 过短前缀（<4）不匹配
    expect(getDelegationSnapshot("1a2")).toBeUndefined();
    expect(getDelegationSnapshot("nope-nope")).toBeUndefined();
  });

  test("状态条目不回放进 items（快照 record 才是权威）", () => {
    const record = makeRecord("snap-status-marker", { status: "interrupted" });
    // 上一轮终态 + 本轮 resume 的 running 标记都在活动缓冲里
    record.activity.push({
      kind: "status",
      status: "completed",
      turns: 20,
      toolCalls: 72,
      report: "old report",
      canResume: true,
      at: 1,
    });
    record.activity.push({
      kind: "status",
      status: "running",
      turns: 20,
      toolCalls: 72,
      canResume: false,
      at: 2,
    });
    record.activity.push({ kind: "turn", n: 21, at: 3 });
    registerDelegation(record);

    const snap = getDelegationSnapshot("snap-status-marker")!;
    expect(snap.record.status).toBe("interrupted");
    expect(snap.items).toEqual([{ kind: "turn", n: 21, at: 3 }]);
  });

  test("items 是副本，改不动缓冲", () => {
    const record = makeRecord("snap-copy");
    registerDelegation(record);
    const snap = getDelegationSnapshot("snap-copy")!;
    snap.items.push({ kind: "turn", n: 42, at: 1 });
    expect(record.activity.length).toBe(0);
  });
});

describe("waitForDelegations", () => {
  test("已全部结算时立即返回（未超时/未被告警唤醒）", async () => {
    const record = makeRecord("w1", { status: "completed" });
    const outcome = await waitForDelegations([record], 1, Date.now() + 1000);
    expect(outcome).toEqual({ timedOut: false, alerted: false });
  });

  test("结算发生在截止前返回 settled", async () => {
    const record = makeRecord("w2");
    const run = makeRun([record]);
    setTimeout(() => settleDelegation(run, record, settledResult()), 20);
    const outcome = await waitForDelegations([record], 1, Date.now() + 5000);
    expect(outcome).toEqual({ timedOut: false, alerted: false });
  });

  test("截止时间已过返回 timedOut", async () => {
    const record = makeRecord("w3");
    const outcome = await waitForDelegations([record], 1, Date.now() - 1);
    expect(outcome).toEqual({ timedOut: true, alerted: false });
  });

  test("外部中止信号返回 timedOut", async () => {
    const record = makeRecord("w4");
    const controller = new AbortController();
    const promise = waitForDelegations([record], 1, null, controller.signal);
    controller.abort();
    expect(await promise).toEqual({ timedOut: true, alerted: false });
  });

  test("停滞提醒提前唤醒等待（委派仍在 running，不是超时）", async () => {
    const record = makeRecord("w5", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    const promise = waitForDelegations([record], 1, Date.now() + 5000);
    setTimeout(() => raiseDelegationAlert(record, stallAlert(record)), 10);
    expect(await promise).toEqual({ timedOut: false, alerted: true });
    expect(record.alerts?.length).toBe(1);
  });

  test("过时提醒不唤醒等待（继续等到截止）", async () => {
    const record = makeRecord("w6", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    raiseDelegationAlert(record, stallAlert(record));
    record.progress!.lastProgressAt = 2000; // 生成提醒后有了新进展
    const outcome = await waitForDelegations([record], 1, Date.now() + 30);
    expect(outcome).toEqual({ timedOut: true, alerted: false });
  });
});

/** 构造一条停滞提醒（lastProgressAt 默认取记录当前进展，出队校验可通过） */
function stallAlert(record: DelegationRecord, overrides: Partial<SubagentAlert> = {}): SubagentAlert {
  const lastProgressAt = record.progress?.lastProgressAt ?? record.startedAt;
  return {
    kind: "stall",
    delegationId: record.delegationId,
    agentName: record.agentName,
    modelId: record.modelId,
    ordinal: 1,
    runningForMs: 130_000,
    noProgressForMs: 120_000,
    lastProgressAt,
    runningTools: (record.progress?.runningTools ?? []).map((tool) => ({
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      ...(tool.summary ? { summary: tool.summary } : {}),
      runningForMs: 120_000,
    })),
    ...(record.progress?.lastRetry ? { lastRetry: record.progress.lastRetry } : {}),
    nextReportInMs: 240_000,
    at: Date.now(),
    ...overrides,
  };
}

describe("delegationAlertText", () => {
  test("带哨兵、含结构化块，消费一次后清空", () => {
    const record = makeRecord("alert-1", {
      progress: {
        lastProgressAt: 1000,
        runningTools: [],
        lastRetry: { attempt: 4, maxRetries: 10, code: "PROVIDER_RATE_LIMITED", at: 900 },
      },
    });
    raiseDelegationAlert(record, stallAlert(record));
    const text = delegationAlertText([record]);
    expect(text.startsWith("[[subagent-alert]] ")).toBe(true);
    expect(text).toContain("<background-agent-stall>");
    expect(text).toContain("<provider-retry attempt=\"4\" max=\"10\" code=\"PROVIDER_RATE_LIMITED\">");
    expect(text).toContain("status report, not a failure");
    expect(record.alerts).toBeUndefined();
    expect(delegationAlertText([record])).toBe("");
  });

  test("TaskWait 口径不带哨兵", () => {
    const record = makeRecord("alert-2", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    raiseDelegationAlert(record, stallAlert(record));
    const text = delegationAlertText([record], { sentinel: false });
    expect(text.startsWith("[SYSTEM NOTIFICATION")).toBe(true);
    expect(text).not.toContain("[[subagent-alert]]");
  });

  test("生成后有了新进展：过时提醒被丢弃", () => {
    const record = makeRecord("alert-3", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    raiseDelegationAlert(record, stallAlert(record));
    record.progress!.lastProgressAt = 2000;
    expect(delegationAlertText([record])).toBe("");
    expect(record.alerts).toBeUndefined();
  });

  test("等审批时丢弃；结算时清空", () => {
    const record = makeRecord("alert-4", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    raiseDelegationAlert(record, stallAlert(record));
    expect(delegationAlertText([record], { isWaiting: () => true })).toBe("");

    raiseDelegationAlert(record, stallAlert(record));
    const run = makeRun([record]);
    settleDelegation(run, record, settledResult());
    expect(record.alerts).toBeUndefined();
    expect(delegationAlertText([record])).toBe("");
  });
});

describe("delegationAlertRequestMessage（回合内请求前注入）", () => {
  test("消费仍成立的提醒并生成隐藏 user 消息", () => {
    const record = makeRecord("req-1", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    const run = makeRun([record]);
    raiseDelegationAlert(record, stallAlert(record));

    const message = delegationAlertRequestMessage(run);
    expect(message?.role).toBe("user");
    expect(String(message?.content)).toContain("[[subagent-alert]]");
    expect(String(message?.content)).toContain("<background-agent-stall>");
    // 写进 Agent 消息历史：请求失败/压缩重建后提醒仍可恢复
    expect(run.agent.state.messages).toHaveLength(1);
    expect(run.agent.state.messages[0]).toBe(message!);
    expect(record.alerts).toBeUndefined();
    expect(delegationAlertRequestMessage(run)).toBeUndefined();
    // 不重复写入
    expect(run.agent.state.messages).toHaveLength(1);
  });

  test("过时/等审批的提醒不注入", () => {
    const stale = makeRecord("req-2", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    raiseDelegationAlert(stale, stallAlert(stale));
    stale.progress!.lastProgressAt = 2000;
    expect(delegationAlertRequestMessage(makeRun([stale]))).toBeUndefined();

    const waiting = makeRecord("req-3", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    const run = makeRun([waiting]);
    run.pendingToolApprovals.set("approval-1", {
      delegationId: waiting.delegationId,
    } as never);
    raiseDelegationAlert(waiting, stallAlert(waiting));
    expect(delegationAlertRequestMessage(run)).toBeUndefined();
    expect(waiting.alerts).toBeUndefined();
  });

  test("只注入 attached 的停滞提醒：detached 后台任务不打扰父会话", () => {
    const attached = makeRecord("req-attached", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    const detached = makeRecord("req-detached", {
      mode: "detached",
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    const run = makeRun([attached, detached]);
    raiseDelegationAlert(attached, stallAlert(attached));
    raiseDelegationAlert(detached, stallAlert(detached));

    const message = delegationAlertRequestMessage(run);
    expect(message).toBeDefined();
    // attached 的提醒被消费；detached 的仍留在记录里（父轮不在等它）
    expect(attached.alerts).toBeUndefined();
    expect(detached.alerts).toHaveLength(1);
  });

  test("Stop 之后不再往模型请求里注入", () => {
    const record = makeRecord("req-stop", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    const run = makeRun([record]);
    raiseDelegationAlert(record, stallAlert(record));
    run.stopRequested = true;
    expect(delegationAlertRequestMessage(run)).toBeUndefined();
    // 未消费，交给结算清理
    expect(record.alerts).toHaveLength(1);
  });

  test("过时提醒之后的当前提醒仍能唤醒同一等待者", async () => {
    const record = makeRecord("w7", {
      progress: { lastProgressAt: 1000, runningTools: [] },
    });
    // 先放一条过时提醒：等待开始时不应被它唤醒
    raiseDelegationAlert(record, stallAlert(record));
    record.progress!.lastProgressAt = 2000;

    const promise = waitForDelegations([record], 1, Date.now() + 5000);
    setTimeout(() => {
      raiseDelegationAlert(record, stallAlert(record, { lastProgressAt: 2000 }));
    }, 10);
    expect(await promise).toEqual({ timedOut: false, alerted: true });
    expect(record.alerts).toHaveLength(2);
  });
});

describe("进展快照与心跳", () => {
  test("算进展的活动推进 lastProgressAt；重试只记 lastRetry", () => {
    const record = makeRecord("progress-1", {
      progress: { lastProgressAt: 100, runningTools: [] },
    });
    expect(
      applyActivityToProgress(record, {
        kind: "tool",
        op: "start",
        toolCallId: "t1",
        toolName: "bash",
        argsSummary: "pnpm test",
        at: 200,
      }),
    ).toBe(true);
    expect(record.progress?.lastProgressAt).toBe(200);
    expect(record.progress?.runningTools).toHaveLength(1);

    // 流式增量不算进展
    expect(
      applyActivityToProgress(record, {
        kind: "text",
        op: "delta",
        id: "c0",
        delta: "x",
        at: 300,
      }),
    ).toBe(false);
    expect(record.progress?.lastProgressAt).toBe(200);

    // provider 重试等待不算进展，只记录重试读数
    expect(
      applyActivityToProgress(record, {
        kind: "retry",
        attempt: 4,
        maxRetries: 10,
        delayMs: 8000,
        code: "PROVIDER_RATE_LIMITED",
        at: 400,
      }),
    ).toBe(false);
    expect(record.progress?.lastProgressAt).toBe(200);
    expect(record.progress?.lastRetry?.attempt).toBe(4);
    expect(record.progress?.retryStartedAt).toBe(400);

    // 工具结束算进展并移除在途工具
    expect(
      applyActivityToProgress(record, {
        kind: "tool",
        op: "end",
        toolCallId: "t1",
        toolName: "bash",
        at: 500,
      }),
    ).toBe(true);
    expect(record.progress?.runningTools).toHaveLength(0);
    expect(record.progress?.lastRetry).toBeUndefined();
    expect(record.progress?.retryStartedAt).toBeUndefined();
  });

  test("resume 的 running 活动重置执行起点，心跳按本轮计时", () => {
    const now = Date.now();
    const record = makeRecord("progress-resume", {
      startedAt: now - 86_400_000,
      executionStartedAt: now - 86_400_000,
      progress: { lastProgressAt: now - 86_400_000, runningTools: [] },
    });
    applyActivityToProgress(record, {
      kind: "status",
      status: "running",
      turns: 1,
      toolCalls: 0,
      at: now - 5_000,
    });
    expect(record.executionStartedAt).toBe(now - 5_000);
    const line = delegationHeartbeat(record);
    expect(line).toContain("running 5s");
    expect(line).not.toContain("86400s");
  });

  test("UHP 的 error 事件（maxRetries=0）只记读数，不启动提前提醒", () => {
    const record = makeRecord("progress-uhp", {
      progress: { lastProgressAt: 100, runningTools: [] },
    });
    applyActivityToProgress(record, {
      kind: "retry",
      attempt: 0,
      maxRetries: 0,
      delayMs: 0,
      code: "UHP_ERROR",
      at: 200,
    });
    expect(record.progress?.retryStartedAt).toBeUndefined();
    expect(record.progress?.lastRetry?.code).toBe("UHP_ERROR");
  });

  test("心跳带无进展时长与最近重试", () => {
    const now = Date.now();
    const line = delegationHeartbeat(
      makeRecord("hb-1", {
        startedAt: now - 142_000,
        progress: {
          lastProgressAt: now - 130_000,
          runningTools: [],
          lastRetry: {
            attempt: 4,
            maxRetries: 10,
            code: "PROVIDER_RATE_LIMITED",
            at: now - 120_000,
          },
        },
      }),
    );
    expect(line).toContain("running 142s");
    expect(line).toContain("no progress 130s");
    expect(line).toContain("retrying 4/10 (PROVIDER_RATE_LIMITED)");
  });
});

describe("SubagentRun 的审批闸门接线", () => {
  // 曾经的洞就在这一行接线上：SubagentRun 的 Agent 只有 afterToolCall（管轮次上限），
  // 没有 beforeToolCall —— 于是子代理的 write/edit/bash 整条链都在审批之外，
  // 而默认的 Fixer 定义就带这三个工具。这条测试钉死"接上了、且判定落在
  // 委托方给的闸门上"，防止将来有人重构 SubagentRun 时又把它摘掉。
  test("子代理 Agent 带 beforeToolCall，判定走委托方的闸门", async () => {
    const seen: string[] = [];
    const subagent = new SubagentRun({
      definition: {
        name: "Fixer",
        description: "test fixture",
        tools: ["write"],
        prompt: "write things",
        scope: "builtin",
        stateKey: "test:fixer",
      },
      task: "t",
      model: { provider: "test", id: "model" } as unknown as Model<Api>,
      cwd: "/tmp",
      tools: [],
      sessionId: "deleg-1",
      traceSessionId: "trace-1",
      toolGate: async (context) => {
        seen.push(context.toolCall.name);
        return { block: true, reason: "gate" };
      },
    });
    // Agent.beforeToolCall 是公开字段（pi-agent-core 的 Agent 上可直接读到）
    const agent = (subagent as unknown as {
      agent: { beforeToolCall?: (c: unknown) => Promise<unknown> };
    }).agent;
    expect(typeof agent.beforeToolCall).toBe("function");
    const result = await agent.beforeToolCall!({
      toolCall: { name: "write", id: "tc1", arguments: { file_path: "/tmp/x" } },
      args: { file_path: "/tmp/x" },
    });
    expect(seen).toEqual(["write"]);
    expect((result as { block?: boolean }).block).toBe(true);
  });
});

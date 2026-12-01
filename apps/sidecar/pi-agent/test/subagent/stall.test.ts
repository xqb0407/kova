import { describe, expect, test } from "bun:test";
import {
  SubagentStallClock,
  formatSubagentStallNotification,
  isSubagentAlertCurrent,
} from "../../src/subagent/stall";
import type {
  DelegationRecord,
  SubagentAlert,
  SubagentProgressSnapshot,
} from "../../src/types";

function makeRecord(
  overrides: Partial<DelegationRecord> & { progress?: SubagentProgressSnapshot } = {},
): DelegationRecord {
  return {
    delegationId: "abcd1234-0000-0000-0000-000000000000",
    agentName: "Explorer",
    modelId: "mock/model",
    description: "scan the repo",
    status: "running",
    activity: [],
    stopRequested: false,
    startedAt: 0,
    turns: 1,
    toolCalls: 0,
    reportedToParent: false,
    progress: { lastProgressAt: 0, runningTools: [] },
    completion: Promise.resolve(),
    resolveCompletion: () => {},
    abort: () => {},
    ...overrides,
  };
}

/** 可推进的假时钟：到期回调按时间顺序执行 */
function fakeTimers() {
  let now = 0;
  const timers: Array<{ at: number; callback: () => void }> = [];
  return {
    now: () => now,
    setTimer(callback: () => void, delayMs: number) {
      const entry = { at: now + delayMs, callback };
      timers.push(entry);
      return () => {
        const index = timers.indexOf(entry);
        if (index >= 0) timers.splice(index, 1);
      };
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = timers
          .filter((timer) => timer.at <= now)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        due.callback();
      }
    },
    pending: () => timers.length,
  };
}

function setup(options: {
  waiting?: boolean;
  firstAfterMs?: number;
  retryAfterMs?: number;
} = {}) {
  const record = makeRecord();
  const timer = fakeTimers();
  const alerts: SubagentAlert[] = [];
  let waiting = options.waiting ?? false;
  const clock = new SubagentStallClock(
    record,
    {
      now: timer.now,
      isLive: () => record.status === "running",
      isWaiting: () => waiting,
      remind: (alert) => alerts.push(alert),
      setTimer: timer.setTimer,
    },
    {
      firstAfterMs: options.firstAfterMs ?? 1_000,
      maxIntervalMs: 60_000,
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
    },
  );
  clock.start();
  return {
    record,
    timer,
    alerts,
    clock,
    setWaiting: (value: boolean) => {
      waiting = value;
    },
  };
}

describe("SubagentStallClock", () => {
  test("首次 1s 后提醒，之后间隔加倍（1s → 2s → 4s）", () => {
    const { timer, alerts, record } = setup();
    timer.advance(999);
    expect(alerts).toHaveLength(0);

    timer.advance(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: "stall",
      delegationId: record.delegationId,
      agentName: "Explorer",
      ordinal: 1,
      noProgressForMs: 1_000,
      nextReportInMs: 2_000,
    });

    // 下一次在 lastReminderAt + 2s
    timer.advance(1_999);
    expect(alerts).toHaveLength(1);
    timer.advance(1);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]?.ordinal).toBe(2);
    expect(alerts[1]?.nextReportInMs).toBe(4_000);
  });

  test("provider 连续重试按更短阈值提前提醒", () => {
    const { record, timer, alerts, clock } = setup({
      firstAfterMs: 120_000,
      retryAfterMs: 30_000,
    });
    // 首次重试发生在 t=0：不等满 120s 的停滞阈值，30s 先提醒一次
    record.progress!.retryStartedAt = 0;
    record.progress!.lastRetry = {
      attempt: 1,
      maxRetries: 10,
      code: "NETWORK_ERROR",
      at: 0,
    };
    clock.noteRetry();
    timer.advance(29_999);
    expect(alerts).toHaveLength(0);
    timer.advance(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.noProgressForMs).toBe(30_000);
  });

  test("重试后有了真正进展：回到正常停滞阈值", () => {
    const { record, timer, alerts, clock } = setup({
      firstAfterMs: 120_000,
      retryAfterMs: 30_000,
    });
    record.progress!.retryStartedAt = 0;
    clock.noteRetry();

    record.progress!.lastProgressAt = 10_000;
    record.progress!.retryStartedAt = undefined;
    record.progress!.lastRetry = undefined;
    clock.noteProgress(10_000);

    timer.advance(30_000);
    expect(alerts).toHaveLength(0);
    timer.advance(100_000);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.noProgressForMs).toBe(120_000);
  });

  test("新进展清零提醒计数并重新计时", () => {
    const { timer, alerts, record, clock } = setup();
    timer.advance(1_000);
    expect(alerts).toHaveLength(1);

    record.progress!.lastProgressAt = 1_000;
    clock.noteProgress(1_000);
    // 新进展后从 1s 重新开始，而不是沿用刚才的 2s 退避
    timer.advance(999);
    expect(alerts).toHaveLength(1);
    timer.advance(1);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]?.ordinal).toBe(1);
  });

  test("等审批期间不提醒；恢复后重新计时", () => {
    const { timer, alerts, setWaiting } = setup();
    setWaiting(true);
    timer.advance(5_000);
    expect(alerts).toHaveLength(0);

    setWaiting(false);
    timer.advance(1_000);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.ordinal).toBe(1);
  });

  test("结算/停止后不再提醒", () => {
    const { timer, alerts, record, clock } = setup();
    timer.advance(1_000);
    expect(alerts).toHaveLength(1);

    record.status = "completed";
    clock.dispose();
    timer.advance(60_000);
    expect(alerts).toHaveLength(1);
  });

  test("提醒带出在途工具与最近重试读数", () => {
    const { timer, alerts, record } = setup();
    record.progress = {
      lastProgressAt: 0,
      runningTools: [
        { toolCallId: "t1", toolName: "bash", summary: "pnpm test", startedAt: 0 },
      ],
      lastRetry: {
        attempt: 4,
        maxRetries: 10,
        code: "PROVIDER_RATE_LIMITED",
        message: "429 Too Many Requests",
        at: 900,
      },
    };
    timer.advance(1_000);
    expect(alerts[0]?.runningTools[0]).toMatchObject({
      toolName: "bash",
      summary: "pnpm test",
      runningForMs: 1_000,
    });
    expect(alerts[0]?.lastRetry?.attempt).toBe(4);
  });
});

describe("isSubagentAlertCurrent", () => {
  const record = makeRecord({ progress: { lastProgressAt: 1_000, runningTools: [] } });
  const alert: SubagentAlert = {
    kind: "stall",
    delegationId: record.delegationId,
    agentName: record.agentName,
    modelId: record.modelId,
    ordinal: 1,
    runningForMs: 1_000,
    noProgressForMs: 1_000,
    lastProgressAt: 1_000,
    runningTools: [],
    nextReportInMs: 2_000,
    at: 1_000,
  };

  test("仍在运行且进展时间未变：有效", () => {
    expect(isSubagentAlertCurrent(record, alert)).toBe(true);
  });

  test("生成后有了新进展：失效", () => {
    const moved = makeRecord({ progress: { lastProgressAt: 2_000, runningTools: [] } });
    expect(isSubagentAlertCurrent(moved, alert)).toBe(false);
  });

  test("已结算：失效", () => {
    const settled = makeRecord({
      status: "completed",
      progress: { lastProgressAt: 1_000, runningTools: [] },
    });
    expect(isSubagentAlertCurrent(settled, alert)).toBe(false);
  });
});

describe("formatSubagentStallNotification", () => {
  function alert(overrides: Partial<SubagentAlert> = {}): SubagentAlert {
    return {
      kind: "stall",
      delegationId: "abcd1234-0000-0000-0000-000000000000",
      agentName: "Explorer",
      modelId: "mock/model",
      description: "scan <the> repo & report",
      ordinal: 1,
      runningForMs: 130_000,
      noProgressForMs: 120_000,
      lastProgressAt: 1_000,
      runningTools: [],
      nextReportInMs: 240_000,
      at: 130_000,
      ...overrides,
    };
  }

  test("结构化块、XML 转义与状态报告措辞", () => {
    const text = formatSubagentStallNotification(alert());
    expect(text).toContain("[SYSTEM NOTIFICATION - NOT USER INPUT]");
    expect(text).toContain("<background-agent-stall>");
    expect(text).toContain("<task-id>abcd1234-0000-0000-0000-000000000000</task-id>");
    expect(text).toContain("scan &lt;the&gt; repo &amp; report");
    expect(text).toContain("<model>mock/model</model>");
    expect(text).toContain("status report, not a failure");
    expect(text).toContain("TaskStop only if you have a concrete reason");
  });

  test("在途工具最多列 5 个，其余给数量", () => {
    const tools = Array.from({ length: 7 }, (_, index) => ({
      toolCallId: `t${index}`,
      toolName: `tool-${index}`,
      summary: `cmd ${index}`,
      runningForMs: (index + 1) * 1_000,
    }));
    const text = formatSubagentStallNotification(alert({ runningTools: tools }));
    expect(text.match(/<running-tool /g)?.length).toBe(5);
    expect(text).toContain("<more-running-tools>2</more-running-tools>");
    // 最久的排在前面：tool-6 的 7s
    expect(text.indexOf('name="tool-6"')).toBeLessThan(text.indexOf('name="tool-5"'));
  });

  test("maxRetries=0 的 UHP error 不写成 provider retry", () => {
    const text = formatSubagentStallNotification(
      alert({
        lastRetry: {
          attempt: 0,
          maxRetries: 0,
          code: "UHP_ERROR",
          at: 1_000,
        },
      }),
    );
    expect(text).not.toContain("<provider-retry");
    expect(text).not.toContain("waiting on provider retries");
  });

  test("provider 重试读数进入 XML 块与正文", () => {
    const text = formatSubagentStallNotification(
      alert({
        lastRetry: {
          attempt: 4,
          maxRetries: 10,
          code: "PROVIDER_RATE_LIMITED",
          message: "429 Too Many Requests",
          at: 1_000,
        },
      }),
    );
    expect(text).toContain(
      '<provider-retry attempt="4" max="10" code="PROVIDER_RATE_LIMITED">429 Too Many Requests</provider-retry>',
    );
    expect(text).toContain("waiting on provider retries: attempt 4/10");
  });
});

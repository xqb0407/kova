import { describe, expect, test } from "bun:test";
import {
  applyGoalChunk,
  canAutoResumeAfterDurationChange,
  canAutoResumeAfterTurnLimitChange,
  formatGoalPauseReason,
  goalSnapshotForTest,
  isGoalBlockedByTimeBudget,
  shownGoalTurn,
  type GoalSnapshot,
} from "@/lib/pi/pi-goal";

function goal(over: Partial<GoalSnapshot> = {}): GoalSnapshot {
  return {
    id: "g1",
    objective: "把 README 补全",
    status: "active",
    statusLine: "",
    turnCount: 0,
    maxAutoTurns: 300,
    maxDurationSeconds: 7200,
    timeUsedSeconds: 0,
    acceptanceMode: "auto",
    evidencePolicy: "refs",
    progress: [],
    verifications: [],
    tokensUsed: 0,
    startedAt: 0,
    updatedAt: 0,
    ...over,
  };
}

describe("shownGoalTurn：轮次读数不越过分母", () => {
  test("运行中显示即将开始的那一轮", () => {
    expect(shownGoalTurn(goal({ turnCount: 2, maxAutoTurns: 10 }))).toBe(3);
  });

  test("已完成显示实际跑过的轮数", () => {
    expect(shownGoalTurn(goal({ status: "complete", turnCount: 7 }))).toBe(7);
  });

  test("跑满上限暂停显示 turnCount/max，而不是 6/5", () => {
    expect(
      shownGoalTurn(
        goal({
          status: "paused",
          turnCount: 5,
          maxAutoTurns: 5,
          pauseReason: "automatic turn limit reached (5 turns)",
        }),
      ),
    ).toBe(5);
  });

  test("不限轮次时同样按下一轮显示", () => {
    expect(shownGoalTurn(goal({ turnCount: 4, maxAutoTurns: null }))).toBe(5);
  });
});

describe("canAutoResumeAfterTurnLimitChange", () => {
  const atLimit = goal({
    status: "paused",
    turnCount: 5,
    maxAutoTurns: 5,
    pauseReason: "automatic turn limit reached (5 turns)",
  });

  test("调大上限或不限：自动继续", () => {
    expect(canAutoResumeAfterTurnLimitChange(atLimit, 6)).toBe(true);
    expect(canAutoResumeAfterTurnLimitChange(atLimit, 50)).toBe(true);
    expect(canAutoResumeAfterTurnLimitChange(atLimit, null)).toBe(true);
  });

  test("调成相同或更小：不自动继续（否则轮次清零重来，违背「调小」意图）", () => {
    expect(canAutoResumeAfterTurnLimitChange(atLimit, 5)).toBe(false);
    expect(canAutoResumeAfterTurnLimitChange(atLimit, 3)).toBe(false);
  });

  test("非轮次上限 / 非暂停态：不自动继续", () => {
    expect(
      canAutoResumeAfterTurnLimitChange(
        goal({ status: "paused", turnCount: 5, maxAutoTurns: 5, pauseReason: "time budget reached" }),
        10,
      ),
    ).toBe(false);
    expect(canAutoResumeAfterTurnLimitChange(goal({ turnCount: 5, maxAutoTurns: 5 }), 10)).toBe(
      false,
    );
  });
});

describe("canAutoResumeAfterDurationChange", () => {
  const cooled = goal({
    status: "paused",
    timeUsedSeconds: 600, // 已用 10 分钟
    maxDurationSeconds: 600,
    pauseReason: "time budget reached",
  });

  test("新上限高于已用时长（或不限）：自动继续", () => {
    expect(canAutoResumeAfterDurationChange(cooled, 11)).toBe(true);
    expect(canAutoResumeAfterDurationChange(cooled, 60)).toBe(true);
    expect(canAutoResumeAfterDurationChange(cooled, 0)).toBe(true);
  });

  test("新上限仍小于等于已用时长：不自动继续（否则立刻再次撞上限暂停）", () => {
    expect(canAutoResumeAfterDurationChange(cooled, 10)).toBe(false);
    expect(canAutoResumeAfterDurationChange(cooled, 5)).toBe(false);
  });

  test("非时长原因 / 非暂停态：不自动继续", () => {
    expect(
      canAutoResumeAfterDurationChange(
        goal({ status: "paused", timeUsedSeconds: 600, pauseReason: "no progress across 3 turns" }),
        60,
      ),
    ).toBe(false);
    expect(canAutoResumeAfterDurationChange(goal({ timeUsedSeconds: 600 }), 60)).toBe(false);
  });
});

describe("formatGoalPauseReason", () => {
  test("重复循环收口显示的也是可读原因（归入上一轮异常中止）", () => {
    expect(formatGoalPauseReason("model turn ended with repetition loop")).toBe(
      "上一轮异常中止",
    );
  });

  test("从运行中的目标分叉：子会话显示可读的暂停原因", () => {
    expect(
      formatGoalPauseReason("session forked while the goal was running"),
    ).toBe("从运行中的目标分叉，已暂停");
  });
});

describe("normalizeGoal：verifications 透传与旧数据兼容", () => {
  const chunk = (over: Record<string, unknown> = {}) => ({
    goal: {
      id: "g-ver",
      objective: "补 README",
      status: "active",
      statusLine: "",
      turnCount: 1,
      maxAutoTurns: 300,
      maxDurationSeconds: 7200,
      timeUsedSeconds: 0,
      acceptanceMode: "auto",
      evidencePolicy: "refs",
      progress: [],
      tokensUsed: 100,
      startedAt: 1,
      updatedAt: 2,
      ...over,
    },
  });

  test("保留合法验收记录（含 nextAction/verifierModel/tokensUsed）", () => {
    applyGoalChunk("t-ver-ok", {
      ...chunk({
        verifications: [
          {
            id: "v1",
            iteration: 1,
            at: 10,
            status: "notSatisfied",
            passed: false,
            reason: "缺少示例",
            nextAction: "补一段示例",
            verifierModel: "p/m",
            tokensUsed: 12,
            anchorSeq: 3,
          },
          {
            id: "v2",
            iteration: 2,
            at: 20,
            status: "passed",
            passed: true,
            reason: "满足全部标准",
          },
        ],
      }),
    });
    const goal = goalSnapshotForTest("t-ver-ok").goal!;
    expect(goal.verifications).toHaveLength(2);
    expect(goal.verifications[0]).toMatchObject({
      id: "v1",
      iteration: 1,
      status: "notSatisfied",
      reason: "缺少示例",
      nextAction: "补一段示例",
      verifierModel: "p/m",
      tokensUsed: 12,
      anchorSeq: 3,
    });
    expect(goal.verifications[1]).toMatchObject({ id: "v2", status: "passed" });
  });

  test("旧快照缺 verifications / 畸形条目：不炸且丢弃脏项", () => {
    applyGoalChunk("t-ver-legacy", chunk());
    expect(goalSnapshotForTest("t-ver-legacy").goal!.verifications).toEqual([]);
    applyGoalChunk("t-ver-dirty", {
      ...chunk({
        verifications: [
          { id: "v1", iteration: 0, at: 1, status: "passed", passed: true, reason: "x" },
          { id: "v2", iteration: 1, at: 1, status: "unknown", passed: true, reason: "x" },
          {
            id: "v3",
            iteration: 1,
            at: 1,
            status: "failedOpen",
            passed: true,
            reason: "verifier bad json",
          },
        ],
      }),
    });
    expect(goalSnapshotForTest("t-ver-dirty").goal!.verifications.map((v) => v.id)).toEqual([
      "v3",
    ]);
  });
});

describe("isGoalBlockedByTimeBudget", () => {
  test("暂停 + 已用达到上限：认定为被时长预算卡死（应隐藏继续按钮）", () => {
    expect(
      isGoalBlockedByTimeBudget(
        goal({
          status: "paused",
          timeUsedSeconds: 600,
          maxDurationSeconds: 600,
          pauseReason: "time budget reached",
        }),
      ),
    ).toBe(true);
    expect(
      isGoalBlockedByTimeBudget(
        goal({
          status: "paused",
          timeUsedSeconds: 800,
          maxDurationSeconds: 600,
          pauseReason: "time budget reached",
        }),
      ),
    ).toBe(true);
  });

  test("上限已调高/不限、其他停因、非暂停态：都允许继续", () => {
    expect(
      isGoalBlockedByTimeBudget(
        goal({
          status: "paused",
          timeUsedSeconds: 600,
          maxDurationSeconds: 3600,
          pauseReason: "time budget reached",
        }),
      ),
    ).toBe(false);
    expect(
      isGoalBlockedByTimeBudget(
        goal({
          status: "paused",
          timeUsedSeconds: 600,
          maxDurationSeconds: null,
          pauseReason: "time budget reached",
        }),
      ),
    ).toBe(false);
    expect(
      isGoalBlockedByTimeBudget(
        goal({
          status: "paused",
          timeUsedSeconds: 600,
          maxDurationSeconds: 600,
          pauseReason: "no progress across 3 consecutive turns",
        }),
      ),
    ).toBe(false);
    expect(
      isGoalBlockedByTimeBudget(
        goal({ status: "active", timeUsedSeconds: 600, maxDurationSeconds: 600 }),
      ),
    ).toBe(false);
  });
});

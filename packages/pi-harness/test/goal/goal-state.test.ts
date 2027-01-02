import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_AUTO_TURNS,
  DEFAULT_MAX_DURATION_SECONDS,
  DEFAULT_MAX_STALL_TURNS,
  GOAL_TOOL_NAMES,
  MAX_GOAL_PROGRESS_ENTRIES,
  MAX_GOAL_VERIFICATIONS,
  appendGoalProgress,
  appendGoalVerification,
  autoConfirmCriteria,
  buildGoalTurnSummary,
  createGoal,
  fingerprintAssistantOutput,
  formatDurationSeconds,
  formatGoalStatus,
  goalElapsedSeconds,
  nextGoalVerificationIteration,
  proposeCriteria,
  replaceCriteria,
  resumeGoalClock,
  suspendGoalClock,
  hasGoalToolCall,
  hasToolCall,
  isResumableStatus,
  limitsFor,
  isTransitionValid,
  hasSubstantiveToolCall,
  nextStallState,
  normalizeLoadedGoal,
  normalizeTurnLimitValue,
  setTurnLimit,
  resetSafetyEpoch,
  settleGoalTurn,
  skipCriteria,
  transitionGoal,
  validateObjective,
  visibleAssistantText,
  type Goal,
} from "../../src/goal/goal-state";

/** 构造一条 assistant 消息：text 块 + 可选 toolCall 块 */
function assistant(content: unknown[], stopReason = "stop"): unknown {
  return { role: "assistant", content, stopReason };
}

function textBlock(text: string) {
  return { type: "text", text };
}

function toolCallBlock(name: string) {
  return { type: "toolCall", name, id: "tc-1", args: {} };
}

describe("goal 状态迁移表", () => {
  test("同态迁移恒接受", () => {
    for (const s of ["active", "paused", "blocked", "complete"] as const) {
      expect(isTransitionValid(s, s)).toBe(true);
    }
  });

  test("complete 是唯一不可离开的终态", () => {
    for (const s of ["active", "paused", "blocked"] as const) {
      expect(isTransitionValid("complete", s)).toBe(false);
    }
  });

  test("paused / blocked 可 resume 回 active", () => {
    expect(isTransitionValid("paused", "active")).toBe(true);
    expect(isTransitionValid("blocked", "active")).toBe(true);
    expect(isResumableStatus("paused")).toBe(true);
    expect(isResumableStatus("blocked")).toBe(true);
    expect(isResumableStatus("complete")).toBe(false);
  });
});

describe("transitionGoal 过期护栏", () => {
  test("expectedGoalId 不匹配时拒绝迁移", () => {
    const goal = createGoal("重构鉴权模块");
    const next = transitionGoal(goal, "complete", {
      expectedGoalId: "some-other-id",
      summary: "做完了",
    });
    expect(next).toBeUndefined();
  });

  test("expectedGoalId 匹配时正常迁移", () => {
    const goal = createGoal("重构鉴权模块");
    const next = transitionGoal(goal, "complete", {
      expectedGoalId: goal.id,
      summary: "做完了",
    });
    expect(next?.status).toBe("complete");
    expect(next?.completionSummary).toBe("做完了");
  });

  test("不带 expectedGoalId 时不做护栏（内部迁移用）", () => {
    const goal = createGoal("重构鉴权模块");
    expect(transitionGoal(goal, "paused", { reason: "手动暂停" })?.status).toBe("paused");
  });

  test("非法迁移返回 undefined 而非抛异常", () => {
    const goal = { ...createGoal("x"), status: "complete" as const };
    expect(transitionGoal(goal, "active")).toBeUndefined();
  });

  test("离开 active 时丢弃指纹，resume 后第一轮不与暂停前比较", () => {
    const goal = settleGoalTurn(
      { ...createGoal("x"), lastOutputFingerprint: "a".repeat(64) },
      100,
    );
    expect(transitionGoal(goal, "paused", { reason: "r" })?.lastOutputFingerprint)
      .toBeUndefined();
  });

  test("complete 清掉 pauseReason；paused 写入 reason", () => {
    const goal = createGoal("x");
    const paused = transitionGoal(goal, "paused", { reason: "触到轮次上限" })!;
    expect(paused.pauseReason).toBe("触到轮次上限");
    const done = transitionGoal(paused, "complete", { summary: "s" })!;
    expect(done.pauseReason).toBeUndefined();
  });
});

describe("轮次结算与安全 epoch", () => {
  test("settleGoalTurn 轮数 +1 且落定用量", () => {
    const goal = createGoal("x");
    const settled = settleGoalTurn(goal, 1234);
    expect(settled.turnCount).toBe(1);
    expect(settled.tokensUsed).toBe(1234);
  });

  test("resetSafetyEpoch 清零轮次与停滞计数并丢弃指纹", () => {
    const goal = {
      ...createGoal("x"),
      turnCount: 9,
      stallTurns: 2,
      lastOutputFingerprint: "b".repeat(64),
    };
    const reset = resetSafetyEpoch(goal);
    expect(reset.turnCount).toBe(0);
    expect(reset.stallTurns).toBe(0);
    expect(reset.lastOutputFingerprint).toBeUndefined();
    // 目标本身与累计 token 不受影响
    expect(reset.objective).toBe(goal.objective);
    expect(reset.tokensUsed).toBe(goal.tokensUsed);
  });
});

describe("输出指纹归一化", () => {
  test("大小写/空白/全角差异归一后指纹相同", () => {
    const a = fingerprintAssistantOutput("我  正在检查  登录流程");
    const b = fingerprintAssistantOutput("我　正在检查\n登录流程");
    expect(a).toBe(b);
  });

  test("实质内容不同则指纹不同", () => {
    expect(fingerprintAssistantOutput("第一段")).not.toBe(
      fingerprintAssistantOutput("第二段"),
    );
  });

  test("空输出与纯标点返回 undefined（视为没输出）", () => {
    expect(fingerprintAssistantOutput("")).toBeUndefined();
    expect(fingerprintAssistantOutput("   ")).toBeUndefined();
    expect(fingerprintAssistantOutput("。。。 ***")).toBeUndefined();
  });
});

describe("消息盘面提取", () => {
  test("visibleAssistantText 只取 text 块", () => {
    const msg = assistant([
      { type: "thinking", thinking: "不该被算进指纹" },
      textBlock("第一段"),
      toolCallBlock("read"),
      textBlock("第二段"),
    ]);
    expect(visibleAssistantText(msg)).toBe("第一段\n第二段");
  });

  test("hasToolCall 识别工具调用", () => {
    expect(hasToolCall(assistant([textBlock("a"), toolCallBlock("bash")]))).toBe(true);
    expect(hasToolCall(assistant([textBlock("a")]))).toBe(false);
  });

  test("hasGoalToolCall 只认目标工具", () => {
    expect(
      hasGoalToolCall(assistant([toolCallBlock(GOAL_TOOL_NAMES.complete)]), [
        GOAL_TOOL_NAMES.complete,
        GOAL_TOOL_NAMES.blocked,
      ]),
    ).toBe(true);
    expect(
      hasGoalToolCall(assistant([toolCallBlock("bash")]), [
        GOAL_TOOL_NAMES.complete,
        GOAL_TOOL_NAMES.blocked,
      ]),
    ).toBe(false);
  });
});

describe("无进展检测推进", () => {
  const NAMES = [GOAL_TOOL_NAMES.complete, GOAL_TOOL_NAMES.blocked];

  test("零工具 + 输出与上轮相同 → 计数累加", () => {
    // 停滞盘面随轮次滚动：上一轮的 nextStallState 结果就是下一轮的入参盘面
    const goal = createGoal("x");
    const first = nextStallState(goal, assistant([textBlock("我卡住了")]));
    expect(first.stallTurns).toBe(1);
    const second = nextStallState(
      { ...goal, ...first },
      assistant([textBlock("我卡住了")]),
    );
    expect(second.stallTurns).toBe(2);
    const third = nextStallState(
      { ...goal, ...second },
      assistant([textBlock("我卡住了")]),
    );
    expect(third.stallTurns).toBe(3);
  });

  test("零工具 + 输出变化 → 计数归 1", () => {
    const goal = {
      ...createGoal("x"),
      stallTurns: 2,
      lastOutputFingerprint: fingerprintAssistantOutput("旧内容"),
    };
    const next = nextStallState(goal, assistant([textBlock("全新内容")]));
    expect(next.stallTurns).toBe(1);
  });

  test("调过工具 → 立即清零（一定在推进）", () => {
    const goal = {
      ...createGoal("x"),
      stallTurns: 2,
      lastOutputFingerprint: fingerprintAssistantOutput("我卡住了"),
    };
    const next = nextStallState(goal, assistant([toolCallBlock("read")]));
    expect(next.stallTurns).toBe(0);
  });

  test("本轮零输出 → 计数清零，不参与停滞判定", () => {
    const goal = { ...createGoal("x"), stallTurns: 2 };
    expect(nextStallState(goal, assistant([])).stallTurns).toBe(0);
    expect(NAMES.length).toBe(2);
  });

  test("带开关时，无文字的目标工具调用也累计停滞（被拒 goal_complete 的常见形态）", () => {
    // 模型常常只发 goal_complete toolCall、不带任何 text：不能借「无文字」把
    // 停滞计数洗成 0，否则反复被拒会一路空转到轮次上限
    const onlyGoalToolNoText = {
      role: "assistant",
      content: [{ type: "toolCall", name: GOAL_TOOL_NAMES.complete, id: "t", args: {} }],
    };
    let goal = createGoal("x");
    for (let i = 0; i < DEFAULT_MAX_STALL_TURNS; i += 1) {
      const stall = nextStallState(goal, onlyGoalToolNoText, {
        substantiveToolCallsOnly: true,
      });
      goal = { ...goal, ...stall };
    }
    expect(goal.stallTurns).toBe(DEFAULT_MAX_STALL_TURNS);
  });
});

describe("状态摘要展示", () => {
  /** 执行阶段的目标：新目标从协商轮起步，摘要按契约阶段分支（见 formatGoalStatus） */
  const running = (over: Partial<Goal> = {}): Goal => ({
    ...skipCriteria(createGoal("重构鉴权模块"))!,
    ...over,
  });

  test("formatGoalStatus 各态给出一行摘要", () => {
    const goal = { ...running(), tokensUsed: 128_000 };
    expect(formatGoalStatus({ ...goal, turnCount: 2 })).toBe("进行中 · 第 3/300 轮 · 128k");
    expect(formatGoalStatus({ ...goal, status: "paused" })).toContain("已暂停");
    expect(formatGoalStatus({ ...goal, status: "blocked" })).toContain("受阻");
    expect(formatGoalStatus({ ...goal, status: "complete" })).toBe("已完成");
  });

  test("契约阶段各有一行独立摘要（不能报成「进行中」）", () => {
    // 待确认时循环停着，报「进行中」就是条上说一套、实际干另一套
    expect(formatGoalStatus(createGoal("x"))).toBe("正在拟定验收标准 · 0");
    const proposed: Goal = {
      ...createGoal("x"),
      acceptance: { status: "proposed", items: [{ id: "c1", text: "测试全绿" }] },
    };
    expect(formatGoalStatus(proposed)).toBe("待你确认验收标准 · 0");
  });

  test("已跑满轮次上限时状态行写已跑轮数，不出现 6/5 这种超分母读数", () => {
    const atLimit: Goal = {
      ...running(),
      status: "paused",
      turnCount: 5,
      maxAutoTurns: 5,
      pauseReason: "automatic turn limit reached (5 turns)",
    };
    expect(formatGoalStatus(atLimit)).toContain("第 5/5 轮");
    expect(formatGoalStatus(atLimit)).not.toContain("6/5");
  });

  test("paused + proposed 不再报「待你确认验收标准」（切出 goal 档后不是待确认）", () => {
    const pausedProposed: Goal = {
      ...createGoal("x"),
      status: "paused",
      acceptance: { status: "proposed", items: [{ id: "c1", text: "测试全绿" }] },
      pauseReason: "user left goal mode while the goal was running",
    };
    expect(formatGoalStatus(pausedProposed)).toContain("已暂停");
    expect(formatGoalStatus(pausedProposed)).not.toContain("待你确认");
  });

  test("验收记录：追加/迭代号推进/上限截断，回放丢弃畸形项", () => {
    let g = createGoal("x");
    expect(nextGoalVerificationIteration(g)).toBe(1);
    const record = (iteration: number) => ({
      id: `v${iteration}`,
      iteration,
      at: iteration,
      status: "notSatisfied" as const,
      passed: false,
      reason: `第 ${iteration} 次`,
      nextAction: "继续",
    });
    for (let i = 1; i <= MAX_GOAL_VERIFICATIONS + 2; i += 1) {
      g = appendGoalVerification(g, record(i));
    }
    expect(g.verifications).toHaveLength(MAX_GOAL_VERIFICATIONS);
    expect(g.verifications[0]?.iteration).toBe(3);
    expect(nextGoalVerificationIteration(g)).toBe(MAX_GOAL_VERIFICATIONS + 3);

    const restored = normalizeLoadedGoal(
      {
        ...createGoal("x"),
        verifications: [
          record(1),
          { id: "bad" },
          { ...record(2), status: "weird" },
          {
            id: "v3",
            iteration: 3,
            at: 3,
            status: "passed",
            passed: true,
            reason: "ok",
          },
        ],
      },
      0,
    );
    expect(restored?.verifications.map((v) => v.id)).toEqual(["v1", "v3"]);
    // 旧行没有 verifications 字段 → 空数组，不影响回放
    const legacy = { ...createGoal("x") } as Record<string, unknown>;
    delete legacy.verifications;
    expect(normalizeLoadedGoal(legacy, 0)?.verifications).toEqual([]);
  });

  test("契约改动标记验收记录过期：保留历史记录但下一次验收会清除标记", () => {
    const proposed = proposeCriteria(createGoal("x"), ["旧标准"])!;
    const confirmed = autoConfirmCriteria(proposed)!;
    const failed = appendGoalVerification(confirmed, {
      id: "v1",
      iteration: 1,
      at: 1,
      status: "notSatisfied",
      passed: false,
      reason: "旧标准没满足",
      nextAction: "补旧标准",
    });
    expect(failed.contractChangedSinceVerification).toBeUndefined();

    const edited = replaceCriteria(failed, ["新标准"])!;
    expect(edited.contractChangedSinceVerification).toBe(true);
    // 旧验收记录保留给历史展示（迭代号继续递增），只是不再当当前缺口输入
    expect(edited.verifications).toHaveLength(1);
    expect(
      normalizeLoadedGoal({ ...edited }, 0)?.contractChangedSinceVerification,
    ).toBe(true);

    const next = appendGoalVerification(edited, {
      id: "v2",
      iteration: 2,
      at: 2,
      status: "passed",
      passed: true,
      reason: "新标准满足",
    });
    expect(next.contractChangedSinceVerification).toBeUndefined();
    expect(next.verifications.map((v) => v.id)).toEqual(["v1", "v2"]);
  });

  test("tokensUsed 再大也不产生停机判定：10m token 的目标仍在进行中", () => {
    const goal = { ...running(), tokensUsed: 10_000_000 };
    expect(formatGoalStatus(goal)).toBe("进行中 · 第 1/300 轮 · 10m");
    expect(settleGoalTurn(goal, 10_000_000).status).toBe("active");
  });

  test("无上限时轮次不写分母", () => {
    const goal = running({ maxAutoTurns: null });
    const limits = { ...limitsFor(goal), maxAutoTurns: null };
    expect(formatGoalStatus(goal, limits)).toContain("第 1 轮");
    expect(formatGoalStatus(goal, limits)).not.toContain("/300");
  });
});

describe("持久化快照卫生", () => {
  test("合法行原样还原", () => {
    const goal = createGoal("重构鉴权模块");
    const restored = normalizeLoadedGoal(JSON.parse(JSON.stringify(goal)), 0);
    expect(restored?.id).toBe(goal.id);
    expect(restored?.objective).toBe(goal.objective);
  });

  test("老行（没有 maxAutoTurns 字段）补默认值，不能补成不限", () => {
    // 补 null 会让一条历史目标突然变成「不限轮次」，反向放宽了安全阀
    const legacy = { ...createGoal("x") } as Record<string, unknown>;
    delete legacy.maxAutoTurns;
    expect(normalizeLoadedGoal(legacy, 0)?.maxAutoTurns).toBe(DEFAULT_MAX_AUTO_TURNS);
  });

  test("落盘的轮次上限原样带回来（含 null = 不限）", () => {
    expect(normalizeLoadedGoal(JSON.parse(JSON.stringify(createGoal("x", 42))), 0)?.maxAutoTurns)
      .toBe(42);
    expect(normalizeLoadedGoal(JSON.parse(JSON.stringify(createGoal("x", null))), 0)?.maxAutoTurns)
      .toBeNull();
  });

  test("畸形行整条丢弃", () => {
    expect(normalizeLoadedGoal(null, 0)).toBeUndefined();
    expect(normalizeLoadedGoal([], 0)).toBeUndefined();
    expect(normalizeLoadedGoal({ ...createGoal("x"), id: "" }, 0)).toBeUndefined();
    expect(normalizeLoadedGoal({ ...createGoal("x"), objective: "  " }, 0)).toBeUndefined();
    expect(
      normalizeLoadedGoal({ ...createGoal("x"), status: "weird" }, 0),
    ).toBeUndefined();
  });

  test("非法计数与指纹退回安全默认", () => {
    const restored = normalizeLoadedGoal(
      { ...createGoal("x"), turnCount: -5, stallTurns: 1.5, tokensUsed: "nope" },
      0,
    );
    expect(restored?.turnCount).toBe(0);
    expect(restored?.stallTurns).toBe(0);
    expect(restored?.tokensUsed).toBe(0);
  });
});

describe("per-goal 轮次上限", () => {
  test("createGoal 默认 300，可显式给值或给不限", () => {
    expect(createGoal("x").maxAutoTurns).toBe(300);
    expect(createGoal("x", 12).maxAutoTurns).toBe(12);
    expect(createGoal("x", null).maxAutoTurns).toBeNull();
  });

  test("normalizeTurnLimitValue：0/null = 不限，undefined/脏值 = 默认，越界钳位", () => {
    expect(normalizeTurnLimitValue(0)).toBeNull();
    expect(normalizeTurnLimitValue(null)).toBeNull();
    expect(normalizeTurnLimitValue(undefined)).toBe(DEFAULT_MAX_AUTO_TURNS);
    expect(normalizeTurnLimitValue(Number.NaN)).toBe(DEFAULT_MAX_AUTO_TURNS);
    expect(normalizeTurnLimitValue("300")).toBe(DEFAULT_MAX_AUTO_TURNS);
    expect(normalizeTurnLimitValue(-5)).toBe(DEFAULT_MAX_AUTO_TURNS);
    expect(normalizeTurnLimitValue(99_999)).toBe(5_000);
    expect(normalizeTurnLimitValue(12.6)).toBe(13);
  });

  test("setTurnLimit 只动上限，不动状态与计数", () => {
    const goal = { ...createGoal("x", 10), turnCount: 4, status: "active" as const };
    const next = setTurnLimit(goal, 50);
    expect(next.maxAutoTurns).toBe(50);
    expect(next.turnCount).toBe(4);
    expect(next.status).toBe("active");
    expect(next.id).toBe(goal.id);
  });

  test("limitsFor 用目标自己的上限，停滞阈值走全局常量", () => {
    expect(limitsFor(createGoal("x", 7))).toEqual({
      maxAutoTurns: 7,
      maxStallTurns: DEFAULT_MAX_STALL_TURNS,
      maxDurationSeconds: DEFAULT_MAX_DURATION_SECONDS,
    });
    expect(limitsFor(createGoal("x", null))).toEqual({
      maxAutoTurns: null,
      maxStallTurns: 3,
      maxDurationSeconds: DEFAULT_MAX_DURATION_SECONDS,
    });
  });
});

describe("只有目标工具调用的轮次不算进展", () => {
  const onlyGoalTool = {
    role: "assistant",
    content: [{ type: "toolCall", name: "goal_complete", id: "t", args: {} }],
  };

  test("hasSubstantiveToolCall 把纯目标工具轮判为没干活", () => {
    expect(hasSubstantiveToolCall(onlyGoalTool)).toBe(false);
    expect(
      hasSubstantiveToolCall({
        role: "assistant",
        content: [
          { type: "toolCall", name: "goal_complete", id: "t", args: {} },
          { type: "toolCall", name: "bash", id: "u", args: {} },
        ],
      }),
    ).toBe(true);
  });

  test("带开关时，反复被拒的目标工具调用会累积停滞计数（空转能被抓住）", () => {
    let goal = createGoal("x");
    for (let i = 0; i < DEFAULT_MAX_STALL_TURNS; i++) {
      const stall = nextStallState(goal, { ...onlyGoalTool, content: [...onlyGoalTool.content, { type: "text", text: "我完成了" }] }, { substantiveToolCallsOnly: true });
      goal = { ...goal, ...stall };
    }
    expect(goal.stallTurns).toBe(DEFAULT_MAX_STALL_TURNS);
  });

  test("不带开关时保持旧语义（任何工具调用都清零）", () => {
    const stall = nextStallState(createGoal("x"), onlyGoalTool);
    expect(stall.stallTurns).toBe(0);
  });
});

describe("目标文本校验", () => {
  test("空白与超长被拒", () => {
    expect(validateObjective("   ")).toBeTruthy();
    expect(validateObjective("x".repeat(4_001))).toBeTruthy();
    expect(validateObjective(123)).toBeTruthy();
  });

  test("正常目标通过并被 trim", () => {
    expect(validateObjective("  重构鉴权模块  ")).toBeUndefined();
    expect(createGoal("  重构鉴权模块  ").objective).toBe("重构鉴权模块");
  });
});

describe("v2：验收模式、时间预算与进度", () => {
  test("acceptanceMode：默认 auto；manual/skip 按显式值", () => {
    expect(createGoal("x").acceptanceMode).toBe("auto");
    expect(createGoal("x").acceptance?.status).toBe("pending");
    expect(createGoal("x", 300, { acceptanceMode: "manual" }).acceptanceMode).toBe("manual");
    const skipped = createGoal("x", 300, { acceptanceMode: "skip" });
    expect(skipped.acceptanceMode).toBe("skip");
    expect(skipped.acceptance?.status).toBe("skipped");
    // null 是「明确不限」，不能被 ?? 换成默认 2 小时
    expect(createGoal("x", 300, { maxDurationSeconds: null }).maxDurationSeconds).toBeNull();
  });

  test("autoConfirmCriteria：proposed → confirmed，confirmedBy=auto", () => {
    const pending = createGoal("x", 300, { acceptanceMode: "auto" });
    const proposed = proposeCriteria(pending, ["测试全绿"])!;
    const confirmed = autoConfirmCriteria(proposed)!;
    const acceptance = confirmed.acceptance;
    expect(acceptance?.status).toBe("confirmed");
    if (acceptance?.status !== "confirmed") return;
    expect(acceptance.confirmedBy).toBe("auto");
    expect(acceptance.items[0]?.text).toBe("测试全绿");
  });

  test("replaceCriteria：用户编辑后以 user 确认并把 legacy 升级为 refs", () => {
    const base = skipCriteria(createGoal("x"))!;
    const legacy = {
      ...base,
      acceptance: {
        status: "confirmed" as const,
        items: [{ id: "c1", text: "旧标准" }],
        confirmedAt: 1,
      },
      evidencePolicy: "legacy" as const,
    };
    const next = replaceCriteria(legacy, ["新标准一", "新标准二"])!;
    const acceptance = next.acceptance;
    expect(acceptance?.status).toBe("confirmed");
    if (acceptance?.status !== "confirmed") return;
    expect(acceptance.confirmedBy).toBe("user");
    expect(acceptance.items.map((c) => c.text)).toEqual(["新标准一", "新标准二"]);
    expect(next.evidencePolicy).toBe("refs");
  });

  test("时间结算：活跃窗口计入，暂停后不计，resume 重开窗口", () => {
    const now = 1_000_000;
    const goal = {
      ...skipCriteria(createGoal("x"))!,
      activeRunStartedAtMs: now - 60_000,
      timeUsedSeconds: 0,
    };
    expect(goalElapsedSeconds(goal, now)).toBe(60);

    // transitionGoal 用真实时钟；用「距现在 60 秒」构造成本再断言区间
    const live = { ...goal, activeRunStartedAtMs: Date.now() - 60_000 };
    const paused = transitionGoal(live, "paused", {
      expectedGoalId: live.id,
      reason: "test",
    })!;
    expect(paused.timeUsedSeconds).toBeGreaterThanOrEqual(59);
    expect(paused.activeRunStartedAtMs).toBeUndefined();
    expect(goalElapsedSeconds(paused, Date.now() + 600_000)).toBe(paused.timeUsedSeconds);

    const resumed = transitionGoal(paused, "active", { expectedGoalId: paused.id })!;
    expect(resumed.activeRunStartedAtMs).toBeDefined();
    expect(goalElapsedSeconds(resumed, resumed.activeRunStartedAtMs! + 30_000)).toBe(
      paused.timeUsedSeconds + 30,
    );
  });

  test("proposed 阶段停表：用户考虑的时间不算进预算", () => {
    const now = 2_000_000;
    const goal = {
      ...skipCriteria(createGoal("x"))!,
      activeRunStartedAtMs: now - 600_000,
    };
    const suspended = suspendGoalClock(goal, now);
    expect(suspended.activeRunStartedAtMs).toBeUndefined();
    expect(suspended.timeUsedSeconds).toBe(600);
    // 再等 10 分钟，elapsed 不涨
    expect(goalElapsedSeconds(suspended, now + 600_000)).toBe(600);
    const resumed = resumeGoalClock(suspended, now + 600_000);
    expect(resumed.activeRunStartedAtMs).toBe(now + 600_000);
    expect(goalElapsedSeconds(resumed, now + 630_000)).toBe(630);
  });

  test("formatGoalStatus 带时长读数，且不产生 NaN", () => {
    const goal = {
      ...skipCriteria(createGoal("x"))!,
      timeUsedSeconds: 120,
      maxDurationSeconds: 2 * 60 * 60,
    };
    const line = formatGoalStatus(goal);
    expect(line).toContain("已用 2 分 / 2 小时");
    expect(line).not.toContain("NaN");
    expect(formatDurationSeconds(59)).toBe("59 秒");
    expect(formatDurationSeconds(3_600)).toBe("1 小时");
    expect(formatDurationSeconds(3_900)).toBe("1 小时 5 分");
  });

  test("buildGoalTurnSummary 汇总工具/文件/命令/失败；append 保留上限条数", () => {
    const goal = { ...skipCriteria(createGoal("x"))!, turnCount: 2 };
    const message = {
      role: "assistant",
      content: [
        { type: "text", text: "我先读一下现有实现" },
        { type: "toolCall", id: "t1", name: "bash", arguments: { command: "pnpm test" } },
        { type: "toolCall", id: "t2", name: "write", arguments: { file_path: "a.ts" } },
      ],
    };
    const summary = buildGoalTurnSummary(goal, message, [{ isError: true }], 123);
    expect(summary).toMatchObject({
      turn: 3,
      at: 123,
      toolCalls: 2,
      commands: 1,
      errors: 1,
      files: ["a.ts"],
    });
    expect(summary.tools.sort()).toEqual(["bash", "write"]);
    expect(summary.summary).toContain("读一下");

    let withProgress = goal;
    for (let i = 0; i < MAX_GOAL_PROGRESS_ENTRIES + 3; i += 1) {
      withProgress = appendGoalProgress(withProgress, { ...summary, turn: i });
    }
    expect(withProgress.progress).toHaveLength(MAX_GOAL_PROGRESS_ENTRIES);
    expect(withProgress.progress.at(-1)?.turn).toBe(MAX_GOAL_PROGRESS_ENTRIES + 2);
  });

  test("旧目标回放：manual / legacy / 时长不限 / progress 空", () => {
    const legacy = { ...createGoal("x") } as Record<string, unknown>;
    delete legacy.acceptanceMode;
    delete legacy.evidencePolicy;
    delete legacy.maxDurationSeconds;
    delete legacy.progress;
    delete legacy.timeUsedSeconds;
    const restored = normalizeLoadedGoal(legacy, 0)!;
    expect(restored.acceptanceMode).toBe("manual");
    expect(restored.evidencePolicy).toBe("legacy");
    expect(restored.maxDurationSeconds).toBeNull();
    expect(restored.progress).toEqual([]);
  });
});
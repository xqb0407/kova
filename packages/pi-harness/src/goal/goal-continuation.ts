/**
 * goal 模式的轮边界续跑决策（纯函数层，零副作用）。
 *
 * 时序契约（改 pi-agent-core 升级时必须复查）：
 *   turn_end 监听器 settle 之后，vendor 内层循环只在「本轮没有工具调用且没有
 *   steering」时才会退出并恰好轮询一次 followUp 队列——长度截断续跑
 *   （stream.ts makeAutoContinueMessage）就是靠这条契约生效的，本模块复用同一
 *   入口（run.agent.followUp）而不是另造一套唤醒机制。
 *   也正因为队列只在自然收尾时排空，turn_end 在工具调用连续的轮次里会反复触发：
 *   continue 决策依赖 commitGoal 先清掉旧队列再放最新一条（见 goal.ts 的
 *   clearPendingGoalContinuation），否则每轮都会堆积一条 [[goal-continue]]，在目标
 *   完成/暂停/切档后被逐条回放成关不掉的僵尸续跑。
 *
 * 判定顺序敏感，逐条短路：
 *   1. provider 报错 / 被中止 → 暂停（不是「做完了」，只是不能再盲目重试）
 *   2. 轮次上限
 *   3. 无进展停滞
 * 顺序即优先级：先问「这轮还能不能继续」，再问「还该不该继续」。两条停机阀谁先
 * 谁后无所谓——触到任意一条都只是停，不存在「另一条会给出更好理由」的情况。
 *
 * 「模型自己收了尾」不在这里判：goal_complete / goal_blocked 在工具的 execute 里
 * 就把状态改好了，所以函数开头那次 status 检查已经覆盖它。曾经在这里加过一个
 * 「本轮出现过目标工具调用就停」的分支，本意是兜底「工具被 modeBeforeToolCall 拦掉」
 * 的情形，结果只有 bug：那个场景下 run.mode 已不是 goal，stream.ts 根本不会调到这里
 *（见 stream.ts 的 turn_end 分支），于是这个分支只在**工具被拒**时执行——stale guard
 * 拒掉旧 goal_id、或摘要命中「说没做完」的正则——一次误判就终止整个目标。
 */
import {
  DEFAULT_MAX_NEGOTIATION_TURNS,
  countNegotiationTurn,
  goalElapsedSeconds,
  hasSubstantiveToolCall,
  isNegotiating,
  nextStallState,
  resetNegotiationProgress,
  resetSafetyEpoch,
  settleGoalTurn,
  suspendGoalClock,
  transitionGoal,
  type Goal,
} from "./goal-state";
import { GOAL_CONTINUE_PREFIX } from "pi-protocol";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** 决策结果：续跑（注入哪条消息）+ 结算后的目标盘面 */
export type ContinuationDecision =
  | { action: "continue"; goal: Goal; message: AgentMessage }
  | { action: "stop"; goal: Goal; reason?: string };

/** 终局的 stopReason：这三种都意味着 provider 已经不在正常工作，续跑只会重复失败 */
const TERMINAL_STOP_REASONS = new Set(["error", "aborted"]);

/** 协商轮上限也可由调用方覆盖（测试用；生产走默认） */
export type ContinuationLimits = {
  maxAutoTurns: number | null;
  maxStallTurns: number | null;
  maxNegotiationTurns?: number;
  /** 活跃时长上限（秒）；缺省/undefined 视为不限 */
  maxDurationSeconds?: number | null;
  /** 注入时钟，测试用；缺省 Date.now() */
  now?: number;
  /**
   * 本轮开始时刻。用于判断 complete / blocked 是不是**这一轮**里结算的：
   * 只有本轮刚结束的目标才把本轮 token 折进账，暂停中用户聊天的那一轮不算。
   */
  turnStartedAt?: number;
  /**
   * 本轮是 provider 可重试的流中断（网络/限流/5xx，且零 toolCall）。
   * 非 goal 档会注入续跑重试，goal 档同样不该因为一次抖动暂停整个目标——
   * 由调用方（stream.ts）按 MAX_LENGTH_CONTINUES 预算决定是否置位。
   */
  retryableStreamBreak?: boolean;
};

/**
 * 一个 turn 结束后的续跑决策。
 *
 * 判定顺序敏感，逐条短路：非 active → proposed → provider 终态错误 → 协商阶段
 * → 执行期停机阀（时长/轮次/停滞）。契约阶段（协商 / 等确认）先于轮次与停滞阀：
 * 那两态的语义是「这一轮该不该继续」，不是「还能不能继续」，轮次上限与停滞检测
 * 都不该在协商还没完成时先把目标停掉。provider 终态错误是例外——provider 已经
 * 不在正常工作，继续注入协商只会重复失败。
 */
export function decideContinuation(
  goal: Goal,
  message: unknown,
  tokensUsed: number,
  limits: ContinuationLimits,
): ContinuationDecision {
  // 目标已经不在自治态：没有任何东西可以注入。
  // complete / blocked 由工具自己结算；paused 是人为停的，都不该被自动叫醒。
  if (goal.status !== "active") {
    // 终态是**这一轮**里结算的（completion / blocked 工具）：这一轮的 token 属于
    // 目标，不能因为提前 return 就丢掉。暂停中的用户聊天轮 updatedAt 早于本轮起点，
    // 不会被折进来（与「暂停期间的开销不算目标」同一语义）。
    const settledInThisTurn =
      (goal.status === "complete" || goal.status === "blocked") &&
      (limits.turnStartedAt === undefined || goal.updatedAt >= limits.turnStartedAt);
    return {
      action: "stop",
      goal: settledInThisTurn
        ? { ...goal, tokensUsed: Math.max(goal.tokensUsed, Math.max(0, tokensUsed)) }
        : goal,
      reason: `goal is ${goal.status}`,
    };
  }

  // 契约阶段先结算用量再分流：continueGoalTurn 里 drainUsagePending 已经把
  // run.usagePending 清零并交到这里，提前 return 而不折进目标就会让这批 token
  // 凭空消失（账目少算，且没有任何症状）。结算轮次同样照旧——协商轮也是 turn_end
  // 走到这里的一轮，与「只有 turn_end 才 +1」的既有口径一致。
  if (goal.acceptance?.status === "proposed") {
    // 等用户确认：轮次与用量照常入账，但不注入任何续跑消息。
    // 这是唯一的「active 却停着」的合法态——条上会写明「待你确认验收标准」。
    // 同时停表：用户考虑十分钟再确认，这十分钟不该算进目标时长预算。
    return {
      action: "stop",
      goal: suspendGoalClock(settleGoalTurn(goal, tokensUsed)),
      reason: "acceptance criteria awaiting user confirmation",
    };
  }
  // provider 终态错误 / 用户中止：协商阶段的轮次与停滞阀不该先把目标停掉，
  // 但「provider 已经不在正常工作」要立刻停——继续注入协商只会重复失败。
  // 可重试的流中断（limits.retryableStreamBreak，由调用方按预算置位）放行。
  // 注意顺序：必须在协商分支之前判，否则报错轮会被当成普通协商轮继续跑。
  const stopReason = (message as { stopReason?: string } | undefined)?.stopReason;
  if (
    !limits.retryableStreamBreak &&
    typeof stopReason === "string" &&
    TERMINAL_STOP_REASONS.has(stopReason)
  ) {
    const paused = transitionGoal(goal, "paused", {
      expectedGoalId: goal.id,
      reason: `model turn ended with ${stopReason}`,
    });
    const settled = paused ?? resetSafetyEpoch(goal);
    // 失败/被中止的这一轮同样花了 token：账要记上，否则越靠后的失败越不可见。
    return {
      action: "stop",
      goal: { ...settled, tokensUsed: Math.max(settled.tokensUsed, Math.max(0, tokensUsed)) },
      reason: stopReason,
    };
  }
  // 协商阶段：只在显式 pending 时成立。字段缺失 = 老目标（回落 skipped 语义），
  // 必须走执行块保持原有行为，不能被拉进协商循环
  if (isNegotiating(goal.acceptance)) {
    const settled = settleGoalTurn(goal, tokensUsed);
    const negotiationNow = limits.now ?? Date.now();
    const negotiationMaxDuration = limits.maxDurationSeconds;
    if (
      negotiationMaxDuration !== null &&
      negotiationMaxDuration !== undefined &&
      goalElapsedSeconds(settled, negotiationNow) >= negotiationMaxDuration
    ) {
      const paused = transitionGoal(settled, "paused", {
        expectedGoalId: settled.id,
        reason: "time budget reached",
      });
      return { action: "stop", goal: paused ?? settled, reason: "time budget" };
    }
    // 只有空转轮计入协商预算：勘察轮（读文件、跑只读命令）是提出可验证标准的前提，
    // 大仓库跑十几轮很正常——这条阀要抓的是「只说不做」的原地打转，不是刨得深。
    // 判据与停滞检测同源（hasSubstantiveToolCall），两处的「做了事」含义必须一致
    const worked = hasSubstantiveToolCall(message);
    const counted = worked ? resetNegotiationProgress(settled) : countNegotiationTurn(settled);
    const maxNegotiation = limits.maxNegotiationTurns ?? DEFAULT_MAX_NEGOTIATION_TURNS;
    if (counted.negotiationTurns >= maxNegotiation) {
      const paused = transitionGoal(counted, "paused", {
        expectedGoalId: counted.id,
        reason: `no acceptance criteria proposed across ${counted.negotiationTurns} idle turns`,
      });
      return { action: "stop", goal: paused ?? counted, reason: "no criteria proposed" };
    }
    return {
      action: "continue",
      goal: counted,
      message: makeGoalNegotiationMessage(counted),
    };
  }

  // 轮次 + 用量结算一次：停滞判定要落在本轮的输出上
  const settled = settleGoalTurn(goal, tokensUsed);

  // 1) 活跃时长上限：墙钟比轮次更贴近用户直觉（一轮可能跑几十秒）
  const now = limits.now ?? Date.now();
  const maxDuration = limits.maxDurationSeconds;
  if (
    maxDuration !== null &&
    maxDuration !== undefined &&
    goalElapsedSeconds(settled, now) >= maxDuration
  ) {
    const paused = transitionGoal(settled, "paused", {
      expectedGoalId: settled.id,
      reason: "time budget reached",
    });
    return { action: "stop", goal: paused ?? settled, reason: "time budget" };
  }

  // 2) 轮次上限
  if (limits.maxAutoTurns !== null && settled.turnCount >= limits.maxAutoTurns) {
    const paused = transitionGoal(settled, "paused", {
      expectedGoalId: settled.id,
      reason: `automatic turn limit reached (${settled.turnCount} turns)`,
    });
    return { action: "stop", goal: paused ?? settled, reason: "turn limit" };
  }

  // 3) 无进展停滞。判据用的是「有没有实质工具调用」：只有目标工具调用的轮次不算
  //    进展——那种轮次意味着 goal_complete/goal_blocked 被拒了（成功的会在函数开头
  //    就停掉），模型拿到的是一句「重新调用试试」，原地重复并不比什么都不做更前进
  const stall = nextStallState(settled, message, { substantiveToolCallsOnly: true });
  const withStall: Goal = { ...settled, ...stall };
  if (limits.maxStallTurns !== null && stall.stallTurns >= limits.maxStallTurns) {
    const paused = transitionGoal(withStall, "paused", {
      expectedGoalId: withStall.id,
      reason: `no progress across ${stall.stallTurns} consecutive turns`,
    });
    return { action: "stop", goal: paused ?? withStall, reason: "no progress" };
  }

  return {
    action: "continue",
    goal: withStall,
    message: makeGoalContinueMessage(withStall, limits),
  };
}

/**
 * 协商轮的续跑注入：模型这一轮勘察完却没提议标准时的下一轮指令。
 *
 * 与执行轮续跑分开写而不是复用一条：两条消息要模型做的事完全不同——执行轮是
 * 「接着干目标」，协商轮是「别干活，先把标准提出来」。混用会让模型在协商轮里
 * 看到「继续推进目标」然后开始改文件。
 *
 * 同样带哨兵前缀：它也要过 syncGoalOnUserPrompt，不加前缀会被当成用户接管，
 * 目标在协商中途被自己的注入暂停。
 */
export function makeGoalNegotiationMessage(goal: Goal): AgentMessage {
  return goalUserMessage(goalNegotiationText(goal));
}

export function goalNegotiationText(goal: Goal): string {
  const feedback = goal.acceptance?.status === "pending" ? goal.acceptance.feedback : undefined;
  return GOAL_CONTINUE_PREFIX + [
    "You are still agreeing on the acceptance criteria — nothing has been proposed yet.",
    "",
    "The goal is not done and no implementation should start. Inspect the workspace if you have not, then call goal_propose_criteria with the complete list of criteria.",
    "",
    "<goal_objective>",
    goal.objective,
    "</goal_objective>",
    ...(feedback
      ? [
          "",
          `The user rejected your previous criteria: "${feedback}"`,
          "Revise the list accordingly.",
        ]
      : []),
    "",
    "Do not modify any file in this turn. Do not start implementing.",
  ].join("\n");
}

/**
 * 自动续跑注入的消息（user 角色 + 哨兵前缀，与 makeAutoContinueMessage 同构）。
 *
 * 必须把目标原文重述一遍，而不是只说「继续」：续跑轮的模型上下文里可能只剩
 * 一份摘要加自己上一轮的话，指望它自己记得目标原文是最常见的丢目标方式。
 *
 * 哨兵前缀让 UI 各路径能把它从用户气泡里滤掉（契约层 GOAL_CONTINUE_PREFIX）。
 */
export function makeGoalContinueMessage(
  goal: Goal,
  limits: { maxAutoTurns: number | null },
): AgentMessage {
  return goalUserMessage(goalContinueText(goal, limits));
}

/**
 * 续跑文本本体（**带哨兵前缀**，单源）。
 *
 * 两个消费方：轮边界的 followUp 注入（makeGoalContinueMessage 包成 AgentMessage），
 * 以及空闲时「点继续 → 补起一轮」的 dispatchPrompt。后者要求文本先带前缀，
 * 因为它在 runPromptTurn 里会经过 syncGoalOnUserPrompt——那条路靠前缀认出
 * 「这是系统的续跑注入，不是用户接管」，不加前缀刚 resume 就被自己暂停。
 */
export function goalContinueText(
  goal: Goal,
  limits: { maxAutoTurns: number | null },
): string {
  const turnLabel =
    limits.maxAutoTurns === null
      ? `turn ${goal.turnCount + 1}`
      : `turn ${goal.turnCount + 1} of ${limits.maxAutoTurns}`;
  const last = goal.progress.at(-1);
  const lastVerification = goal.verifications?.at(-1);
  const verifierLines =
    lastVerification &&
    lastVerification.status === "notSatisfied" &&
    !goal.contractChangedSinceVerification
      ? [
          "",
          "Completion verifier result:",
          `- Reason: ${lastVerification.reason}`,
          ...(lastVerification.nextAction
            ? [`- Next action: ${lastVerification.nextAction}`]
            : []),
        ]
      : [];
  return GOAL_CONTINUE_PREFIX + [
    `Continuing the active goal (${turnLabel}).`,
    "",
    "The goal is not done yet. Keep working on it from the current state of the workspace.",
    "",
    "<goal_objective>",
    goal.objective,
    "</goal_objective>",
    ...(last
      ? [
          "",
          "Last turn:",
          `- ${last.summary || "no assistant text"}`,
          `- tool calls: ${last.toolCalls}; commands: ${last.commands}; failures: ${last.errors}`,
          ...(last.files.length ? [`- files: ${last.files.join(", ")}`] : []),
        ]
      : []),
    ...verifierLines,
    "",
    "If the goal is fully done and verified, call goal_complete. If you are truly stuck,",
    "call goal_blocked with the evidence. Otherwise keep going — do not summarize and stop.",
  ].join("\n");
}

/**
 * user 角色的注入消息。
 *
 * 文本**已经带哨兵前缀**（goalContinueText / goalNegotiationText 单源），这里
 * 不再加第二遍——否则模型每轮看到两个 `[[goal-continue]]`。
 */
function goalUserMessage(body: string): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text: body }],
    timestamp: Date.now(),
  } as AgentMessage;
}

/**
 * 用户输入接管：目标进行中来了非目标自有的消息 → 暂停并清零安全 epoch。
 *
 * 为什么必须重置：用户中途发一条消息通常是在纠偏。这条消息本身占了一轮上下文，
 * 之后模型拿到的是全新起点；继续沿用暂停前的轮次计数，等于让用户的纠偏白白
 * 吃掉半个轮次预算。
 *
 * @returns 暂停后的目标；原本就不 active 时原样返回（幂等）
 */
export function pauseForUserInput(goal: Goal): Goal {
  if (goal.status !== "active") return goal;
  const paused = transitionGoal(goal, "paused", {
    expectedGoalId: goal.id,
    reason: "user sent a message while the goal was running",
  });
  return resetSafetyEpoch(paused ?? goal);
}

/** 手动/UI 触发的恢复：paused | blocked → active，安全 epoch 清零 */
export function resumeGoal(goal: Goal): Goal {
  if (goal.status !== "paused" && goal.status !== "blocked") return goal;
  const active = transitionGoal(goal, "active", { expectedGoalId: goal.id });
  return resetSafetyEpoch(active ?? goal);
}
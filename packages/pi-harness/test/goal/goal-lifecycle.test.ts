/**
 * 目标与 run 生命周期的接缝：这一层出过的都是「状态对了但没人跑」类的问题，
 * 症状全是「常驻条说一套、实际干另一套」，而且没有异常、没有报错。
 *
 * 三条被钉住的因果：
 * 1. 循环唯一的驱动源是「有 run 在飞 + turn_end」，所以**只改状态不会让它跑起来**；
 * 2. 离开 goal 档时目标必须收尾，否则它会永远挂在 active 上（切档后没有任何
 *    代码会再去停机它——续跑判定被 run.mode === "goal" 门着）；
 * 3. 我们自己的续跑注入不能被当成「用户接管」，否则 resume 当场自杀。
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initStorage } from "../../src/storage/storage";
import {
  continueGoalTurn,
  confirmGoalCriteria,
  getGoal,
  goalTokensUsed,
  isCriteriaConfirmationText,
  pauseGoalOnModeExit,
  pauseGoalOnTurnError,
  rejectGoalCriteria,
  restoreGoal,
  resume,
  setGoalMaxTurns,
  setGoalObjective,
  skipGoalCriteria,
  startGoal,
  syncGoalOnUserPrompt,
  commitGoal,
} from "../../src/goal/goal";
import { goalContinueText } from "../../src/goal/goal-continuation";
import {
  createGoal,
  limitsFor,
  MAX_GOAL_OBJECTIVE_LENGTH,
  proposeCriteria,
  skipCriteria,
  transitionGoal,
  type Goal,
} from "../../src/goal/goal-state";
import { parseGoalMaxTurnsPref } from "../../src/goal/goal";
import { appendGoalStateRow } from "../../src/sessions/transcript";
import { onAgentEvent } from "../../src/protocol/stream";
import { buildGoalInboxItem } from "../../src/inbox/items";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { GOAL_CONTINUE_PREFIX } from "pi-protocol";
import type { Running } from "../../src/types";

// 转录落盘指向临时目录：本文件用固定 sessionId + cwd "." 直写 goal_state 行，
// 不初始化存储时 sessionPath 会退化成相对路径，把 s-goal-*.jsonl 写进进程 cwd
// （从包根跑测试时落在 packages/pi-harness，从仓库根跑就落在仓库根）。
const tmp = mkdtempSync(join(tmpdir(), "pi-agent-goal-lifecycle-"));
beforeAll(() => {
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;

function makeRun(over: Partial<Running> = {}): Running {
  seq += 1;
  return {
    // followUp 是续跑注入点（fake 上只需存在：本文件测的是结算，不是注入）
    agent: { state: { messages: [] }, followUp: () => {} } as unknown as Running["agent"],
    threadId: `t-goal-${seq}`,
    sessionId: `s-goal-${seq}`,
    cwd: ".",
    mode: "goal",
    // 真实 run 由 resolveSession 构造，这个累加器必定存在（message_end 直接 += ）
    usagePending: 0,
    ...over,
  } as unknown as Running;
}

afterEach(() => {
  // 槽位是模块级 Map：每个用例用自己的 threadId，不需要显式清理
});

describe("resume 只搬状态，起轮是 handler 的活", () => {
  test("resume 把 paused 搬回 active 并清零轮次（起轮由 kickGoalLoop 负责）", () => {
    const run = makeRun();
    startGoal(run, "把 README 补全");
    const first = getGoal(run.threadId)!;
    commitGoal(run, { ...first, status: "paused", turnCount: 9, pauseReason: "x" });

    const resumed = resume(run)!;
    expect(resumed.status).toBe("active");
    expect(resumed.turnCount).toBe(0);
  });

  test("没有目标时 resume 返回 undefined（handler 据此抛错，不留半截状态）", () => {
    expect(resume(makeRun())).toBeUndefined();
  });
});

describe("续跑注入不会被当成用户接管", () => {
  test("带哨兵前缀的文本：active 目标不被暂停（这是 resume 能跑通的前提）", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    syncGoalOnUserPrompt(run, goalContinueText(goal, limitsFor(goal)));
    expect(getGoal(run.threadId)!.status).toBe("active");
  });

  test("普通用户消息仍然接管：暂停 + 清零安全 epoch", () => {
    // 执行阶段才有「接管」可言：契约定下来之后用户插话就是在叫停当前方向。
    // 协商阶段的插话是补充需求，不是接管（那两条在下面「验收标准契约的生命周期」里）
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, skipGoalCriteria(run)!);
    expect(goal.acceptance?.status).toBe("pending");
    syncGoalOnUserPrompt(run, "等一下，先别改那个文件");
    const after = getGoal(run.threadId)!;
    expect(after.status).toBe("paused");
    expect(after.pauseReason).toContain("user sent a message");
  });

  test("哨兵文本也不会被误当成「首条消息即目标」", () => {
    // 目标被清掉之后迟到的续跑注入：不能凭空建一条目标，把注入文本当目标原文
    const run = makeRun();
    syncGoalOnUserPrompt(run, `${GOAL_CONTINUE_PREFIX} Continuing the active goal (turn 3).`);
    expect(getGoal(run.threadId)).toBeUndefined();
  });
});

describe("验收标准契约的生命周期", () => {
  /** 建目标 → 模型提议 → 落到 proposed（用户确认之前的常态） */
  const withProposal = (run: Running, items = ["pnpm test 全绿", "README 有 API 章节"]): Goal => {
    const goal = startGoal(run, "把 README 补全");
    const proposed = proposeCriteria(goal, items)!;
    commitGoal(run, proposed);
    return proposed;
  };

  test("新目标从协商阶段起步（pending），不是直接开跑", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    expect(goal.acceptance?.status).toBe("pending");
    expect(goal.negotiationTurns).toBe(0);
  });

  test("提议分配服务端 id，确认后转 confirmed 并保留清单", () => {
    const run = makeRun();
    withProposal(run);
    const confirmed = confirmGoalCriteria(run)!;
    expect(confirmed.acceptance?.status).toBe("confirmed");
    expect(confirmed.acceptance?.status === "confirmed" && confirmed.acceptance.items.map((c) => c.id)).toEqual([
      "c1",
      "c2",
    ]);
  });

  test("确认只在 proposed 态成立（没有待确认的契约时返回 undefined）", () => {
    const run = makeRun();
    startGoal(run, "x");
    expect(confirmGoalCriteria(run)).toBeUndefined();
  });

  test("驳回把清单退回 pending 并带回意见，协商计数归零重来", () => {
    const run = makeRun();
    const proposed = withProposal(run);
    commitGoal(run, { ...proposed, negotiationTurns: 2 });
    const rejected = rejectGoalCriteria(run, "第二条太宽泛")!;
    expect(rejected.acceptance?.status).toBe("pending");
    expect(rejected.acceptance?.status === "pending" && rejected.acceptance.feedback).toBe("第二条太宽泛");
    // 用户明确表了态，不该把上一轮的协商计数继续算在模型头上
    expect(rejected.negotiationTurns).toBe(0);
  });

  test("跳过直接进执行阶段，且不会退化成「没协商过」", () => {
    // 这是 skipped 单独成态的理由：若用 undefined 兼表「跳过」，
    // 下一轮又会要求模型提议标准，用户点了跳过却出不去
    const run = makeRun();
    startGoal(run, "x");
    const skipped = skipGoalCriteria(run)!;
    expect(skipped.acceptance?.status).toBe("skipped");
    // 再跳一次是幂等的，不会把已确认的契约抹掉
    expect(skipGoalCriteria(run)!.acceptance?.status).toBe("skipped");
  });

  test("已确认的契约不能被跳过覆盖（那道门是用户亲手开的）", () => {
    const run = makeRun();
    withProposal(run);
    confirmGoalCriteria(run);
    expect(skipGoalCriteria(run)).toBeUndefined();
    expect(getGoal(run.threadId)!.acceptance?.status).toBe("confirmed");
  });

  test("proposed 阶段的用户消息是对标准的意见，不是接管目标", () => {
    // 分叉点很实际：用户看着待确认的清单回一句「第 2 条不对」，那是在改契约。
    // 按接管处理会把刚提交的标准连目标一起挂起，用户还得再点一次「继续」
    const run = makeRun();
    withProposal(run);
    syncGoalOnUserPrompt(run, "第二条不对，改成覆盖所有导出函数");
    const after = getGoal(run.threadId)!;
    expect(after.status).toBe("active"); // 没被暂停
    expect(after.acceptance?.status).toBe("pending");
    expect(after.acceptance?.status === "pending" && after.acceptance.feedback).toContain("第二条不对");
  });

  test("协商阶段（标准都还没提出来）的用户消息是补充需求，同样不暂停", () => {
    // 模型此刻本来就在读工作区、还没动手，「顺便把 X 也算上」是这一步的常态。
    // 按接管处理会把目标暂停，用户得先点「继续」才能让协商接着走——而那条消息
    // 本身已经进了对话，模型下一轮照样读得到，暂停只是白白多一次点击
    const run = makeRun();
    startGoal(run, "把 README 补全");
    commitGoal(run, { ...getGoal(run.threadId)!, turnCount: 4, stallTurns: 2 });
    syncGoalOnUserPrompt(run, "顺便把 API 章节也写上");
    const after = getGoal(run.threadId)!;
    expect(after.status).toBe("active");
    expect(after.pauseReason).toBeUndefined();
    // 用户给了新输入，安全 epoch 该重新起算（否则「继续」的起点不干净）
    expect(after.turnCount).toBe(0);
    expect(after.stallTurns).toBe(0);
  });

  test("契约已生效后用户消息照常接管（恢复原有语义）", () => {
    const run = makeRun();
    withProposal(run);
    confirmGoalCriteria(run);
    syncGoalOnUserPrompt(run, "换个方向");
    expect(getGoal(run.threadId)!.status).toBe("paused");
  });

  test("跳过之后用户消息也照常接管（skipped 不特殊）", () => {
    const run = makeRun();
    startGoal(run, "x");
    skipGoalCriteria(run);
    syncGoalOnUserPrompt(run, "换个方向");
    expect(getGoal(run.threadId)!.status).toBe("paused");
  });

  test("驳回意见跨过一次重提：模型改完再提交时用户还看得到自己提过什么", () => {
    // 提议时就丢掉意见的话，「上一版为什么被退回」在卡片上永远显示不出来——
    // 而用户复审新版时最需要的就是「我提的那点它真改了吗」
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, proposeCriteria(goal, ["测试全绿"])!);
    rejectGoalCriteria(run, "太宽泛，要指名具体命令");
    commitGoal(run, proposeCriteria(getGoal(run.threadId)!, ["pnpm test 全绿"])!);
    const after = getGoal(run.threadId)!;
    expect(after.acceptance?.status).toBe("proposed");
    expect(after.acceptance?.status === "proposed" && after.acceptance.feedback).toBe(
      "太宽泛，要指名具体命令",
    );
    // 确认之后意见就解决了，不再携带
    const confirmed = confirmGoalCriteria(run)!;
    expect(confirmed.acceptance?.status).toBe("confirmed");
    expect("feedback" in confirmed.acceptance! ? confirmed.acceptance.feedback : undefined).toBeUndefined();
  });

  test("重启回放：老转录行（没有 acceptance 字段）回落 skipped，不要求补标准", () => {
    // 升级后每一条在跑的历史目标都不该突然停下、要求用户重来一遍契约
    const run = makeRun();
    const legacy = { ...createGoal("老目标"), acceptance: undefined } as unknown as Goal;
    restoreGoal(run.threadId, run.sessionId);
    commitGoal(run, legacy);
    // 直接走一次续跑判定：skipped 应走执行块而不是协商块
    continueGoalTurn(run, { role: "assistant", content: [{ type: "text", text: "干活" }] });
    expect(getGoal(run.threadId)!.negotiationTurns).toBe(0);
  });
});

describe("改目标原文", () => {
  const currentGoal = (run: Running) => getGoal(run.threadId)!;

  test("协商阶段改：原文换掉，契约还停在 pending", () => {
    const run = makeRun();
    startGoal(run, "把 README 补全");
    const after = setGoalObjective(run, "把鉴权模块重构完")!;
    expect(after.objective).toBe("把鉴权模块重构完");
    expect(after.acceptance?.status).toBe("pending");
  });

  test("已提议的标准作废重谈——那套判据是按旧目标提的", () => {
    // 留着旧标准比没有更糟：模型会拿对不上目标的判据去收工，而且完成对账
    // 还会一本正经地逐条核对它
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, proposeCriteria(goal, ["README 有 API 章节"])!);
    const after = setGoalObjective(run, "把鉴权模块重构完")!;
    expect(after.acceptance?.status).toBe("pending");
    // 作废必须说明原因：不说的话模型看见的只是「再提一次标准」，而旧列表还
    // 躺在转录里，它多半会原样再交一遍
    expect(after.acceptance?.status === "pending" && after.acceptance.feedback).toContain(
      "edited the goal objective",
    );
  });

  test("已确认的契约同样作废：旧契约不能管新目标", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, proposeCriteria(goal, ["README 有 API 章节"])!);
    commitGoal(run, confirmGoalCriteria(run)!);
    const after = setGoalObjective(run, "换个目标：修 CI")!;
    expect(after.acceptance?.status).toBe("pending");
  });

  test("跳过过标准的目标保持跳过：不借这次改动把门装回去", () => {
    const run = makeRun();
    startGoal(run, "把 README 补全");
    commitGoal(run, skipGoalCriteria(run)!);
    const after = setGoalObjective(run, "换个目标：修 CI")!;
    expect(after.acceptance?.status).toBe("skipped");
  });

  test("轮次与停滞计数重新起算（新目标不背旧预算）", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, { ...goal, turnCount: 40, stallTurns: 2, negotiationTurns: 3 });
    const after = setGoalObjective(run, "换个目标：修 CI")!;
    expect(after.turnCount).toBe(0);
    expect(after.stallTurns).toBe(0);
    expect(after.negotiationTurns).toBe(0);
    // token 账不清：那是这条目标真实烧掉的，用户要靠它看消耗
    expect(after.tokensUsed).toBe(goal.tokensUsed);
  });

  test("一字未改是空操作：不该顺手把契约作废", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, proposeCriteria(goal, ["a"])!);
    const after = setGoalObjective(run, "  把 README 补全  ")!;
    expect(after.acceptance?.status).toBe("proposed");
    expect(after).toBe(currentGoal(run));
  });

  test("已完成的目标不接受改（是收工记录，不是待办）", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全");
    commitGoal(run, { ...goal, status: "complete" });
    expect(setGoalObjective(run, "再来一次")).toBeUndefined();
    expect(currentGoal(run).objective).toBe("把 README 补全");
  });

  test("空白与超长文本被拒", () => {
    const run = makeRun();
    startGoal(run, "把 README 补全");
    expect(setGoalObjective(run, "   ")).toBeUndefined();
    expect(setGoalObjective(run, "x".repeat(MAX_GOAL_OBJECTIVE_LENGTH + 1))).toBeUndefined();
    expect(currentGoal(run).objective).toBe("把 README 补全");
  });

  test("无目标时返回 undefined", () => {
    expect(setGoalObjective(makeRun(), "随便")).toBeUndefined();
  });
});

describe("离开 goal 档收尾", () => {  test("active 目标转 paused，理由写明是切档（不删目标，切回来还能接着做）", () => {
    const run = makeRun();
    startGoal(run, "把 README 补全");
    pauseGoalOnModeExit(run);
    const after = getGoal(run.threadId)!;
    expect(after.status).toBe("paused");
    expect(after.pauseReason).toContain("user left goal mode");
  });

  test("已经停下的目标不重复迁移（幂等）", () => {
    const run = makeRun();
    startGoal(run, "x");
    const paused = { ...getGoal(run.threadId)!, status: "paused" as const, pauseReason: "先停的" };
    commitGoal(run, paused);
    pauseGoalOnModeExit(run);
    expect(getGoal(run.threadId)!.pauseReason).toBe("先停的");
  });

  test("无目标时什么都不做", () => {
    expect(() => pauseGoalOnModeExit(makeRun())).not.toThrow();
  });
});

describe("per-goal 轮次上限", () => {
  test("建目标时带上的预设值随目标走", () => {
    const run = makeRun();
    expect(startGoal(run, "x", 50).maxAutoTurns).toBe(50);
    expect(startGoal(run, "x", 0).maxAutoTurns).toBeNull();
    expect(startGoal(run, "x").maxAutoTurns).toBe(300);
  });

  test("改上限只动这个字段", () => {
    const run = makeRun();
    startGoal(run, "x", 50);
    expect(setGoalMaxTurns(run, 800)!.maxAutoTurns).toBe(800);
    expect(getGoal(run.threadId)!.status).toBe("active");
  });

  test("调低到已跑轮数以下会顺手暂停，不留「上限 50 却跑了 120 轮」的自相矛盾", () => {
    const run = makeRun();
    const goal = startGoal(run, "x", 500);
    commitGoal(run, { ...goal, turnCount: 120 });
    const after = setGoalMaxTurns(run, 50)!;
    expect(after.status).toBe("paused");
    expect(after.pauseReason).toContain("automatic turn limit lowered");
  });

  test("无目标时返回 undefined", () => {
    expect(setGoalMaxTurns(makeRun(), 10)).toBeUndefined();
  });
});

/** 造一个「run 上攒了 pending」的视图（真实累加点在 stream.ts / settleDelegation） */
function saveRunWithPending(run: Running, pending: number): Running {
  return { ...run, usagePending: pending };
}

describe("目标 token 账（现累器语义）", () => {
  test("已结算的数 + run 上未结算的增量", () => {
    const run = makeRun();
    const goal = startGoal(run, "x");
    commitGoal(run, { ...goal, tokensUsed: 500 });
    expect(goalTokensUsed(saveRunWithPending(run, 120))).toBe(620);
  });

  test("无目标时读数就是 run 上的增量（不会凭空读出一个会话总量）", () => {
    expect(goalTokensUsed(saveRunWithPending(makeRun(), 42))).toBe(42);
  });

  test("轮边界结算：增量折进目标并清零累加器（同一笔不会记两次）", () => {
    const run = makeRun();
    startGoal(run, "x");
    run.usagePending = 300;
    continueGoalTurn(run, { role: "assistant", content: [{ type: "text", text: "干了点活" }], stopReason: "stop" });
    expect(getGoal(run.threadId)!.tokensUsed).toBe(300);
    expect(run.usagePending).toBe(0);
    // 再结算一次没有新增，账不变
    continueGoalTurn(run, { role: "assistant", content: [{ type: "text", text: "又干了点" }], stopReason: "stop" });
    expect(getGoal(run.threadId)!.tokensUsed).toBe(300);
  });

  test("暂停期间攒下的增量**不**记进目标（用户接管那一轮的开销不算目标的）", () => {
    const run = makeRun();
    const goal = startGoal(run, "x");
    commitGoal(run, { ...goal, status: "paused", tokensUsed: 100 });
    run.usagePending = 9_999; // 模拟暂停期间用户自己聊了几轮
    continueGoalTurn(run, { role: "assistant", content: [{ type: "text", text: "回答用户的题外话" }], stopReason: "stop" });
    expect(getGoal(run.threadId)!.tokensUsed).toBe(100);
    expect(run.usagePending).toBe(0);
  });

  test("建目标清零累加器：之前同一 run 里花的不算这条目标的", () => {
    const run = makeRun();
    run.usagePending = 5_000;
    const goal = startGoal(run, "x");
    expect(goal.tokensUsed).toBe(0);
    expect(run.usagePending).toBe(0);
  });

  test("惰性累加值单调：结算出来的数永远不会比上一次小", () => {
    const run = makeRun();
    startGoal(run, "x");
    let last = 0;
    for (const pending of [100, 50, 1_000]) {
      run.usagePending = pending;
      continueGoalTurn(run, { role: "assistant", content: [{ type: "text", text: `第 ${pending} 轮` }], stopReason: "stop" });
      const now = getGoal(run.threadId)!.tokensUsed;
      expect(now).toBeGreaterThanOrEqual(last);
      last = now;
    }
    expect(last).toBe(1_150);
  });
});

describe("会话偏好作为兜底预设", () => {
  test("请求没带值 → 用会话偏好", () => {
    const run = makeRun({ goalMaxTurns: 120 });
    expect(startGoal(run, "x").maxAutoTurns).toBe(120);
  });

  test("请求带了值 → 覆盖会话偏好（用户当场填的优先）", () => {
    const run = makeRun({ goalMaxTurns: 120 });
    expect(startGoal(run, "x", 50).maxAutoTurns).toBe(50);
  });

  test("会话偏好是「不限」(null) 时不能回落默认 300", () => {
    const run = makeRun({ goalMaxTurns: null });
    expect(startGoal(run, "x").maxAutoTurns).toBeNull();
  });

  test("会话偏好从未定过 (undefined) → 默认 300", () => {
    expect(startGoal(makeRun(), "x").maxAutoTurns).toBe(300);
  });

  test("首条消息即目标时同款取值顺序", () => {
    const run = makeRun({ goalMaxTurns: 77 });
    syncGoalOnUserPrompt(run, "把 README 补全");
    expect(getGoal(run.threadId)!.maxAutoTurns).toBe(77);
  });
});

describe("会话偏好列的编解码（三态分得开）", () => {
  test('"0" 解成不限，NULL/空串/脏值解成「从未定过」', () => {
    expect(parseGoalMaxTurnsPref("0")).toBeNull();
    for (const raw of [null, undefined, "", "  ", "abc", "-3"]) {
      expect(parseGoalMaxTurnsPref(raw)).toBeUndefined();
    }
    expect(parseGoalMaxTurnsPref("120")).toBe(120);
  });
});

describe("重启恢复", () => {
  test("回放出的 active 降级为 paused——驱动它的 run 已经随进程没了", () => {
    // readGoalState 从 JSONL 回放，这里直接灌一条 active 目标模拟「关进程时在跑」
    const run = makeRun({ sessionId: "s-restore-active" });
    const goal = { ...createGoal("把 README 补全", 700), turnCount: 12, tokensUsed: 500 };
    appendGoalStateRow(run.sessionId, goal);

    restoreGoal(run.threadId, run.sessionId);
    const restored = getGoal(run.threadId)!;
    expect(restored.status).toBe("paused");
    expect(restored.pauseReason).toContain("sidecar restarted");
    // 上限与计数原样带回来：重启不该偷偷放宽安全阀，也不该把账清了
    expect(restored.maxAutoTurns).toBe(700);
    expect(restored.turnCount).toBe(12);
  });

  test("token 账随目标行原样回来（单调累加值，不需要任何基线补偿）", () => {
    const run = makeRun({ sessionId: "s-restore-baseline" });
    const goal = { ...createGoal("x", 100), tokensUsed: 123_456 };
    appendGoalStateRow(run.sessionId, goal);

    restoreGoal(run.threadId, run.sessionId);
    expect(goalTokensUsed(run)).toBe(123_456);
    expect(goalTokensUsed(saveRunWithPending(run, 1_000))).toBe(124_456);
  });

  test("重启恢复按最后活动时刻结算：关机过夜不会烧掉活跃时长预算", () => {
    const run = makeRun({ sessionId: "s-restore-downtime" });
    const tenHoursAgo = Date.now() - 10 * 60 * 60 * 1000;
    const goal = {
      ...skipCriteria(createGoal("五分钟的目标", 100))!,
      status: "active" as const,
      activeRunStartedAtMs: tenHoursAgo,
      timeUsedSeconds: 0,
      // 最后一条进度停在 5 分钟：之后进程就被关了
      updatedAt: tenHoursAgo + 5 * 60 * 1000,
      maxDurationSeconds: 60 * 60,
    };
    appendGoalStateRow(run.sessionId, goal);

    restoreGoal(run.threadId, run.sessionId);
    const restored = getGoal(run.threadId)!;
    expect(restored.status).toBe("paused");
    expect(restored.pauseReason).toContain("sidecar restarted");
    // 只结算到关机前最后活动时刻（≈300s），不能把停机的 9 小时 55 分算进来
    expect(restored.timeUsedSeconds).toBeGreaterThanOrEqual(299);
    expect(restored.timeUsedSeconds).toBeLessThanOrEqual(303);
    // 预算 1 小时，恢复后应仍在预算内，点继续能跑
    expect(restored.timeUsedSeconds).toBeLessThan(restored.maxDurationSeconds!);
  });
});

describe("v2：turn_end 接线（进度 + 时间预算）", () => {
  test("continueGoalTurn 记录进度并把上一轮摘要注入续跑消息", () => {
    const run = makeRun();
    const injected: unknown[] = [];
    (run.agent as unknown as { followUp: (m: unknown) => void }).followUp = (m) =>
      injected.push(m);
    const base = startGoal(run, "把 README 补全");
    commitGoal(run, skipCriteria(base)!);

    const message = {
      role: "assistant",
      content: [
        { type: "text", text: "先看 README 现有结构" },
        { type: "toolCall", id: "c1", name: "read", arguments: { file_path: "README.md" } },
      ],
    };
    continueGoalTurn(run, message, [{ isError: false }]);

    const goal = getGoal(run.threadId)!;
    expect(goal.progress).toHaveLength(1);
    expect(goal.progress[0]).toMatchObject({
      turn: 1,
      toolCalls: 1,
      files: ["README.md"],
      summary: "先看 README 现有结构",
    });
    expect(injected).toHaveLength(1);
    const text = (injected[0] as { content: Array<{ text?: string }> }).content
      .map((part) => part.text ?? "")
      .join("\n");
    expect(text).toContain("Last turn:");
    expect(text).toContain("先看 README 现有结构");
  });

  test("到时长上限时 turn_end 直接暂停，不再注入续跑", () => {
    const run = makeRun();
    const injected: unknown[] = [];
    (run.agent as unknown as { followUp: (m: unknown) => void }).followUp = (m) =>
      injected.push(m);
    const base = skipCriteria(startGoal(run, "x"))!;
    commitGoal(run, {
      ...base,
      maxDurationSeconds: 60,
      activeRunStartedAtMs: Date.now() - 61_000,
    });
    continueGoalTurn(run, { role: "assistant", content: [{ type: "text", text: "继续" }] });
    const goal = getGoal(run.threadId)!;
    expect(goal.status).toBe("paused");
    expect(goal.pauseReason).toBe("time budget reached");
    expect(injected).toHaveLength(0);
  });
});

describe("followUp 队列不堆积、终态不留僵尸续跑", () => {
  /** 带 FIFO 队列的 fake agent：对齐真实 Agent 的 followUp / clearFollowUpQueue 语义 */
  const makeQueueRun = () => {
    const queue: unknown[] = [];
    const run = makeRun({
      agent: {
        state: { messages: [] },
        followUp: (m: unknown) => {
          queue.push(m);
        },
        clearFollowUpQueue: () => {
          queue.length = 0;
        },
      } as unknown as Running["agent"],
    });
    return { run, queue };
  };
  const messageText = (m: unknown) =>
    ((m as { content?: Array<{ text?: string }> }).content ?? [])
      .map((part) => part.text ?? "")
      .join("\n");
  const toolTurn = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "c1", name: "read", arguments: { file_path: "README.md" } },
    ],
  };

  test("连续 turn_end 只保留最新一条续跑（旧注入被替换，不按轮堆积）", () => {
    const { run, queue } = makeQueueRun();
    commitGoal(run, skipCriteria(startGoal(run, "把 README 补全"))!);

    for (let i = 0; i < 5; i += 1) {
      continueGoalTurn(run, toolTurn, [{ isError: false }]);
    }

    expect(queue).toHaveLength(1);
    expect(messageText(queue[0])).toContain("Continuing the active goal (turn 6 of 300).");
    expect(getGoal(run.threadId)!.turnCount).toBe(5);
  });

  test("目标完成：commitGoal 清空待发续跑，后续 turn_end 也不再入队", () => {
    const { run, queue } = makeQueueRun();
    const base = skipCriteria(startGoal(run, "x"))!;
    commitGoal(run, base);
    continueGoalTurn(run, toolTurn, [{ isError: false }]);
    expect(queue).toHaveLength(1);

    const done = transitionGoal(getGoal(run.threadId)!, "complete", {
      expectedGoalId: base.id,
      summary: "做完了",
    })!;
    commitGoal(run, done);
    expect(queue).toHaveLength(0);

    continueGoalTurn(run, toolTurn, [{ isError: false }]);
    expect(queue).toHaveLength(0);
  });

  test("清除目标：commitGoal(undefined) 清空队列，迟到的 turn_end 也不会复活续跑", () => {
    const { run, queue } = makeQueueRun();
    commitGoal(run, skipCriteria(startGoal(run, "x"))!);
    continueGoalTurn(run, toolTurn, [{ isError: false }]);
    expect(queue).toHaveLength(1);

    commitGoal(run, undefined);
    expect(queue).toHaveLength(0);
    continueGoalTurn(run, toolTurn, [{ isError: false }]);
    expect(queue).toHaveLength(0);
  });

  test("切出 goal 档：即使目标早已 paused，也丢弃队列里的残留续跑", () => {
    const { run, queue } = makeQueueRun();
    const base = skipCriteria(startGoal(run, "x"))!;
    commitGoal(run, {
      ...base,
      status: "paused",
      pauseReason: "先停的",
    });
    // 模拟终态前遗留在队列里的历史注入
    run.agent.followUp({
      role: "user",
      content: [{ type: "text", text: "[[goal-continue]] old" }],
    } as never);
    expect(queue).toHaveLength(1);

    pauseGoalOnModeExit(run);
    expect(queue).toHaveLength(0);
  });

  test("新目标提交：旧目标待发续跑一并丢弃，不把旧目标续跑带进新目标", () => {
    const { run, queue } = makeQueueRun();
    commitGoal(run, skipCriteria(startGoal(run, "旧目标"))!);
    continueGoalTurn(run, toolTurn, [{ isError: false }]);
    expect(queue).toHaveLength(1);

    commitGoal(run, skipCriteria(startGoal(run, "新目标"))!);
    expect(queue).toHaveLength(0);
    expect(getGoal(run.threadId)!.objective).toBe("新目标");
  });

  test("暂停目标期间普通聊天轮：不记进度、不折 token、不写状态行", () => {
    const { run, queue } = makeQueueRun();
    const base = skipCriteria(startGoal(run, "x"))!;
    commitGoal(run, { ...base, status: "paused", pauseReason: "先停的", tokensUsed: 100 });
    run.usagePending = 9_999;
    continueGoalTurn(run, {
      role: "assistant",
      content: [{ type: "text", text: "回答用户的题外话" }],
      stopReason: "stop",
    });
    const after = getGoal(run.threadId)!;
    expect(after.progress).toHaveLength(0);
    expect(after.tokensUsed).toBe(100);
    expect(after.turnCount).toBe(0);
    expect(run.usagePending).toBe(0);
    expect(queue).toHaveLength(0);
  });

  test("重复循环让位且没有重发可接替：active 目标收口成 paused（不留假进行中）", async () => {
    const { run, queue } = makeQueueRun();
    commitGoal(run, skipCriteria(startGoal(run, "x"))!);
    continueGoalTurn(run, toolTurn, [{ isError: false }]);
    expect(queue).toHaveLength(1);

    run.repetitionLoopYield = true;
    run.streamRetryPending = undefined;
    await onAgentEvent(
      {
        type: "turn_end",
        message: { role: "assistant", content: [], stopReason: "aborted" },
        toolResults: [],
      } as unknown as AgentEvent,
      run,
    );
    const after = getGoal(run.threadId)!;
    expect(after.status).toBe("paused");
    expect(after.pauseReason).toContain("repetition loop");
    expect(queue).toHaveLength(0);
  });
});

describe("turn_end 的溢出恢复与队列让位", () => {
  test("上下文溢出：这一轮不结算、不注入、也不暂停（重跑交给协议层）", () => {
    const run = makeRun();
    const injected: unknown[] = [];
    (run.agent as unknown as { followUp: (m: unknown) => void }).followUp = (m) =>
      injected.push(m);
    commitGoal(run, skipCriteria(startGoal(run, "x"))!);
    (run as unknown as { pendingOverflowRecovery: boolean }).pendingOverflowRecovery = true;
    run.usagePending = 321;
    continueGoalTurn(run, { role: "assistant", content: [], stopReason: "error" });
    const goal = getGoal(run.threadId)!;
    expect(goal.status).toBe("active");
    expect(goal.turnCount).toBe(0);
    expect(run.usagePending).toBe(321);
    expect(injected).toHaveLength(0);
  });

  test("队列里有用户消息：目标让位（暂停、不注入）", () => {
    const run = makeRun();
    const injected: unknown[] = [];
    (run.agent as unknown as { followUp: (m: unknown) => void }).followUp = (m) =>
      injected.push(m);
    commitGoal(run, skipCriteria(startGoal(run, "x"))!);
    continueGoalTurn(
      run,
      { role: "assistant", content: [{ type: "text", text: "做了点事" }] },
      undefined,
      { queuedUserInput: true },
    );
    const goal = getGoal(run.threadId)!;
    expect(goal.status).toBe("paused");
    expect(goal.pauseReason).toContain("user sent a message");
    expect(injected).toHaveLength(0);
  });
});

describe("重启恢复与模式收尾的边界", () => {
  test("内存里已有目标时 restoreGoal 不用磁盘覆盖（Inbox 详情不能把 active 打成 paused）", () => {
    const run = makeRun();
    const active = startGoal(run, "x");
    const paused = transitionGoal(active, "paused", {
      expectedGoalId: active.id,
      reason: "user left goal mode",
    })!;
    commitGoal(run, paused);
    // 磁盘末尾再放一条 active（模拟旧快照/另一个写者），内存才是最新事实
    appendGoalStateRow(run.sessionId, active);
    restoreGoal(run.threadId, run.sessionId);
    expect(getGoal(run.threadId)!.status).toBe("paused");
    expect(getGoal(run.threadId)!.pauseReason).toBe("user left goal mode");
  });

  test("active + proposed 回放保持 active（确认卡片不能因为重启消失）", () => {
    const run = makeRun({ sessionId: "s-restore-proposed" });
    const proposed = proposeCriteria(
      createGoal("x", 300, { acceptanceMode: "manual" }),
      ["a"],
    )!;
    appendGoalStateRow(run.sessionId, proposed);
    restoreGoal(run.threadId, run.sessionId);
    expect(getGoal(run.threadId)!.status).toBe("active");
    expect(getGoal(run.threadId)!.acceptance?.status).toBe("proposed");
  });

  test("离开 goal 档清空 usagePending：别档的 token 不折进目标", () => {
    const run = makeRun();
    commitGoal(run, skipCriteria(startGoal(run, "x"))!);
    run.usagePending = 5_000;
    pauseGoalOnModeExit(run);
    expect(run.usagePending).toBe(0);
  });

  test("proposed 阶段用户聊天反馈：计时重开", () => {
    const run = makeRun();
    const proposed = proposeCriteria(
      createGoal("x", 300, { acceptanceMode: "manual" }),
      ["a"],
    )!;
    // 模拟 turn_end 后的停表态
    commitGoal(run, { ...proposed, activeRunStartedAtMs: undefined });
    syncGoalOnUserPrompt(run, "第 2 条改一下");
    const next = getGoal(run.threadId)!;
    expect(next.acceptance?.status).toBe("pending");
    expect(next.activeRunStartedAtMs).toBeDefined();
  });

  test("已完成的目标之后再说一句话：换成一个新目标", () => {
    const run = makeRun();
    const first = startGoal(run, "第一个目标");
    commitGoal(
      run,
      transitionGoal(first, "complete", {
        expectedGoalId: first.id,
        summary: "收工",
      })!,
    );
    syncGoalOnUserPrompt(run, "第二个目标");
    const next = getGoal(run.threadId)!;
    expect(next.id).not.toBe(first.id);
    expect(next.objective).toBe("第二个目标");
    expect(next.status).toBe("active");
    expect(next.acceptance?.status).toBe("pending");
  });

  test("proposed 阶段用户直接回「确认 / 好的！」：视同确认卡片，而不是驳回重谈", () => {
    for (const reply of ["确认", "好的！", "ok", "LOOKS GOOD", "开始吧"]) {
      const run = makeRun();
      const goal = startGoal(run, "把 README 补全", undefined, "manual");
      commitGoal(run, proposeCriteria(goal, ["测试全绿"])!);
      syncGoalOnUserPrompt(run, reply);
      const after = getGoal(run.threadId)!;
      expect(after.acceptance?.status).toBe("confirmed");
      expect(after.acceptance?.status === "confirmed" && after.acceptance.confirmedBy).toBe(
        "user",
      );
      // proposed 期间停表；确认后时钟必须重开，否则时长预算不计这段
      expect(after.activeRunStartedAtMs).toBeDefined();
    }
  });

  test("proposed 阶段带补充说明的回复仍按驳回意见处理", () => {
    const run = makeRun();
    const goal = startGoal(run, "把 README 补全", undefined, "manual");
    commitGoal(run, proposeCriteria(goal, ["测试全绿"])!);
    syncGoalOnUserPrompt(run, "确认，但第 2 条改成 pnpm test 全绿");
    const after = getGoal(run.threadId)!;
    expect(after.acceptance?.status).toBe("pending");
    expect(
      after.acceptance?.status === "pending" ? after.acceptance.feedback : "",
    ).toContain("第 2 条");
  });

  test("isCriteriaConfirmationText 只认整条明确同意，不吞带意见的句子", () => {
    for (const yes of ["确认", " 确认。 ", "好的", "OK!", "confirm", "proceed"]) {
      expect(isCriteriaConfirmationText(yes)).toBe(true);
    }
    for (const no of ["确认，但第2条改一下", "先别开始", "可以补充一条", ""]) {
      expect(isCriteriaConfirmationText(no)).toBe(false);
    }
  });

  test("时长预算卡死的暂停态：Inbox 不给 resume 动作（点了只会再次暂停）", () => {
    const base = skipCriteria(createGoal("x", 100))!;
    const blocked = buildGoalInboxItem({
      goal: {
        ...base,
        status: "paused",
        timeUsedSeconds: 600,
        maxDurationSeconds: 600,
        pauseReason: "time budget reached",
      },
      threadId: "t-time-blocked",
      sessionId: "s-time-blocked",
    });
    expect(blocked?.actions).toEqual(["open", "mark_read"]);
    // 其他停因仍给 resume：继续会清零安全 epoch，能真的重启
    const other = buildGoalInboxItem({
      goal: {
        ...base,
        status: "paused",
        pauseReason: "no progress across 3 consecutive turns",
      },
      threadId: "t-no-progress",
      sessionId: "s-no-progress",
    });
    expect(other?.actions).toContain("resume");
  });

  test("溢出压缩后仍失败/起轮崩溃：active 目标收口成 paused", () => {
    const run = makeRun();
    startGoal(run, "x");
    pauseGoalOnTurnError(run, "context overflow persisted after compaction");
    const goal = getGoal(run.threadId)!;
    expect(goal.status).toBe("paused");
    expect(goal.pauseReason).toContain("context overflow");
    // 幂等：再收一次不改状态
    pauseGoalOnTurnError(run, "model turn ended with error");
    expect(getGoal(run.threadId)!.pauseReason).toContain("context overflow");
  });
});

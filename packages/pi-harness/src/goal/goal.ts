/**
 * goal 模式的目标槽位 + 两个出口工具（形态仿 todo/todo.ts）：
 * - per-thread 槽位：会话隔离天然由 threadId 成立，线程键迁移时原样挪动
 * - 每次变更经 sendEventChunk 推 data-goal-state 全量快照实时刷新 composer
 *   常驻条；无活跃请求时静默丢弃，UI 靠 get_goal_state 水合兜底
 * - 每次变更同步追加 goal_state 行到 JSONL（appendGoalStateRow），重启后回放
 *
 * 两个工具都必须独占 tool call 批次（modes.ts 的 modeBeforeToolCall 拦）——
 * 它们是整轮自治循环的结算动作，与其他工具并行会排出「这轮调了别的工具、
 * 同一批又宣布完成」的顺序，结算结果与实际执行进度脱节。
 */
import { arr, bool, map, obj, opt, str } from "@earendil-works/pi-schema";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { join } from "node:path";
import { sendEventChunk } from "../protocol/stream";
import { appendGoalStateRow, appendGoalVerificationRow, readGoalState } from "../sessions/transcript";
import { sessionPrefsSet } from "../storage/hostdb";
import { sessionsDirRoot } from "../storage/storage";
import { logAt } from "../log";
import { buildGoalInboxItem, goalInboxId } from "../inbox/items";
import { resolveInboxItem, upsertInboxItem } from "../inbox/store";
import { GOAL_CONTINUE_PREFIX, isGoalContinueText, type GoalState } from "pi-protocol";
import type { Running } from "../types";
import {
  DEFAULT_MAX_AUTO_TURNS,
  DEFAULT_MAX_DURATION_SECONDS,
  GOAL_TOOL_NAMES,
  GOAL_TURN_LIMIT_MAX,
  GOAL_TURN_LIMIT_MIN,
  MAX_CRITERIA,
  MAX_CRITERION_LENGTH,
  MAX_GOAL_ID_LENGTH,
  MAX_GOAL_REASON_LENGTH,
  MAX_GOAL_SUMMARY_LENGTH,
  acceptanceFeedback,
  appendGoalProgress,
  appendGoalVerification,
  autoConfirmCriteria,
  buildGoalTurnSummary,
  confirmCriteria,
  confirmedCriteria,
  createGoal,
  formatGoalStatus,
  goalElapsedSeconds,
  isContractUnsettled,
  isGoalTimeBudgetExceeded,
  limitsFor,
  normalizeCriteria,
  normalizeDurationLimitValue,
  normalizeTurnLimitValue,
  proposeCriteria,
  rejectCriteria,
  replaceCriteria,
  resetSafetyEpoch,
  resumeGoalClock,
  setDurationLimit,
  setObjective,
  setTurnLimit,
  skipCriteria,
  suspendGoalClock,
  transitionGoal,
  validateObjective,
  type AcceptanceMode,
  type Goal,
  type GoalEvidenceRef,
} from "./goal-state";
import { resumeGoal, pauseForUserInput, decideContinuation } from "./goal-continuation";
import {
  buildGoalVerificationRecord,
  verifyGoalCompletion,
} from "./goal-verifier";
import {
  clearGoalEvidence,
  dropGoalEvidence,
  getGoalEvidence,
  migrateGoalEvidence,
  normalizeEvidenceRefs,
  restoreGoalEvidence,
  verifyEvidenceRefs,
} from "./goal-evidence";
import { writeGoalArtifactAsync } from "./goal-artifact";

/** threadId -> 当前目标（per-thread 槽，对应 todo 的 todoStates） */
const goals = new Map<string, Goal>();

/**
 * 契约阶段变化后的上下文刷新钩子。由 agent/modes.ts 注册（它拥有 prompt/tools
 * 的组装权）。goal.ts 反向 import 会形成模块环，所以这里只留一个回调。
 */
type GoalContextRefresher = (run: Running) => void;
let goalContextRefresher: GoalContextRefresher | undefined;

export function setGoalContextRefresher(fn: GoalContextRefresher): void {
  goalContextRefresher = fn;
}

function refreshGoalContext(run: Running): void {
  goalContextRefresher?.(run);
}

export function getGoal(threadId: string): Goal | undefined {
  return goals.get(threadId);
}

/**
 * 目标已累计的 token = 已结算的数 + 本次 run 里还没结算的增量。
 *
 * 现累而不是「会话累计 − 基线」：后者有三个毛病——把暂停期间在别的模式里花的
 * token 也算进来、看不见子代理的消耗（它的用量不进父转录）、而且每算一次就把整个
 * JSONL 读一遍（目标每跑一轮一次，O(n²)）。现累的增量没有这三个问题。
 */
export function goalTokensUsed(run: Pick<Running, "usagePending" | "threadId">): number {
  const goal = goals.get(run.threadId);
  return (goal?.tokensUsed ?? 0) + run.usagePending;
}

/** 结算一次目标账：把 run 上攒着的增量折进目标，并把累加器清零 */
function drainUsagePending(run: Running, goal: Goal): number {
  const total = goal.tokensUsed + run.usagePending;
  run.usagePending = 0;
  return total;
}

/** 会话销毁 / 线程销毁时回收槽位 */
export function clearGoal(threadId: string): void {
  goals.delete(threadId);
  dropGoalEvidence(threadId);
}

/**
 * 「这条目标动过手」台账：任何非目标工具被放行执行前翻一次。
 *
 * 幂等且**只改内存不落盘**（见 Goal.workSeen）：翻过一次就没必要再写，落盘的权威
 * 副本是 goal_state 行，而这个标记只在活着的这一轮里被读到。
 */
export function markGoalWorkSeen(run: Running): void {
  const goal = goals.get(run.threadId);
  if (!goal || goal.workSeen) return;
  goals.set(run.threadId, { ...goal, workSeen: true });
}

/** 线程键迁移（刷新后 run 改绑新 threadId）：槽位原样挪过去，目标不随改绑丢失 */
export function migrateGoal(oldThreadId: string, newThreadId: string): void {
  const goal = goals.get(oldThreadId);
  if (goal) goals.set(newThreadId, goal);
  goals.delete(oldThreadId);
  migrateGoalEvidence(oldThreadId, newThreadId);
}

/**
 * 从转录回放目标（resolveSession 恢复分支调用），对齐 replayTodoFromMessages 的时点。
 * token 账随目标行一起回来（它是单调累加值，不需要任何基线补偿）。
 */
export function restoreGoal(threadId: string, sessionId: string): void {
  // 内存里已有的目标永远比磁盘新：它是活着的状态机（workSeen、刚提交的进度都
  // 只在这里），用 JSONL 回放覆盖它只会把新状态打回旧快照。这个入口被
  // get_goal_state / Inbox 详情反复调用——早期版本在这里无条件重建，结果
  // 「Inbox 打开待确认条目」会把 active 目标当场打成 paused。
  if (goals.has(threadId)) return;
  const restored = readGoalState(sessionId);
  if (!restored) return;
  // 回放出来的 active 是个谎报：驱动循环的 run 随进程一起没了，重启后没有任何
  // 东西会调 continueGoalTurn。降级成 paused 并落一行，让「条上说在跑」不再出现
  //（也不自动续跑——重启后没人看着就自动开始烧钱不是好默认，交给用户点「继续」）
  // 例外：active + proposed 只是「等用户确认验收标准」，本来就没有循环在跑，
  // 时钟也已停表。降级成 paused 反而会把确认卡片藏起来（UI 只在 active+proposed
  // 渲染它），还想确认的用户得先点一次「继续」。保持原样。
  const waitingForConfirmation =
    restored.status === "active" && restored.acceptance?.status === "proposed";
  // 进程被杀时的最后活动时刻：updatedAt 在每次 turn_end 结算 / 状态迁移时推进。
  // 不能用 Date.now() 结算 active 窗口——那会把应用关着的一整夜都算成目标的
  // 活跃时长，早上重启后一点「继续」就立刻撞时长上限（实际只跑了几分钟）。
  const lastActiveAt = Math.min(
    Date.now(),
    Math.max(restored.updatedAt, restored.activeRunStartedAtMs ?? restored.updatedAt),
  );
  // 正常路径下 proposed 已经停表；若进程恰好在「提议提交后、turn_end 之前」
  // 被杀，窗口还开着，同样按最后活动时刻结算（不能把停机时长算进预算）。
  const settled = suspendGoalClock(restored, lastActiveAt);
  const goal: Goal =
    restored.status === "active" && !waitingForConfirmation
      ? (transitionGoal(settled, "paused", {
          expectedGoalId: restored.id,
          reason: "sidecar restarted while the goal was running",
        }) ?? settled)
      : waitingForConfirmation
        ? settled
        : restored;
  goals.set(threadId, goal);
  // 证据台账从同一份 JSONL 回放：重启后模型不必重新跑一遍已经验证过的命令。
  // 回放失败时 restoreGoalEvidence 会留下空台账，完成校验会要求重新验证。
  restoreGoalEvidence(threadId, sessionId, goal);
  // 重启恢复也补一条 Inbox 投影：目标若在停机期间处于 active，这里已降级
  // paused；用户不在会话里也应该看到「目标已暂停」。重复 restore 由 store 指纹去重。
  const restoredItem = buildGoalInboxItem({ goal, threadId, sessionId });
  if (restoredItem) upsertInboxItem(restoredItem);
  if (goal !== restored) {
    try {
      appendGoalStateRow(sessionId, goal);
    } catch {
      // 落盘失败不阻断：内存里已经是 paused，下一次变更会再落一遍
    }
  }
}

/* ------------------------------ 变更出口 ------------------------------ */

/**
 * 丢弃 followUp 队列里尚未消费的自动续跑注入（旧目标的 goal-continue / 协商注入）。
 *
 * pi-agent-core 的 followUp 队列是 FIFO，且只在 agent「即将自然收尾」（本轮没有
 * 工具调用、也没有 steering 消息）时才排空一次。目标模式每个 turn_end 都会塞一条
 * 续跑消息，而长任务里模型常常连续几十上百轮都在调工具，内层循环一直不自然收尾，
 * 队列于是越积越多（实测单个目标攒了两百多条）。等目标完成/暂停/清除、切出 goal
 * 档或用户 Stop 之后，这些历史注入仍会被逐条消费，表现就是「目标模式都关了，还在
 * 不断收到 [[goal-continue]]（turn 3、turn 4…）」的僵尸续跑。
 *
 * 所以任何目标状态提交都先丢掉旧队列：active 的下一轮续跑由 continueGoalTurn 在
 * 提交之后重新放入一条最新消息（队列里至多保持一条），终态则一条都不留。
 */
export function clearPendingGoalContinuation(run: Running): void {
  // 单测 fake run 可能只实现了 followUp；真实 Agent 恒有 clearFollowUpQueue
  run.agent.clearFollowUpQueue?.();
}

/**
 * 会进入系统提示词/工具表的目标字段签名。
 *
 * 进度、轮次、token 等只影响状态条/续跑文本的字段刻意不在内：它们每轮都变，
 * 放进签名会让系统提示词每轮重建（前缀缓存全废）。只有契约/状态/原文变化才需要
 * 重建上下文（状态块从「进行中」切换成暂停/完成，或工具表随契约阶段增删）。
 */
function goalPromptSignature(goal: Goal | undefined): string {
  if (!goal) return "";
  const acceptance = goal.acceptance;
  return JSON.stringify([
    goal.id,
    goal.objective,
    goal.status,
    acceptance?.status ?? "",
    acceptance?.status === "proposed" || acceptance?.status === "confirmed"
      ? acceptance.items
      : null,
    acceptance?.status === "pending" || acceptance?.status === "proposed"
      ? (acceptance.feedback ?? "")
      : "",
  ]);
}

/**
 * 把一次验收结果同时写入 session 的时间线行（占 seq，前端会话内分隔线用）。
 * goal.verifications 快照给当前目标 UI/续跑用；这条行让「目标被清除/重启/回放」
 * 之后时间线仍能重建验证分隔线。
 */
function appendGoalVerificationTimeline(
  run: Running,
  goalId: string,
  record: ReturnType<typeof buildGoalVerificationRecord>,
): void {
  if (!run.sessionId) return;
  const seq = run.jsonlSeq++;
  const anchorSeq = record.anchorSeq ?? (seq > 0 ? seq - 1 : 0);
  try {
    appendGoalVerificationRow(run.sessionId, {
      seq,
      goalId,
      iteration: record.iteration,
      anchorSeq,
      status: record.status,
      passed: record.passed,
      reason: record.reason,
      ...(record.nextAction ? { nextAction: record.nextAction } : {}),
      ...(record.verifierModel ? { verifierModel: record.verifierModel } : {}),
      ...(record.tokensUsed !== undefined ? { tokensUsed: record.tokensUsed } : {}),
      at: record.at,
    });
  } catch {
    // 时间线行落盘失败不阻断完成判定：Goal.verifications 内存/状态行仍在
  }
}

/** 落盘 + 广播的唯一出口。任何一路失败都不影响内存状态。 */
export function commitGoal(run: Running, goal: Goal | undefined): void {
  const threadId = run.threadId;
  const previous = goals.get(threadId);
  const promptChanged = goalPromptSignature(previous) !== goalPromptSignature(goal);
  // 目标每次提交都让队列里的旧续跑失效：不清掉就会随 turn_end 逐轮堆积、在终态
  // 或切档后回放成僵尸续跑（见 clearPendingGoalContinuation）
  clearPendingGoalContinuation(run);
  if (goal) {
    goals.set(threadId, goal);
  } else {
    goals.delete(threadId);
    // 没有目标就没有可核验的证据：清除路径（goal_clear）不经过 clearGoal，
    // 在这里统一回收，避免台账跟着线程一直留在内存里。
    dropGoalEvidence(threadId);
  }
  // 目标块/工具表随契约阶段与状态变化：pause/complete/clear 之后当前轮还没结束
  // 时，模型下一个请求必须立刻看到新盘面（否则会继续按「目标 active、自动续跑」
  // 的纪律埋头干活）。进度类提交签名不变，不触发重建（保护前缀缓存）。
  if (promptChanged) refreshGoalContext(run);
  if (run.sessionId) {
    try {
      appendGoalStateRow(run.sessionId, goal ?? null);
    } catch {
      // 落盘失败不阻断（重启后这批目标态丢失，用户重新设一次即可）
    }
  }
  // 目标产物：契约有人读才有意义，所以每次变更都重写同一份文件。清除时**不动**
  // 文件——用户可能正开着它看上一轮为什么被驳回，删掉反而是数据丢失。下一份
  // 目标会重新定名（见 startGoal / syncGoalOnUserPrompt 的路径重置）
  // 远程会话的 cwd 是远端路径，本地 mkdir/write 必然失败（还会每次 commit 刷一条
  // 错误日志）：产物改落本机会话 artifact 目录（与 writeToolArtifact 同一根，
  // 会话删除时随 removeSessionArtifacts 一起清理），至少可读、可 diff。
  if (goal && run.cwd) {
    const remote = Boolean(run.remoteTarget);
    const artifactBase = remote
      ? join(sessionsDirRoot() || run.cwd, "artifacts", run.sessionId ?? run.threadId)
      : run.cwd;
    writeGoalArtifactAsync(
      artifactBase,
      goal,
      run.goalFilePath,
      (path) => {
        run.goalFilePath = path;
      },
      remote ? "" : undefined,
    );
  }
  // Inbox 投影：目标每次 commit 都会走这里；进度变化不改标题/摘要，store 会
  // 按指纹去重，不会把 goal_state 行变成收件箱噪音。
  const inboxItem = goal
    ? buildGoalInboxItem({
        goal,
        threadId,
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      })
    : null;
  if (inboxItem) {
    upsertInboxItem(inboxItem);
  } else if (previous && previous.status !== "complete") {
    // 恢复为 active / 被清除 / 换新目标：旧目标的待处理条目收口。
    // complete 条目保持完成态，不被后续操作翻掉。
    resolveInboxItem(
      goalInboxId({
        goalId: previous.id,
        threadId,
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      }),
      goal ? "resolved" : "cancelled",
    );
  }
  emitGoalState(run);
}

/** 推全量快照给常驻条（无活跃请求时 sendEventChunk 自行丢弃） */
export function emitGoalState(run: Running): void {
  sendEventChunk(
    run.threadId,
    { type: "data-goal-state", data: goalStatePayload(run.threadId) },
    run.sessionId,
  );
}

/** 协议投影：只带 UI 要用的字段（指纹、对账明细、工作台账等内部判据不进协议） */
export function goalStatePayload(threadId: string): GoalState {
  const goal = goals.get(threadId);
  if (!goal) return { goal: null };
  const limits = limitsFor(goal);
  const acceptance = goal.acceptance;
  // 驳回/退回意见：pending（等重提）与 proposed（重提后再审）两态都要给 UI——
  // 用户复审新版标准时最需要看到的就是「我提的那点它真改了吗」
  const feedback =
    acceptance?.status === "pending" || acceptance?.status === "proposed"
      ? acceptance.feedback
      : undefined;
  return {
    goal: {
      id: goal.id,
      objective: goal.objective,
      status: goal.status,
      statusLine: formatGoalStatus(goal, limits),
      turnCount: goal.turnCount,
      maxAutoTurns: limits.maxAutoTurns,
      maxDurationSeconds: limits.maxDurationSeconds ?? null,
      // 已结算的活跃秒数（协议契约）：当前活跃窗口由前端拿 activeRunStartedAtMs
      // 自己加。这里若直接给 goalElapsedSeconds（已含窗口），桌面会再加一遍，
      // 条上的已用时长会按双倍速度涨。
      timeUsedSeconds: Math.max(0, Math.floor(goal.timeUsedSeconds)),
      ...(goal.status === "active" && goal.activeRunStartedAtMs !== undefined
        ? { activeRunStartedAtMs: goal.activeRunStartedAtMs }
        : {}),
      acceptanceMode: goal.acceptanceMode,
      evidencePolicy: goal.evidencePolicy,
      progress: goal.progress,
      verifications: goal.verifications ?? [],
      tokensUsed: goal.tokensUsed,
      startedAt: goal.startedAt,
      updatedAt: goal.updatedAt,
      ...(goal.pauseReason === undefined ? {} : { pauseReason: goal.pauseReason }),
      ...(goal.completionSummary === undefined
        ? {}
        : { completionSummary: goal.completionSummary }),
      ...(goal.completionAudit === undefined
        ? {}
        : { completionAudit: goal.completionAudit }),
      // 契约阶段必须投影：常驻条靠它决定待确认卡片出不出来、状态行写什么。
      // 漏了它整个验收标准特性在 UI 上就是不可见的（条上只会显示「进行中」，
      // 没有任何确认入口——而循环正停着等确认）
      ...(acceptance === undefined
        ? {}
        : {
            acceptance: {
              status: acceptance.status,
              ...(acceptance.status === "proposed" || acceptance.status === "confirmed"
                ? { items: acceptance.items }
                : {}),
              ...(acceptance.status === "confirmed" && acceptance.confirmedBy
                ? { confirmedBy: acceptance.confirmedBy }
                : {}),
              ...(feedback ? { feedback } : {}),
            },
          }),
    },
  };
}

/* ------------------------------ 对外操作 ------------------------------ */

/**
 * 设定目标（用户首条消息即目标；已有目标时整体替换——换目标就换一个，不是排队）。
 * rawMaxAutoTurns 是用户在常驻条上填的轮数上限（0/null = 不限），不传用默认。
 */
export function startGoal(
  run: Running,
  objective: string,
  rawMaxAutoTurns?: unknown,
  rawAcceptanceMode?: unknown,
  rawMaxDurationMinutes?: unknown,
): Goal {
  const invalid = validateObjective(objective);
  if (invalid) throw new Error(invalid);
  const explicit = rawMaxAutoTurns !== undefined && rawMaxAutoTurns !== null;
  // 同上：不能用 ?? —— null 是「明确不限」，不是缺省
  const preset = explicit
    ? normalizeTurnLimitValue(rawMaxAutoTurns)
    : run.goalMaxTurns === undefined
      ? DEFAULT_MAX_AUTO_TURNS
      : run.goalMaxTurns;
  const { acceptanceMode, maxDurationSeconds } = resolveGoalCreationPrefs(
    run,
    rawAcceptanceMode,
    rawMaxDurationMinutes,
  );
  const goal = createGoal(objective, preset, {
    startedSeq: run.jsonlSeq,
    acceptanceMode,
    maxDurationSeconds,
  });
  // 新目标的证据台账从零开始：旧目标的命令不能拿来证明新目标
  clearGoalEvidence(run.threadId);
  // 建目标之前同一 run 里已经花掉的（比如用户先聊了两句才切到目标档）：不算这条目标的
  run.usagePending = 0;
  // 换目标就换一份新产物：路径重置，commitGoal 会按新标题重新定名
  run.goalFilePath = undefined;
  commitGoal(run, goal);
  return goal;
}

/**
 * 用户/安全阀触发的恢复。
 *
 * 只把状态搬回 active 是不够的——循环的唯一驱动源是「有 run 在飞 + turn_end」，
 * 而 paused 意味着那个 run 早就结束了。所以调用方（goal_resume handler）必须在
 * 空闲时补起一轮，见 kickGoalLoop 的说明。这里不直接起轮：goal.ts 不持有协议层
 * 的请求上下文，起轮要带 reqId / sessionId / cwd，属于 handler 的职责。
 */
export function resume(run: Running): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  const next = resumeGoal(goal);
  commitGoal(run, next);
  return next;
}

/**
 * 改目标原文（常驻条上点目标文字改的就是它）。
 *
 * 三件副作用都是有意为之：
 * - 安全 epoch 清零：换了要达到的东西，旧目标上攒的轮次与停滞计数没有参考价值，
 *   换来的是新目标一开始就背着旧预算（与用户纠偏、手动 resume 同一处理）
 * - 产物路径重置：文件名按旧标题定的，新目标该有自己的那份契约文件；旧文件留在
 *   盘上作为记录，不删（用户可能正开着它对比）
 * - 契约可能作废：规则见 goal-state 的 setObjective
 */
export function setGoalObjective(run: Running, raw: string): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  const next = setObjective(goal, raw);
  if (!next) return undefined;
  // 文本一字未变：原样返回，连落盘都省掉（一次无意义的 goal_state 行）
  if (next === goal) return goal;
  run.goalFilePath = undefined;
  // 换了目标原文，旧目标上攒的证据不再对应新要求
  clearGoalEvidence(run.threadId);
  const settled = resetSafetyEpoch(next);
  commitGoal(run, settled);
  return settled;
}

/**
 * 用户确认验收标准（常驻条待确认卡片）：proposed → confirmed。
 *
 * 只改契约、不起轮：起轮由 handler 的 kickGoalLoop 负责（与 resume 同一分工，
 * goal.ts 不持有协议层的请求上下文）。
 */
export function confirmGoalCriteria(run: Running): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  const next = confirmCriteria(goal);
  if (!next) return undefined;
  commitGoal(run, next);
  return next;
}

/**
 * 用户替换验收标准（常驻条上的「调整标准」）：直接以 user 身份确认新清单。
 * 自动确认的标准常常需要微调，不能逼用户先驳回再重谈一轮。
 */
export function setGoalCriteria(run: Running, raw: unknown): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  const next = replaceCriteria(goal, raw);
  if (!next) return undefined;
  commitGoal(run, next);
  return next;
}

/** 用户驳回验收标准：proposed → pending 并带回意见，下一轮协商据此重来 */
export function rejectGoalCriteria(run: Running, feedback?: string): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  const next = rejectCriteria(goal, feedback);
  if (!next) return undefined;
  commitGoal(run, next);
  return next;
}

/** 用户跳过验收标准：直接进执行阶段，完成时不做对账 */
export function skipGoalCriteria(run: Running): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  const next = skipCriteria(goal);
  if (!next) return undefined;
  commitGoal(run, next);
  return next;
}

/**
 * 会话偏好列（文本）→ 这条会话的轮数预设。三态分得开，见 Running.goalMaxTurns：
 * NULL / 脏值 = 从未定过（undefined），"0" = 不限（null），其余 = 具体轮数。
 */
export function parseGoalMaxTurnsPref(
  raw: string | null | undefined,
): number | null | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 0) return undefined;
  return n === 0 ? null : Math.min(GOAL_TURN_LIMIT_MAX, Math.max(GOAL_TURN_LIMIT_MIN, n));
}

/** 轮数预设 → 会话偏好列（"0" = 不限）。null（不限）与 undefined（从没定过）编码不同 */
function encodeGoalMaxTurnsPref(value: number | null | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value === null ? "0" : String(value);
}

/**
 * 把这次定的上限记到会话偏好上（下一条目标从它开始，不用每次重新估）。
 *
 * 只改内存 + 落库，不等回执：这是「顺手记住」而不是一次事务，失败也只是下一条
 * 目标回到默认 300，不值得让改上限这个动作失败。
 */
function rememberGoalMaxTurns(run: Running, value: number | null): void {
  run.goalMaxTurns = value;
  const encoded = encodeGoalMaxTurnsPref(value);
  if (encoded === undefined || !run.sessionId) return;
  void sessionPrefsSet(run.sessionId, { goalMaxTurns: encoded }).catch(() => {});
}

/** 会话偏好列 → 验收标准启动模式；NULL/脏值 = 从未定过 */
export function parseGoalAcceptanceModePref(
  raw: string | null | undefined,
): AcceptanceMode | undefined {
  return raw === "auto" || raw === "manual" || raw === "skip" ? raw : undefined;
}

/**
 * 会话偏好列（分钟文本）→ 这条会话的时长预设。三态同轮次：
 * NULL/脏值 = 从未定过（undefined），"0" = 不限（null），其余 = 具体秒数。
 */
export function parseGoalDurationPref(
  raw: string | null | undefined,
): number | null | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n) || n < 0) return undefined;
  return normalizeDurationLimitValue(n);
}

function encodeGoalDurationPref(value: number | null | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value === null ? "0" : String(Math.max(1, Math.round(value / 60)));
}

function rememberGoalAcceptanceMode(run: Running, value: AcceptanceMode): void {
  run.goalAcceptanceMode = value;
  if (!run.sessionId) return;
  void sessionPrefsSet(run.sessionId, { goalAcceptanceMode: value }).catch(() => {});
}

function rememberGoalMaxDuration(run: Running, value: number | null): void {
  run.goalMaxDurationSeconds = value;
  const encoded = encodeGoalDurationPref(value);
  if (encoded === undefined || !run.sessionId) return;
  void sessionPrefsSet(run.sessionId, { goalMaxDuration: encoded }).catch(() => {});
}

/**
 * 建目标时的三组预设解析（显式请求 > 会话偏好 > 默认）。
 *
 * 协议里 null 一律当「没带」：旧桌面壳的 Option 缺失会序列化成 null；
 * 真正的「不限」在请求链路上表现为数字 0（与轮次上限同口径）。
 */
function resolveGoalCreationPrefs(
  run: Running,
  rawAcceptanceMode: unknown,
  rawMaxDurationMinutes: unknown,
): { acceptanceMode: AcceptanceMode; maxDurationSeconds: number | null } {
  const explicitMode = parseGoalAcceptanceModePref(
    typeof rawAcceptanceMode === "string" ? rawAcceptanceMode : undefined,
  );
  const acceptanceMode = explicitMode ?? run.goalAcceptanceMode ?? "auto";
  if (explicitMode !== undefined) rememberGoalAcceptanceMode(run, explicitMode);

  const explicitDuration =
    rawMaxDurationMinutes === undefined || rawMaxDurationMinutes === null
      ? undefined
      : normalizeDurationLimitValue(
          typeof rawMaxDurationMinutes === "number" ? rawMaxDurationMinutes : Number.NaN,
        );
  const maxDurationSeconds =
    explicitDuration !== undefined
      ? explicitDuration
      : run.goalMaxDurationSeconds === undefined
        ? DEFAULT_MAX_DURATION_SECONDS
        : run.goalMaxDurationSeconds;
  if (explicitDuration !== undefined) rememberGoalMaxDuration(run, explicitDuration);
  return { acceptanceMode, maxDurationSeconds };
}

/**
 * 离开 goal 档时收尾（applyMode 调用）：active 目标转 paused。
 *
 * 不这么做的话目标会永远卡在 active：循环的驱动点是 turn_end 里的 continueGoalTurn，
 * 而它被 run.mode === "goal" 门住——切走之后既没人续跑，也没有任何代码会去停机它。
 * paused 的语义正好（等人：等用户切回 goal 档点「继续」），刻意不删目标，
 * 切回来还能接着做。
 */
export function pauseGoalOnModeExit(run: Running): void {
  // 即使目标早已是 paused/complete、或者根本没有目标，队列里也可能留着上一轮注入
  // 的续跑消息：切出 goal 档必须一并丢弃，否则它们在 agent 档仍会被循环消费。
  clearPendingGoalContinuation(run);
  const goal = goals.get(run.threadId);
  if (goal && goal.status === "active") {
    const paused = transitionGoal(goal, "paused", {
      expectedGoalId: goal.id,
      reason: "user left goal mode while the goal was running",
    });
    if (paused) commitGoal(run, paused);
  }
  // 离开 goal 档后，run 上攒的增量属于普通对话，不能等下次 resume 时折进目标
  //（amount 会跨模式累积到下一次 goal turn_end，把别的档位花的 token 算进来）。
  // 不管目标此前是 active 还是已经 paused，都要清。
  run.usagePending = 0;
}

/**
 * 改这条目标的轮次上限（常驻条上点分母改的就是它）。
 *
 * 调低到「已经跑过的轮数」以下时顺手暂停：不暂停就会出现「上限 50、当前已跑
 * 120 轮还在跑」这种自相矛盾的状态，而轮次判定只在轮边界做一次，会一直排不上。
 */
export function setGoalMaxTurns(run: Running, raw: unknown): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  let next = setTurnLimit(goal, raw);
  rememberGoalMaxTurns(run, next.maxAutoTurns);
  if (
    next.maxAutoTurns !== null &&
    next.status === "active" &&
    next.turnCount >= next.maxAutoTurns
  ) {
    next =
      transitionGoal(next, "paused", {
        expectedGoalId: next.id,
        reason: `automatic turn limit lowered to ${next.maxAutoTurns} (already at ${next.turnCount})`,
      }) ?? next;
  }
  commitGoal(run, next);
  return next;
}

/**
 * 改这条目标的活跃时长上限（输入分钟；0 = 不限）。
 *
 * 与轮次上限同理：调低到已经用过的时长以下时顺手暂停，避免出现
 * 「上限 10 分钟、已经跑了 40 分钟还在跑」的自相矛盾状态。
 */
export function setGoalMaxDuration(run: Running, raw: unknown): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  let next = setDurationLimit(goal, raw);
  rememberGoalMaxDuration(run, next.maxDurationSeconds);
  if (
    next.maxDurationSeconds !== null &&
    next.status === "active" &&
    goalElapsedSeconds(next) >= next.maxDurationSeconds
  ) {
    next =
      transitionGoal(next, "paused", {
        expectedGoalId: next.id,
        reason: "time budget reached",
      }) ?? next;
  }
  commitGoal(run, next);
  return next;
}

/**
 * 协议层确认这一轮已经无法继续（溢出压缩后仍失败 / 起轮崩溃）：把 active 目标
 * 收口成 paused。
 *
 * 溢出恢复路径会在失败那一轮跳过 goal 结算（避免误暂停、误计轮次），但重试也
 * 失败时就没有下一轮了——不在这里收口，目标会永远显示「进行中」而没有任何
 * 东西驱动它。非 active 目标幂等 no-op。
 */
export function pauseGoalOnTurnError(run: Running, reason: string): void {
  const goal = goals.get(run.threadId);
  if (!goal || goal.status !== "active") return;
  const paused = transitionGoal(goal, "paused", {
    expectedGoalId: goal.id,
    reason,
  });
  if (paused) commitGoal(run, paused);
}

/**
 * 让目标进入「可以起一轮」的状态：
 * - active 但没有活跃时钟（proposed 等用户确认后）→ 重新开表
 * - 已经超时长预算 → 暂停，不启动新一轮
 *
 * kickGoalLoop 的所有入口（继续/确认/驳回/跳过/编辑）都走这里，避免各写一套。
 */
export function prepareGoalForContinuation(run: Running): Goal | undefined {
  const goal = goals.get(run.threadId);
  if (!goal) return undefined;
  let next = goal;
  const resumed = resumeGoalClock(goal);
  if (resumed !== goal) {
    next = resumed;
    commitGoal(run, next);
  }
  if (next.status !== "active") return next;
  if (isGoalTimeBudgetExceeded(next)) {
    const paused = transitionGoal(next, "paused", {
      expectedGoalId: next.id,
      reason: "time budget reached",
    });
    if (paused) {
      commitGoal(run, paused);
      return paused;
    }
  }
  return next;
}

/**
 * 一个 turn 收尾时的目标续跑（stream.ts 的 turn_end 分支调用，goal 档专用）。
 *
 * 判定全部委托给纯函数 decideContinuation，这里只负责把它算出的新盘面落盘 +
 * 广播。正常 turn_end 的续跑消息塞进 followUp 队列（stopReason 非 error 的轮
 * 会正常进入 agent-loop 的外层轮询）；`retryableStreamBreak` 例外——error 轮
 * 会直接结束 agent run，这里改为返回消息，由 runTurnBody 的 harness 级重试
 * 循环重新 prompt（不再依赖 pi-agent-core 的 error 分支补丁）。
 *
 * 结算与注入分离是刻意的：注入本身不计轮次，只有 turn_end 走到这里才 +1。
 * 上下文溢出时 dispatchPrompt 会用同一条文本重跑那一轮，若注入时就计数，
 * 重跑会让轮次凭空多算一格。
 */
export function continueGoalTurn(
  run: Running,
  assistantMessage: unknown,
  toolResults?: readonly unknown[],
  opts: { queuedUserInput?: boolean; retryableStreamBreak?: boolean } = {},
): AgentMessage | undefined {
  const current = goals.get(run.threadId);
  if (!current) {
    // 目标已被清除：队列里残留的旧续跑也不能再消费
    clearPendingGoalContinuation(run);
    return;
  }
  // 上下文溢出：协议层马上会用同一文本压缩后重跑这一轮。这里既不能结算（会把
  // 一次失败尝试当成一轮，并按 stopReason=error 把目标暂停），也不能注入续跑。
  // usagePending 留在累加器里，等重跑那一轮的 turn_end 一起结算。
  if (run.pendingOverflowRecovery) return;
  // 这轮是否属于目标：active 轮当然算；complete/blocked 在本轮工具调用里刚结算的
  // 那一轮也要留下最后一条进度与 token。暂停/受阻期间用户在 goal 档聊的天不属于
  // 目标——不记进度、不写状态行/产物，也不能把 token 增量带进之后 resume 的账。
  const settledInThisTurn =
    (current.status === "complete" || current.status === "blocked") &&
    (run.turnStartedAt === undefined || current.updatedAt >= run.turnStartedAt);
  if (current.status !== "active" && !settledInThisTurn) {
    run.usagePending = 0;
    clearPendingGoalContinuation(run);
    return;
  }
  // 进度先入账：完成/暂停的最后一轮也要留下「这轮做了什么」，否则条上永远
  // 停在上一轮。append 后再判定，decision 里 spread 的 goal 会带着这条进度。
  const goal = appendGoalProgress(
    current,
    buildGoalTurnSummary(current, assistantMessage, toolResults),
  );
  const limits = {
    ...limitsFor(goal),
    turnStartedAt: run.turnStartedAt,
    retryableStreamBreak: opts.retryableStreamBreak === true,
  };
  const tokens = drainUsagePending(run, goal);
  // 队列里还有用户消息：goal 的 followUp 会把整个 run 一直续下去，而协议队列
  // 要等 run 结束才出队——用户发了消息却像没反应。这里主动让位：把目标暂停，
  // 本轮不再注入，让排队的那条 prompt 接棒（它以「用户接管」语义运行）。
  if (opts.queuedUserInput && goal.status === "active") {
    const paused = pauseForUserInput({
      ...goal,
      tokensUsed: Math.max(goal.tokensUsed, Math.max(0, tokens)),
    });
    commitGoal(run, paused);
    return;
  }
  const decision = decideContinuation(goal, assistantMessage, tokens, limits);
  commitGoal(run, decision.goal);
  if (decision.action === "stop") {
    if (decision.reason) logAt("event", `goal loop stopped: ${decision.reason}`);
    return;
  }
  logAt(
    "event",
    `goal loop ${decision.action}: turn ${decision.goal.turnCount} (${decision.goal.status})`,
  );
  // error 轮的 followUp 不会被 agent-loop 消费（run 在 turn_end 后直接结束），
  // 交给 runTurnBody 的流中断重试循环重新 prompt。
  if (opts.retryableStreamBreak) return decision.message;
  run.agent.followUp(decision.message);
  return undefined;
}

const CRITERIA_CONFIRM_TEXTS = new Set([
  "确认", "确认标准", "确认并开始", "确认开始", "同意", "可以", "好", "好的",
  "没问题", "开始", "开始吧", "通过", "就这样", "行",
  "ok", "okay", "yes", "confirm", "confirmed", "approve", "approved",
  "proceed", "start", "go", "lgtm", "looksgood",
]);

/**
 * 用户在「待确认验收标准」时是不是只回了一句明确同意。
 *
 * 必须是整条消息（去空白与标点后）命中，带任何补充说明（「确认，但第 2 条改一下」）
 * 都走 feedback 驳回路径——否则半句意见会被当成确认，用户没机会改标准。
 */
export function isCriteriaConfirmationText(raw: string): boolean {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
  return normalized.length > 0 && CRITERIA_CONFIRM_TEXTS.has(normalized);
}

/**
 * 用户消息进 run 时的目标同步（dispatchPrompt 每轮开跑前调用）。
 *
 * 两个分支合在这里，因为它们判的是同一件事——「这条用户消息和现有目标是什么关系」：
 * - goal 档且没有目标 → 这条消息**就是**目标。这让「切到 goal 档 + 说一句话」成为
 *   唯一的建目标入口，用户不需要学一条 /goal 命令。目标原文必须是用户亲手打的
 *   那段 msg.text，不能是拼了附件提示行的 promptText（那会让拒绝的附件变成目标的一部分）。
 * - goal 档且有 active 目标 → 用户输入接管：暂停 + 清零安全 epoch。
 *
 * 非 goal 档一律不动目标：agent 档里那句「顺便把这个做完」不该复活一个
 * 已经停掉的目标——paused 的语义是「等人」，只有在 goal 档里等人才是人。
 * 目标本身也不删，切回 goal 档仍能看到「上次的目标（已暂停）」。
 *
 * @param rawText 用户原话（未拼接附件提示行）
 * @param rawMaxAutoTurns 用户建这条目标时在常驻条上填的轮数上限（仅新建时生效）
 */
export function syncGoalOnUserPrompt(
  run: Running,
  rawText: string,
  rawMaxAutoTurns?: unknown,
  rawAcceptanceMode?: unknown,
  rawMaxDurationMinutes?: unknown,
): void {
  if (run.mode !== "goal") return;
  // 我们自己注入的续跑消息也是 user 角色、也走这条路（见 goal-continue 的起轮）。
  // 不在这里短路的话，「点继续 → 起一轮」会被下一行判成「用户接管」，刚 resume
  // 就被自己暂停——循环一步都跑不动
  if (isGoalContinueText(rawText)) return;
  const current = goals.get(run.threadId);
  // 没有目标，或上一条已经收工：这条用户消息就是新目标。
  // complete 是收工记录不是待办——在 goal 档接着说下一件事应该换一个新目标，
  // 而不是被「已完成」挡住（此前只能先点一次清除才能建下一条）。
  if (!current || current.status === "complete") {
    const objective = rawText.trim();
    // 空白消息（纯附件/提示行）建不出目标：跳过，让这一轮按普通请求跑，
    // 不让一条空目标把常驻条卡在「进行中」上
    if (validateObjective(objective)) return;
    // 取值顺序：本次请求显式带的值 → 本会话上次定过的 → 默认 300。
    // 注意 null 在协议里只能是「没带」（旧桌面壳 侧 Option 缺失会序列化成 null），
    // 所以它并按「没带」处理；真正的「不限」在这条链路上表现为数字 0
    const explicit = rawMaxAutoTurns !== undefined && rawMaxAutoTurns !== null;
    // 注意不能用 ??：goalMaxTurns 的三态里 null 是「明确不限」，?? 会把它当成缺省
    const preset = explicit
      ? normalizeTurnLimitValue(rawMaxAutoTurns)
      : run.goalMaxTurns === undefined
        ? DEFAULT_MAX_AUTO_TURNS
        : run.goalMaxTurns;
    // 用户在这次建目标时明确填过 → 记进会话偏好，这个会话的下一条目标就不用再填
    if (explicit) rememberGoalMaxTurns(run, preset);
    const { acceptanceMode, maxDurationSeconds } = resolveGoalCreationPrefs(
      run,
      rawAcceptanceMode,
      rawMaxDurationMinutes,
    );
    // 同一 run 里建目标之前已花的不算这条目标的（见 startGoal 同款说明）
    run.usagePending = 0;
    run.goalFilePath = undefined;
    clearGoalEvidence(run.threadId);
    commitGoal(
      run,
      createGoal(objective, preset, {
        startedSeq: run.jsonlSeq,
        acceptanceMode,
        maxDurationSeconds,
      }),
    );
    // steer 进来时这一轮已经在跑：commitGoal 检测到目标签名变化会重建提示词，
    // 模型下一个请求立刻拿到目标块与协商纪律（普通轮随后也会由 syncRunPrompt 重排）。
    return;
  }
  // 目标标准还没定下来时，用户这条消息是**对标准的意见**，不是接管目标。
  // 分叉点很实际：用户看着待确认的清单回一句「第 2 条不对」，那是在改契约；
  // 按接管处理会把刚提交的标准连目标一起挂起，用户还得再点一次「继续」
  if (current.status === "active" && current.acceptance?.status === "proposed") {
    // 用户直接回「确认 / 好的 / 开始吧」：视同点了确认卡片，而不是驳回意见。
    // 按 feedback 处理会把刚看到的标准退回重提，用户会觉得「我说确认了它还在问」。
    if (isCriteriaConfirmationText(rawText)) {
      const confirmed = confirmCriteria(current, "user");
      if (confirmed) {
        commitGoal(run, resumeGoalClock(confirmed));
        return;
      }
    }
    const revised = acceptanceFeedback(current, rawText);
    if (revised) {
      // proposed 期间时钟是停的；用户既然回了意见，协商重新开始，计时也该重开。
      //（UI 驳回路径走 kickGoalLoop → prepareGoalForContinuation，这里补上聊天路径）
      commitGoal(run, resumeGoalClock(revised));
    }
    return;
  }
  // 还在协商（标准都没提出来）：用户插话是**补充需求**，同样不是接管。
  // 模型此刻本来就在读工作区、还没动手，「顺便把 X 也算上」是这一步的常态；
  // 按接管处理会把目标暂停，用户得先点「继续」才能让协商接着走——而那条消息
  // 本身已经进了对话，模型下一轮照样读得到，暂停只是白白多一次点击。
  // 安全 epoch 照清零：用户给了新输入，协商预算与停滞计数该重新起算
  if (current.status === "active" && current.acceptance?.status === "pending") {
    commitGoal(run, resetSafetyEpoch(current));
    return;
  }
  if (current.status !== "active") return;
  const paused = pauseForUserInput(current);
  if (paused !== current) {
    // steer 路径：这一轮还在飞，commitGoal 检测到 paused 会重建系统提示词，
    // 模型下一个请求立刻看到「已暂停」，不再按自治纪律埋头干活。
    commitGoal(run, paused);
  }
}

/* -------------------------------- 工具 -------------------------------- */

function textResult(text: string, details?: unknown, terminate = false) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(terminate ? { terminate: true } : {}),
  };
}

/** 过期护栏的统一文案（回给模型的，不是给用户看的） */
function staleRejection(requestedId: unknown, current?: Goal): string {
  const id = typeof requestedId === "string" ? requestedId.trim() : "";
  if (!current) return "goal_complete rejected: there is no active goal.";
  if (!id) return "goal_complete rejected: goal_id is required.";
  if (id !== current.id) {
    return (
      "goal_complete rejected: this goal_id is from an older, replaced or cleared goal. " +
      "The current goal is: " +
      current.objective +
      ". Call goal_complete with the current goal_id if that goal is done."
    );
  }
  return "";
}

/** 说"没做完"的完成摘要不该被接受为完成——正则粗筛，只做兜底不做主力。
 *  带明确否定的肯定短语（no remaining work / not still failing）用定长
 *  lookbehind 排除，否则「全部完成，已无剩余工作」会被当成没做完拒绝。 */
const INCOMPLETE_CLAIM_PATTERNS: readonly RegExp[] = [
  /(?<!could\s)\bnot\s+(?:yet\s+)?(?:complete|completed|done|finished)\b/i,
  /(?<!\bno\s)(?<!\bnot\s)\bstill\s+(?:incomplete|failing|fails?)\b/i,
  /(?<!\bno\s)(?<!\bnot\s)(?<!\bzero\s)\bremaining\s+work\b/i,
];

/**
 * 把模型交的对账表收窄成安全形状。id 必须是服务端发的 c<N>，evidence 必填。
 * 这里只做形状校验，集合是否完整由 auditAgainstCriteria 判。
 */
type AuditRow = {
  id: string;
  met: boolean;
  evidence: string;
  refs?: GoalEvidenceRef[];
  refErrors?: string[];
};

function normalizeAudit(raw: unknown): AuditRow[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rows: AuditRow[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") return undefined;
    const r = entry as {
      id?: unknown;
      met?: unknown;
      evidence?: unknown;
      refs?: unknown;
    };
    if (typeof r.id !== "string") return undefined;
    if (typeof r.met !== "boolean") return undefined;
    const evidence = typeof r.evidence === "string" ? r.evidence.trim() : "";
    if (!evidence) return undefined;
    const refs = normalizeEvidenceRefs(r.refs);
    rows.push({
      id: r.id.trim(),
      met: r.met,
      evidence: evidence.slice(0, MAX_GOAL_SUMMARY_LENGTH),
      ...(r.refs !== undefined ? { refs: refs.refs } : {}),
      ...(refs.errors.length ? { refErrors: refs.errors } : {}),
    });
  }
  return rows;
}

/**
 * 逐条对账：模型的表必须与已确认的标准**集合相等**——缺条目、多条目、id 不认识
 * 都算不合格。
 *
 * 为什么按 id 而不是按文本：模型换个说法（哪怕只是补个句号）就会被判成缺条目，
 * 它会反复重试同一份内容而永远过不了。id 是服务端发的稳定键，模型只需原样回传。
 * 报告里展示的标准原文也一律取服务端那份，不采信模型复述。
 */
function auditAgainstCriteria(
  criteria: readonly { id: string; text: string }[],
  rows: AuditRow[] | undefined,
): { ok: true; rows: Array<AuditRow & { text: string }> } | { ok: false; reason: string } {
  const want = new Set(criteria.map((c) => c.id));
  if (!rows) {
    return {
      ok: false,
      reason:
        "results is required and must be an array of { id, met, evidence } — one entry per acceptance criterion. " +
        `The criteria are: ${criteria.map((c) => `${c.id} (${c.text})`).join("; ")}.`,
    };
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (!want.has(row.id)) {
      return {
        ok: false,
        reason: `results contains unknown criterion id "${row.id}". Use exactly the ids shown in the goal block: ${[...want].join(", ")}.`,
      };
    }
    if (seen.has(row.id)) {
      return { ok: false, reason: `results lists criterion ${row.id} more than once.` };
    }
    seen.add(row.id);
  }
  const missing = criteria.filter((c) => !seen.has(c.id));
  if (missing.length > 0) {
    return {
      ok: false,
      reason:
        `results is missing ${missing.length} of ${criteria.length} acceptance criteria: ` +
        `${missing.map((c) => `${c.id} (${c.text})`).join("; ")}. ` +
        "Every criterion needs a verdict with the evidence that proves it — go verify the missing ones and call again.",
    };
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  return {
    ok: true,
    rows: criteria.map((c) => ({
      id: c.id,
      text: c.text,
      met: byId.get(c.id)!.met,
      evidence: byId.get(c.id)!.evidence,
      ...(byId.get(c.id)!.refs ? { refs: byId.get(c.id)!.refs } : {}),
      ...(byId.get(c.id)!.refErrors ? { refErrors: byId.get(c.id)!.refErrors } : {}),
    })),
  };
}

/**
 * goal 模式工具（只挂 goal 档，见 modes.ts toolsForMode）。
 * 构建时捕获 run 引用（与 plan 三件套同一路子）。
 *
 * 按协商阶段给不同的一组：协商轮只有 propose，等确认时一个都不给（循环本就停着），
 * 契约生效或跳过之后才给 complete / blocked。工具表本身就是「这一轮能做什么」的
 * 第一道边界，把不该出现的工具留在表里只会诱使模型去调它。
 */
export function buildGoalTools(run: Running): AgentTool[] {
  const goal = goals.get(run.threadId);
  if (!goal) return [];
  // complete 是终态：目标完成后不该再给出口工具。留着它，模型可以在用户随后
  // 的一次普通提问里再次调用 goal_complete，覆盖完成说明与对账明细；goal_blocked
  // 在 complete 上是非法迁移，还会拿到一条空工具结果。
  if (goal.status === "complete") return [];
  const acceptance = goal.acceptance;
  if (acceptance?.status === "pending" || acceptance === undefined) {
    return [buildProposeTool(run)];
  }
  if (acceptance.status === "proposed") return [];
  return [buildCompleteTool(run), buildBlockedTool(run)];
}

/**
 * 协商轮的唯一出口：提出验收标准。
 *
 * 不挂起等待用户（不同于 plan_exit）：提交即改状态，本轮终止，由 UI 上的确认卡片
 * 决定下一步。这样不占用挂起交互台账，而且重启后卡片能从 goal_state 行重建——
 * 挂起式 promise 随进程消亡，恢复要靠另一套台账，不值。
 */
function buildProposeTool(run: Running): AgentTool {
  return {
    name: GOAL_TOOL_NAMES.propose,
    label: "Propose Acceptance Criteria",
    description:
      "Propose the acceptance criteria for the goal you are negotiating. Each criterion must be " +
      "objectively checkable by you later — a command that must pass, an observable behaviour, a " +
      "file that must exist. Do not propose implementation steps; those are yours to decide. " +
      "Must be the only tool call in your message.",
    parameters: obj({
      criteria: arr(
        str({
          description:
            "One acceptance criterion, phrased as a result that can be verified after the work is done.",
          maxLength: MAX_CRITERION_LENGTH,
        }),
        {
          minItems: 1,
          maxItems: MAX_CRITERIA,
          description: "The complete list of acceptance criteria, in the order you will verify them.",
        },
      ),
    }),
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const current = goals.get(run.threadId);
      if (!current) return textResult("goal_propose_criteria rejected: there is no active goal.");
      const proposed = proposeCriteria(current, params.criteria);
      if (!proposed) {
        const items = normalizeCriteria(params.criteria);
        if (items.length === 0) {
          return textResult(
            "goal_propose_criteria rejected: criteria must be a non-empty list of non-empty strings.",
          );
        }
        return textResult(
          "goal_propose_criteria rejected: the acceptance criteria are already settled for this goal.",
        );
      }
      // auto 模式：提议即确认，同一轮继续执行。manual 模式保持原有「停下等用户」。
      const autoConfirmed =
        current.acceptanceMode === "auto" ? autoConfirmCriteria(proposed) : undefined;
      const next = autoConfirmed ?? proposed;
      commitGoal(run, next);
      const a = next.acceptance as { items: { id: string; text: string }[] };
      return textResult(
        [
          autoConfirmed
            ? `${a.items.length} acceptance criteria auto-confirmed (auto mode).`
            : `${a.items.length} acceptance criteria submitted for user confirmation.`,
          ...a.items.map((c) => `- ${c.id}: ${c.text}`),
          "",
          autoConfirmed
            ? "The contract is now in effect. Continue working on the goal in this same turn; " +
              "when every criterion is verified, call goal_complete with one result per criterion."
            : "Stop here. Do not start implementing — the user has to confirm the contract first.",
        ].join("\n"),
        { criteria: a.items, autoConfirmed: Boolean(autoConfirmed) },
        // manual：提议即本轮终点（等用户确认）；auto：契约已生效，同一轮继续干活
        !autoConfirmed,
      );
    },
  } as unknown as AgentTool;
}

/** 完成后收尾：契约生效时逐条对账，通过才转终态 */
function buildCompleteTool(run: Running): AgentTool {
  return {
    name: GOAL_TOOL_NAMES.complete,
    label: "Goal Complete",
    description:
      "Mark the goal as finished. Only call this after every requirement in the objective is " +
      "implemented and verified against real evidence — a passing subset, a plan for the rest, " +
      "or progress you would describe in a status update does not count. " +
      "When the goal has confirmed acceptance criteria you must pass one result per criterion " +
      "(same ids as the goal block), each with the evidence you observed. " +
      "Must be the only tool call in your message.",
    parameters: obj({
      goal_id: str({
        description:
          "The exact goal id shown in the active goal block. Guards against completing a goal " +
          "that has since been replaced or cleared.",
        maxLength: MAX_GOAL_ID_LENGTH,
      }),
      summary: str({
        description:
          "What was completed and what evidence verifies it. Do not use this tool to report " +
          "partial progress, blockers, failures, or remaining work.",
        maxLength: MAX_GOAL_SUMMARY_LENGTH,
      }),
      results: opt(
        arr(
          obj({
            id: str({
              description: "Criterion id exactly as shown in the goal block (c1, c2, …).",
            }),
            met: bool({ description: "Whether this criterion is met right now." }),
            evidence: str({
              description:
                "The concrete evidence you observed: command output, file state, observed behaviour.",
              maxLength: MAX_GOAL_SUMMARY_LENGTH,
            }),
            refs: opt(
              arr(
                obj({
                  kind: str({
                    description:
                      'Evidence kind: "command" (a bash command you ran successfully), ' +
                      '"file" (a workspace file), "tool" (a successful tool call), or "manual".',
                  }),
                  command: opt(
                    str({
                      description:
                        'For kind="command": the exact command, e.g. "pnpm test".',
                      maxLength: MAX_GOAL_SUMMARY_LENGTH,
                    }),
                  ),
                  path: opt(
                    str({
                      description:
                        'For kind="file" or "tool": workspace-relative path.',
                      maxLength: MAX_GOAL_SUMMARY_LENGTH,
                    }),
                  ),
                  expect: opt(
                    str({
                      description: 'For kind="file": "exists" or "modified".',
                    }),
                  ),
                  tool: opt(
                    str({
                      description: 'For kind="tool": tool name, e.g. "write".',
                    }),
                  ),
                  note: opt(
                    str({
                      description: 'For kind="manual": why this cannot be machine-verified.',
                      maxLength: MAX_GOAL_SUMMARY_LENGTH,
                    }),
                  ),
                }),
                {
                  maxItems: 8,
                  description:
                    "Machine-verifiable evidence refs. Required for every met criterion when the goal uses refs policy.",
                },
              ),
            ),
          }),
          {
            description:
              "One entry per confirmed acceptance criterion. Required when the goal has acceptance criteria.",
          },
        ),
      ),
    }),
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const requestedId = params.goal_id;
      const current = goals.get(run.threadId);
      const stale = staleRejection(requestedId, current);
      if (stale) return textResult(stale, { goal_id: requestedId ?? null });
      // complete 是终态：同一目标不允许再「完成」一次（会用新 summary 覆盖收工
      // 记录与对账明细）。工具表在 complete 后已不再下发，这里是旧 schema /
      // 跨轮调用的兜底。
      if (current!.status === "complete") {
        return textResult("goal_complete rejected: this goal is already complete.", {
          goal_id: requestedId,
        });
      }
      // 契约还没落定（协商中 / 待确认）时没有可对账的标准，也不该在用户确认前
      // 收工。工具表此时只挂 propose，这里是结构性兜底。
      if (isContractUnsettled(current!.acceptance)) {
        return textResult(
          "goal_complete rejected: the acceptance criteria are not settled yet. " +
            "Call goal_propose_criteria first; implementation starts after the contract is confirmed.",
          { goal_id: requestedId },
        );
      }

      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (!summary) {
        return textResult("goal_complete rejected: summary is required.", {
          goal_id: requestedId,
        });
      }

      // 契约对账：目标带已确认标准时，完成声明必须逐条被验证过
      const criteria = confirmedCriteria(current!.acceptance);
      let audit:
        | Array<
            AuditRow & {
              text: string;
              verified?: boolean;
              manualOnly?: boolean;
            }
          >
        | undefined;
      if (criteria.length > 0) {
        // 先校形状/完整性再校「有没有干活」：残缺的对账表是更具体的诊断，
        // 先回给模型它就知道该补哪几条，而不是笼统地被告知去干活
        const checked = auditAgainstCriteria(criteria, normalizeAudit(params.results));
        if (!checked.ok) {
          return textResult(`goal_complete rejected: ${checked.reason}`, {
            goal_id: requestedId,
          });
        }
        // 完成声明背后必须有动作。这条挡的是「模型纯靠总结宣布完成」：整条目标
        // 从头到尾没调过任何非目标工具，就没有任何可验证的进展可言——哪怕它
        // 交上来一份格式完美、证据全是编的对账表。
        // 重启后 workSeen 不落盘，但证据台账会从 JSONL 回放；台账里有记录就
        // 说明这条目标确实动过手，不能因为一次重启把它判成「什么都没做」。
        if (!current!.workSeen && getGoalEvidence(run.threadId).length === 0) {
          return textResult(
            "goal_complete rejected: no tool has been used to work on this goal yet, so there is " +
              "nothing that could verify any criterion. Do the work first.",
            { goal_id: requestedId },
          );
        }
        const auditRows = checked.rows;
        audit = auditRows;
        const unmet = auditRows.filter((r) => !r.met);
        if (unmet.length > 0) {
          // 不转 complete：还有标准没达到，目标就该继续跑。把缺口原样回给模型，
          // 它接着这条继续干——这正是自治循环该有的反应
          return textResult(
            [
              `goal_complete rejected: ${unmet.length} of ${criteria.length} acceptance criteria are not met.`,
              ...unmet.map((r) => `- ${r.id} (${r.text}): ${r.evidence}`),
              "",
              "Keep working on the unmet criteria, then call goal_complete again once every one of them is verified.",
            ].join("\n"),
            { goal_id: requestedId, unmet: unmet.map((r) => r.id) },
          );
        }

        const refErrors = auditRows.flatMap((r) =>
          (r.refErrors ?? []).map((error) => `${r.id}: ${error}`),
        );
        if (refErrors.length > 0) {
          return textResult(
            [
              "goal_complete rejected: invalid evidence refs.",
              ...refErrors.map((error) => `- ${error}`),
            ].join("\n"),
            { goal_id: requestedId, evidenceErrors: refErrors },
          );
        }

        if (current!.evidencePolicy === "refs") {
          const missing = auditRows.filter(
            (r) => r.met && (!r.refs || r.refs.length === 0),
          );
          if (missing.length > 0) {
            return textResult(
              [
                `goal_complete rejected: ${missing.length} of ${criteria.length} met criteria have no machine-verifiable refs.`,
                ...missing.map((r) => `- ${r.id} (${r.text})`),
                "",
                'Add refs such as {kind:"command", command:"pnpm test"} or ' +
                  '{kind:"file", path:"src/x.ts", expect:"modified"}. Manual refs are allowed, ' +
                  "but at least one machine-verifiable ref is required overall.",
              ].join("\n"),
              { goal_id: requestedId, missingRefs: missing.map((r) => r.id) },
            );
          }
          const verification = verifyEvidenceRefs(
            run.threadId,
            run.cwd,
            auditRows.flatMap((r) => r.refs ?? []),
            { remote: Boolean(run.remoteTarget) },
          );
          if (!verification.ok) {
            return textResult(
              [
                "goal_complete rejected: evidence could not be verified against this goal's recorded tool calls.",
                ...verification.errors.map((error) => `- ${error}`),
                "",
                "Fix the refs (or re-run the command / rewrite the file), then call goal_complete again.",
              ].join("\n"),
              { goal_id: requestedId, evidenceErrors: verification.errors },
            );
          }
          if (verification.verifiedCount === 0) {
            return textResult(
              "goal_complete rejected: every ref is manual; at least one machine-verifiable ref " +
                "(command, file, or tool) is required for a goal with confirmed criteria.",
              { goal_id: requestedId },
            );
          }
          audit = auditRows.map((row) => {
            const rowVerification = verifyEvidenceRefs(
              run.threadId,
              run.cwd,
              row.refs ?? [],
              { remote: Boolean(run.remoteTarget) },
            );
            return {
              ...row,
              verified: rowVerification.ok && rowVerification.verifiedCount > 0,
              manualOnly:
                rowVerification.manualCount > 0 && rowVerification.verifiedCount === 0,
            };
          });
        } else if (auditRows.some((r) => (r.refs?.length ?? 0) > 0)) {
          // legacy 目标不强制 refs；模型主动交了照样核验并标徽标，但不阻断完成
          audit = auditRows.map((row) => {
            const rowVerification = verifyEvidenceRefs(
              run.threadId,
              run.cwd,
              row.refs ?? [],
              { remote: Boolean(run.remoteTarget) },
            );
            return {
              ...row,
              ...(rowVerification.ok && rowVerification.verifiedCount > 0
                ? { verified: true }
                : {}),
              ...(rowVerification.manualCount > 0 && rowVerification.verifiedCount === 0
                ? { manualOnly: true }
                : {}),
            };
          });
        }
      }

      if (INCOMPLETE_CLAIM_PATTERNS.some((p) => p.test(summary))) {
        return textResult(
          "goal_complete rejected: the summary says the work is not complete. " +
            "Either finish it and call goal_complete again, or call goal_blocked if you are genuinely stuck.",
          { goal_id: requestedId },
        );
      }
      // 独立完成验收：确定性门槛（对账/证据/摘要）都过了之后，再让一次无工具模型调用
      // 判断目标是否真的完成。没模型（fake run/测试）或 hook 返回 undefined 时跳过，
      // 保持旧行为；不能把验证失败当成完成（notSatisfied/cancelled），也不能让验证期间
      // 的目标替换/Stop 被 await 前的旧快照绕过。
      // 锚点取 await 前的水位：assistant 的 goal_complete 消息已在工具执行前持久化，
      // 等待期间若有别的行推进 jsonlSeq，不能被算成验收分隔线的锚点。
      const verificationAnchorSeq = run.jsonlSeq > 0 ? run.jsonlSeq - 1 : undefined;
      const beforeVerificationSignature = goalPromptSignature(current!);
      const verificationDecision = await verifyGoalCompletion({
        run,
        goal: current!,
      });
      if (verificationDecision !== undefined) {
        const latest = goals.get(run.threadId);
        if (
          run.stopRequested ||
          run.mode !== "goal" ||
          !latest ||
          latest.id !== current!.id ||
          latest.status !== "active" ||
          // 验证 await 期间 objective/验收标准被改：裁判评的是旧契约，不能拿来结算新盘面
          goalPromptSignature(latest) !== beforeVerificationSignature
        ) {
          return textResult(
            "goal_complete rejected: the goal state changed while completion was being verified. " +
              "Verify the current state and call goal_complete again if the goal is still active.",
            { goal_id: requestedId },
          );
        }
        const record = buildGoalVerificationRecord(latest, verificationDecision, {
          ...(verificationAnchorSeq !== undefined
            ? { anchorSeq: verificationAnchorSeq }
            : {}),
        });
        const verifierTokens = Math.max(0, verificationDecision.tokensUsed ?? 0);
        const withVerification = appendGoalVerification(
          verifierTokens > 0
            ? { ...latest, tokensUsed: latest.tokensUsed + verifierTokens }
            : latest,
          record,
        );
        appendGoalVerificationTimeline(run, latest.id, record);
        if (verificationDecision.status === "cancelled" || !verificationDecision.passed) {
          // notSatisfied 不是终态：目标保持 active，原因与下一步回给模型继续干；
          // cancelled 同样不完成（Stop 流程会在轮末暂停目标）。
          commitGoal(run, withVerification);
          if (verificationDecision.status === "cancelled") {
            return textResult(
              "goal_complete rejected: completion verification was cancelled before a verdict. " +
                "Call goal_complete again when the goal is ready to verify.",
              { goal_id: requestedId, verification: record },
            );
          }
          return textResult(
            [
              "goal_complete rejected: the completion verifier did not accept the goal as complete.",
              `Reason: ${verificationDecision.reason}`,
              ...(verificationDecision.nextAction
                ? [`Next action: ${verificationDecision.nextAction}`]
                : []),
              "",
              "Keep working on the gap above, then call goal_complete again once it is verified.",
            ].join("\n"),
            { goal_id: requestedId, verification: record },
          );
        }
        const done = transitionGoal(withVerification, "complete", {
          expectedGoalId: String(requestedId),
          summary,
        });
        if (!done) {
          return textResult(staleRejection(requestedId, latest), { goal_id: requestedId });
        }
        commitGoal(run, audit ? { ...done, completionAudit: audit } : done);
        // 完成是终态：必须终止当前 turn。否则模型会在同一轮里继续请求，
        // 此时 complete 工具已从工具表移除，它只会反复撞「工具不存在」。
        return textResult(
          `Goal complete: ${summary}`,
          {
            goal: done.objective,
            summary,
            ...(audit ? { audit } : {}),
            verification: record,
          },
          true,
        );
      }
      // 无模型/跳过 verifier 的路径同样在 await 后重读最新盘面：verifyGoalCompletion
      // 是 async（即使同步返回也会让出 microtask），期间目标可能被停止/替换/清除。
      const latestLegacy = goals.get(run.threadId);
      if (run.stopRequested || run.mode !== "goal") {
        return textResult(
          "goal_complete rejected: the goal state changed while completion was being verified.",
          { goal_id: requestedId },
        );
      }
      if (
        !latestLegacy ||
        latestLegacy.id !== current!.id ||
        latestLegacy.status !== "active"
      ) {
        return textResult(
          staleRejection(requestedId, latestLegacy) ||
            "goal_complete rejected: the goal is no longer active.",
          { goal_id: requestedId },
        );
      }
      const done = transitionGoal(latestLegacy, "complete", {
        expectedGoalId: String(requestedId),
        summary,
      });
      if (!done) return textResult(staleRejection(requestedId, latestLegacy), { goal_id: requestedId });
      commitGoal(run, audit ? { ...done, completionAudit: audit } : done);
      // 完成是终态：必须终止当前 turn。否则模型会在同一轮里继续请求，
      // 此时 complete 工具已从工具表移除，它只会反复撞「工具不存在」。
      return textResult(
        `Goal complete: ${summary}`,
        {
          goal: done.objective,
          summary,
          ...(audit ? { audit } : {}),
        },
        true,
      );
    },
  } as unknown as AgentTool;
}

function buildBlockedTool(run: Running): AgentTool {
  return {
    name: GOAL_TOOL_NAMES.blocked,
    label: "Goal Blocked",
    description:
      "Stop the goal at a true impasse. Use this only when the same blocker has survived at " +
      "least three separate turns and you have concrete evidence that the user or an external " +
      "party must act. Do not use it for ordinary uncertainty, incomplete work, slow progress, " +
      "or a recoverable tool failure. Must be the only tool call in your message.",
    parameters: obj({
      goal_id: str({
        description: "The exact goal id shown in the active goal block.",
        maxLength: MAX_GOAL_ID_LENGTH,
      }),
      reason: str({
        description: "The specific user or external action needed to unblock the goal.",
        maxLength: MAX_GOAL_REASON_LENGTH,
      }),
      evidence: str({
        description:
          "Concrete evidence from the repeated attempts — what was tried, what happened. " +
          "This is what makes it an impasse rather than a hard task.",
        maxLength: MAX_GOAL_SUMMARY_LENGTH,
      }),
    }),
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const requestedId = params.goal_id;
      const current = goals.get(run.threadId);
      const stale = staleRejection(requestedId, current);
      if (stale) return textResult(stale, { goal_id: requestedId ?? null });
      // complete 是终态，blocked 不是合法迁移；不拦住的话 transitionGoal 返回
      // undefined、staleRejection 又因 id 匹配返回空串，模型会收到一条空结果。
      if (current!.status === "complete") {
        return textResult("goal_blocked rejected: this goal is already complete.", {
          goal_id: requestedId,
        });
      }

      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      const evidence = typeof params.evidence === "string" ? params.evidence.trim() : "";
      if (!reason) {
        return textResult("goal_blocked rejected: reason is required.", {
          goal_id: requestedId,
        });
      }
      if (!evidence) {
        return textResult(
          "goal_blocked rejected: evidence is required — name what you tried and what happened.",
          { goal_id: requestedId },
        );
      }
      const blocked = transitionGoal(current!, "blocked", {
        expectedGoalId: String(requestedId),
        reason,
      });
      if (!blocked) return textResult(staleRejection(requestedId, current), { goal_id: requestedId });
      commitGoal(run, blocked);
      // 受阻同样是这一轮工作的终态：终止当前 turn，等人处理
      return textResult(
        `Goal blocked: ${reason}`,
        {
          goal: blocked.objective,
          reason,
          evidence,
        },
        true,
      );
    },
  } as unknown as AgentTool;
}

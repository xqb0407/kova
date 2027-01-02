"use client";

import { useSyncExternalStore } from "react";
import { piRequest } from "@/lib/pi/pi-bridge";
import {
  piSessionIdForThread,
  piStoreKeyForThread,
  refreshSessionPrefs,
} from "@/lib/pi/pi-thread-adapter";
import { fetchPlanningState } from "@/lib/pi/pi-session-mode";
import { forgetGoalLimitOverrides } from "@/lib/pi/pi-goal-limit-draft";
import type { GoalState } from "pi-protocol";

/**
 * 目标模式常驻条的目标快照（sidecar goal.ts 状态机镜像）。
 * 形态与 pi-session-mode.ts 同款：per-thread store + chunk 推更 + 请求水合，
 * 但没有乐观本地写入——目标不是用户直接拨的档位，它由「用户在 goal 档说的第一句
 * 话」产生，任何本地猜测都可能和 sidecar 的实际盘面不一致（轮次/token 账只有
 * sidecar 算得准）。所以这里只有 apply（chunk）与 fetch（水合）两条写入口，
 * 按钮动作一律走请求-响应，等 sidecar 回包再刷新。
 */

export type GoalStatus = "active" | "paused" | "blocked" | "complete";

/** 一条验收标准（id 由 sidecar 分配，UI 只展示与回传） */
export type Criterion = { id: string; text: string };

/**
 * 验收标准契约的四态。UI 据它决定待确认卡片出不出来、条上写什么状态——
 * 注意「待确认」时 goal.status 仍是 active（循环并没有跑，只是停着等人），
 * 所以**不能**只看 status 渲染运行态，那是「条上说在跑、实际没跑」的老毛病。
 */
export type AcceptanceStatus = "pending" | "proposed" | "confirmed" | "skipped";

export type GoalAcceptanceMode = "auto" | "manual" | "skip";
export type GoalEvidencePolicy = "legacy" | "refs";

export type GoalAcceptance = {
  status: AcceptanceStatus;
  items: Criterion[];
  /** 用户驳回意见（status = pending 时有意义） */
  feedback?: string;
  /** auto = 模型提议后自动确认；user = 用户确认/编辑 */
  confirmedBy?: "user" | "auto";
};

export type GoalTurnSummary = {
  turn: number;
  at: number;
  toolCalls: number;
  tools: string[];
  files: string[];
  commands: number;
  errors: number;
  summary: string;
};

export type GoalCompletionAuditRow = {
  id: string;
  text: string;
  met: boolean;
  evidence: string;
  refs?: Array<Record<string, unknown>>;
  verified?: boolean;
  manualOnly?: boolean;
};

export type GoalVerificationStatus = "passed" | "notSatisfied" | "failedOpen" | "cancelled";

export type GoalVerification = {
  id: string;
  iteration: number;
  at: number;
  status: GoalVerificationStatus;
  passed: boolean;
  reason: string;
  nextAction?: string;
  verifierModel?: string;
  tokensUsed?: number;
  anchorSeq?: number;
};

export type GoalSnapshot = {
  id: string;
  objective: string;
  status: GoalStatus;
  /** sidecar 算好的一行摘要（两端不各算一遍：轮次上限的展示口径必须与
   *  「什么时候真的停下来」同源，否则常驻条会显示「3/25」而实际已经停了） */
  statusLine: string;
  turnCount: number;
  /** null = 未设轮次上限 */
  maxAutoTurns: number | null;
  /** null = 未设时长上限 */
  maxDurationSeconds: number | null;
  /** 已结算的活跃秒数 */
  timeUsedSeconds: number;
  /** 当前活跃窗口开始时间（仅 active） */
  activeRunStartedAtMs?: number;
  acceptanceMode: GoalAcceptanceMode;
  evidencePolicy: GoalEvidencePolicy;
  progress: GoalTurnSummary[];
  verifications: GoalVerification[];
  tokensUsed: number;
  startedAt: number;
  updatedAt: number;
  pauseReason?: string;
  completionSummary?: string;
  completionAudit?: GoalCompletionAuditRow[];
  acceptance?: GoalAcceptance;
};

export type GoalStoreState = { goal: GoalSnapshot | null };

export const EMPTY_GOAL_STATE: GoalStoreState = { goal: null };

/** 契约阶段（proposed/pending）时循环停着，条上不能报「进行中」 */
export function isGoalAwaitingConfirmation(goal: GoalSnapshot): boolean {
  return goal.status === "active" && goal.acceptance?.status === "proposed";
}

export function isGoalNegotiating(goal: GoalSnapshot): boolean {
  return goal.status === "active" && goal.acceptance?.status === "pending";
}

/** 已生效的验收标准（其余阶段返回空数组，调用方无需再判 status） */
export function confirmedCriteria(goal: GoalSnapshot): Criterion[] {
  return goal.acceptance?.status === "confirmed" ? goal.acceptance.items : [];
}

function normalizeAcceptance(raw: unknown): GoalAcceptance | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const a = raw as {
    status?: unknown;
    items?: unknown;
    feedback?: unknown;
    confirmedBy?: unknown;
  };
  const status = a.status;
  if (
    status !== "pending" &&
    status !== "proposed" &&
    status !== "confirmed" &&
    status !== "skipped"
  ) {
    return undefined;
  }
  const items: Criterion[] = [];
  if (Array.isArray(a.items)) {
    for (const entry of a.items) {
      if (!entry || typeof entry !== "object") continue;
      const c = entry as { id?: unknown; text?: unknown };
      if (typeof c.id !== "string" || typeof c.text !== "string") continue;
      items.push({ id: c.id, text: c.text });
    }
  }
  return {
    status,
    items,
    ...(typeof a.feedback === "string" ? { feedback: a.feedback } : {}),
    ...(a.confirmedBy === "auto" || a.confirmedBy === "user"
      ? { confirmedBy: a.confirmedBy }
      : {}),
  };
}

function normalizeProgress(raw: unknown): GoalTurnSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: GoalTurnSummary[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const p = entry as Partial<GoalTurnSummary>;
    if (typeof p.turn !== "number" || typeof p.at !== "number") continue;
    out.push({
      turn: p.turn,
      at: p.at,
      toolCalls: typeof p.toolCalls === "number" ? p.toolCalls : 0,
      tools: Array.isArray(p.tools) ? p.tools.filter((t): t is string => typeof t === "string") : [],
      files: Array.isArray(p.files) ? p.files.filter((f): f is string => typeof f === "string") : [],
      commands: typeof p.commands === "number" ? p.commands : 0,
      errors: typeof p.errors === "number" ? p.errors : 0,
      summary: typeof p.summary === "string" ? p.summary : "",
    });
  }
  return out;
}

function normalizeVerifications(raw: unknown): GoalVerification[] {
  if (!Array.isArray(raw)) return [];
  const out: GoalVerification[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const v = entry as Partial<GoalVerification>;
    if (typeof v.id !== "string" || !v.id) continue;
    if (typeof v.iteration !== "number" || !Number.isInteger(v.iteration) || v.iteration < 1)
      continue;
    if (
      v.status !== "passed" &&
      v.status !== "notSatisfied" &&
      v.status !== "failedOpen" &&
      v.status !== "cancelled"
    ) {
      continue;
    }
    if (
      typeof v.passed !== "boolean" ||
      typeof v.at !== "number" ||
      !Number.isFinite(v.at) ||
      typeof v.reason !== "string"
    )
      continue;
    out.push({
      id: v.id,
      iteration: v.iteration,
      at: v.at,
      status: v.status,
      passed: v.passed,
      reason: v.reason,
      ...(typeof v.nextAction === "string" && v.nextAction ? { nextAction: v.nextAction } : {}),
      ...(typeof v.verifierModel === "string" && v.verifierModel
        ? { verifierModel: v.verifierModel }
        : {}),
      ...(typeof v.tokensUsed === "number" &&
      Number.isFinite(v.tokensUsed) &&
      v.tokensUsed >= 0
        ? { tokensUsed: v.tokensUsed }
        : {}),
      ...(typeof v.anchorSeq === "number" && v.anchorSeq >= 0
        ? { anchorSeq: v.anchorSeq }
        : {}),
    });
  }
  // 服务端最多保留 12 条；旧/异常载荷也按同口径只信最近若干条
  return out.length > 12 ? out.slice(-12) : out;
}

function normalizeCompletionAudit(raw: unknown): GoalCompletionAuditRow[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rows: GoalCompletionAuditRow[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const r = entry as Partial<GoalCompletionAuditRow>;
    if (
      typeof r.id !== "string" ||
      typeof r.text !== "string" ||
      typeof r.met !== "boolean" ||
      typeof r.evidence !== "string"
    ) {
      continue;
    }
    rows.push({
      id: r.id,
      text: r.text,
      met: r.met,
      evidence: r.evidence,
      ...(Array.isArray(r.refs)
        ? {
            refs: r.refs.filter(
              (ref): ref is Record<string, unknown> =>
                Boolean(ref) && typeof ref === "object",
            ),
          }
        : {}),
      ...(typeof r.verified === "boolean" ? { verified: r.verified } : {}),
      ...(typeof r.manualOnly === "boolean" ? { manualOnly: r.manualOnly } : {}),
    });
  }
  return rows;
}

/** chunk / 响应里的 goal 是否形状完整（loose 协议：未知字段透传，脏数据一律当无目标） */
function normalizeGoal(raw: unknown): GoalSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Partial<GoalSnapshot>;
  if (typeof g.id !== "string" || typeof g.objective !== "string") return null;
  const status = g.status;
  if (
    status !== "active" &&
    status !== "paused" &&
    status !== "blocked" &&
    status !== "complete"
  ) {
    return null;
  }
  if (typeof g.statusLine !== "string" || typeof g.turnCount !== "number") return null;
  const acceptance = normalizeAcceptance(g.acceptance);
  const completionAudit = normalizeCompletionAudit(g.completionAudit);
  return {
    id: g.id,
    objective: g.objective,
    status,
    statusLine: g.statusLine,
    turnCount: g.turnCount,
    maxAutoTurns: typeof g.maxAutoTurns === "number" ? g.maxAutoTurns : null,
    maxDurationSeconds: typeof g.maxDurationSeconds === "number" ? g.maxDurationSeconds : null,
    timeUsedSeconds: typeof g.timeUsedSeconds === "number" ? g.timeUsedSeconds : 0,
    ...(typeof g.activeRunStartedAtMs === "number"
      ? { activeRunStartedAtMs: g.activeRunStartedAtMs }
      : {}),
    acceptanceMode:
      g.acceptanceMode === "manual" || g.acceptanceMode === "skip"
        ? g.acceptanceMode
        : "auto",
    evidencePolicy: g.evidencePolicy === "refs" ? "refs" : "legacy",
    progress: normalizeProgress(g.progress),
    verifications: normalizeVerifications(g.verifications),
    tokensUsed: typeof g.tokensUsed === "number" ? g.tokensUsed : 0,
    startedAt: typeof g.startedAt === "number" ? g.startedAt : 0,
    updatedAt: typeof g.updatedAt === "number" ? g.updatedAt : 0,
    ...(typeof g.pauseReason === "string" ? { pauseReason: g.pauseReason } : {}),
    ...(typeof g.completionSummary === "string"
      ? { completionSummary: g.completionSummary }
      : {}),
    ...(completionAudit ? { completionAudit } : {}),
    ...(acceptance ? { acceptance } : {}),
  };
}

/** 键归一与 storeKey 迁移规则同 pi-session-mode（草稿键上的态惰性搬到会话键） */
const states = new Map<string, GoalStoreState>();
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

function storeKey(threadId: string, migrate = false): string {
  const key = piStoreKeyForThread(threadId);
  if (migrate && key !== threadId) {
    const draft = states.get(threadId);
    if (draft && !states.has(key)) states.set(key, draft);
  }
  return key;
}

function setState(threadId: string, next: GoalStoreState) {
  states.set(storeKey(threadId, true), next);
  notify();
}

/** 消费 prompt 流里的 data-goal-state chunk（pi-client-base 调用） */
export function applyGoalChunk(threadId: string, data: unknown): void {
  if (!data || typeof data !== "object") return;
  const d = data as { goal?: unknown };
  setState(threadId, { goal: normalizeGoal(d.goal) });
}

/** 订阅当前线程的目标快照 */
export function useGoalState(threadId: string | undefined): GoalStoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () =>
      threadId
        ? (states.get(storeKey(threadId, true)) ?? EMPTY_GOAL_STATE)
        : EMPTY_GOAL_STATE,
    () => EMPTY_GOAL_STATE,
  );
}

/** 目标进行中（自治循环正在跑）：常驻条的运行态判据 */
export function useActiveGoal(threadId: string | undefined): GoalSnapshot | null {
  const goal = useGoalState(threadId).goal;
  return goal && goal.status === "active" ? goal : null;
}

/**
 * 拉取 sidecar 侧目标快照并水合（刷新 / 切线程 / 切档后常驻条要立刻恢复）。
 * 没有已知 sessionId 的线程（未发送草稿）直接跳过：sidecar 不可能持有它的目标，
 * 而请求会懒建空白会话（污染）。
 */
export function fetchGoalState(threadId: string): Promise<void> {
  if (!piSessionIdForThread(threadId)) return Promise.resolve();
  return requestGoal(threadId, { type: "get_goal_state" });
}

async function requestGoal(
  threadId: string,
  payload: Record<string, unknown>,
  sessionIdOverride?: string,
): Promise<void> {
  // Inbox 里的目标条目不一定在当前线程映射里（threadId 可能是草稿/外部 id），
  // 调用方可以直接把条目自带的 sessionId 传进来，避免 sidecar resolve 不到会话。
  const sessionId = sessionIdOverride ?? piSessionIdForThread(threadId);
  // 回包的 goal 形状由 normalizeGoal 逐字段复核后才进 store，不直接信它
  const res = await piRequest<{ type: "goal_state"; goal: GoalState["goal"] }>({
    ...payload,
    threadId,
    ...(sessionId ? { sessionId } : {}),
  });
  setState(threadId, { goal: normalizeGoal(res?.goal) });
}

/**
 * 常驻条的动作（继续 / 清除）。
 *
 * 不做乐观更新：这些动作的落点是目标状态机（resume 会清零轮次与停滞计数、
 * clear 要落一行 goal_state），前端算不出正确的新盘面，等 sidecar 回包刷新。
 */
export function resumeGoalNow(threadId: string): Promise<void> {
  return requestGoal(threadId, { type: "goal_resume" });
}

export function clearGoalNow(threadId: string): Promise<void> {
  return requestGoal(threadId, { type: "goal_clear" });
}

/* ---------------- 测试缝 ---------------- */

/** 测试钩子：直读某线程目标快照（与 hook 同源数据，绕开渲染器） */
export const goalSnapshotForTest = (threadId: string): GoalStoreState =>
  states.get(storeKey(threadId)) ?? EMPTY_GOAL_STATE;

/**
 * 改这条目标的轮数上限（常驻条上点分母改的就是它）。
 * value = null 表示不限。调低到已跑轮数以下时 sidecar 会顺手暂停目标，
 * 前端不做乐观更新——新盘面以回包为准。
 *
 * sidecar 同时把这次的值写进会话偏好列（这个会话的下一条目标就从它开始），
 * 所以回包后顺手刷一次偏好镜像，条上显示的预设才不会落后一格。
 */
export type GoalLimitUpdate = {
  maxAutoTurns?: number | null;
  /** 分钟；0 = 不限 */
  maxDurationMinutes?: number;
};

export function setGoalLimitNow(
  threadId: string,
  update: GoalLimitUpdate | number | null,
): Promise<void> {
  const payload =
    typeof update === "number" || update === null
      ? { maxAutoTurns: update }
      : update;
  return requestGoal(threadId, { type: "goal_set_limit", ...payload })
    .then(() => refreshSessionPrefs())
    .then(() => {
      // sidecar 已把新上限写回会话偏好；丢掉本次运行里的旧显式覆盖，否则下一条
      // 目标还会按覆盖层里的旧值创建，把刚改的上限悄悄盖回去
      forgetGoalLimitOverrides(threadId);
    });
}

/** 已用活跃时长（秒）；active 时把当前窗口算进去 */
export function goalElapsedSeconds(goal: GoalSnapshot, now = Date.now()): number {
  const settled = Math.max(0, Math.floor(goal.timeUsedSeconds));
  if (goal.status !== "active" || goal.activeRunStartedAtMs === undefined) {
    return settled;
  }
  return settled + Math.max(0, Math.floor((now - goal.activeRunStartedAtMs) / 1000));
}

/**
 * 顶部轮次读数：当前/即将开始的那一轮。
 * 已完成目标显示实际跑过的轮数；已跑满上限时不能再写 turnCount + 1
 * （会出现「第 6/5 轮」这种超过分母的读数），停在 turnCount 上。
 */
export function shownGoalTurn(goal: GoalSnapshot): number {
  if (goal.status === "complete") return goal.turnCount;
  if (goal.maxAutoTurns !== null && goal.turnCount >= goal.maxAutoTurns) {
    return goal.turnCount;
  }
  return goal.turnCount + 1;
}

/**
 * 改完轮次上限后是否应该自动「提高上限并继续」。
 * 只有确实把上限调大（或不限）才续跑；调成更小/相同值还自动恢复会把轮次
 * 清零重来，变成「我明明把上限调小，它却又跑起来了」。
 */
export function canAutoResumeAfterTurnLimitChange(
  goal: GoalSnapshot,
  value: number | null,
): boolean {
  if (goal.status !== "paused") return false;
  if (!(goal.pauseReason ?? "").startsWith("automatic turn limit")) return false;
  if (value === null) return true;
  return value > goal.turnCount;
}

/** 与 sidecar MAX_GOAL_OBJECTIVE_LENGTH 同值：原文编辑器超长直接截断，别让用户
 *  粘贴 5000 字后再吃一次服务端拒绝 */
export const MAX_GOAL_OBJECTIVE_LENGTH = 4_000;

/**
 * 暂停中的目标是否被时长预算卡死（maxDuration 存在且已用 >= 上限）。
 * 这种状态点「继续」只会被 prepareGoalForContinuation 当场再暂停一次——
 * UI 应隐藏「继续」，让用户先改时长上限（TimeReadout 会自动恢复）。
 */
export function isGoalBlockedByTimeBudget(
  goal: GoalSnapshot,
  now = Date.now(),
): boolean {
  if (goal.status !== "paused") return false;
  if (!(goal.pauseReason ?? "").startsWith("time budget reached")) return false;
  if (goal.maxDurationSeconds === null) return false;
  return goalElapsedSeconds(goal, now) >= goal.maxDurationSeconds;
}

/**
 * 改完时长上限后是否应该自动继续：只有新上限确实高于已用时长（或不限）才恢复；
 * 改成仍低于已用值的上限还恢复，目标会立刻再次撞上限暂停。
 */
export function canAutoResumeAfterDurationChange(
  goal: GoalSnapshot,
  minutes: number,
  now = Date.now(),
): boolean {
  if (goal.status !== "paused") return false;
  if (!(goal.pauseReason ?? "").startsWith("time budget reached")) return false;
  if (minutes === 0) return true;
  return minutes * 60 > goalElapsedSeconds(goal, now);
}

/**
 * sidecar 的 pauseReason（英文判定句）→ 用户可读的中文提示。
 *
 * 常驻条与收件箱详情共用这一份：以前两边各写一套，条上漏了 time budget、收件箱
 * 干脆直出英文原文。未知原因回落原文（至少不丢信息）。
 */
export function formatGoalPauseReason(reason: string | undefined): string | null {
  if (!reason) return null;
  if (reason.startsWith("automatic turn limit reached")) return "已达到自动轮次上限";
  if (reason.startsWith("automatic turn limit lowered")) return "上限调到了已跑轮数以下";
  if (reason.startsWith("no progress across")) return "连续多轮没有新进展";
  if (reason.startsWith("no acceptance criteria proposed"))
    return "连续几轮都没提出验收标准，已停下等你";
  if (reason.startsWith("user sent a message")) return "你发了新消息，目标已让位";
  if (reason.startsWith("user message queued")) return "你有消息在排队，目标已让位";
  if (reason.startsWith("user left goal mode")) return "你切出了目标模式";
  if (reason.startsWith("sidecar restarted")) return "重启时目标还在跑，已停下等你确认";
  if (reason.startsWith("session forked")) return "从运行中的目标分叉，已暂停";
  // 用户自己按 Stop 与真正的 provider 错误要分开：前者不是“异常中止”
  if (reason.startsWith("model turn ended with aborted"))
    return "你停止了这一轮，目标已暂停";
  if (reason.startsWith("model turn ended")) return "上一轮异常中止";
  if (reason.startsWith("context overflow persisted")) return "上下文压缩后仍溢出，已暂停";
  if (reason.startsWith("time budget reached")) return "已达到活跃时长上限";
  if (reason.startsWith("goal continuation failed")) return "目标续跑没能启动，已暂停";
  if (reason.startsWith("goal loop ended without")) return "目标循环意外结束，已暂停";
  return reason;
}

/** 秒 → 条上的中文读数 */
export function formatGoalDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe} 秒`;
  const minutes = Math.floor(safe / 60);
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

/* ------------------------ 验收标准契约的三个决定 ------------------------ */

/**
 * 改目标原文（点常驻条上的目标文字改的就是它）。
 *
 * 与「协商阶段直接在对话里补一句」不同：那是在现有目标上加要求，这是换掉目标。
 * sidecar 会按契约阶段决定标准要不要作废重谈（proposed/confirmed 一律作废——
 * 那套标准是按旧目标提的，留着只会让模型拿对不上的判据收工）。
 */
export function setGoalObjectiveNow(threadId: string, objective: string): Promise<void> {
  return requestGoal(threadId, { type: "goal_set_objective", objective });
}

/**
 * 确认待确认的标准（并可选一并改这条目标的权限档）。
 *
 * 权限档跟确认绑在一起是有实际理由的：默认 ask 档下每条 write/bash 都要弹审批卡，
 * 而这个目标要跑几十上百轮。让用户在「确认契约」这一步就决定它跑在哪个档，
 * 比跑到第 30 轮才发现要一条条点确认强。sidecar 会把它写进审批级别的偏好列
 * （下次切换会话沿用），所以回包后顺手刷一次偏好镜像。
 */
export function confirmGoalCriteriaNow(
  threadId: string,
  approvalLevel?: string,
  sessionId?: string,
): Promise<void> {
  return requestGoal(
    threadId,
    {
      type: "goal_confirm_criteria",
      ...(approvalLevel ? { approvalLevel } : {}),
    },
    sessionId,
  ).then(async () => {
    if (!approvalLevel) return;
    // 权限档和确认是同一个请求改的，但 goal_state 回包不带模式快照：不刷新的话
    // 底栏权限选择器要等到下一轮 planningState 才更新（期间还显示旧的「主动询问」）
    await Promise.allSettled([refreshSessionPrefs(), fetchPlanningState(threadId)]);
  });
}

/** 驳回并带上意见——模型下一轮协商据此重提，不带意见等于让它猜 */
export function rejectGoalCriteriaNow(
  threadId: string,
  feedback: string,
  sessionId?: string,
): Promise<void> {
  return requestGoal(
    threadId,
    { type: "goal_reject_criteria", feedback },
    sessionId,
  );
}

/** 用户不想要这道门：直接进执行阶段，完成时不做对账 */
export function skipGoalCriteriaNow(threadId: string, sessionId?: string): Promise<void> {
  return requestGoal(threadId, { type: "goal_skip_criteria" }, sessionId);
}

/** 编辑已确认的标准（自动确认后的「调整标准」）：替换清单并以 user 身份确认 */
export function editGoalCriteriaNow(
  threadId: string,
  criteria: string[],
): Promise<void> {
  return requestGoal(threadId, { type: "goal_edit_criteria", criteria });
}

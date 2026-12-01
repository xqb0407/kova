/**
 * 子代理「长时间无进展」的发现与报告（移植自 External background-stall）。
 *
 * 运行时只负责「发现并报告」，停掉还是继续等由主代理决定：没有一刀切的超时。
 * - 进展 = 新的模型请求/回复、工具调用开始或结束、追问投递、resume。流式
 *   token 增量不算（模型流有自己的 idle timeout），provider 重试等待也不算
 *   （这正是「模型有问题、连续重试」要暴露的场景）。
 * - 活动只记在 DelegationRecord.progress 上（与 TaskList/TaskWait 心跳同一份
 *   事实），停滞钟只持有每个委派的提醒次数，其余从快照派生。
 * - 首个提醒在无进展 firstAfterMs 后，之后每次间隔加倍（上限 maxIntervalMs）；
 *   有新进展后计数清零。等用户审批期间不提醒（在等人，界面上已可见）。
 */
import { logErr } from "../log";
import type {
  DelegationRecord,
  SubagentActivityItem,
  SubagentAlert,
  SubagentProgressSnapshot,
} from "../types";

export const DEFAULT_SUBAGENT_STALL_FIRST_MS = 120_000;
/**
 * provider 连续重试时的提前提醒阈值：默认瞬时退避总额只有 63s
 * （1+2+4+8×7），120s 的停滞阈值会在重试预算耗尽后才到，主代理仍然
 * 只能等最终失败。首次重试后 30s 先提醒一次，让父代理有机会换模型/停止。
 */
export const DEFAULT_SUBAGENT_RETRY_NOTIFY_MS = 30_000;
export const DEFAULT_SUBAGENT_STALL_MAX_INTERVAL_MS = 4 * 60 * 60_000;
/** 环境变量下调时的下限：再小会变成高频模型轮，误设代价太大 */
export const SUBAGENT_STALL_NOTIFY_MIN_MS = 1_000;
/** setTimeout 最大延迟（2^31-1 ms）；超过会退化为 1ms 忙循环，按段等待 */
export const MAX_STALL_TIMER_DELAY_MS = 2_147_483_647;

const RUNNING_TOOLS_MAX = 5;
const DESCRIPTION_MAX_CHARS = 200;
const TOOL_SUMMARY_MAX_CHARS = 200;
const ALERT_TEXT_MAX_CHARS = 4_000;

/** 生效的首次提醒阈值：`PI_SUBAGENT_STALL_NOTIFY_MS` 可下调，缺省 120s。 */
export function subagentStallFirstMs(): number {
  const raw = Number(process.env.PI_SUBAGENT_STALL_NOTIFY_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SUBAGENT_STALL_FIRST_MS;
  return Math.max(SUBAGENT_STALL_NOTIFY_MIN_MS, Math.floor(raw));
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function summaryOf(item: Extract<SubagentActivityItem, { kind: "tool" }>): string | undefined {
  const value = item.argsSummary ?? item.filePath;
  return value ? singleLine(value, TOOL_SUMMARY_MAX_CHARS) : undefined;
}

function ensureProgress(record: DelegationRecord): SubagentProgressSnapshot {
  record.progress ??= { lastProgressAt: record.startedAt, runningTools: [] };
  return record.progress;
}

function advance(progress: SubagentProgressSnapshot, at: number): void {
  if (at > progress.lastProgressAt) progress.lastProgressAt = at;
  progress.lastRetry = undefined;
  progress.retryStartedAt = undefined;
}

/**
 * 把一条活动折进进展快照；返回是否算「进展」（停滞钟据此重置）。
 * 重试只更新 lastRetry，不推进 lastProgressAt——连续重试本身就是无进展。
 */
export function applyActivityToProgress(
  record: DelegationRecord,
  item: SubagentActivityItem,
): boolean {
  const progress = ensureProgress(record);
  switch (item.kind) {
    case "turn":
    case "message":
      advance(progress, item.at);
      return true;
    case "text":
    case "thinking":
      // 流式增量不算进展；一个块完整结束算一次模型回复
      if (item.op !== "end") return false;
      advance(progress, item.at);
      return true;
    case "tool": {
      if (item.op === "start") {
        const summary = summaryOf(item);
        progress.runningTools = [
          ...progress.runningTools.filter((tool) => tool.toolCallId !== item.toolCallId),
          {
            toolCallId: item.toolCallId,
            toolName: item.toolName,
            ...(summary ? { summary } : {}),
            startedAt: item.at,
          },
        ];
        advance(progress, item.at);
        return true;
      }
      progress.runningTools = progress.runningTools.filter(
        (tool) => tool.toolCallId !== item.toolCallId,
      );
      advance(progress, item.at);
      return true;
    }
    case "retry":
      // 当前连续重试序列的起点：停滞钟据此提前检查（预算可能在几十秒内耗尽）。
      // UHP 的 error 事件也映射成 retry（maxRetries=0），它不是本地重试预算，
      // 不触发「重试即将耗尽」的提前提醒。
      if (item.maxRetries > 0) progress.retryStartedAt ??= item.at;
      progress.lastRetry = {
        attempt: item.attempt,
        maxRetries: item.maxRetries,
        code: item.code,
        ...(item.message ? { message: item.message } : {}),
        at: item.at,
      };
      return false;
    case "status":
      if (item.status === "running") {
        // resume 是新一轮执行：清空上一轮的在途工具/重试读数，并把执行起点
        // 重置到本轮（心跳/提醒/面板的运行时长统一读它）
        record.executionStartedAt = item.at;
        progress.lastProgressAt = Math.max(progress.lastProgressAt, item.at);
        progress.runningTools = [];
        progress.lastRetry = undefined;
        progress.retryStartedAt = undefined;
        return true;
      }
      progress.runningTools = [];
      progress.lastRetry = undefined;
      progress.retryStartedAt = undefined;
      return false;
    default:
      return false;
  }
}

/* ------------------------------ 停滞钟 ------------------------------ */

export type SubagentStallClockHost = {
  now(): number;
  /** 委派仍在运行（结算/中断后不再提醒） */
  isLive(): boolean;
  /** 正在等用户审批：在等人，不计时也不提醒 */
  isWaiting(): boolean;
  remind(alert: SubagentAlert): void;
  setTimer(callback: () => void, delayMs: number): () => void;
};

export type SubagentStallClockOptions = {
  firstAfterMs?: number;
  maxIntervalMs?: number;
  /** provider 连续重试时的提前检查阈值（只在首次提醒前生效） */
  retryAfterMs?: number;
};

/**
 * 单个委派的停滞钟。只持有提醒次数与计时器；进展时间/在途工具全部从
 * `record.progress` 派生，避免两处状态漂移。
 */
export class SubagentStallClock {
  private readonly firstAfterMs: number;
  private readonly maxIntervalMs: number;
  private readonly retryFirstAfterMs: number;
  private reminders = 0;
  private lastReminderAt?: number;
  private progressAt: number;
  /** 本轮执行起点（resume 开新钟）：不把上一轮/几天前的运行时长算进提醒 */
  private readonly executionStartedAt: number;
  private cancelTimer?: () => void;
  private disposed = false;

  constructor(
    private readonly record: DelegationRecord,
    private readonly host: SubagentStallClockHost,
    options: SubagentStallClockOptions = {},
  ) {
    this.firstAfterMs = positiveOr(options.firstAfterMs, subagentStallFirstMs());
    this.maxIntervalMs = Math.max(
      this.firstAfterMs,
      positiveOr(options.maxIntervalMs, DEFAULT_SUBAGENT_STALL_MAX_INTERVAL_MS),
    );
    this.retryFirstAfterMs = positiveOr(
      options.retryAfterMs,
      DEFAULT_SUBAGENT_RETRY_NOTIFY_MS,
    );
    this.progressAt = record.progress?.lastProgressAt ?? record.startedAt;
    // 与心跳/面板同一口径：resume 后的本轮起点由 record 携带，缺省取建钟时刻
    this.executionStartedAt = record.executionStartedAt ?? this.host.now();
  }

  start(): void {
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  /** 新进展：进度前进时清零提醒计数并重新对齐定时器 */
  noteProgress(at: number): void {
    if (this.disposed || at <= this.progressAt) return;
    this.progressAt = at;
    this.reminders = 0;
    this.lastReminderAt = undefined;
    this.schedule();
  }

  /**
   * 新的 provider 重试：不推进进展，但可能几十秒耗尽预算，按更短的
   * retry 阈值重新对齐（只在首次停滞提醒之前）。
   */
  noteRetry(): void {
    if (this.disposed) return;
    this.schedule();
  }

  private intervalAfter(reminders: number): number {
    return Math.min(this.firstAfterMs * 2 ** reminders, this.maxIntervalMs);
  }

  private dueAt(): number {
    if (this.lastReminderAt !== undefined) {
      return this.lastReminderAt + this.intervalAfter(this.reminders);
    }
    const normal = this.progressAt + this.firstAfterMs;
    const retryStartedAt = this.record.progress?.retryStartedAt;
    // 重试序列已开始：取「正常停滞阈值」与「重试提前阈值」中更早者。
    // 首次提醒后不再用提前阈值，避免重试风暴里高频提醒。
    return retryStartedAt === undefined
      ? normal
      : Math.min(normal, retryStartedAt + this.retryFirstAfterMs);
  }

  private schedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.disposed || !this.host.isLive()) return;
    if (this.host.isWaiting()) {
      // 等人期间不计时；审批结束后的工具事件会经 noteProgress 重新对齐。
      // 仍排一个远期检查，兜住「审批结束但没有后续工具事件」的边界。
      this.armAfter(this.firstAfterMs);
      return;
    }
    this.armAt(this.dueAt());
  }

  private armAt(dueAt: number): void {
    const delayMs = Math.min(
      MAX_STALL_TIMER_DELAY_MS,
      Math.max(0, dueAt - this.host.now()),
    );
    this.cancelTimer?.();
    this.cancelTimer = this.host.setTimer(() => this.fire(), delayMs);
  }

  private armAfter(delayMs: number): void {
    this.cancelTimer?.();
    this.cancelTimer = this.host.setTimer(
      () => this.fire(),
      Math.min(MAX_STALL_TIMER_DELAY_MS, Math.max(0, delayMs)),
    );
  }

  private fire(): void {
    this.cancelTimer = undefined;
    if (this.disposed) return;
    if (!this.host.isLive()) {
      this.dispose();
      return;
    }
    const now = this.host.now();
    if (this.host.isWaiting()) {
      this.armAfter(this.firstAfterMs);
      return;
    }
    if (this.dueAt() > now) {
      // 分段等待的中间点：还没到期，继续排下一段
      this.armAt(this.dueAt());
      return;
    }
    this.reminders += 1;
    this.lastReminderAt = now;
    try {
      this.host.remind(this.buildAlert(now));
    } catch (err) {
      logErr("subagent stall clock: remind failed:", err);
    }
    this.schedule();
  }

  private buildAlert(now: number): SubagentAlert {
    const progress = this.record.progress;
    const runningTools = [...(progress?.runningTools ?? [])]
      .map((tool) => ({
        ...tool,
        runningForMs: Math.max(0, now - tool.startedAt),
      }))
      .sort((a, b) => b.runningForMs - a.runningForMs);
    const lastProgressAt = this.progressAt;
    return {
      kind: "stall",
      delegationId: this.record.delegationId,
      agentName: this.record.agentName,
      modelId: this.record.modelId,
      ...(this.record.description ? { description: this.record.description } : {}),
      ordinal: this.reminders,
      runningForMs: Math.max(0, now - this.executionStartedAt),
      noProgressForMs: Math.max(0, now - lastProgressAt),
      lastProgressAt,
      runningTools,
      ...(progress?.lastRetry ? { lastRetry: progress.lastRetry } : {}),
      nextReportInMs: this.intervalAfter(this.reminders),
      at: now,
    };
  }
}

/* ---------------------------- 模块级注册表 ---------------------------- */

const clocks = new Map<string, SubagentStallClock>();

export type StartSubagentStallClockOptions = {
  /** 父会话审批表里是否有该委派挂起的审批 */
  isWaiting?: () => boolean;
  remind: (alert: SubagentAlert) => void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => () => void;
  firstAfterMs?: number;
  maxIntervalMs?: number;
  retryAfterMs?: number;
};

function defaultSetTimer(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  (handle as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(handle);
}

/** 启动一个委派的停滞钟（同 id 重复调用先停旧表） */
export function startSubagentStallClock(
  record: DelegationRecord,
  options: StartSubagentStallClockOptions,
): void {
  stopSubagentStallClock(record.delegationId);
  const clock = new SubagentStallClock(
    record,
    {
      now: options.now ?? Date.now,
      isLive: () => record.status === "running",
      isWaiting: options.isWaiting ?? (() => false),
      remind: options.remind,
      setTimer: options.setTimer ?? defaultSetTimer,
    },
    {
      ...(options.firstAfterMs !== undefined ? { firstAfterMs: options.firstAfterMs } : {}),
      ...(options.maxIntervalMs !== undefined
        ? { maxIntervalMs: options.maxIntervalMs }
        : {}),
      ...(options.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
    },
  );
  clocks.set(record.delegationId, clock);
  clock.start();
}

export function stopSubagentStallClock(recordOrId: string | { delegationId: string }): void {
  const id = typeof recordOrId === "string" ? recordOrId : recordOrId.delegationId;
  const clock = clocks.get(id);
  if (!clock) return;
  clocks.delete(id);
  clock.dispose();
}

/** pushActivity 在确认是「进展」后调用：让停滞钟对齐新的 progressAt */
export function noteSubagentProgress(record: DelegationRecord): void {
  const clock = clocks.get(record.delegationId);
  if (!clock) return;
  clock.noteProgress(record.progress?.lastProgressAt ?? record.startedAt);
}

/** pushActivity 在收到 provider 重试后调用：按更短的 retry 阈值重新对齐 */
export function noteSubagentRetry(record: DelegationRecord): void {
  clocks.get(record.delegationId)?.noteRetry();
}

/**
 * provider 重试周期已收口（新尝试真正出流）：清掉「正在重试」读数并回到
 * 正常停滞计时。不推进 lastProgressAt——流式 token 仍不算进展。
 */
export function clearSubagentRetry(record: DelegationRecord): void {
  const progress = record.progress;
  if (!progress) return;
  progress.lastRetry = undefined;
  progress.retryStartedAt = undefined;
  clocks.get(record.delegationId)?.noteRetry();
}

/** 测试辅助：清空注册表里的计时器 */
export function resetSubagentStallClocksForTest(): void {
  for (const clock of clocks.values()) clock.dispose();
  clocks.clear();
}

/* ---------------------------- 提醒正文 ---------------------------- */

/** 出队校验：委派已结算、或生成提醒后有了新进展，提醒就不再成立 */
export function isSubagentAlertCurrent(
  record: DelegationRecord,
  alert: SubagentAlert,
): boolean {
  if (record.status !== "running") return false;
  const lastProgressAt = record.progress?.lastProgressAt ?? record.startedAt;
  return lastProgressAt === alert.lastProgressAt;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

function singleLine(value: string, maxChars: number): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

function minutes(ms: number): string {
  const value = Math.max(1, Math.round(ms / 60_000));
  if (value < 120) return `${value} minute${value === 1 ? "" : "s"}`;
  const hours = Math.round((value / 60) * 10) / 10;
  return `${hours} hours`;
}

/**
 * 给父模型的状态报告正文。刻意不用 `[[subagent-report]]` / 终态通知语义：
 * 委派仍在 running，这只是「还没进展」的报告，不应让父代理以为它结束了。
 */
export function formatSubagentStallNotification(alert: SubagentAlert): string {
  const description =
    escapeXml(singleLine(alert.description ?? alert.agentName, DESCRIPTION_MAX_CHARS)) ||
    "Subagent";
  // UHP 的 error 事件也带 lastRetry（maxRetries=0），它不是本地重试预算：
  // 只在 maxRetries>0 时按「provider 重试」展示，避免写出 attempt 0/0。
  const retry =
    alert.lastRetry && alert.lastRetry.maxRetries > 0 ? alert.lastRetry : undefined;
  const tools = [...alert.runningTools].sort((a, b) => b.runningForMs - a.runningForMs);
  const listed = tools.slice(0, RUNNING_TOOLS_MAX);
  const lines: string[] = [
    "[SYSTEM NOTIFICATION - NOT USER INPUT]",
    "This is an automated status report about a background subagent, NOT a message from the user.",
    "Do NOT interpret this as user acknowledgement, confirmation, or response to any pending question.",
    "",
    "<background-agent-stall>",
    `  <task-id>${escapeXml(alert.delegationId)}</task-id>`,
    `  <description>${description}</description>`,
    `  <model>${escapeXml(alert.modelId)}</model>`,
    `  <running-for-ms>${Math.floor(alert.runningForMs)}</running-for-ms>`,
    `  <no-progress-for-ms>${Math.floor(alert.noProgressForMs)}</no-progress-for-ms>`,
    `  <last-progress-at>${new Date(alert.lastProgressAt).toISOString()}</last-progress-at>`,
    // 这条报告也会随模型历史持久化：给出生成时刻，后续回放时能判断它有多旧
    `  <reported-at>${new Date(alert.at).toISOString()}</reported-at>`,
  ];
  for (const tool of listed) {
    lines.push(
      `  <running-tool name="${escapeXml(tool.toolName)}" running-for-ms="${Math.floor(tool.runningForMs)}">${escapeXml(
        singleLine(tool.summary ?? "", TOOL_SUMMARY_MAX_CHARS),
      )}</running-tool>`,
    );
  }
  if (tools.length > listed.length) {
    lines.push(`  <more-running-tools>${tools.length - listed.length}</more-running-tools>`);
  }
  if (retry) {
    lines.push(
      `  <provider-retry attempt="${retry.attempt}" max="${retry.maxRetries}" code="${escapeXml(
        retry.code,
      )}">${escapeXml(singleLine(retry.message ?? "", TOOL_SUMMARY_MAX_CHARS))}</provider-retry>`,
    );
  }
  lines.push(
    `  <next-report-in-ms>${Math.floor(alert.nextReportInMs)}</next-report-in-ms>`,
    "</background-agent-stall>",
    "",
    `Background subagent "${description}" (${escapeXml(alert.delegationId.slice(0, 8))}, model ${escapeXml(
      alert.modelId,
    )}) has been running for ${minutes(alert.runningForMs)} and has made no progress for ${minutes(
      alert.noProgressForMs,
    )}: no new model request and no tool call has finished.`,
  );
  const longest = tools[0];
  if (longest) {
    lines.push(
      `It is inside ${escapeXml(longest.toolName)}, which has been running for ${minutes(
        longest.runningForMs,
      )}${longest.summary ? `: ${escapeXml(singleLine(longest.summary, TOOL_SUMMARY_MAX_CHARS))}` : ""}.`,
    );
  }
  if (retry) {
    lines.push(
      `It is waiting on provider retries: attempt ${retry.attempt}/${retry.maxRetries} (${escapeXml(
        retry.code,
      )})${retry.message ? ` — ${escapeXml(singleLine(retry.message, TOOL_SUMMARY_MAX_CHARS))}` : ""}. No progress is expected until an attempt succeeds.`,
    );
  }
  lines.push(
    "This is a status report, not a failure. Test suites, builds, simulations and polling loops with sleep often run this long or longer.",
    `If that fits what the agent is doing, do nothing — the next report comes in about ${minutes(
      alert.nextReportInMs,
    )}. Call TaskList to see its current activity.`,
    "Stop it with TaskStop only if you have a concrete reason to think it is stuck (for example, a provider retry storm that keeps failing). SendMessage is consumed at the child's next model boundary, so it will not help while it is stuck inside a provider retry.",
    "Tell the user if they are waiting on it.",
  );
  const text = lines.join("\n");
  return text.length > ALERT_TEXT_MAX_CHARS
    ? `${text.slice(0, ALERT_TEXT_MAX_CHARS - 1)}…`
    : text;
}

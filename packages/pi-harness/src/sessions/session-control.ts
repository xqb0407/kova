/**
 * 跨会话控制的服务层（list / read / create / send / wait / interrupt /
 * fork / rename / archive）。
 *
 * 职责：
 * - 把工具输入变成对真实会话运行时的操作（经 session-control-bridge 注入）；
 * - 维护本进程内的操作登记与幂等回执；
 * - 把「同项目/同工作目录」的访问边界收在一处；
 * - 把运行态投影成模型可读的稳定状态。
 *
 * 不持有第二份会话存储或执行队列：创建/派发/中止都走既有 resolveSession /
 * dispatchPrompt / abortRun，观察只读 prompt-queue 与 pending-interactions。
 */
import {
  isAutoContinueMessage,
  isCapabilityReminderMessage,
  isGoalInternalMessage,
  isSubagentAlertMessage,
  isSubagentReportMessage,
  SUBAGENT_REPORT_PREFIX,
} from "pi-protocol";
import type { SessionRow } from "../storage/hostdb";
import { sessionGet, sessionList } from "../storage/hostdb";
import { currentTurnOf, findRunBySession, listActiveTurnSessions } from "./registry";
import { hasPendingInteractions } from "./pending-interactions";
import {
  cancelEntry,
  enqueueTurn,
  isQueueEntryPresent,
  isTurnBusy,
  queuePauseReason,
  shouldQueue,
} from "./prompt-queue";
import {
  readTranscript,
  readTranscriptHeaderRemote,
  scanTranscript,
} from "./transcript";
import { forkSessionCopy } from "./fork-session";
import {
  archiveSessionAdmin,
  renameSessionAdmin,
  seedDelegatedSessionTitle,
} from "./session-admin";
import { isImThread } from "./im-thread";
import { getAutomationPolicy } from "../automation/policy";
import { isAcpRuntime } from "../acp/runtime";
import {
  getSessionControlBridge,
  type SessionPromptOutcome,
  type TeammateSessionRequest,
  type TeammateSessionResult,
} from "./session-control-bridge";
import type { Running } from "../types";
import type { WorktreeSessionRequest } from "pi-protocol";

const MAX_ACTIVE_OPERATIONS_PER_PARENT = 4;
const MAX_OPERATIONS_PER_PARENT = 512;
const OPERATION_RETENTION_MS = 60 * 60 * 1000;
const MAX_RECEIPTS_PER_PARENT = 512;
const MAX_LIST_RESULTS = 50;
const DEFAULT_LIST_RESULTS = 20;
const MAX_WAIT_OPERATIONS = 20;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 300_000;
const MAX_FINAL_TEXT_CHARS = 4_000;

export type SessionControlStatus =
  | "accepted"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "needs_attention"
  | "unknown";

export type SessionControlOperation = {
  requestId: string;
  parentSessionId: string;
  sessionId: string;
  threadId: string;
  createdAt: number;
  interruptRequested?: boolean;
  outcome?: SessionPromptOutcome;
  /** 正在观察该操作的 wait 调用数：>0 时结果由 wait 返回，不再自动回投 */
  waiters: number;
  /** 父会话已通过 wait 拿到终态结果（不再自动回投） */
  consumed?: boolean;
  /** 已安排/完成回投（防止重复投递） */
  reportScheduled?: boolean;
  delivered?: boolean;
};

export type SessionCreateInput = { prompt: string; retryOf?: string };
export type SessionSendInput = { sessionId: string; prompt: string; retryOf?: string; urgent?: boolean };
export type SessionWaitInput = {
  operations: { sessionId: string; requestId: string }[];
  mode: "any" | "all";
  timeoutMs: number;
};
export type SessionInterruptInput = { sessionId: string; requestId: string };
export type SessionListInput = {
  query?: string;
  archived?: "exclude" | "include" | "only";
  limit?: number;
};
export type SessionReadInput = {
  sessionId: string;
  limit?: number;
  afterSeq?: number;
};
export type SessionForkInput = {
  sessionId: string;
  upToSeq?: number;
  retryOf?: string;
};
export type SessionRenameInput = {
  sessionId: string;
  title: string;
  retryOf?: string;
};
export type SessionArchiveInput = {
  sessionId: string;
  archived: boolean;
  retryOf?: string;
};

export type SessionCreateResult = {
  requestId: string;
  creation: "created" | "rejected" | "unknown";
  firstInput: "accepted" | "rejected" | "unknown";
  delivery: "start_now" | "queued" | "none" | "unknown";
  sessionId?: string;
  threadId?: string;
  reason?: string;
};

export type SessionSendResult = {
  requestId: string;
  sessionId: string;
  threadId: string;
  admission: "accepted" | "rejected" | "unknown";
  delivery: "start_now" | "queued" | "none" | "unknown";
  reason?: string;
};

/** 团队 teammate 的启动请求：建受管 worktree + 独立会话 + 派首轮。 */
export type TeammateSpawnInput = {
  /** 幂等键：同一次工具重试复用同一 worktree/session */
  requestId: string;
  worktree: WorktreeSessionRequest;
  /** 隔离方式与 copy 快照目录（非 Git 工作区伪隔离） */
  isolation?: "worktree" | "copy";
  copyFrom?: string;
  copyTo?: string;
  /** 首轮任务书；函数形式可拿到真实 worktree 路径/分支后再生成 */
  prompt: string | ((session: TeammateSessionResult) => string);
  model?: { provider: string; modelId: string } | null;
  /** settle 回调（团队资产据此落成员终态；在 operation.outcome 之后调用） */
  onOutcome?: (outcome: SessionPromptOutcome) => void;
};

export type TeammateSpawnResult = {
  requestId: string;
  sessionId: string;
  threadId: string;
  admission: "accepted" | "rejected" | "unknown";
  delivery: "start_now" | "queued" | "none" | "unknown";
  worktree?: TeammateSessionResult["worktree"];
  warnings?: string[];
  reason?: string;
};

export type SessionWaitSnapshot = {
  sessionId: string;
  requestId: string;
  status: SessionControlStatus;
  finalText?: string;
  reason?: string;
};

export type SessionWaitResult = {
  status: "completed" | "timed_out" | "cancelled" | "unknown";
  operations: SessionWaitSnapshot[];
};

export type SessionListRow = {
  sessionId: string;
  title: string;
  status: "idle" | "running" | "needs_attention" | "unknown";
  updatedAt?: string;
  archived: boolean;
  cwd: string;
  projectId?: string;
};

export type SessionListResult = { sessions: SessionListRow[] };

export type SessionReadResult = {
  sessionId: string;
  title: string;
  messages: { seq: number; role: "user" | "assistant"; text: string }[];
  nextSeq?: number;
};

export type SessionForkResult = {
  requestId: string;
  status: "created" | "rejected" | "unknown";
  sessionId?: string;
  reason?: string;
};

export type SessionMutationResult = {
  requestId: string;
  status: "applied" | "rejected" | "unknown";
  reason?: string;
};

export type SessionInterruptResult = {
  requestId: string;
  status: "applied" | "rejected";
  reason?: string;
};

/** 可预期失败（参数/权限/状态），工具层转成可读文本而不是崩溃。 */
export class SessionControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionControlError";
  }
}

/** 投递台账（测试观察用）：每次成功入队回投追加一条；生产环境只是一条小数组。 */
export const sessionControlDeliveriesForTest: Array<{
  parentSessionId: string;
  sessionId: string;
  requestId: string;
  text: string;
}> = [];
/** 待触发的回投定时器（测试重置时统一取消，避免跨用例串扰）。 */
const reportTimers = new Set<ReturnType<typeof setTimeout>>();
const operations = new Map<string, SessionControlOperation>();
const operationsByParent = new Map<string, Set<string>>();
const receipts = new Map<string, Map<string, { result: unknown; at: number }>>();
const controlDepths = new Map<string, number>();

const operationKey = (parentSessionId: string, requestId: string) =>
  `${parentSessionId}\u0000${requestId}`;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireBridge() {
  const bridge = getSessionControlBridge();
  if (!bridge) throw new SessionControlError("Session control is unavailable in this runtime.");
  return bridge;
}

/* ------------------------------- 深度与回执 ------------------------------- */

export function setControlDepth(sessionId: string, depth: number): void {
  controlDepths.set(sessionId, depth);
}

export function controlDepthOf(sessionId: string): number {
  return controlDepths.get(sessionId) ?? 0;
}

function getReceipt<T>(parentSessionId: string, requestId: string): T | undefined {
  return receipts.get(parentSessionId)?.get(requestId)?.result as T | undefined;
}

function putReceipt(parentSessionId: string, requestId: string, result: unknown): void {
  let map = receipts.get(parentSessionId);
  if (!map) {
    map = new Map();
    receipts.set(parentSessionId, map);
  }
  const now = Date.now();
  map.set(requestId, { result, at: now });
  for (const [key, entry] of map) {
    if (now - entry.at > OPERATION_RETENTION_MS) map.delete(key);
  }
  while (map.size > MAX_RECEIPTS_PER_PARENT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function registerOperation(
  parentSessionId: string,
  sessionId: string,
  threadId: string,
  requestId: string,
): SessionControlOperation {
  const operation: SessionControlOperation = {
    requestId,
    parentSessionId,
    sessionId,
    threadId,
    createdAt: Date.now(),
    waiters: 0,
  };
  operations.set(operationKey(parentSessionId, requestId), operation);
  let set = operationsByParent.get(parentSessionId);
  if (!set) {
    set = new Set();
    operationsByParent.set(parentSessionId, set);
  }
  set.add(requestId);
  pruneOperations(parentSessionId);
  return operation;
}

function pruneOperations(parentSessionId: string): void {
  const set = operationsByParent.get(parentSessionId);
  if (!set) return;
  const now = Date.now();
  for (const requestId of [...set]) {
    const operation = operations.get(operationKey(parentSessionId, requestId));
    if (!operation) {
      set.delete(requestId);
      continue;
    }
    const terminal = operation.outcome !== undefined || operation.interruptRequested === true;
    if (terminal && now - operation.createdAt > OPERATION_RETENTION_MS) {
      operations.delete(operationKey(parentSessionId, requestId));
      set.delete(requestId);
    }
  }
  while (set.size > MAX_OPERATIONS_PER_PARENT) {
    // 容量裁剪只收已结算的操作：仍在飞的操作可能正被 wait 观察，
    // 删掉它会让调用方永远等不到结果（宁可短暂超限）。
    const oldest = [...set]
      .map((requestId) => operations.get(operationKey(parentSessionId, requestId)))
      .filter(
        (operation): operation is SessionControlOperation =>
          operation !== undefined &&
          (operation.outcome !== undefined || operation.interruptRequested === true),
      )
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!oldest) break;
    operations.delete(operationKey(parentSessionId, oldest.requestId));
    set.delete(oldest.requestId);
  }
}

function operationFor(parentSessionId: string, requestId: string) {
  return operations.get(operationKey(parentSessionId, requestId));
}

function hasOperationForSession(parentSessionId: string, sessionId: string): boolean {
  const set = operationsByParent.get(parentSessionId);
  if (!set) return false;
  for (const requestId of set) {
    if (operations.get(operationKey(parentSessionId, requestId))?.sessionId === sessionId) return true;
  }
  return false;
}

function activeOperationCount(parentSessionId: string): number {
  const set = operationsByParent.get(parentSessionId);
  if (!set) return 0;
  let count = 0;
  for (const requestId of set) {
    const operation = operations.get(operationKey(parentSessionId, requestId));
    if (operation && !operation.outcome && !operation.interruptRequested) count += 1;
  }
  return count;
}

function assertCapacity(parentSessionId: string): void {
  if (activeOperationCount(parentSessionId) >= MAX_ACTIVE_OPERATIONS_PER_PARENT) {
    throw new SessionControlError(
      `This conversation already has ${MAX_ACTIVE_OPERATIONS_PER_PARENT} session operations in flight. Wait for one with session_wait, or interrupt one first.`,
    );
  }
}

/* -------------------------------- 访问边界 -------------------------------- */

function isRemoteSession(sessionId: string): boolean {
  try {
    return Boolean(readTranscriptHeaderRemote(sessionId));
  } catch {
    return false;
  }
}

function inScope(run: Running, row: SessionRow): boolean {
  if (row.kind === "side_chat") return false;
  if (row.id === run.sessionId) return true;
  if (run.projectId) return row.projectId === run.projectId;
  if (run.persistedCwd) return row.cwd === run.persistedCwd;
  return hasOperationForSession(run.sessionId, row.id);
}

async function assertTarget(
  run: Running,
  sessionId: string,
  options: { allowSelf?: boolean } = {},
): Promise<SessionRow> {
  if (!sessionId.trim()) throw new SessionControlError("sessionId must not be empty");
  if (sessionId === run.sessionId && options.allowSelf !== true) {
    throw new SessionControlError("A conversation cannot target itself for this action.");
  }
  const row = (await sessionList()).find((item) => item.id === sessionId);
  if (!row) {
    throw new SessionControlError(
      `Session not found: ${sessionId}. Use session_list to find an existing conversation in this project.`,
    );
  }
  if (row.kind === "side_chat") {
    throw new SessionControlError("Side chat sessions cannot be controlled.");
  }
  if (isRemoteSession(sessionId)) {
    throw new SessionControlError("Remote SSH sessions cannot be controlled yet.");
  }
  if (!inScope(run, row)) {
    throw new SessionControlError(
      "That conversation is outside this conversation's project or workspace. Use session_list to see what is reachable.",
    );
  }
  return row;
}

/* -------------------------------- 状态投影 -------------------------------- */

function statusForSession(sessionId: string): SessionListRow["status"] {
  if (hasPendingInteractions(sessionId)) return "needs_attention";
  if (listActiveTurnSessions().includes(sessionId)) return "running";
  return "idle";
}

function settled(status: SessionControlStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "needs_attention"
  );
}

function statusOf(operation: SessionControlOperation): SessionControlStatus {
  if (operation.interruptRequested) return "interrupted";
  if (operation.outcome) {
    if (operation.outcome.ok) return "completed";
    const text = operation.outcome.errorText ?? "";
    return /aborted by stop request|interrupt|cancel/i.test(text) ? "interrupted" : "failed";
  }
  const turn = currentTurnOf(operation.threadId);
  if (turn.requestId === operation.requestId) {
    return hasPendingInteractions(operation.sessionId) ? "needs_attention" : "running";
  }
  if (isQueueEntryPresent(operation.requestId) || isTurnBusy(operation.threadId)) return "queued";
  if (hasPendingInteractions(operation.sessionId)) return "needs_attention";
  if (!findRunBySession(operation.sessionId)) return "unknown";
  return "accepted";
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => part as { type?: string; text?: unknown })
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function lastAssistantText(sessionId: string): string | undefined {
  let messages: unknown[];
  const live = findRunBySession(sessionId);
  if (live) {
    messages = live.run.agent.state.messages as unknown[];
  } else {
    try {
      messages = readTranscript(sessionId).map((row) => row.agent);
    } catch {
      return undefined;
    }
  }
  // 只取最后一条 assistant：再往前找会把上一轮的结束语当成这一轮的结果。
  // 最后一条没有文本（例如只调工具就收尾）时结果就是「无文本」，不是旧内容。
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string };
    if (message?.role !== "assistant") continue;
    const text = messageText(message).trim();
    if (!text) return undefined;
    return text.length > MAX_FINAL_TEXT_CHARS
      ? `${text.slice(0, MAX_FINAL_TEXT_CHARS)}…`
      : text;
  }
  return undefined;
}

const REPORT_DELIVERY_DELAY_MS = 300;

/** 目标会话的实时运行态（团队快照/状态轮询用；不读转录）。 */
export async function sessionRuntimeStatus(
  sessionId: string,
): Promise<"idle" | "running" | "needs_attention" | "unknown"> {
  if (!sessionId) return "unknown";
  if (hasPendingInteractions(sessionId)) return "needs_attention";
  if (listActiveTurnSessions().includes(sessionId)) return "running";
  if (findRunBySession(sessionId)) return "idle";
  // 冷会话（重启/被驱逐）：索引行在就是可继续的闲置会话，不是 unknown。
  return (await sessionGet(sessionId)) ? "idle" : "unknown";
}

/** 单次已登记操作的当前状态（团队 wait/status 用；找不到返回 undefined）。 */
export function sessionOperationSnapshot(
  parentSessionId: string,
  sessionId: string,
  requestId: string,
): SessionWaitSnapshot | undefined {
  const operation = operationFor(parentSessionId, requestId);
  if (!operation || operation.sessionId !== sessionId) return undefined;
  return statusSnapshot(operation);
}

/** 最近一条 assistant 文本（终态报告的唯一正文来源；无文本返回 undefined）。 */
export function sessionLastAssistantText(sessionId: string): string | undefined {
  return lastAssistantText(sessionId);
}

function reportRequestId(operation: SessionControlOperation): string {
  return `session-report:${operation.parentSessionId}:${operation.requestId}`;
}

/**
 * 子会话终态回投正文：用 subagent-report 哨兵（内部注入消息，UI 隐藏），
 * 父模型能在下一轮直接读到结果，不需要重新读另一个会话。
 *
 * 失败/中断必须带原因：只回「failed」不给错误文本，父模型无法判断是重试、
 * 换做法还是向用户报告。completed 才附最后一段 assistant 文本。
 */
export function delegatedReportText(operation: SessionControlOperation): string {
  const status = operation.outcome?.ok
    ? "completed"
    : /aborted by stop request|interrupt|cancel/i.test(operation.outcome?.errorText ?? "")
      ? "interrupted"
      : "failed";
  const reason = operation.outcome?.errorText?.trim();
  const result = status === "completed" ? lastAssistantText(operation.sessionId) : undefined;
  return [
    `${SUBAGENT_REPORT_PREFIX}Dispatched conversation ${operation.sessionId.slice(0, 8)} finished with status ${status}.`,
    result ? `Result:\n\n${result}` : "(No textual result was produced.)",
    reason ? `Reason: ${reason}` : "",
    status === "interrupted"
      ? "The execution was stopped. Do not re-run it unless the user asks."
      : status === "failed"
        ? "It did not finish. Decide whether to retry, try another approach, or report the failure to the user; do not silently drop it."
        : "Use this result to continue your work; do not re-run the task.",
  ]
    .filter((line) => line.length > 0)
    .join("\n\n");
}

/**
 * 子会话完成但父会话没有在等它时，把结果合成一条内部消息投回父会话的队列，
 * 再 kick 开一轮——「派出去的会话完成后回到主对话」。
 *
 * 与 subagent 报告同款纪律：有 wait 在观察时由 wait 直接返回结果，不重复投；
 * 用户手动暂停队列是显式意图，只留会话历史，不替他开轮；投递失败静默（结果
 * 仍可由 session_read 读到）。
 */
function scheduleReport(operation: SessionControlOperation): void {
  if (operation.consumed || operation.reportScheduled || operation.interruptRequested) return;
  if (!operation.outcome) return;
  // 还有 wait 在观察：结果会由 wait 返回，不重复投递。
  if (operation.waiters > 0) return;
  operation.reportScheduled = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  timer = setTimeout(() => {
    if (timer !== undefined) reportTimers.delete(timer);
    void deliverReport(operation).catch(() => undefined);
  }, REPORT_DELIVERY_DELAY_MS);
  reportTimers.add(timer);
  timer.unref?.();
}

async function deliverReport(operation: SessionControlOperation): Promise<void> {
  if (operation.consumed || operation.delivered) return;
  // 显式中断（session_interrupt）不再回投：调用方已经知道自己停了它。
  if (operation.interruptRequested) return;
  const parentId = operation.parentSessionId;
  const parentRow = (await sessionList()).find((item) => item.id === parentId);
  // 父会话已删除或已归档：不替它开后台轮。结果仍可用 session_read 读到；
  // 归档会话被派发任务唤醒会制造「归档了还在跑」的意外。
  if (!parentRow || Boolean(parentRow.archived)) return;
  // 父会话可能已改绑 threadId（草稿 → sessionId）：投递前按反查索引现查；
  // 都解析不到（父会话被驱逐且从未物化）则没有可投递的驻留键，放弃。
  const threadId =
    findRunBySession(parentId)?.threadId ??
    operations.get(operationKey(parentId, operation.requestId))?.threadId;
  if (!threadId) return;
  if (queuePauseReason(threadId) === "manual") return;
  const enqueued = enqueueTurn(reportRequestId(operation), threadId, {
    type: "prompt",
    text: delegatedReportText(operation),
    threadId,
    sessionId: parentId,
    // 内部注入：跳过用户钩子，UI 按 [[subagent-report]] 哨兵隐藏（与后台
    // 子代理报告同一判据）。source=session-report 让队列条渲染「派发会话
    // 已结束」摘要行，而不是把给模型看的哨兵正文当用户排队消息展示。
    internal: true,
    source: "session-report",
  });
  if (!enqueued.ok) return;
  operation.delivered = true;
  sessionControlDeliveriesForTest.push({
    parentSessionId: parentId,
    sessionId: operation.sessionId,
    requestId: operation.requestId,
    text: delegatedReportText(operation),
  });
  // 动态 import 避免 sessions → protocol/prompt-pipeline 的模块环。
  const { kickQueueDrain } = await import("../protocol/prompt-pipeline");
  void kickQueueDrain(threadId);
}

/** 轮询期只算状态，不读转录：completed 的 finalText 只在返回前取一次，
 *  否则 any/all 等待中已完成的目标会每 500ms 重扫一遍转录。 */
function statusSnapshot(operation: SessionControlOperation): SessionWaitSnapshot {
  const status = statusOf(operation);
  return {
    sessionId: operation.sessionId,
    requestId: operation.requestId,
    status,
    ...(status === "failed" && operation.outcome?.errorText
      ? { reason: operation.outcome.errorText }
      : {}),
  };
}

function finalizeSnapshots(targets: SessionControlOperation[]): SessionWaitSnapshot[] {
  return targets.map((operation) => {
    const snapshot = statusSnapshot(operation);
    // wait 已经把终态结果交给父模型：标记已消费，并撤回可能已排队但尚未开跑的
    // 自动回投，避免父会话收到两条相同结果。
    if (operation.outcome && (snapshot.status === "completed" || snapshot.status === "failed")) {
      operation.consumed = true;
      const reqId = reportRequestId(operation);
      if (isQueueEntryPresent(reqId)) cancelEntry(reqId);
    }
    return snapshot.status === "completed"
      ? { ...snapshot, finalText: lastAssistantText(operation.sessionId) }
      : snapshot;
  });
}

/* -------------------------------- 用例 -------------------------------- */

export function isSessionControlEligible(run: Running): boolean {
  if (!run.sessionId) return false;
  // controlDepth 由 resolveSession 写入；map 兜住「run 建好后补充登记」与会话
  // 驱逐后重新物化的场景。两个来源取较大值，0 不能被 ?? 当成缺省。
  if (Math.max(run.controlDepth ?? 0, controlDepthOf(run.sessionId)) > 0) return false;
  // 受管 worktree 会话（teammate）与跨会话派发出来的会话（kind=delegated）同样
  // 不允许再调度别的会话：controlDepth 是内存态，重启/驱逐后会丢，必须靠
  // 持久化身份兜底（否则 teammate 重启后又拿到 session_* 工具）。
  if (run.worktreeId) return false;
  if (run.sessionKind === "delegated") return false;
  if (run.remoteTarget) return false;
  if (run.harnessSystemPrompt) return false;
  // 只读投影的占位 run 没有 threadId；它仍要装配同一份工具表参与 token 计量，
  // 但不能按线程判 IM/自动化。真实 run 一定带 threadId。
  if (run.threadId && isImThread(run.threadId)) return false;
  if (run.threadId && getAutomationPolicy(run.threadId)) return false;
  if (isAcpRuntime()) return false;
  return getSessionControlBridge() !== undefined;
}

export async function createSession(
  run: Running,
  input: SessionCreateInput,
  toolCallId: string,
): Promise<SessionCreateResult> {
  const prompt = input.prompt?.trim();
  if (!prompt) throw new SessionControlError("prompt must not be empty");
  const requestId = input.retryOf ?? toolCallId;
  const cached = getReceipt<SessionCreateResult>(run.sessionId, requestId);
  if (cached) return cached;
  if (input.retryOf) {
    throw new SessionControlError(
      "retryOf does not match a request this process still tracks. Start a new request without retryOf.",
    );
  }
  assertCapacity(run.sessionId);
  const bridge = requireBridge();
  let target: { sessionId: string; threadId: string };
  try {
    target = await bridge.createControlledSession(run);
  } catch (error) {
    const result: SessionCreateResult = {
      requestId,
      creation: "rejected",
      firstInput: "rejected",
      delivery: "none",
      reason: messageOf(error),
    };
    putReceipt(run.sessionId, requestId, result);
    return result;
  }
  // 派发会话立刻有可辨认的标题与首条消息（不必等第一轮回复后的 AI 标题）。
  await seedDelegatedSessionTitle(target.sessionId, prompt).catch(() => undefined);
  const operation = registerOperation(
    run.sessionId,
    target.sessionId,
    target.threadId,
    requestId,
  );
  const delivery: SessionCreateResult["delivery"] = shouldQueue(target.threadId)
    ? "queued"
    : "start_now";
  let firstInput: SessionCreateResult["firstInput"] = "accepted";
  let reason: string | undefined;
  try {
    watchDispatch(operation, () =>
      bridge.dispatch(
        requestId,
        {
          type: "prompt",
          threadId: target.threadId,
          sessionId: target.sessionId,
          text: prompt,
        },
        (outcome) => {
          operation.outcome = outcome;
        },
      ),
    );
  } catch (error) {
    operation.outcome = { ok: false, errorText: messageOf(error) };
    firstInput = "rejected";
    reason = messageOf(error);
  }
  const result: SessionCreateResult = {
    requestId,
    creation: "created",
    firstInput,
    delivery: firstInput === "accepted" ? delivery : "none",
    sessionId: target.sessionId,
    threadId: target.threadId,
    ...(reason ? { reason } : {}),
  };
  putReceipt(run.sessionId, requestId, result);
  return result;
}

/**
 * 启动一个团队 teammate：受管 worktree + 独立会话 + 首轮派发。
 *
 * 与 createSession 的差别只在建会话那一步（bridge.createTeammateSession 负责
 * worktree 准备与绑定）；之后的登记/派发/回投完全复用同一条 session-control
 * 链路，所以 team_wait/team_interrupt 与 session_* 语义一致。
 */
export async function spawnTeammate(
  run: Running,
  input: TeammateSpawnInput,
  toolCallId: string,
): Promise<TeammateSpawnResult> {
  if (typeof input.prompt !== "function" && !input.prompt?.trim()) {
    throw new SessionControlError("prompt must not be empty");
  }
  const requestId = input.requestId?.trim() || toolCallId;
  const cached = getReceipt<TeammateSpawnResult>(run.sessionId, requestId);
  if (cached) return cached;
  assertCapacity(run.sessionId);
  const bridge = requireBridge();
  if (!bridge.createTeammateSession) {
    throw new SessionControlError(
      "Agent teams need the desktop host: managed git worktrees are unavailable in this runtime.",
    );
  }
  let target: TeammateSessionResult;
  try {
    target = await bridge.createTeammateSession(run, {
      worktree: input.worktree,
      ...(input.isolation ? { isolation: input.isolation } : {}),
      ...(input.copyFrom ? { copyFrom: input.copyFrom } : {}),
      ...(input.copyTo ? { copyTo: input.copyTo } : {}),
      ...(input.model ? { model: input.model } : {}),
    });
  } catch (error) {
    const result: TeammateSpawnResult = {
      requestId,
      sessionId: "",
      threadId: "",
      admission: "rejected",
      delivery: "none",
      reason: messageOf(error),
    };
    putReceipt(run.sessionId, requestId, result);
    return result;
  }
  const prompt =
    typeof input.prompt === "function" ? input.prompt(target).trim() : input.prompt.trim();
  if (!prompt) {
    const result: TeammateSpawnResult = {
      requestId,
      sessionId: target.sessionId,
      threadId: target.threadId,
      admission: "rejected",
      delivery: "none",
      worktree: target.worktree,
      reason: "teammate prompt is empty",
    };
    putReceipt(run.sessionId, requestId, result);
    return result;
  }
  await seedDelegatedSessionTitle(target.sessionId, prompt).catch(() => undefined);
  const operation = registerOperation(run.sessionId, target.sessionId, target.threadId, requestId);
  const delivery: TeammateSpawnResult["delivery"] = shouldQueue(target.threadId)
    ? "queued"
    : "start_now";
  let admission: TeammateSpawnResult["admission"] = "accepted";
  let reason: string | undefined;
  try {
    watchDispatch(operation, () =>
      bridge.dispatch(
        requestId,
        {
          type: "prompt",
          threadId: target.threadId,
          sessionId: target.sessionId,
          text: prompt,
        },
        (outcome) => {
          operation.outcome = outcome;
          try {
            input.onOutcome?.(outcome);
          } catch {
            /* 团队资产落盘失败不能反向影响轮次结算 */
          }
        },
      ),
    );
  } catch (error) {
    operation.outcome = { ok: false, errorText: messageOf(error) };
    admission = "rejected";
    reason = messageOf(error);
  }
  const result: TeammateSpawnResult = {
    requestId,
    sessionId: target.sessionId,
    threadId: target.threadId,
    admission,
    delivery: admission === "accepted" ? delivery : "none",
    worktree: target.worktree,
    ...(target.warnings.length ? { warnings: target.warnings } : {}),
    ...(reason ? { reason } : {}),
  };
  putReceipt(run.sessionId, requestId, result);
  return result;
}

export async function sendToSession(
  run: Running,
  input: SessionSendInput,
  toolCallId: string,
  opts: {
    /** false = 不登记操作（团队 urgent 并入不产生可等待的终态） */
    track?: boolean;
    /** true = 跳过每父会话活跃操作上限检查（团队层自带成员并发上限，消息/续跑
     *  不应被 4 个在飞操作的上限挡住） */
    skipCapacity?: boolean;
    onOutcome?: (outcome: SessionPromptOutcome) => void;
  } = {},
): Promise<SessionSendResult> {
  const prompt = input.prompt?.trim();
  if (!prompt) throw new SessionControlError("prompt must not be empty");
  const requestId = input.retryOf ?? toolCallId;
  const cached = getReceipt<SessionSendResult>(run.sessionId, requestId);
  if (cached) return cached;
  if (input.retryOf) {
    throw new SessionControlError(
      "retryOf does not match a request this process still tracks. Start a new request without retryOf.",
    );
  }
  const track = opts.track !== false;
  if (track && opts.skipCapacity !== true) assertCapacity(run.sessionId);
  await assertTarget(run, input.sessionId);
  const bridge = requireBridge();
  const target = await bridge.resolveExistingSession(input.sessionId);
  const operation = track
    ? registerOperation(run.sessionId, target.sessionId, target.threadId, requestId)
    : undefined;
  const delivery: SessionSendResult["delivery"] = shouldQueue(target.threadId)
    ? "queued"
    : "start_now";
  let admission: SessionSendResult["admission"] = "accepted";
  let reason: string | undefined;
  try {
    const dispatch = () =>
      bridge.dispatch(
        requestId,
        {
          type: "prompt",
          threadId: target.threadId,
          sessionId: target.sessionId,
          text: prompt,
          ...(input.urgent === true ? { steer: true } : {}),
        },
        (outcome) => {
          if (operation) operation.outcome = outcome;
          try {
            opts.onOutcome?.(outcome);
          } catch {
            /* 回调失败不影响轮次结算 */
          }
        },
      );
    if (operation) watchDispatch(operation, dispatch);
    else void dispatch().catch(() => undefined);
  } catch (error) {
    if (operation) operation.outcome = { ok: false, errorText: messageOf(error) };
    admission = "rejected";
    reason = messageOf(error);
  }
  const result: SessionSendResult = {
    requestId,
    sessionId: target.sessionId,
    threadId: target.threadId,
    admission,
    delivery: admission === "accepted" ? delivery : "none",
    ...(reason ? { reason } : {}),
  };
  if (track) putReceipt(run.sessionId, requestId, result);
  return result;
}

/**
 * 观察一次输入派发，保证操作最终离开「在飞」。
 *
 * `dispatchPrompt` 在回合真正结束后才 resolve；resolve 时 onOutcome 仍为空，
 * 说明输入从未被接纳（队列满被拒、排队项被取消等）。若不在这里补结算，
 * 调用方的 session_wait 会把这个操作当成 accepted/queued 一直等到超时。
 */
function watchDispatch(
  operation: SessionControlOperation,
  dispatch: () => Promise<void>,
): void {
  void dispatch()
    .then(() => {
      if (!operation.outcome && !operation.interruptRequested) {
        operation.outcome = {
          ok: false,
          errorText: "Input was not admitted by the target conversation",
        };
      }
      scheduleReport(operation);
    })
    .catch((error) => {
      operation.outcome = { ok: false, errorText: messageOf(error) };
      scheduleReport(operation);
    });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (fn: () => void) => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error("aborted")));
    timer = setTimeout(() => finish(resolve), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForOperations(
  run: Running,
  input: SessionWaitInput,
  signal?: AbortSignal,
): Promise<SessionWaitResult> {
  if (!Array.isArray(input.operations) || input.operations.length === 0) {
    throw new SessionControlError("operations must contain at least one entry");
  }
  if (input.operations.length > MAX_WAIT_OPERATIONS) {
    throw new SessionControlError(`At most ${MAX_WAIT_OPERATIONS} operations can be waited on at once`);
  }
  const seen = new Set<string>();
  const targets = input.operations.map(({ sessionId, requestId }) => {
    if (seen.has(requestId)) throw new SessionControlError(`Duplicate operation: ${requestId}`);
    seen.add(requestId);
    const operation = operationFor(run.sessionId, requestId);
    if (!operation || operation.sessionId !== sessionId) {
      throw new SessionControlError(
        `Unknown operation ${requestId} for session ${sessionId}. Use the requestId returned by session_create or session_send.`,
      );
    }
    return operation;
  });
  const mode = input.mode === "any" ? "any" : "all";
  const timeoutMs = Math.min(
    Math.max(Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS, 0),
    MAX_WAIT_TIMEOUT_MS,
  );
  const startedAt = Date.now();
  // 观察计数：>0 时子会话的终态由本次 wait 返回，不再自动回投父会话。
  for (const target of targets) target.waiters += 1;
  try {
    for (;;) {
      const values = targets.map(statusSnapshot);
      const satisfied =
        mode === "any" ? values.some((value) => settled(value.status)) : values.every((value) => settled(value.status));
      if (satisfied) return { status: "completed", operations: finalizeSnapshots(targets) };
      if (signal?.aborted) return { status: "cancelled", operations: finalizeSnapshots(targets) };
      if (timeoutMs === 0) return { status: "timed_out", operations: values };
      if (Date.now() - startedAt >= timeoutMs) return { status: "timed_out", operations: values };
      if (values.every((value) => value.status === "unknown")) {
        return { status: "unknown", operations: values };
      }
      try {
        await sleep(Math.min(500, Math.max(1, timeoutMs - (Date.now() - startedAt))), signal);
      } catch {
        return { status: "cancelled", operations: finalizeSnapshots(targets) };
      }
    }
  } finally {
    for (const target of targets) {
      target.waiters = Math.max(0, target.waiters - 1);
      // wait 结束了但目标才在等待期间完成（例如超时/取消）：结果没有被消费，
      // 由回投通道补送，避免「等于没等」。
      scheduleReport(target);
    }
  }
}

export async function listSessions(
  run: Running,
  input: SessionListInput,
): Promise<SessionListResult> {
  const query = input.query?.trim().toLocaleLowerCase();
  const archived = input.archived ?? "exclude";
  const limit = Math.min(
    Math.max(
      typeof input.limit === "number" && Number.isFinite(input.limit)
        ? input.limit
        : DEFAULT_LIST_RESULTS,
      1,
    ),
    MAX_LIST_RESULTS,
  );
  const rows = (await sessionList())
    .filter((row) => row.kind !== "side_chat")
    .filter((row) =>
      archived === "include" ? true : archived === "only" ? Boolean(row.archived) : !row.archived,
    )
    .filter((row) => inScope(run, row))
    .filter((row) => {
      if (!query) return true;
      const haystack = `${row.title} ${row.first_message}`.toLocaleLowerCase();
      return haystack.includes(query);
    })
    .sort(
      (a, b) =>
        b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id),
    )
    .slice(0, limit)
    .map(
      (row): SessionListRow => ({
        sessionId: row.id,
        title: row.title || row.first_message.slice(0, 80) || "New conversation",
        status: statusForSession(row.id),
        updatedAt: row.updated_at,
        archived: Boolean(row.archived),
        cwd: row.cwd,
        ...(row.projectId ? { projectId: row.projectId } : {}),
      }),
    );
  return { sessions: rows };
}

export async function interruptSession(
  run: Running,
  input: SessionInterruptInput,
): Promise<SessionInterruptResult> {
  // 操作登记本身已证明归属：只允许停本父会话发起、且 session 对得上的操作。
  // 不再读索引行——会话被归档/驱逐不应阻止停止仍在跑的执行。
  if (input.sessionId === run.sessionId) {
    throw new SessionControlError("A conversation cannot interrupt itself.");
  }
  const operation = operationFor(run.sessionId, input.requestId);
  if (!operation || operation.sessionId !== input.sessionId) {
    throw new SessionControlError(
      `Unknown operation ${input.requestId} for session ${input.sessionId}. Use the requestId returned by session_create or session_send.`,
    );
  }
  if (operation.outcome || operation.interruptRequested) {
    return { requestId: input.requestId, status: "rejected", reason: "Operation is already settled" };
  }
  if (isQueueEntryPresent(input.requestId)) {
    cancelEntry(input.requestId);
    operation.interruptRequested = true;
    operation.outcome = { ok: false, errorText: "cancelled" };
    return { requestId: input.requestId, status: "applied" };
  }
  if (currentTurnOf(operation.threadId).requestId !== input.requestId) {
    return {
      requestId: input.requestId,
      status: "rejected",
      reason: "No active execution matches this operation",
    };
  }
  operation.interruptRequested = true;
  requireBridge().abort(operation.sessionId, operation.threadId);
  return { requestId: input.requestId, status: "applied" };
}

/* ------------------------------ 读取 / 分叉 / 改名 / 归档 ------------------------------ */

function visibleTranscriptRows(sessionId: string): { seq: number; agent: unknown }[] {
  let rows: { seq: number; agent: unknown; hidden?: true }[];
  try {
    rows = scanTranscript(sessionId).messages;
  } catch {
    return [];
  }
  return rows.filter((row) => {
    if (row.hidden === true) return false;
    const agent = row.agent as { role?: string };
    if (agent.role !== "user" && agent.role !== "assistant") return false;
    if (
      isAutoContinueMessage(row.agent as never) ||
      isGoalInternalMessage(row.agent as never) ||
      isCapabilityReminderMessage(row.agent as never) ||
      isSubagentReportMessage(row.agent as never) ||
      isSubagentAlertMessage(row.agent as never)
    ) {
      return false;
    }
    return true;
  });
}

export async function readSession(
  run: Running,
  input: SessionReadInput,
): Promise<SessionReadResult> {
  const row = await assertTarget(run, input.sessionId, { allowSelf: true });
  const limit = Math.min(
    Math.max(
      typeof input.limit === "number" && Number.isFinite(input.limit) ? input.limit : 50,
      1,
    ),
    200,
  );
  const afterSeq =
    typeof input.afterSeq === "number" && Number.isFinite(input.afterSeq)
      ? input.afterSeq
      : undefined;
  const visible = visibleTranscriptRows(row.id).filter(
    (item) => afterSeq === undefined || item.seq > afterSeq,
  );
  const page = visible.slice(0, limit);
  const messages = page.flatMap((item) => {
    const text = messageText(item.agent).trim();
    if (!text) return [];
    const role = (item.agent as { role?: string }).role === "user" ? "user" : "assistant";
    return [{ seq: item.seq, role: role as "user" | "assistant", text }];
  });
  const last = page.at(-1);
  return {
    sessionId: row.id,
    title: row.title || row.first_message.slice(0, 80) || "New conversation",
    messages,
    ...(last && visible.length > page.length ? { nextSeq: last.seq } : {}),
  };
}

export async function forkSession(
  run: Running,
  input: SessionForkInput,
  toolCallId: string,
): Promise<SessionForkResult> {
  const requestId = input.retryOf ?? toolCallId;
  const cached = getReceipt<SessionForkResult>(run.sessionId, requestId);
  if (cached) return cached;
  if (input.retryOf) {
    throw new SessionControlError(
      "retryOf does not match a request this process still tracks. Start a new request without retryOf.",
    );
  }
  const target = await assertTarget(run, input.sessionId, { allowSelf: true });
  // 分叉复制的是落盘转录：源会话正在跑时尾部可能只有半圈。等它收尾再分叉，
  // 与"稳定消息边界"同一原则；UI 的 fork 入口不受此限（保持原行为）。
  if (listActiveTurnSessions().includes(target.id)) {
    throw new SessionControlError(
      "The source conversation is still running. Wait for it to finish before forking it.",
    );
  }
  const upToSeq =
    typeof input.upToSeq === "number" && Number.isFinite(input.upToSeq)
      ? input.upToSeq
      : undefined;
  try {
    const result = await forkSessionCopy({
      sourceSessionId: target.id,
      ...(upToSeq !== undefined ? { upToSeq } : {}),
    });
    // 分叉是同级会话，不增加派发深度；父会话若本身是受控子会话，它也不会有
    // 这个工具，因此这里的深度只影响用户会话派生的分支。
    setControlDepth(result.sessionId, controlDepthOf(run.sessionId));
    const value: SessionForkResult = {
      requestId,
      status: "created",
      sessionId: result.sessionId,
    };
    putReceipt(run.sessionId, requestId, value);
    return value;
  } catch (error) {
    const value: SessionForkResult = {
      requestId,
      status: "rejected",
      reason: messageOf(error),
    };
    putReceipt(run.sessionId, requestId, value);
    return value;
  }
}

export async function renameSession(
  run: Running,
  input: SessionRenameInput,
  toolCallId: string,
): Promise<SessionMutationResult> {
  const title = input.title?.trim();
  if (!title) throw new SessionControlError("title must not be empty");
  const requestId = input.retryOf ?? toolCallId;
  const cached = getReceipt<SessionMutationResult>(run.sessionId, requestId);
  if (cached) return cached;
  if (input.retryOf) {
    throw new SessionControlError(
      "retryOf does not match a request this process still tracks. Start a new request without retryOf.",
    );
  }
  const target = await assertTarget(run, input.sessionId, { allowSelf: true });
  await renameSessionAdmin(target.id, title);
  const value: SessionMutationResult = { requestId, status: "applied" };
  putReceipt(run.sessionId, requestId, value);
  return value;
}

export async function archiveSession(
  run: Running,
  input: SessionArchiveInput,
  toolCallId: string,
): Promise<SessionMutationResult> {
  const requestId = input.retryOf ?? toolCallId;
  const cached = getReceipt<SessionMutationResult>(run.sessionId, requestId);
  if (cached) return cached;
  if (input.retryOf) {
    throw new SessionControlError(
      "retryOf does not match a request this process still tracks. Start a new request without retryOf.",
    );
  }
  const target = await assertTarget(run, input.sessionId);
  await archiveSessionAdmin(target.id, input.archived === true);
  const value: SessionMutationResult = { requestId, status: "applied" };
  putReceipt(run.sessionId, requestId, value);
  return value;
}

/* ------------------------------ 测试辅助 ------------------------------ */

export function resetSessionControlForTest(): void {
  for (const timer of reportTimers) clearTimeout(timer);
  reportTimers.clear();
  sessionControlDeliveriesForTest.length = 0;
  operations.clear();
  operationsByParent.clear();
  receipts.clear();
  controlDepths.clear();
}

/**
 * 模型异常行为护栏（非阻塞 warning）：
 * - 同一 toolName + 稳定序列化参数连续达到阈值（默认 3 次）→ 在该次工具结果尾部
 *   追加一条模型可见提醒，提示换参数/换思路，不硬停、不禁用工具；
 * - 同一调用拿到完全相同的结果（当前用户轮内最近 10 个工具批次，默认第 2 次）→
 *   首次重复即提醒，避免轮询/原地打转白耗 token；
 * - 轮询类工具（task_output / TodoRead / session_wait / mcp task_* 等）不参与；
 * - 每个用户轮最多注入 3 条，超出只记录；
 * - 只在内存上下文末尾追加（带固定 marker，幂等），不回写已落盘转录；
 * - 新用户轮（真实用户消息）重置统计；内部注入的 user 消息（auto-continue /
 *   goal-continue / capability-reminder / subagent-report 等）不重置。
 *
 * 实现与 prompt-pipeline 的现有 augment*（截断自愈 / 重复失败硬闸）同款：
 * 纯函数扫描消息数组并原地追加文本，便于直接单测。
 */
import { createHash } from "node:crypto";
import {
  isAutoContinueText,
  isCapabilityReminderText,
  isGoalInternalText,
  isInternalAgentReportText,
  isPromptUpdateText,
  isSubagentAlertText,
} from "pi-protocol";

export const MODEL_ANOMALY_MARKER = "[model_anomaly:";

export const MODEL_ANOMALY_DEFAULTS = {
  repeatedToolCallThreshold: 3,
  repeatedToolResultThreshold: 2,
  resultWindowBatches: 10,
  maxWarningsPerTurn: 3,
} as const;

export type ModelAnomalyCategory =
  | "repeated_tool_call"
  | "repeated_tool_result";

export type ModelAnomalyWarning = {
  category: ModelAnomalyCategory;
  toolName: string;
  count: number;
  threshold: number;
  toolCallId: string;
};

export type ModelAnomalyGuardOptions = Partial<typeof MODEL_ANOMALY_DEFAULTS>;

export type ModelAnomalyGuardOutcome = {
  /** 本轮检测到的 warning（含预算不足未注入的条目） */
  warnings: ModelAnomalyWarning[];
  /** 实际追加到消息文本里的条数 */
  injected: number;
};

/** 轮询/等待类工具：重复调用本来就是它们的用法，不触发相同结果 warning */
const POLLING_TOOL_NAMES = new Set([
  "task_output",
  "task_stop",
  "TodoRead",
  "TodoWrite",
  "todo_read",
  "todo_write",
  "session_wait",
  "get_bg_tasks",
  "get_todo_state",
  "get_goal_state",
]);

type ToolCallInfo = {
  toolCallId: string;
  toolName: string;
  arguments: unknown;
  signature: string;
  batchIndex: number;
};

type AnyRecord = Record<string, unknown>;

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return String(value);
    if (typeof value === "number" && !Number.isFinite(value)) return String(value);
    return value;
  }
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => stableValue(entry, seen));
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as AnyRecord).sort()) {
      const entry = (value as AnyRecord)[key];
      if (entry === undefined) continue;
      out[key] = stableValue(entry, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** 稳定 JSON：对象键排序、数组保序、剔除 undefined、循环引用可序列化 */
export function stableJson(value: unknown): string {
  try {
    return JSON.stringify(stableValue(value, new WeakSet())) ?? "";
  } catch {
    return String(value);
  }
}

function messageText(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function isInjectableUserText(text: string): boolean {
  return (
    isAutoContinueText(text) ||
    isGoalInternalText(text) ||
    isCapabilityReminderText(text) ||
    isInternalAgentReportText(text) ||
    isSubagentAlertText(text) ||
    isPromptUpdateText(text)
  );
}

/** 当前用户轮起点：最后一条真实用户消息的下标；没有则 -1（从 0 开始扫） */
function currentTurnStart(messages: readonly unknown[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "user") continue;
    const text = messageText(message) ?? "";
    if (!isInjectableUserText(text)) return index;
  }
  return -1;
}

function isPollingTool(toolName: string, args: unknown): boolean {
  if (POLLING_TOOL_NAMES.has(toolName)) return true;
  if (toolName === "mcp" && isRecord(args)) {
    return (
      args.action === "task_status" ||
      args.action === "task_result" ||
      args.action === "task_cancel"
    );
  }
  return false;
}

function digestResult(message: unknown): string {
  const text = messageText(message) ?? "";
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function appendWarningText(message: unknown, text: string): boolean {
  if (!isRecord(message)) return false;
  const content = message.content;
  if (typeof content === "string") {
    if (content.includes(MODEL_ANOMALY_MARKER)) return false;
    message.content = `${content}\n\n${text}`;
    return true;
  }
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.includes(MODEL_ANOMALY_MARKER)
    ) {
      return false;
    }
  }
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index];
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      block.text = `${block.text}\n\n${text}`;
      return true;
    }
  }
  content.push({ type: "text", text });
  return true;
}

function warningText(warning: ModelAnomalyWarning): string {
  if (warning.category === "repeated_tool_call") {
    return (
      `${MODEL_ANOMALY_MARKER} repeated_tool_call] The tool "${warning.toolName}" ` +
      `has been called ${warning.count} consecutive times with identical arguments. ` +
      "Repeating the same call is unlikely to produce new information — change the arguments " +
      "or approach, or explain the blocker to the user instead of calling it again."
    );
  }
  return (
    `${MODEL_ANOMALY_MARKER} repeated_tool_result] The tool "${warning.toolName}" ` +
    `returned the same result ${warning.count} times for identical arguments. ` +
    "Re-running it will not change the result unless external state changed — stop polling, " +
    "proceed with what you have, or explain what is blocking progress."
  );
}

function countExistingWarnings(messages: readonly unknown[], start: number): number {
  let count = 0;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "toolResult") continue;
    const text = messageText(message) ?? "";
    count += text.split(MODEL_ANOMALY_MARKER).length - 1;
  }
  return count;
}

/**
 * 扫描当前用户轮内的工具调用/结果并注入非阻塞 warning。
 * 只改内存消息对象（追加文本），调用方按需记录返回的 warnings。
 */
export function applyModelAnomalyWarnings(
  messages: unknown[],
  options: ModelAnomalyGuardOptions = {},
): ModelAnomalyGuardOutcome {
  const repeatedToolCallThreshold =
    options.repeatedToolCallThreshold ??
    MODEL_ANOMALY_DEFAULTS.repeatedToolCallThreshold;
  const repeatedToolResultThreshold =
    options.repeatedToolResultThreshold ??
    MODEL_ANOMALY_DEFAULTS.repeatedToolResultThreshold;
  const resultWindowBatches =
    options.resultWindowBatches ?? MODEL_ANOMALY_DEFAULTS.resultWindowBatches;
  const maxWarningsPerTurn =
    options.maxWarningsPerTurn ?? MODEL_ANOMALY_DEFAULTS.maxWarningsPerTurn;

  const start = Math.max(0, currentTurnStart(messages) + 1);
  const callsById = new Map<string, ToolCallInfo>();
  const callWarnings = new Map<string, ModelAnomalyWarning>();
  const resultWarnings = new Map<string, ModelAnomalyWarning>();

  // 1) 工具调用顺序：batchIndex 标记同一个 assistant 消息里的工具批次
  let batchSeq = 0;
  let lastSignature: string | null = null;
  let streak = 0;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "assistant") continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    const calls = content.filter(
      (block): block is AnyRecord =>
        isRecord(block) &&
        block.type === "toolCall" &&
        typeof block.id === "string" &&
        typeof block.name === "string",
    );
    if (calls.length === 0) continue;
    batchSeq += 1;
    for (const call of calls) {
      const toolCallId = call.id as string;
      const toolName = call.name as string;
      const args = call.arguments;
      const signature = `${toolName}|${stableJson(args)}`;
      if (signature === lastSignature) streak += 1;
      else {
        lastSignature = signature;
        streak = 1;
      }
      const info: ToolCallInfo = {
        toolCallId,
        toolName,
        arguments: args,
        signature,
        batchIndex: batchSeq,
      };
      callsById.set(toolCallId, info);
      if (
        repeatedToolCallThreshold > 0 &&
        streak === repeatedToolCallThreshold &&
        !isPollingTool(toolName, args)
      ) {
        callWarnings.set(toolCallId, {
          category: "repeated_tool_call",
          toolName,
          count: streak,
          threshold: repeatedToolCallThreshold,
          toolCallId,
        });
      }
    }
  }

  // 2) 结果到达顺序：最近 N 个工具批次内，相同调用 + 相同结果第 2 次即提醒
  type ResultBatch = { index: number; keys: Set<string> };
  const windowBatches: ResultBatch[] = [];
  const windowCounts = new Map<string, number>();
  const resultWarned = new Set<string>();
  let activeBatch: ResultBatch | null = null;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "toolResult") continue;
    const toolCallId =
      typeof message.toolCallId === "string" ? message.toolCallId : undefined;
    if (!toolCallId) continue;
    const info = callsById.get(toolCallId);
    if (!info) continue;
    if (isPollingTool(info.toolName, info.arguments)) continue;
    if (!activeBatch || activeBatch.index !== info.batchIndex) {
      activeBatch = { index: info.batchIndex, keys: new Set() };
      windowBatches.push(activeBatch);
      while (windowBatches.length > resultWindowBatches) {
        const dropped = windowBatches.shift();
        if (!dropped) continue;
        for (const key of dropped.keys) {
          const next = (windowCounts.get(key) ?? 0) - 1;
          if (next <= 0) windowCounts.delete(key);
          else windowCounts.set(key, next);
        }
      }
    }
    const resultKey = `${info.signature}#${digestResult(message)}`;
    // 同一批次内同一 (签名+结果) 只计一次
    if (activeBatch.keys.has(resultKey)) continue;
    activeBatch.keys.add(resultKey);
    const count = (windowCounts.get(resultKey) ?? 0) + 1;
    windowCounts.set(resultKey, count);
    if (
      repeatedToolResultThreshold > 0 &&
      count === repeatedToolResultThreshold &&
      !resultWarned.has(resultKey)
    ) {
      resultWarned.add(resultKey);
      resultWarnings.set(toolCallId, {
        category: "repeated_tool_result",
        toolName: info.toolName,
        count,
        threshold: repeatedToolResultThreshold,
        toolCallId,
      });
    }
  }

  // 3) 按 toolResult 出现顺序注入（每个结果至多一条；返回重复调用/结果各按规则）
  const warnings: ModelAnomalyWarning[] = [];
  let injected = countExistingWarnings(messages, start);
  let injectedNow = 0;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if (!isRecord(message) || message.role !== "toolResult") continue;
    const toolCallId =
      typeof message.toolCallId === "string" ? message.toolCallId : undefined;
    if (!toolCallId) continue;
    const warning = callWarnings.get(toolCallId) ?? resultWarnings.get(toolCallId);
    if (!warning) continue;
    warnings.push(warning);
    if (injected >= maxWarningsPerTurn) continue;
    if (appendWarningText(message, warningText(warning))) {
      injected += 1;
      injectedNow += 1;
    }
  }
  return { warnings, injected: injectedNow };
}

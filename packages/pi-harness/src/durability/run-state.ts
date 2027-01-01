/**
 * 运行账本（run ledger）：把「这一轮执行到哪一步」写进会话 JSONL，并在
 * 会话重新物化时给出恢复建议（自动重试 / 只提示 / 不处理）。
 *
 * 设计边界：
 * - 只记录相位变化，不记录每个 token；写入失败 fail-open。
 * - 恢复边界是 turn，不是每个工具一个持久任务（区别于 pi-durable）。
 * - 副作用工具（bash/write/edit…）中断后永不自动重跑，只补 interrupted
 *   结果并交给用户/模型决定。
 */
import {
  RUN_RESTART_LIMIT,
  type CrashRecoveryMode,
  type PendingRunInfo,
  type RunPhase,
  type RunStateRow,
  type RunTerminationReason,
} from "pi-protocol";
import {
  appendRunState,
  appendRunStateDurable,
  appendRunStateIfIdle,
} from "../sessions/transcript";
import type { Running } from "../types";
import { DURABILITY_BOOT_AT } from "./boot";
import { getCrashRecoveryMode } from "./settings";

export type RunStatePatch = Partial<
  Pick<
    RunStateRow,
    | "runId"
    | "resumeOf"
    | "phase"
    | "step"
    | "restarts"
    | "model"
    | "tool"
    | "unsafeTool"
    | "reason"
    | "lastSeq"
  >
>;

/**
 * 记录一个相位。默认沿用 `run.runState` 的 runId/step/restarts；
 * 恢复轮由调用方传新的 runId + resumeOf + restarts。
 * `crashRecovery=off` 时什么都不写，返回 undefined。
 */
function buildRunStateRow(
  run: Running,
  patch: RunStatePatch,
): RunStateRow | undefined {
  // off：相位行不写，但终端行（done/failed/interrupted）始终写一条。否则
  // 「运行中切 off → 正常跑完 → 再切回 auto」会把最后一次非终端相位当成
  // 崩溃轮，自动续跑一个已经完成的会话。
  const terminal =
    patch.phase === "done" ||
    patch.phase === "failed" ||
    patch.phase === "interrupted";
  if (getCrashRecoveryMode() === "off" && !terminal) return undefined;
  const now = Date.now();
  const prior = run.runState;
  const runId = patch.runId ?? run.turnId ?? prior?.runId;
  if (!runId) return undefined;
  const sameRun = prior?.runId === runId;
  const resumeOf = patch.resumeOf ?? (sameRun ? prior?.resumeOf : undefined);
  const model = patch.model ?? (sameRun ? prior?.model : undefined);
  const tool = patch.tool ?? (sameRun ? prior?.tool : undefined);
  const unsafeTool =
    patch.unsafeTool ?? (sameRun ? prior?.unsafeTool : undefined);
  const row: RunStateRow = {
    type: "run_state",
    v: 1,
    runId,
    ...(resumeOf ? { resumeOf } : {}),
    sessionId: run.sessionId,
    phase: patch.phase ?? (sameRun ? prior?.phase : undefined) ?? "preparing",
    step: patch.step ?? (sameRun ? prior?.step : 0) ?? 0,
    restarts:
      patch.restarts ?? (sameRun ? prior?.restarts : 0) ?? 0,
    startedAt: sameRun ? (prior?.startedAt ?? now) : now,
    updatedAt: now,
    ...(model ? { model } : {}),
    ...(tool ? { tool } : {}),
    ...(unsafeTool === true ? { unsafeTool: true as const } : {}),
    ...(patch.reason ? { reason: patch.reason } : {}),
    ...(patch.lastSeq !== undefined
      ? { lastSeq: patch.lastSeq }
      : sameRun && run.jsonlSeq > 0
        ? { lastSeq: run.jsonlSeq - 1 }
        : {}),
  };
  return row;
}

/**
 * 记录一个相位（同步）：只在真正落盘成功时推进内存相位。队列忙时写入会入队
 * （保序），此时返回值 true 代表"已入队"而非"已落盘"；终态行请用
 * {@link recordRunStateDurable}，否则磁盘写失败会丢失恢复信号。
 */
export function recordRunState(
  run: Running,
  patch: RunStatePatch,
): RunStateRow | undefined {
  const row = buildRunStateRow(run, patch);
  if (!row) return undefined;
  if (!appendRunState(run.sessionId, row)) return undefined;
  run.runState = row;
  return row;
}

/**
 * 终态相位（done/failed/interrupted）的落盘保证版：先等转录追加队列排空再写，
 * 返回 undefined = 没写成功（调用方不要把内存相位当成已落盘）。
 */
export async function recordRunStateDurable(
  run: Running,
  patch: RunStatePatch,
): Promise<RunStateRow | undefined> {
  const row = buildRunStateRow(run, patch);
  if (!row) return undefined;
  // 常见路径（轮末 persist 已 await、队列空闲）：同步落盘，不新增异步跳。
  // finish 帧后前端立刻拉快照时终端行已在文件里，不会出现「已结束却提示可恢复」
  // 的竞态窗口；只有队列确实在飞（并发 persist/整文件改写）才等待排空。
  if (!appendRunStateIfIdle(run.sessionId, row)) {
    if (!(await appendRunStateDurable(run.sessionId, row))) return undefined;
  }
  run.runState = row;
  return row;
}

/** 主动终止：在 abort 前落一条终端行，供下次物化分类（同步尽力而为；
 *  轮收尾的 {@link recordRunStateDurable} 会再写一次，磁盘保证不丢）。 */
export function recordRunTermination(
  run: Running,
  reason: RunTerminationReason,
): void {
  if (terminationSkipped(run)) return;
  recordRunState(run, {
    phase: "interrupted",
    reason,
    ...(run.turnId ? { runId: run.turnId } : {}),
  });
}

/** 终止行落盘保证版（可 await 的调用方用：关恢复开关的墓碑、切档清扫）。 */
export async function recordRunTerminationDurable(
  run: Running,
  reason: RunTerminationReason,
): Promise<void> {
  if (terminationSkipped(run)) return;
  await recordRunStateDurable(run, {
    phase: "interrupted",
    reason,
    ...(run.turnId ? { runId: run.turnId } : {}),
  });
}

/** 两种终止写入口共用的守卫：空闲/已完成轮不能被清扫翻成 interrupted */
function terminationSkipped(run: Running): boolean {
  // 只有真正在跑的轮才写终止行；空闲驻留 run（上一轮已收尾，turnEnding=true）
  // 被全局 shutdown/删除扫到时不能把已完成的 done 覆盖成 interrupted。
  if (run.turnEnding === true) return true;
  // 空闲 run 上调用 abort（全局 Stop / 删会话 / 驱逐）不能把上一轮已完成的
  // done 覆盖成 interrupted；只有非终端相位才写。准备段的 Stop 即使这里
  // 因 turnEnding 跳过，runTurnBody 末尾的终态写入也会补 user_stop。
  const phase = run.runState?.phase;
  if (phase === "done" || phase === "failed") return true;
  if (phase === "interrupted" && run.runState?.reason !== "resuming") return true;
  if (!run.runState && !run.turnId) return true;
  return false;
}

export type RecoveryDecision =
  | { readonly kind: "none" }
  | {
      readonly kind: "auto";
      readonly runId: string;
      readonly restarts: number;
      readonly phase: RunPhase;
    }
  | {
      readonly kind: "manual";
      readonly runId: string;
      readonly restarts: number;
      readonly phase: RunPhase;
      readonly reason: RunTerminationReason;
    }
  | {
      readonly kind: "restart_limit";
      readonly runId: string;
      readonly restarts: number;
    };

/**
 * auto 只恢复「最近」的中断轮：崩溃/重启后打开旧会话时，超过这个时间窗的
 * 非终端相位降级为手动提示，避免几周后打开旧会话直接自动发模型请求
 * （成本/工具副作用都不可接受）。按需调整。
 */
export const AUTO_RECOVERY_MAX_AGE_MS = 30 * 60 * 1000;

/** 转录末条消息的角色（没有消息时 null）。 */
export type TranscriptTailRole =
  | "user"
  | "assistant"
  | "toolResult"
  | "system"
  | null;

const RUN_PHASES: ReadonlySet<string> = new Set<RunPhase>([
  "preparing",
  "model_request",
  "model_stream",
  "tool_exec",
  "between_steps",
  "finishing",
  "done",
  "failed",
  "interrupted",
]);

/** assistant 末尾是否还有未执行的 toolCall（工具结果尚未落盘）。 */
export function messageHasToolCalls(
  message: { role?: string; content?: unknown } | undefined,
): boolean {
  if (!message || message.role !== "assistant") return false;
  const content = message.content;
  return (
    Array.isArray(content) &&
    content.some((block) => (block as { type?: string })?.type === "toolCall")
  );
}

/**
 * 根据最后一条账本 + 转录末尾 + 设置，决定会话打开时的恢复动作。
 *
 * 关键约束：
 * - 只有「没有终端行」的崩溃相位才会自动恢复；user_stop / superseded /
 *   session_delete 一律不处理；app_quit / restart_limit 只提示。
 * - tool_exec 永远只提示（副作用工具不自动重跑）。
 * - 转录末尾是 assistant（已有回答）时视为完成。
 */
export function classifyRecovery(
  last: RunStateRow | null,
  tailRole: TranscriptTailRole,
  mode: CrashRecoveryMode = getCrashRecoveryMode(),
  tailHasToolCalls = false,
): RecoveryDecision {
  if (!last || mode === "off") return { kind: "none" };
  const { runId, phase, restarts } = last;
  // 本进程启动前写入的行 = 上一个进程中途死了。resuming / preparing+resumeOf
  // 这类「恢复已受理但没真正开跑」的相位不能永久锁死，降级为可手动重试。
  const stale = last.updatedAt < DURABILITY_BOOT_AT;
  // auto 只对「最近的中断」自动续跑；旧会话打开时降级为手动提示。
  const ageMs = DURABILITY_BOOT_AT - last.updatedAt;
  const effectiveMode: CrashRecoveryMode =
    mode === "auto" && ageMs > AUTO_RECOVERY_MAX_AGE_MS ? "manual" : mode;
  // 坏行防御：未知相位不触发任何恢复（协议只增不改，旧端写的新相位也不该
  // 被当前版本当成可执行状态）。
  if (!RUN_PHASES.has(phase)) return { kind: "none" };

  if (phase === "done" || phase === "failed") {
    return { kind: "none" };
  }
  if (phase === "finishing") {
    if (restarts >= RUN_RESTART_LIMIT) {
      return { kind: "restart_limit", runId, restarts };
    }
    // 收尾段（persist / 并入回收 / 队列暂停）还没跑完就崩：按未完成处理，
    // 交给用户手动继续。同进程内正在收尾（不 stale）不提示。
    return stale
      ? { kind: "manual", runId, restarts, phase, reason: "error" }
      : { kind: "none" };
  }
  if (phase === "interrupted") {
    switch (last.reason) {
      case "user_stop":
      case "superseded":
      case "session_delete":
        return { kind: "none" };
      case "resuming":
        if (!stale) return { kind: "none" };
        if (restarts >= RUN_RESTART_LIMIT) {
          return { kind: "restart_limit", runId, restarts };
        }
        return { kind: "manual", runId, restarts, phase, reason: "error" };
      case "restart_limit":
        return { kind: "restart_limit", runId, restarts };
      case "app_quit":
      case "error":
      default:
        if (restarts >= RUN_RESTART_LIMIT) {
          return { kind: "restart_limit", runId, restarts };
        }
        return { kind: "manual", runId, restarts, phase, reason: last.reason ?? "error" };
    }
  }
  if (restarts >= RUN_RESTART_LIMIT) {
    return { kind: "restart_limit", runId, restarts };
  }
  // 恢复轮刚起步（preparing）又看到快照：同进程内是派发窗口，不重复提示；
  // 上一个进程留下的行（stale）则允许手动继续，避免永久死路。
  if (phase === "preparing" && last.resumeOf) {
    return stale
      ? { kind: "manual", runId, restarts, phase, reason: "error" }
      : { kind: "none" };
  }
  // 工具执行中崩溃：已有 recovery-journal + repairDanglingToolCalls 补
  // interrupted 结果；不自动重跑任何工具。
  if (phase === "tool_exec") {
    return { kind: "manual", runId, restarts, phase, reason: "error" };
  }
  // 工具已结束、下一轮模型请求还没发：只有全部工具 effect-free 才自动。
  // unsafe 工具的结果可能还没落盘（tool_execution_end 早于 message_end/persist），
  // 自动续跑可能诱导模型重做已完成的外部动作，因此必须人工确认。
  if (phase === "between_steps") {
    if (last.unsafeTool === true) {
      return { kind: "manual", runId, restarts, phase, reason: "error" };
    }
    const base = { runId, restarts, phase };
    return effectiveMode === "auto"
      ? { kind: "auto", ...base }
      : { kind: "manual", ...base, reason: "error" };
  }
  // 已有完整助手回答：没有要续的模型请求。但如果 assistant 尾部还有未执行的
  // toolCall（进程死在模型响应落盘后、工具启动前），仍属于不完整轮。
  if (tailRole === "assistant") {
    if (!tailHasToolCalls) return { kind: "none" };
    const base = { runId, restarts, phase };
    return effectiveMode === "auto"
      ? { kind: "auto", ...base }
      : { kind: "manual", ...base, reason: "error" };
  }
  // 空会话/只有 system：没有可续的输入。
  if (tailRole === null || tailRole === "system") return { kind: "none" };

  const base = { runId, restarts, phase };
  if (effectiveMode === "auto") return { kind: "auto", ...base };
  return { kind: "manual", ...base, reason: "error" };
}

/** 供 thread_snapshot.metadata 下发的恢复建议；none 返回 undefined。 */
export function pendingRunFor(
  last: RunStateRow | null,
  tailRole: TranscriptTailRole,
  mode: CrashRecoveryMode = getCrashRecoveryMode(),
  tailHasToolCalls = false,
): PendingRunInfo | undefined {
  const decision = classifyRecovery(last, tailRole, mode, tailHasToolCalls);
  if (decision.kind === "none") return undefined;
  if (decision.kind === "auto") {
    return {
      runId: decision.runId,
      phase: decision.phase,
      recovery: "auto",
      restarts: decision.restarts,
    };
  }
  if (decision.kind === "restart_limit") {
    return {
      runId: decision.runId,
      phase: "interrupted",
      reason: "restart_limit",
      recovery: "manual",
      restarts: decision.restarts,
    };
  }
  return {
    runId: decision.runId,
    phase: decision.phase,
    reason: decision.reason,
    recovery: "manual",
    restarts: decision.restarts,
  };
}

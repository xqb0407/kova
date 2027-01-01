/**
 * 重启后的 plan_exit 审批恢复。
 *
 * 背景：plan_exit 是 HITL 工具，`execute` 内挂起等待用户的 Promise。进程重启后
 * Promise 随进程消亡，转录里只剩「assistant(toolCall plan_exit) 没有 toolResult」。
 * `tool_confirm` 对这张陈旧卡只能落 `interaction_resolved` 行解禁，用户的决定
 * （尤其拒绝理由）原本会丢；下一次物化时 repairDanglingToolCalls 又会把这条调用
 * 补成「应用重启、工具没返回」，模型只能自行发挥（线上症状：AI 说“上次 plan_exit
 * 没返回结果，我不再重复请求，你确认可以开工”）。
 *
 * 这里把陈旧结算补成真实语义：用用户的决定生成与 live 路径同文案的 toolResult
 * 落盘，需要继续时再派发一轮内部续跑——
 * - 批准 = 切 agent，立即实施；
 * - 拒绝带意见 = 留 plan，修订计划后再次 plan_exit；
 * - 拒绝不带意见 = 停止，只补结果不续跑。
 *
 * 只处理 plan_exit：普通工具审批重启后不应因一次点击自动重放副作用工具
 * （与崩溃恢复口径一致，见 durability/run-state）。
 */
import { randomUUID } from "node:crypto";
import type { PendingInteraction } from "pi-protocol";
import { AUTO_CONTINUE_PREFIX } from "pi-protocol";
import { logAt, logErr } from "../log";
import { persist } from "./transcript";
import { isTurnBusy } from "./prompt-queue";
import {
  applyMode,
  emitPlanningState,
  planExitResultText,
  type PlanExitOutcome,
} from "../agent/modes";
import type { Running } from "../types";
import { dispatchPrompt } from "../protocol/prompt-pipeline";
import {
  appendPlanExitResult,
  planExitPayloadOf,
  planPathWithinWorkspace,
} from "./plan-approval";

/** 续跑指令：toolResult 已带完整决定，这里只做“轮次已恢复”的唤醒说明 */
function continuationText(outcome: "approved" | "revision"): string {
  const body =
    outcome === "approved"
      ? "The plan approval was resolved after the app restart (see the plan_exit result above). Continue in Agent mode and implement the approved plan now. Do not request approval again."
      : "The plan rejection was resolved after the app restart (see the plan_exit result above). Stay in Plan mode: revise the plan file with plan_write to address the feedback, then call plan_exit again. Do not implement anything yet.";
  return AUTO_CONTINUE_PREFIX + body;
}

export type PlanApprovalDispatch = (
  reqId: string,
  msg: Record<string, unknown>,
) => Promise<void>;

/**
 * 陈旧 plan_exit 结算后的恢复动作。
 * 返回是否派发了续跑轮（false = 只补结果/停止/上下文形状不允许续跑）。
 * `deps.dispatchPrompt` 仅测试注入；生产走 protocol 的 dispatchPrompt。
 */
export async function continueStalePlanApproval(
  run: Running,
  interaction: PendingInteraction,
  decision: { approved: boolean; reason?: string },
  deps: { dispatchPrompt?: PlanApprovalDispatch } = {},
): Promise<boolean> {
  const payload = planExitPayloadOf(interaction);
  if (!payload) return false;
  // 防御性兜底：applyToolConfirm 已在结算前拦一次忙轮；这里防止直接调用方
  // 往运行中的 state.messages 插消息或派发第二轮。正常起轮路径的陈旧条目
  // 已由 settleStalePlanApprovals 在轮首结算。
  if (isTurnBusy(run.threadId)) {
    logAt(
      "event",
      `plan-approval-recovery: session busy, skip recovery (session=${run.sessionId}, toolCall=${payload.toolCallId})`,
    );
    return false;
  }
  const feedback = typeof decision.reason === "string" ? decision.reason.trim() : "";
  const outcome: PlanExitOutcome = decision.approved
    ? "approved"
    : feedback
      ? "revision"
      : "dismissed";

  // 计划路径不落转录：重启后从卡片快照恢复。少了它，拒绝后的 plan_write 会
  // 当成“首写”另起一份文件，批准后的实施也可能读到空路径。路径要校验在
  // 会话的 .kova/plans 内（见 planPathWithinWorkspace）。
  const filePath = planPathWithinWorkspace(run, payload.filePath);
  if (filePath) run.planFilePath = filePath;
  if (payload.title) run.planTitle = payload.title;

  const text = planExitResultText(outcome, {
    ...(feedback ? { feedback } : {}),
    ...(filePath ? { filePath } : {}),
  });
  // 先补结果再切模式：上下文形状不允许续跑时整体放弃，不能留下“模式切了但
  // 轮次没起来”的半生效状态。
  if (!appendPlanExitResult(run, payload.toolCallId, text)) {
    logAt(
      "event",
      `plan-approval-recovery: no dangling plan_exit toolCall found, skip resume (session=${run.sessionId}, toolCall=${payload.toolCallId})`,
    );
    return false;
  }

  // 决策即模式：批准必须真的回到 agent（否则模型仍没有 write/edit，只能反问
  // “可以开工吗”）；带意见的拒绝必须确保 plan 工具可用。已是目标档时不重复切换。
  let modeChanged = false;
  if (outcome === "approved" && run.mode !== "agent") {
    applyMode(run, "agent");
    modeChanged = true;
  } else if (outcome === "revision" && run.mode !== "plan") {
    applyMode(run, "plan");
    modeChanged = true;
  }
  if (modeChanged) emitPlanningState(run);

  // 立即落盘：否则下一次重启会把这条决定重新当成“中断的工具调用”
  try {
    await persist(run);
  } catch (err) {
    // 落盘失败不阻断续跑：内存上下文已经完整，最多丢一次重启恢复能力
    logErr("plan-approval-recovery: persist failed:", err);
  }

  if (outcome === "dismissed") return false;

  const reqId = `plan-approval-${randomUUID()}`;
  const dispatch = deps.dispatchPrompt ?? dispatchPrompt;
  const start = () => {
    void dispatch(reqId, {
      threadId: run.threadId,
      sessionId: run.sessionId,
      text: continuationText(outcome),
      internal: true,
      autoContinue: true,
      // 计划批准后的续跑属于同一 UI 轮：工时继承首段起点，不再单算一段
      continuePriorTurn: true,
    }).catch((err) => {
      logErr("plan-approval-recovery: continuation dispatch failed:", err);
    });
  };
  // 让 tool_confirm 的应答先写回（协议约定响应是本次调用的最后一行）：调用方
  // 在 await applyToolConfirm 之后才 send 应答，这里若同步派发，恢复轮的 chunk
  // 可能抢在应答前进入 stdout。宏任务延后一拍即可，用户无感。
  setTimeout(start, 0);
  return true;
}

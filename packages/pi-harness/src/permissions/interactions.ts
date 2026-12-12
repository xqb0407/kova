/**
 * 审批/提问结算的领域函数：协议 handler 与 Inbox action 共用同一实现，
 * 避免「从收件箱批准」和「从会话卡片批准」走两条会漂移的逻辑。
 */
import { resolveSession } from "../sessions/sessions";
import { resolveToolApproval } from "../agent/modes";
import { resolveMcpApproval, type McpRememberScope } from "../mcp/mcp-tools";
import {
  cancelMcpElicitation,
  resolveMcpElicitation,
} from "../mcp/elicitation";
import {
  cancelQuestionAnswer,
  resolveQuestionAnswer,
  type QuestionAnswerItem,
} from "../tools/question-tools";
import {
  getInteraction,
  settleInteraction,
} from "../sessions/pending-interactions";
import {
  continueStalePlanApproval,
  type PlanApprovalDispatch,
} from "../sessions/plan-approval-recovery";
import { planExitPayloadOf } from "../sessions/plan-approval";
import { isTurnBusy } from "../sessions/prompt-queue";

export type ToolConfirmInput = {
  threadId: string;
  sessionId?: string;
  approvalId: string;
  approved: boolean;
  remember?: boolean;
  /** MCP 审批的「记住」作用域；非 MCP 审批忽略（维持 project 语义） */
  rememberScope?: McpRememberScope;
  reason?: string;
};

/** 线格式里的记住作用域：只认三个白名单值，其余当未传（回落 project） */
export function parseRememberScope(value: unknown): McpRememberScope | undefined {
  return value === "session" || value === "project" || value === "user" ? value : undefined;
}

/**
 * 逐工具审批结算。live 条目唤醒挂起 Promise（同轮继续）；陈旧条目（重启/驱逐后
 * 无活 Promise）落行解禁，并额外处理 plan_exit——它的结算语义本身就是给模型的
 * 输入（批准=实施、拒绝理由=修订），必须补进上下文并续跑，否则决定会丢，
 * 下一次物化还会把这条 plan_exit 当成 interrupted 工具调用。
 * 普通工具审批的陈旧条目只落行：重启后点一下卡片不应该自动重放副作用工具。
 */
export async function applyToolConfirm(
  input: ToolConfirmInput,
  /** 仅测试注入续跑派发；生产走 protocol 的 dispatchPrompt */
  deps: { dispatchPrompt?: PlanApprovalDispatch } = {},
): Promise<void> {
  const approvalId = input.approvalId;
  const approved = input.approved;
  const remember = input.remember === true;
  const reason =
    typeof input.reason === "string" ? input.reason.trim().slice(0, 4000) : "";
  if (resolveMcpApproval(approvalId, approved, remember, input.rememberScope)) return;
  const run = await resolveSession(input.threadId, input.sessionId);
  if (resolveToolApproval(run, approvalId, approved, remember, reason)) return;
  // 结算前取载荷（settleInteraction 会删台账条目）
  const stale = getInteraction(approvalId);
  const stalePlanExit = planExitPayloadOf(stale);
  // 忙轮保护：陈旧 plan_exit 的决策不能静默丢。起轮时的
  // settleStalePlanApprovals 已覆盖「先发消息再点卡」的正常路径；这里只拦
  // 竞态窗口，保持台账与卡片（前端本地移除后，下次 list_pending 会重新拉回）。
  if (stalePlanExit && isTurnBusy(run.threadId)) {
    throw new Error(
      "no pending tool approval: plan approval is waiting for the current turn to finish",
    );
  }
  if (!settleInteraction(approvalId, approved ? "approved" : "denied")) {
    throw new Error(`no pending tool approval: ${approvalId}`);
  }
  if (stalePlanExit) {
    await continueStalePlanApproval(run, stale!, { approved, reason }, deps);
  }
}

export type QuestionAnswerInput = {
  questionId: string;
  cancelled?: boolean;
  answers?: QuestionAnswerItem[];
};

/** Question 作答/取消；返回是否命中活 promise（陈旧条目由 settleInteraction 兜底） */
export function applyQuestionAnswer(input: QuestionAnswerInput): void {
  // MCP elicitation 与普通 Question 共用 question_answer 线格式；先按
  // pending 表判定归属，避免把 MCP 的 selectedIds 当成普通 Question 文案。
  const mcpSettled = input.cancelled
    ? cancelMcpElicitation(input.questionId)
    : resolveMcpElicitation(input.questionId, input.answers ?? []);
  if (mcpSettled) return;
  const settled = input.cancelled
    ? cancelQuestionAnswer(input.questionId)
    : resolveQuestionAnswer(input.questionId, input.answers ?? []);
  if (!settled && !settleInteraction(input.questionId, input.cancelled ? "cancelled" : "answered")) {
    throw new Error(`no pending question: ${input.questionId}`);
  }
}

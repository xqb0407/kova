/**
 * plan_exit 审批的跨重启结算helpers（不依赖 protocol/prompt-pipeline：
 * prompt 管线的起轮清理要 import 本模块，反向依赖会成环）。
 *
 * 职责：
 * - 从挂起载荷取计划快照（toolName/路径/标题）；
 * - 校验路径仍在 <cwd>/.kova/plans 内（恢复路径不信任转录里的任意路径）；
 * - 把结算决定补成真实 toolResult（定位悬空 toolCall 所在的 assistant 消息，
 *   插在它后面；末条消息时退化为 append）；
 * - 起轮前把陈旧的 plan_exit 按 live 语义结算为 cancelled + cleared 结果，
 *   替代重启后「新消息先于点卡」时把悬空 toolCall 直接发给 provider 的路径。
 */
import { join } from "node:path";
import type { PendingInteraction } from "pi-protocol";
import { logAt } from "../log";
import { isInside, realResolve } from "../agent/workspace-boundary";
import { PLAN_TOOL_NAMES, planExitResultText } from "../agent/modes";
import type { Running } from "../types";
import { listPendingForSession, settleInteraction } from "./pending-interactions";

/** 从挂起载荷里取 plan_exit 的回放信息；非 plan_exit 返回 null。 */
export function planExitPayloadOf(
  interaction: PendingInteraction | undefined,
): { toolCallId: string; filePath?: string; title?: string } | null {
  if (!interaction || interaction.kind !== "permission") return null;
  const payload = interaction.payload as
    | { toolCallId?: unknown; toolName?: unknown; input?: unknown }
    | null
    | undefined;
  if (!payload || payload.toolName !== PLAN_TOOL_NAMES.exit) return null;
  const input = (payload.input ?? {}) as { filePath?: unknown; title?: unknown };
  const toolCallId =
    typeof payload.toolCallId === "string" && payload.toolCallId
      ? payload.toolCallId
      : interaction.anchorToolCallId;
  return {
    toolCallId,
    ...(typeof input.filePath === "string" && input.filePath
      ? { filePath: input.filePath }
      : {}),
    ...(typeof input.title === "string" && input.title ? { title: input.title } : {}),
  };
}

/**
 * 恢复路径的计划文件路径校验：live 路径保证由 writePlanFile 写到
 * `<cwd>/.kova/plans`；转录里的 pending 行可能被篡改/异常，直接赋值会让
 * 后续 plan_write 落到任意路径。校验不通过就不恢复（拒绝后 plan_write 会
 * 另起一份合法新文件，是安全回落）。
 */
export function planPathWithinWorkspace(
  run: Running,
  filePath: string | undefined,
): string | undefined {
  if (!filePath) return undefined;
  try {
    const plansRoot = realResolve(join(run.cwd, ".kova", "plans"));
    if (isInside(plansRoot, realResolve(filePath))) return filePath;
  } catch {
    // 解析失败按不可信处理
  }
  logAt(
    "event",
    `plan-approval: ignoring out-of-root plan path (session=${run.sessionId}, path=${filePath})`,
  );
  return undefined;
}

/**
 * 把决定写进上下文：定位包含该 plan_exit toolCall 的 assistant 消息，把
 * toolResult 插在它后面。常见路径（调用是末条消息）就是 append；升级前已
 * 损坏的会话可能已经在调用后面跟了用户消息，此时必须插到中间才能维持
 * provider 要求的「toolCall 后紧跟 toolResult」序列。
 *
 * 中间插入时若落在 persistedSeq 之内，已落盘前缀整体后移一位，需要把
 * persistedSeq 同增 1：否则下一次 persist 会把已经落盘的尾部消息再写一遍。
 * 插入行本身不落盘（合成行），重启后 repairDanglingToolCalls 会补成 interrupted。
 */
export function appendPlanExitResult(
  run: Running,
  toolCallId: string,
  text: string,
): boolean {
  const messages = run.agent.state.messages;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as
      | { role?: string; content?: unknown }
      | undefined;
    if (!message || message.role !== "assistant") continue;
    const calls = Array.isArray(message.content)
      ? (message.content as { type?: string; id?: string; name?: string }[]).filter(
          (part) => part?.type === "toolCall",
        )
      : [];
    const call = calls.find(
      (item) => item.id === toolCallId && item.name === PLAN_TOOL_NAMES.exit,
    );
    if (!call) continue;
    // 已经补过结果（例如重试同一陈旧条目）：不重复插
    const next = messages[i + 1] as
      | { role?: string; toolCallId?: string }
      | undefined;
    if (next?.role === "toolResult" && next.toolCallId === toolCallId) return true;
    const insertAt = i + 1;
    messages.splice(insertAt, 0, {
      role: "toolResult",
      toolCallId,
      toolName: PLAN_TOOL_NAMES.exit,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.now(),
    } as never);
    if (insertAt < run.persistedSeq) run.persistedSeq += 1;
    return true;
  }
  return false;
}

/**
 * 新 prompt 起轮前：把重启遗留的陈旧 plan_exit 按 live 的
 * `clearPendingToolApprovals` 语义结算（cancelled + cleared toolResult）。
 *
 * 为什么必须在起轮前：陈旧条目没有活 Promise，`run.pendingToolApprovals`
 * 里没有它，原来的清理只落台账行；新轮会带着悬空的 assistant(toolCall) 发给
 * provider。补一条 cleared 结果后，模型上下文与 live「新消息打断审批」完全一致。
 * live 挂起项跳过，交给随后的 clearPendingToolApprovals 唤醒 Promise。
 */
export function settleStalePlanApprovals(run: Running): number {
  let settled = 0;
  for (const interaction of listPendingForSession(run.sessionId)) {
    const payload = planExitPayloadOf(interaction);
    if (!payload) continue;
    if (run.pendingToolApprovals.has(interaction.interactionId)) continue;
    const filePath = planPathWithinWorkspace(run, payload.filePath);
    if (filePath) run.planFilePath = filePath;
    if (payload.title) run.planTitle = payload.title;
    const text = planExitResultText("cleared", filePath ? { filePath } : {});
    if (!appendPlanExitResult(run, payload.toolCallId, text)) {
      logAt(
        "event",
        `plan-approval: no dangling plan_exit toolCall found, settle without result (session=${run.sessionId}, toolCall=${payload.toolCallId})`,
      );
    }
    settleInteraction(interaction.interactionId, "cancelled");
    settled += 1;
  }
  return settled;
}

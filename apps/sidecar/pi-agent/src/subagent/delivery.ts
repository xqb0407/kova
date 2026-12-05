/**
 * 后台任务（detached 委派）完成报告投递通道。
 *
 * 三种后台执行器（bash 后台 / Task detached / 定时任务）此前共同缺失的
 * 最后一公里：settle 只写 Inbox 不回对话，模型上下文里永远没有结果。本模块
 * 把 detached 委派的终态合成一条 [[task-report]] 内部 user 消息（pi-protocol
 * 单源哨兵）投进 owner 会话的 prompt 队列，再 kick 队列——线程空闲即自动开
 * 一轮（消耗一次模型调用），忙则排在当前轮后（FIFO 不插队），队列被用户手动
 * 暂停/已满/会话不存在则回退 Inbox（settle 已写）。
 *
 * 为什么不走「迟到的 toolResult」：provider 要求 toolResult 紧跟 toolCall，
 * 用户消息插队后无法再补出合法序列（agent/context.ts repairDanglingToolCalls
 * 为悬空调用补 interrupted 结果的先例证明 transcript 模型不允许迟到）。
 * 内部消息 + 队列是唯一合规通道，与 [[subagent-report]] 收敛注入同款纪律。
 *
 * 幂等三层保障（不落标记文件——resume 后同 id 二次 settle 需要重新投递，
 * 按 delegationId 落标记会把新报告挡在门外）：
 * - 同进程：record.delivery 离开 pending 即退出；
 * - 已被父代理消费：settle 只在 reportedToParent=false 时调本模块；
 * - 跨重启：restoreDelegation 回读的记录 reportedToParent=true，永不重放。
 *
 * 模块依赖方向：delegation.ts（settle）→ 本模块 → prompt-queue（静态）；
 * kickQueueDrain 在 prompt-pipeline（它又 import delegation），动态 import 避环
 * （同 tools.ts resumeDelegation 的先例）。
 */
import { TASK_REPORT_PREFIX } from "pi-protocol";
import { enqueueTurn, queuePauseReason } from "../sessions/prompt-queue";
import { sessionGet } from "../storage/hostdb";
import { getBackgroundTaskReportMode } from "./settings";
import { logErr } from "../log";
import type { DelegationRecord } from "../types";

/** 报告正文上限（对齐 MAX_SUBAGENT_REPORT_CHARS 的预算纪律）：超限保头尾 */
const MAX_TASK_REPORT_CHARS = 12_000;

/** 合成报告正文：哨兵导语 + 状态 + 报告原文（超限保头尾，不静默丢弃） */
function taskReportText(record: DelegationRecord): string {
  const id = record.delegationId.slice(0, 8);
  const label = record.description?.trim() || record.agentName;
  const header = `${TASK_REPORT_PREFIX}Background task "${label}" (${id}) finished with status ${record.status}. Use the report to continue your work; do not re-run the task.`;
  const report = record.result?.report?.trim() ?? "";
  const body = report
    ? `\n\n${report}`
    : "\n\n(no report was produced)";
  const text = header + body;
  if (text.length <= MAX_TASK_REPORT_CHARS) return text;
  const marker = "\n\n[task report truncated]\n\n";
  const available = MAX_TASK_REPORT_CHARS - marker.length;
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/**
 * 投递一次后台任务的完成报告。由 settleDelegation 在 detached 终态调用
 * （异步 fire-and-forget：投递失败绝不影响结算主流程，Inbox 已在 settle 落好）。
 */
export async function enqueueDetachedReport(record: DelegationRecord): Promise<void> {
  const owner = record.ownerSession;
  // 无法寻址 owner：只留 settle 已写的 Inbox
  if (!owner) return;
  // 已投递过（同进程二次 settle）：幂等退出
  if (record.delivery && record.delivery !== "pending") return;
  // 本轮终态身份：await 期间可能发生 resume（同 id 重置 completedAt/status），
  // 旧一轮的投递不能把新一轮的 delivery 改回 delivered，否则新一轮报告被吞
  const completedAt = record.completedAt;
  const stillSameRound = () =>
    record.completedAt === completedAt && record.status !== "running";
  // 保守值先行：后续任何失败/关闭路径都停留在 inbox，不会漏成「无投递也无收据」
  record.delivery = "inbox";
  // 回投开关：任务参数 notify=false 或全局「只进 Inbox」时不唤醒会话——
  // 唤醒是一次真实的模型调用；报告 settle 已写 Inbox，模型下次发言仍能按需查看
  if (record.notify === false || getBackgroundTaskReportMode() === "inbox") return;
  try {
    // 会话不存在（已删/损坏行）：Inbox 写入已受 settle 的墓碑抑制，这里无事可做
    const session = await sessionGet(owner.sessionId).catch(() => undefined);
    if (!session) return;
    // await 期间发起了 resume（同 id 新一轮）：旧一轮报告不再投递，让新一轮
    // 的 settle 重新走通道（delivery 已被 resume 重置为 pending）
    if (!stillSameRound() || record.delivery !== "inbox") return;
    // await 期间 TaskWait 已把报告交给父代理（reportedToParent 置位）：不再
    // 自动开一轮，否则同一份报告会被 TaskWait 与投递通道各消费一次
    if (record.reportedToParent) return;
    // 归属再读一次：await 期间线程改绑（rebindRunThread 换 ownerSession）时按
    // 最新 threadId 投递，不能投到已死的旧线程键
    const target = record.ownerSession ?? owner;
    // 用户手动暂停队列 = 显式意图，不替用户解除：只留 Inbox。
    // stopped（用户 Stop 后自动冻结）不算：入队跟随，用户点继续/下次发言后派发。
    if (queuePauseReason(target.threadId) === "manual") return;
    const reqId = `task-report:${record.delegationId}:${record.completedAt ?? Date.now()}`;
    const enqueued = enqueueTurn(reqId, target.threadId, {
      type: "prompt",
      text: taskReportText(record),
      threadId: target.threadId,
      sessionId: target.sessionId,
      // 内部注入：跳过 UserPromptSubmit 钩子；goal/library/title 的短路由
      // prompt-pipeline 按 msg.internal 判定（详见 runPromptTurn）
      internal: true,
      // 队列快照与 queue_update 条目据此渲染「后台任务已完成」行（不显示正文）
      source: "task",
    });
    if (!enqueued.ok) return; // 队列满（PROMPT_QUEUE_LIMIT）：保持 inbox
    record.delivery = "queued";
    const { kickQueueDrain } = await import("../protocol/prompt-pipeline");
    // 动态 import 期间也可能发生 resume：旧报告已入队（值得投），但这里不能
    // 把新一轮的 delivery 覆盖成 delivered——kick 照发（队列项是旧一轮的），
    // 新一轮的报告由它自己的 settle 重新走通道
    if (!stillSameRound() || record.delivery !== "queued") {
      void kickQueueDrain(target.threadId);
      return;
    }
    void kickQueueDrain(target.threadId);
    record.delivery = "delivered";
  } catch (err) {
    logErr("delivery: enqueue failed:", err);
  }
}

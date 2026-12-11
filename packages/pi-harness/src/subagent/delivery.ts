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
 * 合批：同一父轮（groupId = turnId）里并行启动的多个 Task 往往接连 settle。
 * 它们在 300ms 窗口内合并成一条内部报告（taskCount=N），只触发一轮模型调用，
 * 避免 8 路 fan-out 各占一条队列项、挤掉用户自己的消息。单条报告保持原格式。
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

/** 单条报告正文上限（对齐 MAX_SUBAGENT_REPORT_CHARS 的预算纪律）：超限保头尾 */
const MAX_TASK_REPORT_CHARS = 12_000;
/** 合批正文总上限：超过后保留头尾，避免一次唤醒灌入过多 report */
const MAX_TASK_REPORT_BATCH_CHARS = 48_000;
/** 默认合批窗口：同一父轮的 settle 往往在几百毫秒内接连发生 */
const DEFAULT_TASK_REPORT_BATCH_MS = 300;

type PendingReport = {
  record: DelegationRecord;
  owner: NonNullable<DelegationRecord["ownerSession"]>;
  completedAt: number | undefined;
  /** 入批时的轮次身份。flush 时按它清 buffered，不能读 record.completedAt：
   *  窗口内 resume 会把 record 改成新一轮，旧 key 会永远留在集合里。 */
  bufferedKey: string;
};

type ReportBatch = {
  items: PendingReport[];
  timer?: ReturnType<typeof setTimeout>;
};

/** threadId + groupId -> 待合批报告。groupId 缺省（旧记录）不进批，保持原即时投递。 */
const batches = new Map<string, ReportBatch>();
/** 已在缓冲区的「委派 id + completedAt」：同一轮重复 settle 不再入批；
 *  resume 后的新一轮 completedAt 不同，必须允许重新入批，否则新报告会被旧缓冲挡住。 */
const buffered = new Set<string>();

function bufferKey(record: DelegationRecord): string {
  return `${record.delegationId}:${record.completedAt ?? 0}`;
}

/** 测试辅助：在入队前注入一次状态变化，用于验证“校验后、入队前 resume”的竞态。 */
let beforeEnqueueForTest: (() => void) | undefined;
export function setDeliveryBeforeEnqueueHookForTest(
  fn: (() => void) | undefined,
): void {
  beforeEnqueueForTest = fn;
}

function batchWindowMs(): number {
  const raw = Number(process.env.PI_TASK_REPORT_BATCH_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TASK_REPORT_BATCH_MS;
}

/** 超限保留头尾，不静默丢弃 */
function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n\n[task report truncated]\n\n";
  const available = maxChars - marker.length;
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** 合成单条报告正文：哨兵导语 + 状态 + 报告原文 */
function taskReportText(record: DelegationRecord): string {
  const id = record.delegationId.slice(0, 8);
  const label = record.description?.trim() || record.agentName;
  const header = `${TASK_REPORT_PREFIX}Background task "${label}" (${id}) finished with status ${record.status}. Use the report to continue your work; do not re-run the task.`;
  const report = record.result?.report?.trim() ?? "";
  const body = report
    ? `\n\n${report}`
    : "\n\n(no report was produced)";
  return clipText(header + body, MAX_TASK_REPORT_CHARS);
}

/** 合成合批正文：一条哨兵头 + 每个任务一节，单节按总预算均分裁剪 */
function batchReportText(items: PendingReport[]): string {
  const perReport = Math.max(
    2_000,
    Math.floor(MAX_TASK_REPORT_BATCH_CHARS / items.length) - 200,
  );
  const header =
    `${TASK_REPORT_PREFIX}${items.length} background tasks finished. ` +
    "Use their reports below to continue your work; do not re-run the tasks.";
  const sections = items.map((item, index) => {
    const record = item.record;
    const id = record.delegationId.slice(0, 8);
    const label = record.description?.trim() || record.agentName;
    const report = clipText(
      record.result?.report?.trim() || "(no report was produced)",
      perReport,
    );
    return `--- Task ${index + 1}: "${label}" (${id}) — ${record.status}\n${report}`;
  });
  return clipText([header, ...sections].join("\n\n"), MAX_TASK_REPORT_BATCH_CHARS);
}

/** 合批的稳定 requestId：重试同一批不会重复入队 */
function batchRequestId(items: PendingReport[]): string {
  const ids = items
    .map((item) => `${item.record.delegationId}:${item.completedAt ?? 0}`)
    .sort()
    .join("|");
  return `task-report-batch:${ids}`;
}

function stillSameRound(item: PendingReport): boolean {
  return (
    item.record.completedAt === item.completedAt &&
    item.record.status !== "running"
  );
}

/** 同一批内按当前 owner 线程分组：线程改绑后不能把报告投到旧线程键 */
function groupByTarget(items: PendingReport[]): Map<string, PendingReport[]> {
  const groups = new Map<string, PendingReport[]>();
  for (const item of items) {
    const owner = item.record.ownerSession ?? item.owner;
    const key = `${owner.threadId}\u0000${owner.sessionId}`;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  return groups;
}

async function enqueueBatch(group: PendingReport[]): Promise<void> {
  // 最终准入：校验阶段可能在别的条目的 sessionGet await 上停留，期间本轮被
  // resume / TaskWait 消费。这里到 enqueueTurn 之间没有 await，必须重查轮次
  // 身份，否则旧报告会被真的入队（后面的 stillSameRound 只能拦住状态，拦不
  // 住已经进入队列的消息）。
  const items = group.filter((item) => {
    const record = item.record;
    return (
      record.delivery === "pending" &&
      stillSameRound(item) &&
      !record.reportedToParent &&
      record.notify !== false &&
      getBackgroundTaskReportMode() !== "inbox"
    );
  });
  // 先把被拒条目按原因收口，再做空判断：全部被拒时也要让
  // reportedToParent/notify/inbox 的条目落 Inbox，不能停在 pending 无法自愈。
  for (const item of group) {
    if (items.includes(item)) continue;
    const record = item.record;
    // resume 的新一轮保持不变，交给它自己的 settle；已消费/关闭的落 Inbox。
    if (record.delivery !== "pending" || !stillSameRound(item)) continue;
    if (
      record.reportedToParent ||
      record.notify === false ||
      getBackgroundTaskReportMode() === "inbox"
    ) {
      record.delivery = "inbox";
    }
  }
  if (items.length === 0) return;
  const first = items[0]!;
  const target = first.record.ownerSession ?? first.owner;
  const single = items.length === 1;
  const text = single ? taskReportText(first.record) : batchReportText(items);
  const reqId = single
    ? `task-report:${first.record.delegationId}:${first.completedAt ?? Date.now()}`
    : batchRequestId(items);

  for (const item of items) item.record.delivery = "inbox";

  const enqueued = enqueueTurn(reqId, target.threadId, {
    type: "prompt",
    text,
    threadId: target.threadId,
    sessionId: target.sessionId,
    // 内部注入：跳过 UserPromptSubmit 钩子；goal/library/title 的短路由
    // prompt-pipeline 按 msg.internal 判定（详见 runPromptTurn）
    internal: true,
    // 队列快照与 queue_update 条目据此渲染「后台任务已完成」行（不显示正文）
    source: "task",
    ...(single ? {} : { taskCount: items.length }),
  });
  if (!enqueued.ok) return; // 队列满（PROMPT_QUEUE_LIMIT）：保持 inbox

  for (const item of items) {
    if (item.record.delivery === "inbox" && stillSameRound(item)) {
      item.record.delivery = "queued";
    }
  }

  const { kickQueueDrain } = await import("../protocol/prompt-pipeline");
  // 动态 import 期间也可能发生 resume：旧报告已入队（值得投），但这里不能
  // 把新一轮的 delivery 覆盖成 delivered——kick 照发（队列项是旧一轮的），
  // 新一轮的报告由它自己的 settle 重新走通道
  for (const item of items) {
    if (!stillSameRound(item) || item.record.delivery !== "queued") continue;
    item.record.delivery = "delivered";
  }
  void kickQueueDrain(target.threadId);
}

/**
 * 投递一组报告：先逐条重校验，再按当前 owner 线程分组入队。
 * 校验失败的记录回落 Inbox（settle 已写），不影响其他记录。
 */
async function deliverReports(items: PendingReport[]): Promise<void> {
  const valid: PendingReport[] = [];
  for (const item of items) {
    const record = item.record;
    // 已被消费/已投递/已 resume 成新一轮：不碰 delivery，避免覆盖新一轮
    if (record.delivery !== "pending") continue;
    if (!stillSameRound(item)) continue;
    if (record.reportedToParent) {
      record.delivery = "inbox";
      continue;
    }
    if (record.notify === false || getBackgroundTaskReportMode() === "inbox") {
      record.delivery = "inbox";
      continue;
    }
    const owner = record.ownerSession ?? item.owner;
    const session = await sessionGet(owner.sessionId).catch(() => undefined);
    // await 期间 TaskWait 可能已把报告交给父代理；resume 也可能重置了本轮身份。
    // reportedToParent 时落 Inbox（已消费）；resume 时什么都不改，交给新一轮。
    if (record.reportedToParent) {
      record.delivery = "inbox";
      continue;
    }
    if (!stillSameRound(item) || record.delivery !== "pending") continue;
    if (!session) {
      record.delivery = "inbox";
      continue;
    }
    // 用户手动暂停队列 = 显式意图，不替用户解除：只留 Inbox。
    // stopped（用户 Stop 后自动冻结）不算：入队跟随，用户点继续/下次发言后派发。
    if (queuePauseReason(owner.threadId) === "manual") {
      record.delivery = "inbox";
      continue;
    }
    valid.push({ ...item, owner });
  }

  for (const group of groupByTarget(valid).values()) {
    beforeEnqueueForTest?.();
    await enqueueBatch(group);
  }
}

/**
 * 投递一次后台任务的完成报告。由 settleDelegation 在 detached 终态调用
 * （异步 fire-and-forget：投递失败绝不影响结算主流程，Inbox 已在 settle 落好）。
 *
 * 同一父轮（groupId）的报告先进入 300ms 缓冲；无 groupId 的旧记录保持即时投递。
 */
export async function enqueueDetachedReport(record: DelegationRecord): Promise<void> {
  const owner = record.ownerSession;
  // 无法寻址 owner：只留 settle 已写的 Inbox
  if (!owner) return;
  // 已投递过（同进程二次 settle）：幂等退出
  if (record.delivery && record.delivery !== "pending") return;
  if (buffered.has(bufferKey(record))) return;
  // 回投开关：任务参数 notify=false 或全局「只进 Inbox」时不唤醒会话——
  // 唤醒是一次真实的模型调用；报告 settle 已写 Inbox，模型下次发言仍能按需查看
  if (record.notify === false || getBackgroundTaskReportMode() === "inbox") {
    record.delivery = "inbox";
    return;
  }
  // 本轮终态身份：await 期间可能发生 resume（同 id 重置 completedAt/status），
  // 旧一轮的投递不能把新一轮的 delivery 改回 delivered，否则新一轮报告被吞
  const item: PendingReport = {
    record,
    owner,
    completedAt: record.completedAt,
    bufferedKey: bufferKey(record),
  };
  // 无 groupId（旧记录/单任务）或合批关闭：保持原有的即时投递。
  // delivery 仍保持 pending——由 deliverReports 在通过全部校验后再置 inbox，
  // 否则这里的保守值会把记录当成“已处理”直接跳过。
  if (!record.groupId || batchWindowMs() <= 0) {
    // 调用方是 void enqueueDetachedReport(record)：这里必须把异常收成
    // Inbox 回执，不能把 unhandled rejection 留给宿主（strict 帧校验会抛）。
    try {
      await deliverReports([item]);
    } catch (err) {
      // 只收本轮的 pending；若 await 期间已 resume 成新一轮，不能把新轮改成 inbox。
      if (record.delivery === "pending" && stillSameRound(item)) {
        record.delivery = "inbox";
      }
      logErr("delivery: immediate report failed:", err);
    }
    return;
  }
  buffered.add(item.bufferedKey);
  const key = `${owner.threadId}\u0000${record.groupId}`;
  const batch = batches.get(key) ?? { items: [] };
  batch.items.push(item);
  batches.set(key, batch);
  if (batch.timer) return;
  batch.timer = setTimeout(() => {
    void flushBatch(key);
  }, batchWindowMs());
  batch.timer.unref?.();
}

async function flushBatch(key: string): Promise<void> {
  const batch = batches.get(key);
  if (!batch) return;
  batches.delete(key);
  if (batch.timer) clearTimeout(batch.timer);
  if (batch.items.length === 0) return;
  try {
    await deliverReports(batch.items);
  } catch (err) {
    // 异常时同样收成 Inbox：不能让记录停在 pending 等一个不会再来的 flush。
    for (const item of batch.items) {
      if (item.record.delivery === "pending" && stillSameRound(item)) {
        item.record.delivery = "inbox";
      }
    }
    logErr("delivery: batch flush failed:", err);
  } finally {
    // 投递完成后再摘缓冲标记：flush 期间到达的重复 settle 仍会被挡住，
    // 不会在 pending → inbox/queued 的窗口里另起一批重复投递。
    for (const item of batch.items) buffered.delete(item.bufferedKey);
  }
}

/** 测试辅助：立即冲掉全部待合批报告，避免等待真实 300ms 窗口。 */
export async function flushDetachedReportBatchesForTest(): Promise<void> {
  const keys = [...batches.keys()];
  await Promise.all(keys.map((key) => flushBatch(key)));
}

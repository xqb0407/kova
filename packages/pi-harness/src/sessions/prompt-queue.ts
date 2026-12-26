/**
 * prompt 排队队列 v2（设计见 plans/queue-refactor-plan.md，参考 pi-message-queue）。
 *
 * 队列按线程隔离：每个 threadId 一条 FIFO，串行链也是每线程一条，
 * 不同线程的 turn 并行执行、互不阻塞；同一线程内，上一轮未结束时到达的新
 * prompt 不再直接打到 agent.prompt() 撞 "Agent is already processing" 守卫，
 * 而是进入该线程的 FIFO 队列，由 protocol.ts 的该线程串行链依次执行。
 *
 * v3 相对 v2 的核心变化（简化：只有「默认排队 / 并入当前轮 / 立即发送 / 删除」
 * 四个操作，失败熔断移除）：
 * - 稳定自增 id（持久化，跨重启不重复），派发/取消都以 id 寻址；
 * - 上一轮流收尾后链节自动取队首开跑（autoDrain 恒开）；
 * - 快照持久化：每次变更向 session JSONL 追加一行 queue_state 全量快照，
 *   sidecar 重启后经 get_queue_state 回放恢复（不再自动暂停）；
 *
 * v3.1（2026-10-31）补回暂停/排序两操作，语义与派发路径约束：
 * - 暂停/恢复（queue_pause / queue_resume）：暂停位冻结「自动派发」——当前轮
 *   自然跑完，串行链节开跑前见暂停位即静默让位（prompt-pipeline 检查点），
 *   队列项留在引擎；恢复由原生接力接棒（kickQueueDrain 按队列长度补工人槽，
 *   逐个取队首派发，顺序与队列一致）。**所有派发路径必须过暂停守卫**：
 *   链节检查点、popFrontForDispatch（重启孤儿队列的泵路径）之外，
 *   queue_promote 成功时自动解除暂停（「立即发送」= 用户要求马上执行，
 *   隐式恢复）。暂停位随快照落盘，重启回放后仍保持暂停
 *   （adoptRestoredQueue）；
 * - 排序（queue_move）：promoteEntry 泛化为 moveEntry(reqId, toIndex)，
 *   立即发送 = 移到 0 的特例。
 * - 编辑不做队列内改写（v3.1 复审定稿）：编辑 = 前端组合 cancel + 内容
 *   退回 composer（restoreQueueItemsToComposer），改完重发走正常排队车道。
 * - Stop 保留队列（v3.2，2026-11-13 对齐成熟实现）：用户 Stop 不再取消排队项，
 *   收尾后自动置 paused（pauseReason="stopped"），等用户显式恢复；promote
 *   的主动中止带 preserveQueueOnStop，不触发暂停。只有 shutdown 整队取消。
 * - 快照广播（v3）：每次变更经 sendEventChunk 向该线程发 data-queue-state
 *   全量快照，前端「最后快照胜出」（线程无活跃请求时静默丢弃——空闲态变更
 *   都由前端自身的 invoke 发起，前端从回复里自更新）。
 *
 * 无 per-item 生命周期 chunk：入队/位置/派发全部由 data-queue-state 全量快照
 * 承载（"同 id 原地更新多 phase"的 v2 增量 chunk 形态已整体废弃）。并入当前轮
 * （steer）的退化流只发 start（旧 data-steered 流级标记已删——新客户端链不
 * 消费，注入受理信号由前端并入 RPC 的成功返回承担），finish 挂宿主轮收尾补发；
 * 注入若到轮末仍未获回应，回收机制（prompt-pipeline.findUnansweredSteers）
 * 把该条重新入队（queue_update 广播恢复 pill），并入失败自动降级为排队。项被
 * 取消/中止不发任何标记，流上直接 abort + finish 收尾。
 */
import { appendFileSync, existsSync } from "node:fs";
import { sendChunk, sendEventChunk } from "../protocol/stream";
import { jsonlLines } from "./jsonl-lines";
import { emitThreadEvent } from "../protocol/thread-events";
import { queueAttachments, stageQueuedDocData } from "../protocol/prompt-attachments";
import { sessionPath } from "../storage/storage";
import {
  queueSnapshotSchema,
  checkFrame,
  isStrictEnv,
  PROMPT_QUEUE_LIMIT,
  type QueueAttachment,
  type QueueSnapshot,
  type QueueSnapshotItem,
} from "pi-protocol";

/** 每线程排队上限：pi-protocol 契约单源（前端发送前守卫共用同一数值） */
export { PROMPT_QUEUE_LIMIT };
import { logErr } from "../log";

export type QueueItem = {
  /** 引擎内稳定自增 id（持久化，跨重启不重复） */
  id: number;
  reqId: string;
  threadId: string;
  text: string;
  createdAt: string;
  /** 原始 prompt 帧（sessionId/cwd/attachments 随项保留；恢复项为最小重建帧） */
  msg: Record<string, unknown>;
};

/** 广播/持久化用全量快照：契约单源 pi-protocol（设计文档 §5），
 *  本文件与前端镜像共用同一 schema，不再手抄。 */
export type { QueueSnapshot, QueueSnapshotItem };

type ThreadQueue = {
  items: QueueItem[];
  nextId: number;
  /** 暂停位（v3.1）：冻结自动派发（链节让位 + 泵守卫）；不挡 steer/promote */
  paused: boolean;
  /** 暂停原因（只用于 UI 解释，不参与路由裁决）：manual = 用户点暂停；
   *  stopped = 用户 Stop 后自动保留队列（对齐成熟实现的 pauseReason）。 */
  pauseReason?: "manual" | "stopped";
  /** 最近一次已知 sessionId（快照持久化定位 session 文件；空队列也能落盘） */
  lastSessionId?: string;
};

/** threadId -> 该线程引擎 */
const engines = new Map<string, ThreadQueue>();

/** 正在跑 turn 的线程集合（含会话准备到 finish 收尾的全过程）。
 *  由 protocol.ts 在链节首尾增删；入队判定用它而非 isPromptActive()
 *  （activeReqByThread 在无模型守卫等提前返回路径上不会置位）。 */
const busyThreads = new Set<string>();

function engineFor(threadId: string): ThreadQueue {
  let q = engines.get(threadId);
  if (!q) {
    q = { items: [], nextId: 1, paused: false };
    engines.set(threadId, q);
  }
  return q;
}

function dropEngineIfEmpty(threadId: string): void {
  const q = engines.get(threadId);
  if (q && q.items.length === 0) {
    engines.delete(threadId);
  }
}

/** 变更出口：持久化（有 sessionId 时）+ 快照广播（有活跃请求时）。
 *  任何一路失败都不影响队列内存状态。 */
function emitQueueState(threadId: string, sessionId?: string): void {
  const q = engines.get(threadId);
  if (!q) return;
  // 出帧校验（设计文档 §9）：dev/test 契约漂移即抛，prod 记错放行
  const snapshot = checkFrame(queueSnapshotSchema, snapshotOf(threadId), {
    strict: isStrictEnv,
    where: "emitQueueState",
    report: (where, issue) => logErr(`pi-protocol ${where}:`, issue),
  });
  if (sessionId) q.lastSessionId = sessionId;
  const sid =
    sessionId ??
    q.lastSessionId ??
    (typeof q.items[0]?.msg.sessionId === "string"
      ? (q.items[0]!.msg.sessionId as string)
      : undefined);
  if (sid) {
    q.lastSessionId = sid;
    try {
      appendFileSync(
        sessionPath(sid),
        JSON.stringify({ type: "queue_state", snapshot }) + "\n",
      );
    } catch {
      // 持久化失败不阻断队列（重启后该批排队项丢失，可接受）
    }
  }
  // sid 存在时该行带事件水印（设计文档 §3）：桌面按号检缺口回拉 get_queue_state
  sendEventChunk(
    threadId,
    {
      type: "data-queue-state",
      id: `queue-state-${snapshot.nextId}-${snapshot.items.length}`,
      data: snapshot,
    },
    sid,
  );
  // 原生事件通道（react-pi 迁移阶段 3/4a）：reducer 的 state.queue 由该事件
  // 驱动。条目形状（4a 扩展）：id = 真实 reqId（「队列条目 id = 真实 reqId」
  // 约束，逐项取消/并入/立即发送都按它寻址），content = 展示文本。本引擎无
  // steering 常驻（并入当前轮即时注入），steering 恒空。
  // 附件随条目下发（与快照 items 同源）：队列条据此出缩略图/「含附件」标记——
  // 此前只带文本，纯图条目在队列条上是空行，看起来像"已经发出去了"；
  // 文档同样随行（持久化恢复后重发不失真），UI 侧自行只渲染图片缩略图
  if (sid) {
    emitThreadEvent(sid, {
      type: "queue_update",
      paused: snapshot.paused ?? false,
      steering: [],
      followUp: snapshot.items.map((item) => ({
        id: item.reqId,
        content: item.text,
        ...(item.attachments && item.attachments.length > 0
          ? { attachments: item.attachments }
          : {}),
        ...(item.source ? { source: item.source } : {}),
        ...(item.taskCount !== undefined ? { taskCount: item.taskCount } : {}),
      })),
    });
  }
}

/** 快照随行的附件：图片 + 文档都带上（入队帧尚未经过 preparePromptAttachments，
 *  文档既没落盘也没折算说明行；只带图片会让重启后的孤儿队列静默丢文档）。
 *  过滤按前端真实帧形状 { name, mimeType, data | path } 走（见 protocol/
 *  prompt-attachments.ts 的 queueAttachments——快照与出队共用，防形状漂移）。
 *  队列条 UI 自己只认图片，用同一模块的 queueImageAttachments 过滤。 */
function snapshotAttachmentsOf(item: QueueItem): QueueAttachment[] {
  return queueAttachments(item.msg);
}

export function snapshotOf(threadId: string): QueueSnapshot {
  const q = engineFor(threadId);
  return {
    version: 2,
    threadId,
    paused: q.paused,
    ...(q.pauseReason ? { pauseReason: q.pauseReason } : {}),
    items: q.items.map((item) => {
      const attachments = snapshotAttachmentsOf(item);
      const source =
        item.msg.source === "task" || item.msg.source === "session-report"
          ? item.msg.source
          : undefined;
      const taskCount =
        typeof item.msg.taskCount === "number" ? item.msg.taskCount : undefined;
      return {
        id: item.id,
        reqId: item.reqId,
        text: item.text,
        createdAt: item.createdAt,
        ...(attachments.length > 0 ? { attachments } : {}),
        // 来源随快照携带：队列条据此渲染报告摘要行而不显示哨兵正文
        //（task = 后台任务已完成；session-report = 派发会话已结束）
        ...(source ? { source } : {}),
        ...(taskCount !== undefined ? { taskCount } : {}),
      };
    }),
    nextId: q.nextId,
  };
}

/** 从 session 转录回放最后一份队列快照（无/损坏返回 undefined） */
export function replayQueueState(sessionId: string): QueueSnapshot | undefined {
  const file = sessionPath(sessionId);
  if (!existsSync(file)) return undefined;
  let last: QueueSnapshot | undefined;
  for (const line of jsonlLines(file)) {
    if (!line.includes('"queue_state"')) continue;
    try {
      const row = JSON.parse(line) as { type?: string; snapshot?: QueueSnapshot };
      if (row.type !== "queue_state" || row.snapshot?.version !== 2) continue;
      if (!Array.isArray(row.snapshot.items)) continue;
      last = row.snapshot;
    } catch {
      // 撕裂尾行：忽略
    }
  }
  return last;
}

function isQueueSnapshotRestorable(snapshot: QueueSnapshot): boolean {
  return (
    snapshot.version === 2 &&
    Array.isArray(snapshot.items) &&
    snapshot.items.every(
      (item) =>
        typeof item.id === "number" &&
        typeof item.reqId === "string" &&
        typeof item.text === "string" &&
        // 纯附件消息（无文本）同样是合法排队项：此前只认非空文本，会把
        // 整份快照判成不可恢复——一条纯图/纯文档排队项让其余条目一起丢
        (item.text.trim().length > 0 ||
          (Array.isArray(item.attachments) && item.attachments.length > 0)),
    )
  );
}

/** 采纳回放快照：仅当该线程内存队列为空（不覆盖活状态）。不自动暂停——
 *  autoDrain 恒开，恢复后由前端接力泵接续派发（空闲线程弹出队首重发 /
 *  在跑轮重挂） */
export function adoptRestoredQueue(threadId: string, sessionId: string): QueueSnapshot | undefined {
  const restored = replayQueueState(sessionId);
  if (!restored || !isQueueSnapshotRestorable(restored)) return undefined;
  const q = engineFor(threadId);
  if (q.items.length > 0) return snapshotOf(threadId);
  q.items = restored.items.map((item) => ({
    id: item.id,
    reqId: item.reqId,
    threadId,
    text: item.text,
    createdAt: item.createdAt,
    // 最小重建帧：恢复项的派发走前端泵（queue_pop → 前端按原载荷直发），
    // 不依赖完整帧；图片附件随快照携带（见 snapshotOf），重发不失真；
    // source 随行保留——恢复后的队列条仍按「后台任务」渲染而非用户气泡
    //（task / session-report 同口径，内部注入都只显示摘要行）
    msg: {
      type: "prompt",
      text: item.text,
      threadId,
      sessionId,
      ...(item.attachments && item.attachments.length > 0
        ? { attachments: item.attachments }
        : {}),
      ...(item.source ? { source: item.source } : {}),
      ...(item.taskCount !== undefined ? { taskCount: item.taskCount } : {}),
      // 恢复项被原生链节直接派发时，报告轮必须仍是 internal（否则走
      // goal/library/标题的用户发言路径；哨兵只挡气泡不挡这些副作用）
      ...(item.source === "task" || item.source === "session-report"
        ? { internal: true }
        : {}),
    },
  }));
  // 播种 lastSessionId（根因修复）：emitQueueState 的 sid 兜底链是
  // 参数 ?? lastSessionId ?? items[0].msg.sessionId——采纳后第一次队列
  // 变更若是出队（popFrontForDispatch 先 splice 再 emitQueueState），
  // items 已空、本函数不播种的话三层全空，空快照（queue_update）永远
  // 发不出去：前端队列条冻结在旧 reqId（cancel/promote 必炸 no queued
  // prompt），JSONL 旧行还会在下次重启复活重发（同一条消息跨重启重复执行）
  q.lastSessionId = sessionId;
  q.nextId = Math.max(restored.nextId, ...restored.items.map((item) => item.id + 1), 1);
  // 暂停位随快照恢复：暂停中重启，恢复后仍冻结派发（泵守卫 + 链节检查点
  // 双侧都读这里恢复的 paused），由用户显式恢复。=== true 收窄：JSONL 回放
  // 不走 schema 校验（replayQueueState 只查 version/items 形状），脏行里的
  // 非布尔值按未暂停处理
  q.paused = restored.paused === true;
  q.pauseReason =
    restored.paused === true
      ? restored.pauseReason === "stopped"
        ? "stopped"
        : "manual"
      : undefined;
  return snapshotOf(threadId);
}

/** 线程当前队列快照：内存优先；内存为空则尝试从 session 回放并采纳。
 *  前端线程挂载/刷新恢复时调用。 */
export function getQueueStateForThread(
  threadId: string,
  sessionId?: string,
): QueueSnapshot | undefined {
  const q = engines.get(threadId);
  if (q && q.items.length > 0) return snapshotOf(threadId);
  if (!sessionId) return undefined;
  return adoptRestoredQueue(threadId, sessionId);
}

/** 是否应排队（该线程有 turn 在跑或该线程队列非空；其他线程不影响） */
export function shouldQueue(threadId: string): boolean {
  return busyThreads.has(threadId) || (engines.get(threadId)?.items.length ?? 0) > 0;
}

/** 内部自动续轮报告（后台子代理 / 派发会话）：不占用户排队容量 */
function isInternalQueueSource(msg: Record<string, unknown>): boolean {
  return msg.source === "task" || msg.source === "session-report";
}

/** 入队；按线程限流，超限返回 false（调用方回 error chunk）。
 *  用户消息的容量只数用户消息（内部报告占的队列项不计入，避免用户看不到
 *  队列行却被「排队已满」拦住）；内部报告入队仍按总条目数防止无限堆积。
 *  force：steer 回收回队专用旁路——条目是用户已发送且注入 RPC 已受理的消息，
 *  限额只防新增入队（queue_add）无限堆积，不能反过来丢弃已受理的消息；
 *  force 下本函数不再有失败分支（恒 ok）。 */
export function enqueueTurn(
  reqId: string,
  threadId: string,
  msg: Record<string, unknown>,
  opts: { force?: boolean } = {},
): { ok: true; item: QueueItem } | { ok: false } {
  const q = engineFor(threadId);
  const counted = isInternalQueueSource(msg)
    ? q.items.length
    : q.items.filter((item) => !isInternalQueueSource(item.msg)).length;
  if (!opts.force && counted >= PROMPT_QUEUE_LIMIT) return { ok: false };
  // data 内联文档先落盘换 path：快照按行持久化，base64 留在队列里会让
  // session JSONL 随每次队列变更成倍膨胀（见 stageQueuedDocData）
  const storedMsg = stageQueuedDocData(msg);
  const item: QueueItem = {
    id: q.nextId++,
    reqId,
    threadId,
    text: String(storedMsg.text ?? ""),
    createdAt: new Date().toISOString(),
    msg: storedMsg,
  };
  q.items.push(item);
  if (typeof storedMsg.sessionId === "string") q.lastSessionId = storedMsg.sessionId;
  emitQueueState(threadId);
  return { ok: true, item };
}

/** 标记线程 turn 开始（协议层在轮到该线程链节时调用） */
export function markTurnStart(threadId: string): void {
  busyThreads.add(threadId);
}

/** 标记线程 turn 结束 */
export function markTurnEnd(threadId: string): void {
  busyThreads.delete(threadId);
}

/** 该线程是否有 turn 在跑（测试断言 busy 窗口用） */
export function isTurnBusy(threadId: string): boolean {
  return busyThreads.has(threadId);
}

/** 该线程队列是否暂停（冻结自动派发；引擎不存在 = 未暂停） */
export function isQueuePaused(threadId: string): boolean {
  return engines.get(threadId)?.paused ?? false;
}

/**
 * 队列暂停原因：manual = 用户手动暂停；stopped = 用户 Stop 后收尾冻结。
 * 目标「继续」只自动恢复 stopped 的那一种——手动暂停是显式意图，不能替用户
 * 解除；未暂停/无队列返回 undefined。
 */
export function queuePauseReason(
  threadId: string,
): "manual" | "stopped" | undefined {
  const q = engines.get(threadId);
  return q?.paused ? q.pauseReason : undefined;
}

/** 暂停队列：置位 + 快照广播/落盘。队列非空才有暂停对象（空引擎无事可
 *  暂停，照常幂等返回 false）；已暂停时重复调用不重复广播 */
export function pauseQueue(
  threadId: string,
  reason: "manual" | "stopped" = "manual",
): boolean {
  const q = engines.get(threadId);
  if (!q || q.items.length === 0) return false;
  if (q.paused) return true;
  q.paused = true;
  q.pauseReason = reason;
  emitQueueState(threadId);
  return true;
}

/** 恢复队列：清位 + 快照广播/落盘。恢复后的派发由原生接力接棒
 *  （handlers 的 queue_resume 调 kickQueueDrain 补工人槽），不走前端泵 */
export function resumeQueue(threadId: string): boolean {
  const q = engines.get(threadId);
  if (!q) return false;
  if (!q.paused) return true;
  q.paused = false;
  q.pauseReason = undefined;
  emitQueueState(threadId);
  return true;
}

/** 队首出队交由前端重新发送（重启孤儿队列的泵路径——恢复项的流已死，派发
 *  只能由持有流的前端泵驱动；暂停恢复走原生接力，不经这里）：仅在线程空闲
 *  且未暂停时弹出，否则返回 null。暂停守卫堵泵复活路径 */
export function popFrontForDispatch(threadId: string): QueueItem | null {
  const q = engines.get(threadId);
  if (!q || q.items.length === 0) return null;
  if (q.paused || busyThreads.has(threadId)) return null;
  // 先播种再 splice（保险层）：emitQueueState 的 sid 兜底链要查 items[0]，
  // splice 后队列已空；采纳帧/enqueueTurn 理论上已播种 lastSessionId，
  // 这里兜住任何绕过两条路径进队的条目
  const front = q.items[0];
  if (front && typeof front.msg.sessionId === "string") {
    q.lastSessionId = front.msg.sessionId as string;
  }
  const [item] = q.items.splice(0, 1);
  // 先广播（含空快照）再清引擎，见 takeFrontEntry
  emitQueueState(threadId);
  dropEngineIfEmpty(threadId);
  return item ?? null;
}

/** 链节开跑：取该线程当前队首项（promote 重排后顺序依然正确）。不在此处广播：
 *  派发出队的快照必须等调用方建立新请求的路由（setActiveReqId）后再发
 *  （broadcastQueueState），否则落在上一轮流收尾与下一轮开跑的空窗里被
 *  sendEventChunk 静默丢弃——排队消息的回填信号就丢在这里。队列为空
 *  （本项已被取消或被其他链节消费）返回 null，链节静默让位 */
export function takeFrontEntry(threadId: string): QueueItem | null {
  const q = engines.get(threadId);
  const item = q?.items.shift() ?? null;
  return item;
}

/** 快照广播（data-queue-state）：变更后调用；线程无活跃请求时静默丢弃 */
export function broadcastQueueState(threadId: string): void {
  emitQueueState(threadId);
}

/** 对账广播：现存引擎的当前快照全部广播一遍。cancel/promote 撞空（条目已被
 *  泵弹出/链节派发/并发取消）时前端队列条自愈用——前后端队列视图分歧是
 *  兜底场景而非异常，引擎量小可整扫 */
export function rebroadcastAllQueueStates(): void {
  for (const threadId of engines.keys()) emitQueueState(threadId);
}

/** 删除单个排队项：流立即 abort + finish 收尾，不执行 */
export function cancelEntry(reqId: string): boolean {
  for (const [threadId, q] of engines) {
    const idx = q.items.findIndex((t) => t.reqId === reqId);
    if (idx === -1) continue;
    const [item] = q.items.splice(idx, 1);
    if (item) sendChunkAbortFinish(item.reqId);
    // 先广播（含空快照）再清引擎，见 takeFrontEntry
    emitQueueState(threadId);
    dropEngineIfEmpty(threadId);
    return true;
  }
  return false;
}

/** 取消收尾：该项不执行，流立即 abort + finish 关闭 */
function sendChunkAbortFinish(reqId: string): void {
  sendChunk(reqId, { type: "abort" });
  sendChunk(reqId, { type: "finish" });
}

/** 把排队项移到该线程队列的 toIndex 位置（v3.1 排序；立即发送 = 移到 0
 *  的特例）。toIndex 语义为移动后的最终下标（先摘出再插入），clamp 到
 *  [0, len-1]；越界收敛不报错。返回被移动的项，不存在返回 null */
export function moveEntry(reqId: string, toIndex: number): QueueItem | null {
  for (const [threadId, q] of engines) {
    const idx = q.items.findIndex((t) => t.reqId === reqId);
    if (idx === -1) continue;
    const target = Math.max(
      0,
      Math.min(Math.trunc(toIndex) || 0, q.items.length - 1),
    );
    const [entry] = q.items.splice(idx, 1);
    if (!entry) return null;
    q.items.splice(target, 0, entry);
    emitQueueState(threadId);
    return entry;
  }
  return null;
}

/** 立即发送的前置重排：提到该线程队首（调用方随后中止该线程活跃 turn，
 *  链节收尾让位后由队首接棒）；返回被提前的项（调用方需要它的 threadId），
 *  不存在返回 null */
export function promoteEntry(reqId: string): QueueItem | null {
  return moveEntry(reqId, 0);
}

/** 并入当前轮：注入回调成功才移除排队项（随后快照广播）；回调返回 false
 *  （无可并入的活跃轮等）项原位保留，返回 false。移除后该项的流由注入方
 *  以 steered 退化生命周期收尾，串行链轮到时队列为空自然让位。 */
export async function steerOutEntry(
  reqId: string,
  inject: (entry: QueueItem) => boolean | Promise<boolean>,
): Promise<boolean> {
  for (const [threadId, q] of engines) {
    const idx = q.items.findIndex((t) => t.reqId === reqId);
    if (idx === -1) continue;
    const entry = q.items[idx];
    // 注入可能要等图片归一化（Photon 解码/缩放），await 期间条目可能被取消/
    // 派发；注入失败（无活跃轮/收尾中）返回 false，条目原位保留。
    if (!(await inject(entry))) return false;
    // 等待期间队列可能已变：按引用重新定位，找不到就说明该项已被别人处理。
    // 但此时**注入已经成功**（inject 返回 true 才走到这里）——不能回报失败：
    // 调用方会按「未并入」处理（前端撤掉等待行、甚至提示失败），而消息其实
    // 已经进了活跃轮，气泡随后照常出现，用户看到的就是「明明并入了却说没并入」。
    // 队列行没有可摘的（已被别的路径摘掉），并入结果按成功结算。
    const current = q.items.indexOf(entry);
    if (current === -1) return true;
    q.items.splice(current, 1);
    // 先广播（含空快照）再清引擎，见 takeFrontEntry
    emitQueueState(threadId);
    dropEngineIfEmpty(threadId);
    return true;
  }
  return false;
}

/** 取消排队项（threadId 提供时仅该线程）：各自流立即 abort+finish 收尾；
 *  返回取消条数。**先清条目再广播**（与 cancelEntry 同款）：广播与落盘的
 *  必须是空快照——带着已取消条目广播，前端队列条会把它们当成还在排队，
 *  而 JSONL 里那条「还带着条目」的快照行会在下次回放采纳
 *  （adoptRestoredQueue）里把它们复活，接力泵随即弹出重发
 *（2026-10-05「停止生成后队列消息又被发出去一次」根因）。 */
export function cancelAllEntries(threadId?: string): number {
  const targets = threadId
    ? [...engines].filter(([tid]) => tid === threadId)
    : [...engines];
  let cancelled = 0;
  for (const [tid, q] of targets) {
    const entries = [...q.items];
    q.items = [];
    emitQueueState(tid);
    dropEngineIfEmpty(tid);
    for (const entry of entries) {
      sendChunkAbortFinish(entry.reqId);
    }
    cancelled += entries.length;
  }
  return cancelled;
}

/**
 * 删会话用：按 sessionId 取消排队项。队列是「前端接力泵」模型——泵弹出
 * 队首后由**前端重发** prompt；被删会话若还挂着排队项，重发只会以
 * session not found 失败（显式 sessionId 的 resolveSession 不懒建）或对
 * 无 sessionId 的恢复项另建一个新会话，白白制造孤儿会话/错误气泡。
 * item.msg.sessionId 命中即取消，引擎的 lastSessionId 兜底（队首被弹掉后
 * items 里可能已无该会话的项，但整条引擎都是它的）。
 */
export function cancelAllEntriesForSession(sessionId: string): number {
  const targets = [...engines].filter(
    ([, q]) =>
      q.lastSessionId === sessionId ||
      q.items.some((entry) => entry.msg.sessionId === sessionId),
  );
  let cancelled = 0;
  for (const [tid, q] of targets) {
    // lastSessionId 命中 = 整条引擎都是该会话的（threadId↔sessionId 近似
    // 1:1，混入的散项一并取消）；否则只按项摘（理论兜底，常态走不到）
    const wholeEngine = q.lastSessionId === sessionId;
    const entries = wholeEngine
      ? [...q.items]
      : q.items.filter((entry) => entry.msg.sessionId === sessionId);
    const ids = new Set(entries.map((entry) => entry.id));
    q.items = q.items.filter((entry) => !ids.has(entry.id));
    emitQueueState(tid);
    dropEngineIfEmpty(tid);
    for (const entry of entries) {
      sendChunkAbortFinish(entry.reqId);
    }
    cancelled += entries.length;
  }
  return cancelled;
}

/** 该 reqId 是否仍在任一线程的普通队列里。并入的附件准备有 await 窗口，
 *  提交前用它复核条目是否已被取消/派发——避免「界面说取消失败、消息却已注入」。 */
export function isQueueEntryPresent(reqId: string): boolean {
  for (const q of engines.values()) {
    if (q.items.some((item) => item.reqId === reqId)) return true;
  }
  return false;
}

/** 排队快照（调试/测试用；threadId 提供时仅该线程） */
export function queueSnapshot(threadId?: string): { reqId: string; threadId: string; text: string; position: number }[] {
  const out: { reqId: string; threadId: string; text: string; position: number }[] = [];
  for (const [tid, q] of engines) {
    if (threadId && tid !== threadId) continue;
    q.items.forEach((t, i) =>
      out.push({ reqId: t.reqId, threadId: tid, text: t.text, position: i + 1 }),
    );
  }
  return out;
}

/** 清空队列与 busy 位（测试隔离用） */
export function resetQueueForTests(): void {
  engines.clear();
  busyThreads.clear();
}

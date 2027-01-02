/**
 * 会话正文持久化：JSONL 转录文件 + SQLite 索引表维护。
 *   JSONL 首行 {"type":"header",...}；消息行 {"type":"message","seq":n,"ui":UIMessage|null,"agent":Message}
 *   压缩检查点行 {"type":"compaction","seq":n,...}（context.ts 的 checkpoint，摘要+边界+generation）；
 *   每条 agent 消息都写一行（含 toolResult），ui 字段是 text/reasoning 快照可为 null；
 *   前端历史（含工具部件）由 historyToUiMessages 从 agent 行重建（压缩不删历史行）；
 *   seq 是文件内单调编号（消息行与检查点行共用，见 Running.jsonlSeq）。
 *   挂起交互行 {"type":"pending_interaction",interaction}/
 *   {"type":"interaction_resolved",interactionId,...}（§4，queue_state 同款不占 seq）：
 *   scanTranscript 配对出未结算清单，get_history/list_pending 据此回放挂起卡。
 *   上下文设定行（§6 M4 上游对齐，同样不占 seq，last-wins 回放）：
 *   {"type":"model_change",provider,modelId,timestamp}/
 *   {"type":"thinking_level_change",thinkingLevel,timestamp}/
 *   {"type":"session_info",name,timestamp}——模型/思考档位/会话名的转录内
 *   真值（SQLite 偏好行与 title 列退为投影，旧会话无行时仍按旧路径回落）；
 *   字段名与上游 coding-agent session-format v3 逐字一致（线性子集，不取
 *   树位 id/parentId，§11 决策 4）。header 行加性 `parentSession`（fork 溯源）。
 *   轮工时行 {"type":"turn_timing",anchorSeq,startedAt,endedAt,interrupted?}
 *   （同样不占 seq，按 anchorSeq last-wins）：每轮收尾写一次，快照按分页窗
 *   过滤后下发，前端据此展示权威耗时；截断时随其后所有行一起丢弃。
 *   读端跳过撕裂尾行，append 中途崩溃不影响已有内容。
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import type { HistoryWindowMeta, PendingInteraction, RunStateRow } from "pi-protocol";
import {
  AUTO_CONTINUE_PREFIX,
  isAutoContinueMessage,
  isAutoContinueText,
  isCapabilityReminderMessage,
  isGoalInternalMessage,
  isHiddenInjectedUserText,
  isSubagentAlertMessage,
  parseImGroupPrompt,
  stripImGroupPrompt,
} from "pi-protocol";
import { normalizeLoadedGoal, type Goal } from "../goal/goal-state";
import type { Message } from "@earendil-works/pi-ai";
import { projectToolResult, type ProjectableContentBlock } from "../tools/image-parts";
import { sessionPath } from "../storage/storage";
import { sessionGet, sessionRename, sessionSetUnread, sessionTouch } from "../storage/hostdb";
import { SIDE_CHAT_BOUNDARY_TEXT } from "./side-chat-boundary";
import { COMPACTION_SUMMARY_PREFIX } from "../vendor/pi-harness/compaction";
import { emitThreadEvent } from "../protocol/thread-events";
import { sendSessionsChanged } from "../protocol/stream";
import { jsonlLines } from "./jsonl-lines";
import { noteSteerRecorded } from "./steer-delivery";
import {
  getModels,
  makeSessionAffinityHeaders,
} from "../model/model-catalog";
import { stripDirectiveTokens, summarizeSessionTitle } from "./session-title-summarize";
import { logAt, logErr } from "../log";
import { sanitizeRemoteForHeader, type Running, type RemoteTarget, type UIMessage } from "../types";
import {
  LEGACY_TODO_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  normalizeLegacyTaskState,
  type TaskState,
} from "../todo/todo-state";

/** 压缩检查点行（与模型上下文的投射解耦：恢复端只需要最后一条） */
export type CompactionRow = {
  seq: number;
  summary: string;
  /** 压缩前的估计上下文 token 数 */
  tokensBefore: number;
  /** 检查点覆盖到的最后一条行的 seq：其后的消息行构成压缩后保留上下文 */
  throughSeq: number;
  createdAt: string;
  /** 不透明扩展位：generation 计数器与 strategy 藏在这里（PI-Desktop 同设计） */
  details?: unknown;
  /** 辅助会话从父会话继承的检查点：模型上下文仍生效，UI 投影跳过 */
  hidden?: true;
};

/** 检查点的来源策略：普通摘要 / 摘要失败兜底 / 会话交接。
 *  交接（handoff）复用同一 checkpoint 行承载"新会话的初始上下文"，UI 据此
 *  把分隔线渲染成交接卡而不是"上下文已压缩"，缓存统计也要把它排除在
 *  "压缩后首轮重建"的启发式之外（见 contextInfoFrom）。 */
export type CompactionStrategy = "summary" | "fresh_window" | "handoff";

/** details.strategy 的宽松规整：未知/缺省按普通摘要（旧行全部是摘要）。 */
export function compactionStrategyOf(details: unknown): CompactionStrategy {
  const strategy = (details as { strategy?: unknown } | null | undefined)
    ?.strategy;
  return strategy === "fresh_window" || strategy === "handoff"
    ? strategy
    : "summary";
}

/** details.handoffFrom 的读取：交接来源（会话 id + 标题），非交接/畸形返回
 *  undefined。标题是交接时刻的快照，源会话后来改名不影响这里。 */
export function handoffFromOf(
  details: unknown,
): { sessionId: string; title: string } | undefined {
  const raw = (details as { handoffFrom?: unknown } | null | undefined)
    ?.handoffFrom;
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as { sessionId?: unknown; title?: unknown };
  return typeof value.sessionId === "string" && typeof value.title === "string"
    ? { sessionId: value.sessionId, title: value.title }
    : undefined;
}

/** 每轮权威工时行（不占 seq，与 queue_state 同款事件溯源）。
 *  anchorSeq = 本轮首条 user 消息行的 seq（前端投影 id = `pi-msg:${anchorSeq}`，
 *  与轮次键同值）。只记已完成/已中止的轮；运行中的轮由前端本地时钟显示。 */
export type TurnTimingRow = {
  anchorSeq: number;
  startedAt: number;
  /** 首个 assistant 内容到达时刻：前端耗时起点（缺省 = 旧记录，回落到 startedAt） */
  firstResponseAt?: number;
  endedAt: number;
  /** Stop / 「立即发送」中止的轮 */
  interrupted?: boolean;
};

/**
 * 目标完成验收时间线行（占 seq，与消息/压缩共用单调号段）。
 *
 * 为什么占 seq：snapshot 要把它和消息一样按 seq 归并/增量下发，前端也需要稳定
 * 的消息 id；不占 seq 的 turn_timing 只做元数据，无法在消息流里定位一条分隔线。
 * anchorSeq 指向触发验收的 assistant 消息 seq（兼容旧消费方按锚点定位）。
 */
export type GoalVerificationRow = {
  seq: number;
  goalId: string;
  iteration: number;
  anchorSeq: number;
  status: "passed" | "notSatisfied" | "failedOpen" | "cancelled";
  passed: boolean;
  reason: string;
  nextAction?: string;
  verifierModel?: string;
  tokensUsed?: number;
  at: number;
};

/* --------------------- 内容块形状归一（畸形块的唯一闸口） ---------------------
 * 一条 {type:"text"}（text 缺失，JSON 里就是没有这个键）的块会毒死整条会话：
 * 它一旦进了 state.messages，每次请求前的上下文估算（pi-ai estimate.js 的
 * block.text.length）就抛 TypeError，模型请求根本发不出去；历史重建路径上的
 * block.text.trim() 同理，一条脏行让 get_history 整个失败。JSON.stringify 会把
 * undefined 字段直接抹掉，所以脏块一旦落盘，文件里看起来只是"少了个字段"，
 * 事后极难定位。
 *
 * 归一化放在三个点各过一遍（都是幂等的）：
 *   1. 落盘前（persist）——脏块从此不写进文件；
 *   2. 读回重建前（scanTranscript）——存量脏数据照样能打开；
 *   3. 恢复模型上下文前（projectRestoreContext）——旧会话续聊不被毒。
 */

/** 占位文本：说明发生了什么、当前能否继续，不编造内容 */
const MALFORMED_BLOCK_NOTE =
  "[malformed content block: this block was missing its required field and has been " +
  "repaired during session load. Treat it as no output; the underlying tool result was lost.]";

type AnyBlock = { type?: unknown } & Record<string, unknown>;

/** 单个块的形状校验：合法的原样返回，非法的换成可读的 text 块或丢弃 */
function normalizeBlock(block: AnyBlock): AnyBlock | null {
  if (!block || typeof block !== "object") return null;
  switch (block.type) {
    case "text":
      return typeof block.text === "string"
        ? block
        : { type: "text", text: MALFORMED_BLOCK_NOTE };
    case "thinking":
      return typeof block.thinking === "string"
        ? block
        : { type: "text", text: MALFORMED_BLOCK_NOTE };
    case "image":
      // data 缺失不会崩，但会序列化成 data:image/png;base64,undefined 发给
      // provider（必然 400），所以整块丢掉而不是补一个假图
      return typeof block.data === "string" && block.data.length > 0
        ? block
        : null;
    case "toolCall":
      return typeof block.name === "string" ? block : null;
    default:
      return block;
  }
}

/** 消息 content 归一：字符串原样；块数组逐块校验，非法块降级/丢弃。
 *  一块都没动时返回**原数组**（引用不变）——调用方据此判定「无需重建对象」，
 *  正常会话（无畸形块）因此零分配、零对象 churn。 */
export function normalizeMessageContent(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return [];
  let changed = false;
  const out: AnyBlock[] = [];
  for (const raw of content) {
    const block = normalizeBlock(raw as AnyBlock);
    if (block === null || block !== raw) changed = true;
    if (block !== null) out.push(block);
  }
  return changed ? out : content;
}

/** 消息级归一：返回新对象（不改原对象，避免污染运行中的 state.messages） */
export function normalizeMessage<T>(message: T): T {
  const msg = message as { role?: unknown; content?: unknown };
  if (!msg || typeof msg !== "object" || !("content" in msg)) return message;
  const content = normalizeMessageContent(msg.content);
  if (content === msg.content) return message;
  return { ...msg, content } as T;
}

/** 批量归一（重建/恢复入口用；幂等，形状已对的原样返回） */
export function normalizeMessages<T>(messages: readonly T[]): T[] {
  return messages.map((m) => normalizeMessage(m));
}

/**
 * 一次模型切换（转录 model_change 行，文件序）。
 * `afterSeq` = 写入该行时已存在的最大转录 seq（消息行与检查点行共用号段）：
 * 快照据此把「已切换到 X」分隔线插到切换发生位置；null = 切换发生在任何
 * 消息之前（初始选择，不渲染分隔线）。
 */
export type ModelChangeRow = {
  provider: string;
  modelId: string;
  timestamp: number;
  afterSeq: number | null;
};

/** 转录文件一次遍历的结果（迭代 4：消息行与压缩检查点行同遍分流，
 * get_history 不再读两遍文件；M2：挂起交互行配对出未结算清单，§4） */
export type TranscriptScan = {
  messages: {
    seq: number;
    ui: UIMessage | null;
    agent: Message;
    /** 辅助会话继承的父历史：模型上下文可见，UI 投影跳过 */
    hidden?: true;
  }[];
  /** header 首行的会话类型/父会话（辅助会话自愈索引用；普通会话为空对象） */
  header: { kind?: string; parentSession?: string };
  compactions: CompactionRow[];
  /** 未结算挂起交互（发起行 − 结算行，按发起顺序）；重启/驱逐后回放挂起卡的事实源 */
  pending: PendingInteraction[];
  /** §6 M4 回放结果（对齐上游 getSessionContextSettings）：转录设定行的
   *  last-wins 值；null = 无行（旧会话回落 SQLite 偏好镜像/全局选择） */
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
  /** 最后一次 session_info 行的 name（"" = 显式清名）；null = 从未命名 */
  name: string | null;
  /** 模型切换事件（文件序；连续重复选择已折叠，切完尚未发消息的尾部切换
   *  与同一消息边界前的多次切换已收敛）；分隔线渲染用 */
  modelChanges: ModelChangeRow[];
  /** 每轮权威工时（按 anchorSeq last-wins；分页快照按窗口过滤后下发） */
  turnTimings: TurnTimingRow[];
  /** 目标完成验收时间线（占 seq，按 seq 升序；用于会话内验证分隔线） */
  goalVerifications: GoalVerificationRow[];
  /** 最后一条运行账本行（last-wins；null = 旧会话或从未记录） */
  runState: RunStateRow | null;
  /** 任务清单快照（todos 行，last-wins；null = 旧会话还没有该行） */
  todos: TaskState | null;
  /**
   * 旧形态清单快照（6 action 的 todo 工具结果，last-wins；null = 没有旧记录）。
   * 恢复时的 legacy 迁移直接用它，不必为迁移再读一遍转录。
   */
  legacyTodos: TaskState | null;
};

/**
 * 按 interactionId 读原始 pending_interaction 行（已结算也可读）。
 * Inbox 详情用：挂起卡结算后 scanTranscript.pending 会配对移除，但原始行仍在，
 * 历史审阅需要它。找不到/坏行返回 undefined。
 */
export function findInteractionRow(
  sessionId: string,
  interactionId: string,
): PendingInteraction | undefined {
  const file = sessionPath(sessionId);
  if (!interactionId || !existsSync(file)) return undefined;
  try {
    for (const line of jsonlLines(file)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.type !== "pending_interaction") continue;
        const interaction = row.interaction as PendingInteraction | undefined;
        if (interaction?.interactionId === interactionId) return interaction;
      } catch {
        // 撕裂行跳过
      }
    }
  } catch {
    // 读失败按不存在处理，Inbox 详情显示 stale
  }
  return undefined;
}

/** 最近扫描结果缓存（按文件 size+mtimeNs+ctimeNs 命中；append-only 增长走
 *  增量续读，只解析新增字节，不再整份重扫）。
 *
 *  为什么需要增量：50 个会话并发时每轮会多次 persist + thread_snapshot，整份
 *  5MB+ 转录反复 JSON.parse 是 sidecar CPU/RSS 峰值的大头。文件 append 后若
 *  同 inode、只增长、头尾哨兵与上次一致且上次以换行结尾，就只读旧偏移之后
 *  的新字节；任何截断/重写/撕裂尾/哨兵不匹配都回退全量扫描。
 *
 *  内存边界：缓存对象按源文件大小计预算（总量 ≤ 40MB、最多 8 个）+ 30s
 *  绝对 TTL 过期释放（命中不续期）。返回的 TranscriptScan 顶层与消息行浅冻结，
 *  调用方只读消费；把消息对象交给活跃 agent 原地改写的路径（resolveSession）
 *  必须先摘缓存，见 invalidateTranscriptScanCache。 */
const SCAN_CACHE_LIMIT = 8;
const SCAN_CACHE_TTL_MS = 30_000;
const SCAN_CACHE_MAX_SOURCE_BYTES = 40 * 1024 * 1024;
/** 单次增量最多续读的字节数；超过直接全量（防止异常大追加拖长单次扫描） */
const SCAN_DELTA_MAX_BYTES = 8 * 1024 * 1024;
const SCAN_SENTINEL_BYTES = 128;
type TranscriptScanSignature = {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
};
type TranscriptMessageRow = TranscriptScan["messages"][number];

/** 扫描的可变原始状态（增量续读在此基础上追加；对外只暴露冻结快照） */
type RawScanState = {
  header: { kind?: string; parentSession?: string };
  bySeq: Map<number, { ui: UIMessage | null; agent: Message; hidden?: true }>;
  messages: readonly TranscriptMessageRow[];
  maxMessageSeq: number | null;
  compactions: CompactionRow[];
  pendingById: Map<string, PendingInteraction>;
  rawModelChanges: ModelChangeRow[];
  turnTimingsByAnchor: Map<number, TurnTimingRow>;
  goalVerifications: GoalVerificationRow[];
  model: TranscriptScan["model"];
  thinkingLevel: string | null;
  name: string | null;
  runState: RunStateRow | null;
  todos: TaskState | null;
  legacyTodos: TaskState | null;
  lastSeq: number | null;
};

function emptyRawScanState(): RawScanState {
  return {
    header: {},
    bySeq: new Map(),
    messages: Object.freeze([]),
    maxMessageSeq: null,
    compactions: [],
    pendingById: new Map(),
    rawModelChanges: [],
    turnTimingsByAnchor: new Map(),
    goalVerifications: [],
    model: null,
    thinkingLevel: null,
    name: null,
    runState: null,
    todos: null,
    legacyTodos: null,
    lastSeq: null,
  };
}

type ScanCacheEntry = TranscriptScanSignature & {
  scan: TranscriptScan;
  state: RawScanState;
  sourceBytes: number;
  headSentinel: Buffer;
  tailSentinel: Buffer;
  endsWithNewline: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};
const scanCache = new Map<string, ScanCacheEntry>();
let scanCacheSourceBytes = 0;

function dropScanCacheEntry(file: string): void {
  const entry = scanCache.get(file);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  scanCache.delete(file);
  scanCacheSourceBytes = Math.max(0, scanCacheSourceBytes - entry.sourceBytes);
}

function armScanCacheTtl(file: string, entry: ScanCacheEntry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    // 只在还是同一个条目时摘除（期间可能被替换）
    if (scanCache.get(file) === entry) dropScanCacheEntry(file);
  }, SCAN_CACHE_TTL_MS);
  entry.timer.unref?.();
}

/** 从缓存摘除某个会话的扫描结果。live agent 会原地改消息对象（microcompact /
 *  model-anomaly / 截断增强），拿到 scan.messages 交给 agent 前必须先摘缓存，
 *  否则缓存里的嵌套 agent 对象会被同步改脏，后续快照/上下文读到与磁盘不一致
 *  的内容。 */
export function invalidateTranscriptScanCache(sessionId: string): void {
  dropScanCacheEntry(sessionPath(sessionId));
}

function emptyTranscriptScan(): TranscriptScan {
  return {
    messages: [],
    compactions: [],
    pending: [],
    model: null,
    thinkingLevel: null,
    name: null,
    modelChanges: [],
    turnTimings: [],
    goalVerifications: [],
    runState: null,
    todos: null,
    legacyTodos: null,
    header: {},
  };
}

/** 规整一条 goal_verification 行；形状不符返回 undefined（旧端/坏行忽略） */
function normalizeGoalVerificationRow(row: any): GoalVerificationRow | undefined {
  if (!row || typeof row !== "object") return undefined;
  if (
    typeof row.seq !== "number" ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 0 ||
    typeof row.goalId !== "string" ||
    !row.goalId
  ) {
    return undefined;
  }
  if (
    typeof row.iteration !== "number" ||
    !Number.isSafeInteger(row.iteration) ||
    row.iteration < 1
  ) {
    return undefined;
  }
  if (
    row.status !== "passed" &&
    row.status !== "notSatisfied" &&
    row.status !== "failedOpen" &&
    row.status !== "cancelled"
  ) {
    return undefined;
  }
  if (typeof row.passed !== "boolean" || typeof row.reason !== "string") return undefined;
  if (typeof row.at !== "number" || !Number.isFinite(row.at)) return undefined;
  const anchorSeq =
    typeof row.anchorSeq === "number" &&
    Number.isSafeInteger(row.anchorSeq) &&
    row.anchorSeq >= 0
      ? row.anchorSeq
      : row.seq > 0
        ? row.seq - 1
        : 0;
  return {
    seq: row.seq,
    goalId: row.goalId,
    iteration: row.iteration,
    anchorSeq,
    status: row.status,
    passed: row.passed,
    reason: row.reason,
    ...(typeof row.nextAction === "string" && row.nextAction
      ? { nextAction: row.nextAction }
      : {}),
    ...(typeof row.verifierModel === "string" && row.verifierModel
      ? { verifierModel: row.verifierModel }
      : {}),
    ...(typeof row.tokensUsed === "number" &&
    Number.isFinite(row.tokensUsed) &&
    row.tokensUsed >= 0
      ? { tokensUsed: Math.floor(row.tokensUsed) }
      : {}),
    at: row.at,
  };
}

/** 解析一行 JSONL 并并入原始扫描状态；撕裂/坏行静默跳过（与旧全量扫描同口径）。
 *  run_state 必须核对 sessionId：转录被复制/合并（分叉、人工修复、旧 bug 残留）
 *  时，别的会话的账本行绝不能让本会话打开时被判定成「有可恢复的崩溃轮」。 */
function applyTranscriptRow(state: RawScanState, row: any, sessionId: string): void {
  if (row?.type === "header") {
    // header 首行的会话类型/父会话：辅助会话索引行自愈的事实源
    if (typeof row.kind === "string" && row.kind) state.header.kind = row.kind;
    if (typeof row.parentSession === "string" && row.parentSession)
      state.header.parentSession = row.parentSession;
    return;
  }
  if (row?.type === "pending_interaction") {
    const it = row.interaction as PendingInteraction | undefined;
    if (it && typeof it.interactionId === "string" && typeof it.kind === "string") {
      state.pendingById.set(it.interactionId, it);
    }
    return;
  }
  if (row?.type === "interaction_resolved") {
    if (typeof row.interactionId === "string") {
      state.pendingById.delete(row.interactionId);
    }
    return;
  }
  // 上下文设定行（§6 M4）：last-wins 回放；形状不符的旧行/坏行忽略。
  // 同时按文件序留存切换事件：连续重复选择同一模型不重复出分隔线。
  if (row?.type === "model_change") {
    if (typeof row.provider === "string" && typeof row.modelId === "string") {
      const changed =
        state.model === null ||
        state.model.provider !== row.provider ||
        state.model.modelId !== row.modelId;
      if (changed) {
        state.rawModelChanges.push({
          provider: row.provider,
          modelId: row.modelId,
          timestamp: Date.parse(row.timestamp) || 0,
          afterSeq: state.lastSeq,
        });
      }
      state.model = { provider: row.provider, modelId: row.modelId };
    }
    return;
  }
  if (row?.type === "thinking_level_change") {
    if (typeof row.thinkingLevel === "string") state.thinkingLevel = row.thinkingLevel;
    return;
  }
  if (row?.type === "session_info") {
    if (typeof row.name === "string") state.name = row.name;
    return;
  }
  // 轮工时行（不占 seq）：按 anchorSeq last-wins；形状不符的坏行忽略。
  if (row?.type === "turn_timing") {
    if (
      typeof row.anchorSeq === "number" &&
      typeof row.startedAt === "number" &&
      typeof row.endedAt === "number"
    ) {
      state.turnTimingsByAnchor.set(row.anchorSeq, {
        anchorSeq: row.anchorSeq,
        startedAt: row.startedAt,
        ...(typeof row.firstResponseAt === "number"
          ? { firstResponseAt: row.firstResponseAt }
          : {}),
        endedAt: row.endedAt,
        ...(row.interrupted === true ? { interrupted: true } : {}),
      });
    }
    return;
  }
  // 任务清单快照（不占 seq）：last-wins；旧形态/坏行由 normalizeLegacyTaskState 过滤。
  if (row?.type === "todos") {
    const next = normalizeLegacyTaskState(row);
    if (next) state.todos = next;
    return;
  }
  // 运行账本行（不占 seq）：last-wins；形状不符的坏行忽略。
  if (row?.type === "run_state") {
    if (
      row.sessionId === sessionId &&
      typeof row.v === "number" &&
      row.v >= 1 &&
      typeof row.sessionId === "string" &&
      typeof row.runId === "string" &&
      typeof row.phase === "string" &&
      typeof row.step === "number" &&
      typeof row.restarts === "number" &&
      typeof row.startedAt === "number" &&
      typeof row.updatedAt === "number"
    ) {
      state.runState = row as RunStateRow;
    }
    return;
  }
  // 目标完成验收行（占 seq）：按文件序累积，畸形行忽略。
  if (row?.type === "goal_verification") {
    const parsed = normalizeGoalVerificationRow(row);
    if (parsed) {
      state.goalVerifications.push(parsed);
      state.lastSeq =
        state.lastSeq === null ? parsed.seq : Math.max(state.lastSeq, parsed.seq);
    }
    return;
  }
  if (typeof row?.seq !== "number") return;
  state.lastSeq = state.lastSeq === null ? row.seq : Math.max(state.lastSeq, row.seq);
  if (row.type === "message" && row.agent) {
    state.bySeq.set(row.seq, {
      ui: row.ui ?? null,
      agent: normalizeMessage(row.agent),
      ...(row.hidden === true ? { hidden: true as const } : {}),
    });
  } else if (
    row.type === "compaction" &&
    typeof row.summary === "string" &&
    typeof row.throughSeq === "number"
  ) {
    state.compactions.push(row as CompactionRow);
  }
}

/** 旧形态清单快照（6 action 的 todo 工具结果）：迁移不必再读一遍转录 */
function updateLegacyTodosFromRow(
  state: RawScanState,
  row: { agent: Message; hidden?: true },
): void {
  if (row.hidden === true) return;
  const msg = row.agent as {
    role?: string;
    toolName?: string;
    details?: unknown;
  };
  if (msg?.role !== "toolResult") return;
  if (
    msg.toolName !== LEGACY_TODO_TOOL_NAME &&
    msg.toolName !== TODO_WRITE_TOOL_NAME
  ) {
    return;
  }
  const legacy = normalizeLegacyTaskState(msg.details);
  if (legacy) state.legacyTodos = legacy;
}

function freezeMessageRow(row: TranscriptMessageRow): TranscriptMessageRow {
  return Object.freeze(row) as TranscriptMessageRow;
}

/** 由原始状态构建冻结快照（messages 数组只在有新消息时重建，其余增量复用旧行对象） */
function buildFrozenScan(state: RawScanState): TranscriptScan {
  const messages = state.messages as TranscriptMessageRow[];
  // 只有切换后真正发过消息，切换才算一次可见的分隔：切完还没发的尾部分切换
  // 不渲染（用户可能只是在试模型）；同一「下一条消息」之前的连续切换只留最后
  // 一次（A→B→C 后直接发送时，B 没有处理过任何消息）。
  const nextMessageSeqAfter = (seq: number): number | null => {
    let lo = 0;
    let hi = messages.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (messages[mid]!.seq <= seq) lo = mid + 1;
      else hi = mid;
    }
    return lo < messages.length ? messages[lo]!.seq : null;
  };
  const visibleModelChanges: ModelChangeRow[] = [];
  let lastBoundary: number | null = null;
  for (const change of state.rawModelChanges) {
    // 初始选择（任何消息之前）不渲染
    if (change.afterSeq === null) continue;
    const boundary = nextMessageSeqAfter(change.afterSeq);
    if (boundary === null) continue;
    if (boundary === lastBoundary && visibleModelChanges.length > 0) {
      visibleModelChanges[visibleModelChanges.length - 1] = change;
    } else {
      visibleModelChanges.push(change);
      lastBoundary = boundary;
    }
  }
  const pending = [...state.pendingById.values()];
  const compactions = state.compactions.slice();
  const turnTimings = [...state.turnTimingsByAnchor.values()].sort(
    (a, b) => a.anchorSeq - b.anchorSeq,
  );
  const goalVerifications = state.goalVerifications
    .slice()
    .sort((a, b) => a.seq - b.seq);
  const header = { ...state.header };
  const result: TranscriptScan = {
    messages,
    compactions,
    pending,
    model: state.model ? { ...state.model } : null,
    thinkingLevel: state.thinkingLevel,
    name: state.name,
    modelChanges: visibleModelChanges,
    turnTimings,
    goalVerifications,
    runState: state.runState,
    todos: state.todos,
    legacyTodos: state.legacyTodos,
    header,
  };
  // 浅冻结：调用方只读消费；嵌套 agent/content 不深冻（resolveSession 会把恢复
  // 出的消息直接装进活跃 agent state，microcompact / model-anomaly 会原地改）。
  Object.freeze(compactions);
  Object.freeze(pending);
  Object.freeze(visibleModelChanges);
  Object.freeze(turnTimings);
  Object.freeze(goalVerifications);
  Object.freeze(header);
  return Object.freeze(result) as TranscriptScan;
}

function readSentinel(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const read = readSync(fd, buf, 0, length, position);
  return read === length ? buf : buf.subarray(0, Math.max(0, read));
}

function readFileMeta(file: string, size: number): {
  headSentinel: Buffer;
  tailSentinel: Buffer;
  endsWithNewline: boolean;
} {
  const fd = openSync(file, "r");
  try {
    const headLen = Math.min(SCAN_SENTINEL_BYTES, size);
    const tailLen = Math.min(SCAN_SENTINEL_BYTES, size);
    const headSentinel = readSentinel(fd, 0, headLen);
    const tailSentinel = readSentinel(fd, size - tailLen, tailLen);
    const endsWithNewline = size > 0 && tailSentinel.length > 0 && tailSentinel[tailSentinel.length - 1] === 0x0a;
    return { headSentinel, tailSentinel, endsWithNewline };
  } finally {
    closeSync(fd);
  }
}

/** 把扫描结果放进缓存（替换旧条目并按字节预算/LRU 驱逐） */
function storeScanCache(
  file: string,
  signature: TranscriptScanSignature,
  scan: TranscriptScan,
  state: RawScanState,
  meta: { headSentinel: Buffer; tailSentinel: Buffer; endsWithNewline: boolean },
): void {
  const sourceBytes = Number(signature.size);
  dropScanCacheEntry(file);
  if (sourceBytes > SCAN_CACHE_MAX_SOURCE_BYTES) return;
  while (
    scanCache.size >= SCAN_CACHE_LIMIT ||
    (scanCache.size > 0 &&
      scanCacheSourceBytes + sourceBytes > SCAN_CACHE_MAX_SOURCE_BYTES)
  ) {
    const oldest = scanCache.keys().next().value;
    if (typeof oldest !== "string") break;
    dropScanCacheEntry(oldest);
  }
  const entry: ScanCacheEntry = {
    ...signature,
    scan,
    state,
    sourceBytes,
    ...meta,
    timer: null,
  };
  scanCache.set(file, entry);
  scanCacheSourceBytes += sourceBytes;
  armScanCacheTtl(file, entry);
}

function parseLineSafe(line: string): any | undefined {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** 单遍扫描 JSONL：撕裂尾行容忍；消息行按 seq 去重（保留最后一次出现）
 * 并按 seq 排序——旧版持久化 bug 会把同一批消息重复 append，避免历史
 * 重建/会话恢复携带重复消息；未知行类型/缺 seq 跳过，向前兼容。
 * 交互行不占 seq 号段（queue_state 同款），在 seq 门槛前先分流配对。 */
export function scanTranscript(sessionId: string): TranscriptScan {
  const file = sessionPath(sessionId);
  const scanStartedAt = Date.now();
  let signature: TranscriptScanSignature;
  try {
    const st = statSync(file, { bigint: true });
    signature = {
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      ino: st.ino,
    };
  } catch {
    // 文件被删/不可读：同时释放可能残留的旧扫描对象
    dropScanCacheEntry(file);
    return emptyTranscriptScan();
  }
  const cached = scanCache.get(file);
  if (
    cached &&
    cached.size === signature.size &&
    cached.mtimeNs === signature.mtimeNs &&
    cached.ctimeNs === signature.ctimeNs
  ) {
    // LRU touch；TTL 从入库时算绝对过期，不因命中续期
    scanCache.delete(file);
    scanCache.set(file, cached);
    return cached.scan;
  }

  // append-only 增量快路径：同 inode、只增长、旧文件以换行结尾、头尾哨兵一致
  const oldSize = cached ? Number(cached.size) : 0;
  const newSize = Number(signature.size);
  if (
    cached &&
    cached.ino === signature.ino &&
    newSize > oldSize &&
    oldSize > 0 &&
    newSize <= SCAN_CACHE_MAX_SOURCE_BYTES &&
    newSize - oldSize <= SCAN_DELTA_MAX_BYTES &&
    cached.endsWithNewline
  ) {
    let canIncremental = false;
    let deltaText = "";
    try {
      const headLen = Math.min(SCAN_SENTINEL_BYTES, oldSize);
      const tailLen = Math.min(SCAN_SENTINEL_BYTES, oldSize);
      const fd = openSync(file, "r");
      try {
        const head = readSentinel(fd, 0, headLen);
        const tail = readSentinel(fd, oldSize - tailLen, tailLen);
        if (
          head.length === cached.headSentinel.length &&
          head.equals(cached.headSentinel) &&
          tail.length === cached.tailSentinel.length &&
          tail.equals(cached.tailSentinel)
        ) {
          const delta = Buffer.alloc(newSize - oldSize);
          const read = readSync(fd, delta, 0, delta.length, oldSize);
          if (read === delta.length) {
            deltaText = delta.toString("utf8");
            canIncremental = true;
          }
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      canIncremental = false;
    }
    if (canIncremental) {
      // 先把新增行解析出来并确认消息 seq 严格递增（无重复/回退），满足才应用；
      // 否则回退全量（旧版重复 append 或截断重写都落在这里）。
      const parsedRows: any[] = [];
      let messageSeqOk = true;
      let lastNewSeq = cached.state.maxMessageSeq ?? -1;
      let start = 0;
      while (start < deltaText.length) {
        let end = deltaText.indexOf("\n", start);
        if (end < 0) end = deltaText.length;
        const line = deltaText.slice(start, end).trim();
        start = end + 1;
        const row = parseLineSafe(line);
        if (row === undefined) continue;
        if (row?.type === "message" && row.agent && typeof row.seq === "number") {
          if (cached.state.bySeq.has(row.seq) || row.seq <= lastNewSeq) {
            messageSeqOk = false;
            break;
          }
          lastNewSeq = row.seq;
        }
        parsedRows.push(row);
      }
      if (messageSeqOk) {
        const state = cached.state;
        const newMessageRows: TranscriptMessageRow[] = [];
        for (const row of parsedRows) {
          applyTranscriptRow(state, row, sessionId);
          if (row?.type === "message" && row.agent && typeof row.seq === "number") {
            const stored = state.bySeq.get(row.seq)!;
            updateLegacyTodosFromRow(state, stored);
            const frozenRow = freezeMessageRow({ seq: row.seq, ...stored });
            newMessageRows.push(frozenRow);
          }
        }
        if (newMessageRows.length > 0) {
          state.maxMessageSeq = newMessageRows[newMessageRows.length - 1]!.seq;
          state.messages = Object.freeze([
            ...(state.messages as TranscriptMessageRow[]),
            ...newMessageRows,
          ]);
        }
        const frozen = buildFrozenScan(state);
        let meta: { headSentinel: Buffer; tailSentinel: Buffer; endsWithNewline: boolean };
        try {
          meta = readFileMeta(file, newSize);
        } catch {
          dropScanCacheEntry(file);
          return frozen;
        }
        storeScanCache(file, signature, frozen, state, meta);
        if ((process.env.KOVA_LOG_LEVEL ?? "").toLowerCase() === "debug") {
          logAt(
            "event",
            `[scan] ${sessionId} ${Date.now() - scanStartedAt}ms bytes=${newSize} messages=${state.messages.length} cache=delta +${newSize - oldSize}B`,
          );
        }
        return frozen;
      }
    }
  }

  // 文件已变化且不能增量：释放旧扫描，再解析新内容（避免新旧两份对象并存）
  if (cached) dropScanCacheEntry(file);
  const state = emptyRawScanState();
  for (const line of jsonlLines(file)) {
    const row = parseLineSafe(line);
    if (row === undefined) continue;
    applyTranscriptRow(state, row, sessionId);
  }
  const messages = [...state.bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seq, row]) => {
      const frozenRow = freezeMessageRow({ seq, ...row });
      updateLegacyTodosFromRow(state, row);
      return frozenRow;
    });
  state.messages = Object.freeze(messages);
  state.maxMessageSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : null;
  const frozen = buildFrozenScan(state);

  const sourceBytes = Number(signature.size);
  if (sourceBytes <= SCAN_CACHE_MAX_SOURCE_BYTES) {
    let meta: { headSentinel: Buffer; tailSentinel: Buffer; endsWithNewline: boolean };
    try {
      meta = readFileMeta(file, sourceBytes);
    } catch {
      meta = {
        headSentinel: Buffer.alloc(0),
        tailSentinel: Buffer.alloc(0),
        endsWithNewline: false,
      };
    }
    storeScanCache(file, signature, frozen, state, meta);
  } else {
    dropScanCacheEntry(file);
  }
  if ((process.env.KOVA_LOG_LEVEL ?? "").toLowerCase() === "debug") {
    logAt(
      "event",
      `[scan] ${sessionId} ${Date.now() - scanStartedAt}ms bytes=${sourceBytes} messages=${messages.length} cache=miss`,
    );
  }
  return frozen;
}

/**
 * 历史分页窗（§6 rowsWindow 的对应物；游标 = 消息行 seq）：
 * beforeSeq 取「严格早于游标」的尾部 tail 条；aroundSeq 取以该 seq 为中心的
 * tail 条（全局搜索定位：命中消息居中）；两者皆缺 = 全量（旧端不破）。
 * 单遍全扫后在输出上截尾——compaction/交互行本就要求全遍，行数远小于体量。
 * hasMore = 窗口之前还有消息行；空窗 first/last 为 null。
 */
export function windowTranscriptMessages<T extends { seq: number }>(
  messages: T[],
  opts: {
    tail?: number;
    beforeSeq?: number;
    aroundSeq?: number;
    /** 分页窗起点对齐到轮首（用户消息）：桌面冷开尾窗按轮裁，不把一轮从
     *  中间切开（轮首 user 行是轮次键/折叠/时长锚点）。缺省关（旧分页调用方不变）。 */
    isTurnStart?: (message: T) => boolean;
  },
): { window: T[]; meta: HistoryWindowMeta } {
  const tail = Number.isInteger(opts.tail) ? Math.max(0, opts.tail as number) : undefined;
  const beforeSeq = Number.isInteger(opts.beforeSeq) ? (opts.beforeSeq as number) : undefined;
  const aroundSeq = Number.isInteger(opts.aroundSeq) ? (opts.aroundSeq as number) : undefined;
  if (tail === undefined && beforeSeq === undefined && aroundSeq === undefined) {
    const first = messages[0];
    const last = messages[messages.length - 1];
    return {
      window: messages,
      meta: { firstSeq: first?.seq ?? null, lastSeq: last?.seq ?? null, hasMore: false },
    };
  }
  const eligible =
    beforeSeq === undefined ? messages : messages.filter((m) => m.seq < beforeSeq);
  // aroundSeq：命中 seq 所在（或其前最近一条）消息居中——seq 可能落在无消息
  // 行的号段（设定行不占 seq），用「最后一个 < aroundSeq 的消息」做锚。
  let start = 0;
  let end = eligible.length;
  if (aroundSeq !== undefined && tail !== undefined) {
    let anchor = -1;
    for (let i = eligible.length - 1; i >= 0; i--) {
      if (eligible[i]!.seq <= aroundSeq) {
        anchor = i;
        break;
      }
    }
    const half = Math.floor(tail / 2);
    start = anchor < 0 ? 0 : Math.max(0, anchor - half);
    end = Math.min(eligible.length, start + tail);
  } else if (tail !== undefined) {
    start = Math.max(0, eligible.length - tail);
  }
  if (opts.isTurnStart && start > 0) {
    // 从窗口起点往回找到所属轮的 user 行（含轮首）；窗口起点本身已是轮首则不动。
    // 起点可能落在 assistant/toolResult/压缩分隔轮中，切开会缺轮首锚点。
    let aligned = start;
    while (aligned > 0 && !opts.isTurnStart(eligible[aligned]!)) aligned -= 1;
    if (opts.isTurnStart(eligible[aligned]!)) start = aligned;
  }
  const window = eligible.slice(start, end);
  const first = window[0];
  const last = window[window.length - 1];
  return {
    window,
    meta: {
      firstSeq: first?.seq ?? null,
      lastSeq: last?.seq ?? null,
      hasMore: eligible.length > window.length,
    },
  };
}

/** 侧栏「可恢复中断」提示的轻量读数：不全文扫转录，只从文件尾向前读
 *  `run_state` 与最后一条可见消息。run_state 每轮收尾写在文件尾（中断轮
 * 写在相位变化处），末条消息紧邻其后，64KB 通常一次就命中；遇到大 toolCall
 * 参数等跨块行时向后多读几块，4MB 封顶（超限视为旧会话/不提示）。 */
export type RunTailSnapshot = {
  runState: RunStateRow | null;
  tailRole: "user" | "assistant" | "toolResult" | "system" | null;
  /** 末条 assistant 是否带未执行/待补的 toolCall（恢复分类用） */
  tailHasToolCalls: boolean;
  /** 尾段内是否有未结算的挂起交互（审批/提问卡还在等人）。
   *  挂起态会挡住自动恢复，调用方应跳过该会话（卡片另有徽标）；
   *  尾段外的旧交互不在这里配对——挂起交互会阻塞后续消息，实际总在文件尾。 */
  pendingInteraction: boolean;
};

const RUN_TAIL_CHUNK_BYTES = 64 * 1024;
/** 有 run_state 时最多向前读 4MB（大 toolCall 参数行需要拼完整才能认末条消息） */
const RUN_TAIL_MAX_BYTES = 4 * 1024 * 1024;
/** 尾段看不到 run_state 就按「旧会话/无账本」收手：run_state 总在中断轮末尾，
 *  不向前无限翻文件（570 个历史会话 × 全文会拖慢侧栏种子）。 */
const RUN_TAIL_STATE_MAX_BYTES = 128 * 1024;
/** 尾读结果缓存（key=文件路径，按 size+mtime 失效）：一次启动/换代可能多次
 *  拉种子，会话文件没变时不重复读盘。用路径而不是 sessionId，避免不同
 *  sessions 目录（测试/切换存储根）里同 id 碰撞。 */
const RUN_TAIL_CACHE_LIMIT = 2000;
const runTailCache = new Map<
  string,
  { size: number; mtimeMs: number; snapshot: RunTailSnapshot }
>();

function hasToolCallBlocks(message: { content?: unknown } | undefined): boolean {
  return (
    Array.isArray(message?.content) &&
    message.content.some((block) => (block as { type?: string })?.type === "toolCall")
  );
}

export function readRunTail(sessionId: string): RunTailSnapshot {
  const empty: RunTailSnapshot = {
    runState: null,
    tailRole: null,
    tailHasToolCalls: false,
    pendingInteraction: false,
  };
  const file = sessionPath(sessionId);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch {
    return empty;
  }
  const cached = runTailCache.get(file);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.snapshot;
  }
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return empty;
  }
  try {
    const size = stat.size;
    let pos = size;
    /** 未消费的尾部字节（新块前插）；最后统一 Buffer 拼接再解码，
     *  避免块边界把多字节 UTF-8 字符拆成替换符。 */
    const chunks: Buffer[] = [];
    let runState: RunStateRow | null = null;
    let tailRole: RunTailSnapshot["tailRole"] = null;
    let tailHasToolCalls = false;
    const pendingIds = new Set<string>();
    while (pos > 0 && chunks.reduce((n, c) => n + c.length, 0) < RUN_TAIL_MAX_BYTES) {
      const chunkSize = Math.min(RUN_TAIL_CHUNK_BYTES, pos);
      pos -= chunkSize;
      const buf = Buffer.alloc(chunkSize);
      const read = readSync(fd, buf, 0, chunkSize, pos);
      chunks.unshift(buf.subarray(0, read));
      const text = Buffer.concat(chunks).toString("utf8");
      const lines = text.split("\n");
      // 只丢「累计缓冲的首行」：它可能从行中间开始。块边界恰好落在换行后时
      // 首行是完整的，丢掉会少解析一条（极端情况下正是最后一个 run_state）；
      // 探一下边界前 1 字节确定是否换行。
      let firstLineComplete = false;
      if (pos > 0) {
        const probe = Buffer.alloc(1);
        const probed = readSync(fd, probe, 0, 1, pos - 1);
        firstLineComplete = probed > 0 && probe[0] === 0x0a;
      }
      const start = firstLineComplete ? 0 : 1;
      for (let i = start; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        let row: {
          type?: unknown;
          agent?: { role?: unknown; content?: unknown };
          hidden?: unknown;
          runId?: unknown;
          phase?: unknown;
          updatedAt?: unknown;
          restarts?: unknown;
          interaction?: { interactionId?: unknown };
          interactionId?: unknown;
        };
        try {
          row = JSON.parse(line);
        } catch {
          continue; // 撕裂行/坏行
        }
        if (row?.type === "pending_interaction") {
          const id = row.interaction?.interactionId;
          if (typeof id === "string") pendingIds.add(id);
          continue;
        }
        if (row?.type === "interaction_resolved") {
          if (typeof row.interactionId === "string") pendingIds.delete(row.interactionId);
          continue;
        }
        if (
          row?.type === "run_state" &&
          typeof row.runId === "string" &&
          typeof row.phase === "string" &&
          typeof row.updatedAt === "number" &&
          typeof row.restarts === "number"
        ) {
          runState = row as unknown as RunStateRow;
          continue;
        }
        if (row?.type === "message" && row.hidden !== true) {
          const agent = row.agent;
          const role = agent?.role;
          if (role === "user" || role === "assistant" || role === "toolResult" || role === "system") {
            tailRole = role;
            tailHasToolCalls =
              role === "assistant" ? hasToolCallBlocks(agent) : false;
          }
        }
      }
      // 两个目标都命中即可停：last-wins 已覆盖本缓冲内更晚的行
      if (runState && tailRole !== null) break;
      const buffered = chunks.reduce((n, c) => n + c.length, 0);
      if (!runState && buffered >= RUN_TAIL_STATE_MAX_BYTES) break;
    }
    const snapshot: RunTailSnapshot = {
      runState,
      tailRole,
      tailHasToolCalls,
      pendingInteraction: pendingIds.size > 0,
    };
    runTailCache.delete(file);
    runTailCache.set(file, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      snapshot,
    });
    if (runTailCache.size > RUN_TAIL_CACHE_LIMIT) {
      const oldest = runTailCache.keys().next().value;
      if (typeof oldest === "string") runTailCache.delete(oldest);
    }
    return snapshot;
  } finally {
    closeSync(fd);
  }
}

/** 从 JSONL 读全部消息行（跳过撕裂尾行；ui 可为 null；返回带 seq 供恢复端按边界过滤）。
 * 去重/排序语义见 scanTranscript。 */
export function readTranscript(
  sessionId: string,
): { seq: number; ui: UIMessage | null; agent: Message; hidden?: true }[] {
  return scanTranscript(sessionId).messages;
}

/** 读最后一条压缩检查点行（无检查点返回 undefined） */
export function readCompaction(sessionId: string): CompactionRow | undefined {
  return scanTranscript(sessionId).compactions.at(-1);
}

/** 读最后一条任务清单快照（无行返回 undefined） */
export function readTodoState(sessionId: string): TaskState | undefined {
  return scanTranscript(sessionId).todos ?? undefined;
}

/* --------------------------- 转录追加写队列 ---------------------------
 * persist 每次消息落定都会追加（toolResult 可达数 MB），同步 appendFileSync 在
 * 50 会话并发时会反复按住 sidecar 单线程事件循环。这里按文件排队：
 * - 异步调用（persist）交给 fs.promises.appendFile，在 libuv 线程池落盘；
 * - 同一文件同时到达的多笔追加在队列里合并成一次写（并发 turn 的持久化不再
 *   互相排队等同步 syscall；Windows Defender 扫描次数随之下降）；
 * - 同步追加（run_state / turn_timing / model_change 等）在队列空闲时仍立即
 *   appendFileSync（崩溃账本与测试的即时可见性不变），队列在飞/积压时排到
 *   队尾保持顺序，绝不与在飞的异步写乱序。
 */
type AppendQueue = {
  chunks: string[];
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
  /** 等待追加队列完全排空的调用方（整文件改写/关停前用） */
  idleWaiters: Array<() => void>;
  running: boolean;
};
const appendQueues = new Map<string, AppendQueue>();

function waitQueueIdle(queue: AppendQueue): Promise<void> {
  return new Promise<void>((resolve) => {
    queue.idleWaiters.push(resolve);
  });
}

function releaseIdleWaiters(queue: AppendQueue): void {
  if (queue.idleWaiters.length === 0) return;
  const waiters = queue.idleWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

async function pumpAppendQueue(file: string, queue: AppendQueue): Promise<void> {
  if (queue.running) return;
  queue.running = true;
  try {
    while (queue.chunks.length > 0) {
      const data = queue.chunks.join("");
      queue.chunks.length = 0;
      const waiters = queue.waiters.splice(0);
      try {
        await appendFile(file, data, "utf8");
        for (const waiter of waiters) waiter.resolve();
      } catch (err) {
        for (const waiter of waiters) waiter.reject(err);
        if (waiters.length === 0) {
          logErr("transcript append failed:", err);
        }
      }
    }
  } finally {
    queue.running = false;
    if (queue.chunks.length > 0) {
      void pumpAppendQueue(file, queue);
      return;
    }
    if (queue.waiters.length === 0) {
      releaseIdleWaiters(queue);
      if (appendQueues.get(file) === queue) appendQueues.delete(file);
    }
  }
}

/** 异步追加（persist 用）：返回的 Promise 在该批数据真正落盘后结算 */
export function appendTranscriptAsync(file: string, data: string): Promise<void> {
  let queue = appendQueues.get(file);
  if (!queue) {
    queue = { chunks: [], waiters: [], idleWaiters: [], running: false };
    appendQueues.set(file, queue);
  }
  queue.chunks.push(data);
  const promise = new Promise<void>((resolve, reject) => {
    queue!.waiters.push({ resolve, reject });
  });
  if (!queue.running) void pumpAppendQueue(file, queue);
  return promise;
}

/** 关停前等待所有转录追加写盘完成（同步追加可能还在队列里） */
export async function flushAllTranscriptAppends(): Promise<void> {
  // while：等待期间可能有新行入队（极端关停竞态），直到队列真正排空
  for (let guard = 0; guard < 100 && appendQueues.size > 0; guard += 1) {
    await Promise.all([...appendQueues.values()].map((queue) => waitQueueIdle(queue)));
  }
}

/** 排空某会话的追加队列后再同步执行整文件改写（truncate/header rewrite/撤行）。
 *  fn 必须是无 await 的同步函数：排空检查与改写在同一同步段内，期间新追加
 *  最多等下一轮 pump，不会落进被改写的旧内容里。 */
export async function withTranscriptFileIdle<T>(
  sessionId: string,
  fn: () => T,
): Promise<T> {
  const file = sessionPath(sessionId);
  const deadline = Date.now() + 5_000;
  for (;;) {
    const queue = appendQueues.get(file);
    if (!queue || (!queue.running && queue.chunks.length === 0 && queue.waiters.length === 0)) {
      if (queue && appendQueues.get(file) === queue) appendQueues.delete(file);
      return fn();
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      // 写盘长时间不返回（磁盘/杀软占用）时不要无限挂住截断/换目录；
      // 抛给调用方走失败回退，绝不能在半写状态下改整个文件。
      throw new Error("transcript append queue is still busy; retry shortly");
    }
    await Promise.race([
      waitQueueIdle(queue),
      new Promise<void>((resolve) => setTimeout(resolve, remaining)),
    ]);
  }
}

/** 同步追加：队列空闲时立即落盘；有在飞异步写时入队保序（调用方同步返回） */
function appendTranscriptSync(file: string, data: string): void {
  const queue = appendQueues.get(file);
  if (queue && (queue.running || queue.chunks.length > 0)) {
    queue.chunks.push(data);
    return;
  }
  appendFileSync(file, data);
}

/** 供其它模块（queue_state / pending_interaction 行）走的同队列同步追加：
 *  与 persist 的在飞异步追加严格保序，避免两类行落盘顺序颠倒。 */
export function appendTranscriptRow(sessionId: string, row: unknown): void {
  appendTranscriptSync(sessionPath(sessionId), JSON.stringify(row) + "\n");
}

/* --------------------- sessionTouch 增量合并（降频写索引） ---------------------
 * persist 在每条 assistant/toolResult 落定后都会更新索引行（updated_at /
 * message_count）；一轮里多次工具调用会把同一条 UPDATE 重复十几次，50 会话
 * 并发时在主进程 SQLite 上串行堆积。首条可见消息仍即时 await（新会话进入
 * 列表、兜底标题/预览必须在广播前就位）；其余增量按会话合并，400ms 内一次
 * 落库，轮结束（agent_end）与进程退出前显式 flush。
 */
const TOUCH_BATCH_MS = 400;
type PendingTouch = { added: number; timer: ReturnType<typeof setTimeout> | null };
const pendingTouches = new Map<string, PendingTouch>();

function scheduleTouchFlush(sessionId: string): void {
  const pending = pendingTouches.get(sessionId);
  if (!pending || pending.timer) return;
  pending.timer = setTimeout(() => {
    const cur = pendingTouches.get(sessionId);
    if (!cur) return;
    if (cur.timer) clearTimeout(cur.timer);
    pendingTouches.delete(sessionId);
    void sessionTouch(sessionId, "", "", cur.added).catch((err) => {
      logErr("sessionTouch batch flush failed:", err);
    });
  }, TOUCH_BATCH_MS);
  pending.timer.unref?.();
}

/** 合并一次 message_count 增量（非首条可见消息路径） */
export function queueSessionTouchAdded(sessionId: string, added: number): void {
  if (!sessionId || added <= 0) return;
  const pending = pendingTouches.get(sessionId) ?? { added: 0, timer: null };
  pending.added += added;
  pendingTouches.set(sessionId, pending);
  scheduleTouchFlush(sessionId);
}

/** 取出待合并的 added（不触发写库） */
export function takePendingSessionTouchAdded(sessionId: string): number {
  const pending = pendingTouches.get(sessionId);
  if (!pending) return 0;
  if (pending.timer) clearTimeout(pending.timer);
  pendingTouches.delete(sessionId);
  return pending.added;
}

/** 立即冲刷合并中的 sessionTouch（轮结束 / 关停前）；缺省刷全部 */
export async function flushPendingSessionTouches(sessionId?: string): Promise<void> {
  const ids = sessionId ? [sessionId] : [...pendingTouches.keys()];
  await Promise.all(
    ids.map(async (id) => {
      const added = takePendingSessionTouchAdded(id);
      if (added <= 0) return;
      try {
        await sessionTouch(id, "", "", added);
      } catch (err) {
        logErr("sessionTouch flush failed:", err);
      }
    }),
  );
}

/** 追加一条任务清单快照（不占 seq；last-wins）。 */
export function appendTodoRow(sessionId: string, state: TaskState): void {
  appendTranscriptSync(
    sessionPath(sessionId),
    JSON.stringify({
      type: "todos",
      tasks: state.tasks,
      nextId: state.nextId,
      updatedAt: Date.now(),
    }) + "\n",
  );
}

/** 读全部压缩检查点行（文件序） */
export function readAllCompactions(sessionId: string): CompactionRow[] {
  return scanTranscript(sessionId).compactions;
}

/** 追加一条压缩检查点行（runCompaction 落盘入口；seq 由调用方从 jsonlSeq 取） */
export function appendCompactionRow(
  sessionId: string,
  row: CompactionRow,
): void {
  appendTranscriptSync(
    sessionPath(sessionId),
    JSON.stringify({ type: "compaction", ...row }) + "\n",
  );
}

/**
 * 续跑轮的工时行解析（纯函数，便于单测）。
 *
 * 一轮 UI 轮可能由多段 dispatch 组成（goal 循环续跑、计划批准后续跑、崩溃后
 * run_resume）：只有首段落了可见 user 行、有锚点；后续段是内部注入 user 行，
 * 没有自己的锚点。这些段若各自不写行，UI 上整轮只显示首段耗时；若各自写各自
 * 的起点，扫描按 anchorSeq last-wins 又会只剩最后一段。所以续跑段**继承整段
 * 起点**（首段的锚点/派发时刻/首响时刻），写入后 last-wins 得到「首段首响 →
 * 末段收尾」的总跨度。
 *
 * 继承只对显式标记为同一 UI 轮的续跑段生效（`continuesPrior`）；普通内部注入
 * （子代理报告、自动化轮）不继承，避免把无关轮次的时长算进来。
 */
export function resolveTurnTimingRow(args: {
  /** 本轮自己落了可见 user 行时的锚点（正常用户轮） */
  ownAnchorSeq?: number;
  ownStartedAt?: number;
  ownFirstResponseAt?: number;
  /** 同一 UI 轮首段的起点（续跑段继承用） */
  priorTiming?: { anchorSeq: number; startedAt: number; firstResponseAt?: number };
  continuesPrior: boolean;
  endedAt: number;
  interrupted: boolean;
}): TurnTimingRow | null {
  const withEnd = (row: {
    anchorSeq: number;
    startedAt: number;
    firstResponseAt?: number;
  }): TurnTimingRow => ({
    ...row,
    endedAt: args.endedAt,
    ...(args.interrupted ? { interrupted: true as const } : {}),
  });
  if (args.ownAnchorSeq !== undefined) {
    if (args.ownStartedAt === undefined) return null;
    return withEnd({
      anchorSeq: args.ownAnchorSeq,
      startedAt: args.ownStartedAt,
      ...(args.ownFirstResponseAt !== undefined
        ? { firstResponseAt: args.ownFirstResponseAt }
        : {}),
    });
  }
  if (!args.continuesPrior || !args.priorTiming) return null;
  return withEnd({
    anchorSeq: args.priorTiming.anchorSeq,
    startedAt: args.priorTiming.startedAt,
    ...(args.priorTiming.firstResponseAt !== undefined
      ? { firstResponseAt: args.priorTiming.firstResponseAt }
      : {}),
  });
}

/** 追加一条轮工时行（不占 seq）：轮收尾时由 prompt-pipeline 写一次。
 *  行位置在该轮消息之后、截断点之后——truncate_session 的 cut 语义会连同它
 *  一起丢弃，重跑后由新轮重新记录。
 *  写前补换行（与 appendRunState 同款）：上一进程可能留下撕裂尾行，直接 append
 *  会把工时行粘在坏行后面一起丢掉。 */
export function appendTurnTimingRow(
  sessionId: string,
  row: TurnTimingRow,
): void {
  const file = sessionPath(sessionId);
  ensureTrailingNewline(file);
  appendTranscriptSync(file, JSON.stringify({ type: "turn_timing", ...row }) + "\n");
}

/**
 * 追加一条运行账本行（不占 seq，scanTranscript 按文件序 last-wins）。
 * fail-open：账本是恢复能力的旁路，写失败只记日志，绝不阻塞对话主链路。
 * 返回是否真的写成功——调用方据此决定能否推进内存中的 runState。
 */
export function appendRunState(sessionId: string, state: RunStateRow): boolean {
  const file = sessionPath(sessionId);
  try {
    // 会话已被删除/还没写 header：不要创建只有账本行的半截文件（会变成
    // 没有 header 的幽灵转录）。正常新会话在 resolveSession 里已写 header。
    if (!existsSync(file)) return false;
    // 上次崩溃可能留下没有换行结尾的撕裂行；直接 append 会把新行粘在坏行
    // 后面一起变成不可解析，恢复账本刚好丢掉最关键的一条。先补齐行首。
    ensureTrailingNewline(file);
    appendTranscriptSync(file, JSON.stringify(state) + "\n");
    newlineKnown.add(file);
    return true;
  } catch (err) {
    logErr("append run_state failed:", err);
    return false;
  }
}

/**
 * 队列空闲时立即同步落一条 run_state（返回 false = 队列忙，未写）。
 * 给"必须真正落盘、但绝大多数时候队列已空"的终态行用：命中时保持同步语义
 * （finish 帧之后立刻可读），队列忙才退回 {@link appendRunStateDurable} 等待。
 */
export function appendRunStateIfIdle(
  sessionId: string,
  state: RunStateRow,
): boolean {
  const queue = appendQueues.get(sessionPath(sessionId));
  if (
    queue &&
    (queue.running || queue.chunks.length > 0 || queue.waiters.length > 0)
  ) {
    return false;
  }
  return appendRunState(sessionId, state);
}

/**
 * 终态账本行（done/failed/interrupted）的落盘保证：先等在飞异步追加排空，
 * 再在同一同步段写入。返回 true = 已真正落盘（调用方可推进内存相位）。
 *
 * 为什么需要：appendTranscriptSync 在队列忙时只入队（保序），写失败发生在
 * 之后且不可观测——终态行是崩溃恢复唯一依赖的信号，不能停留在「已入队」。
 */
export async function appendRunStateDurable(
  sessionId: string,
  state: RunStateRow,
): Promise<boolean> {
  try {
    return await withTranscriptFileIdle(sessionId, () =>
      appendRunState(sessionId, state),
    );
  } catch (err) {
    logErr("append run_state durable failed:", err);
    return false;
  }
}

/** 本进程内已确认以换行结尾的文件；避免每个相位都 stat/open/read 一次。 */
const newlineKnown = new Set<string>();

/** 文件末尾不是换行时补一个；不存在/空文件/读失败交给调用方的 append 处理。 */
function ensureTrailingNewline(file: string): void {
  if (newlineKnown.has(file)) return;
  try {
    const info = statSync(file);
    if (info.size === 0) {
      newlineKnown.add(file);
      return;
    }
    const fd = openSync(file, "r");
    try {
      const last = Buffer.alloc(1);
      const read = readSync(fd, last, 0, 1, info.size - 1);
      if (read === 1 && last[0] !== 0x0a) appendTranscriptSync(file, "\n");
    } finally {
      closeSync(fd);
    }
    newlineKnown.add(file);
  } catch {
    // 文件不存在/读失败：append 自己会创建或报错
  }
}

/* ---------------- header 原地改写（换工作目录） ----------------
 * 只改首行 header 的 cwd，body 逐字节流式复制。走同目录 tmp + fsync + rename：
 * 中途失败源文件保持原样，不会留下半截 JSONL。结果保证以换行结尾——后续
 * appendFileSync 的每一行都必须从行首开始。
 */

/** header 扫描上限：超过这个长度还没换行就不是我们写的会话文件 */
const HEADER_SCAN_MAX = 1024 * 1024;
const HEADER_COPY_CHUNK = 64 * 1024;

/**
 * fs.writeSync 允许短写（返回实际写入字节数）。普通文件通常一次写完，但
 * 不能假设；循环到整块落盘，返回 0 视为异常，避免死循环。
 */
function writeAll(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw new Error("short write while rewriting transcript header");
    offset += written;
  }
}

/** 文件缺失/空文件时补一行 header（与 resolveSession 建会话时同形）。 */
function writeFreshHeader(file: string, sessionId: string, cwd: string): void {
  appendTranscriptSync(
    file,
    JSON.stringify({ type: "header", schema: 1, id: sessionId, cwd }) + "\n",
  );
}

/**
 * 读取转录 header 首行 JSON（撕裂/缺失/解析失败返回 null）。
 * readTranscriptHeaderRemote 与 header 的 kind/parentSession 自愈都走这里。
 */
function readTranscriptHeaderRow(
  sessionId: string,
): Record<string, unknown> | null {
  const file = sessionPath(sessionId);
  if (!existsSync(file)) return null;
  try {
    const readFd = openSync(file, "r");
    try {
      const stat = fstatSync(readFd);
      const head = Buffer.alloc(Math.min(HEADER_SCAN_MAX, stat.size));
      const headLen = readSync(readFd, head, 0, head.length, 0);
      const newlineAt = head.indexOf(0x0a, 0);
      if (newlineAt === -1) return null;
      return JSON.parse(head.subarray(0, newlineAt).toString("utf8")) as Record<
        string,
        unknown
      >;
    } finally {
      closeSync(readFd);
    }
  } catch {
    return null;
  }
}

/**
 * 读取转录 header 里的远程执行目标（远程项目会话；新建时写入，见 resolve.ts）。
 * 无 header / 无 remote 字段 / 解析失败一律返回 null（本地会话语义）。
 */
export function readTranscriptHeaderRemote(
  sessionId: string,
): RemoteTarget | null {
  const headRow = readTranscriptHeaderRow(sessionId);
  if (!headRow) return null;
  const remote = headRow.remote;
  if (!remote || typeof remote !== "object") return null;
  const r = remote as {
    kind?: unknown;
    host?: unknown;
    port?: unknown;
    username?: unknown;
    privateKeyPath?: unknown;
    distro?: unknown;
    user?: unknown;
  };
  if (r.kind === "wsl") {
    const distro = typeof r.distro === "string" ? r.distro.trim() : "";
    if (!distro || distro.length > 128 || /[\0\r\n]/.test(distro) || distro.startsWith("-")) {
      return null;
    }
    const user = typeof r.user === "string" && r.user.trim() ? r.user.trim() : undefined;
    if (user && (user.length > 128 || /[\0\r\n]/.test(user) || user.startsWith("-"))) {
      return null;
    }
    return { kind: "wsl", distro, ...(user ? { user } : {}) };
  }
  if (typeof r.host !== "string" || !r.host.trim()) return null;
  return {
    host: r.host,
    ...(typeof r.port === "number" ? { port: r.port } : {}),
    ...(typeof r.username === "string" && r.username.trim()
      ? { username: r.username.trim() }
      : {}),
    ...(typeof r.privateKeyPath === "string" && r.privateKeyPath.trim()
      ? { privateKeyPath: r.privateKeyPath.trim() }
      : {}),
  };
}

/**
 * 读取转录 header 里的 UHP harness 附加系统提示词。
 * 无 header / 无字段 / 解析失败返回 null；旧会话天然为空。
 */
export function readTranscriptHeaderHarnessPrompt(sessionId: string): string | null {
  const row = readTranscriptHeaderRow(sessionId);
  if (!row) return null;
  return typeof row.harnessPrompt === "string" && row.harnessPrompt.trim()
    ? row.harnessPrompt
    : null;
}

/**
 * 读取转录 header 里的会话类型与父会话（辅助会话；创建时写入，见 sessions.ts）。
 * 用途：索引行 kind 缺失（旧宿主期间创建的子会话）时按 header 自愈，见 resolve.ts。
 */
export function readTranscriptHeaderMeta(
  sessionId: string,
): { kind?: string; parentSession?: string } {
  const row = readTranscriptHeaderRow(sessionId);
  if (!row) return {};
  const kind = typeof row.kind === "string" ? row.kind : undefined;
  const parentSession =
    typeof row.parentSession === "string" ? row.parentSession : undefined;
  return {
    ...(kind ? { kind } : {}),
    ...(parentSession ? { parentSession } : {}),
  };
}

/**
 * 原子改写转录 header 的 cwd（换工作目录用）。
 * remote 可选：undefined = 保留现值（默认，展开自然携带）；null = 清除（换绑本地目录）。
 * 只认首行是合法 header 的文件；损坏文件抛错，由调用方决定是否降级
 * （DB 索引行才是 cwd 的事实源，header 仅展示/兜底）。
 */
export function rewriteTranscriptHeaderCwd(
  sessionId: string,
  cwd: string,
  remote?: RemoteTarget | null,
): void {
  const file = sessionPath(sessionId);
  if (!existsSync(file) || statSync(file).size === 0) {
    writeFreshHeader(file, sessionId, cwd);
    return;
  }

  rewriteTranscriptHeader(sessionId, "cwd", (headRow) => {
    // remote 三态：undefined = 保留现值（展开自然携带）；null = 删除字段
    //（本地换绑不能给所有 header 留 remote:null 脏数据）；对象 = 覆盖
    const nextHeader: Record<string, unknown> = { ...headRow, cwd };
    if (remote === null) delete nextHeader.remote;
    // 密码等秘密绝不落盘：header 永远只写剥离后的形状
    else if (remote !== undefined) nextHeader.remote = sanitizeRemoteForHeader(remote);
    return nextHeader;
  });
}

/**
 * 辅助会话提升为普通会话（「置顶到侧边栏」）：摘掉 header 的 kind。
 *
 * header 是 kind 的创建时事实源——resolveSession / thread_snapshot 会按它自愈
 * 索引行，只清索引行的话下次物化又被写回 side_chat、从侧栏消失。parentSession
 * 留作血缘溯源（与 fork 同形：header.parentSession 不参与任何列表过滤，只有
 * kind 才决定是不是辅助会话）。转录不存在时无事可做——没有可自愈的来源。
 */
export function clearTranscriptHeaderSideChatKind(sessionId: string): void {
  // header 本来就没带 kind（已清过 / 损坏到读不出）：扫描端同样读不到 kind、
  // 没有可自愈的来源，不必动文件——损坏的 header 也不该拦住提升
  if (!readTranscriptHeaderMeta(sessionId).kind) return;
  rewriteTranscriptHeader(sessionId, "kind", (headRow) => {
    const nextHeader: Record<string, unknown> = { ...headRow };
    delete nextHeader.kind;
    return nextHeader;
  });
}

/**
 * 原子改写转录首行 header：新 header 写进 tmp、正文逐块原样拷贝、fsync 后
 * rename 替换（换 cwd / 辅助会话提升共用；中间态不会留在会话文件里）。
 * mutate 收到解析出的 header，返回要落盘的新对象。tag 只进 tmp 文件名，便于
 * 区分是谁留下的半成品。
 */
function rewriteTranscriptHeader(
  sessionId: string,
  tag: string,
  mutate: (headRow: Record<string, unknown>) => Record<string, unknown>,
): void {
  const file = sessionPath(sessionId);
  const tmp = `${file}.${tag}-${randomUUID()}.tmp`;
  let readFd: number | undefined;
  let writeFd: number | undefined;
  try {
    readFd = openSync(file, "r");
    const stat = fstatSync(readFd);
    const head = Buffer.alloc(Math.min(HEADER_SCAN_MAX, stat.size));
    const headLen = readSync(readFd, head, 0, head.length, 0);
    const newlineAt = head.indexOf(0x0a, 0);
    if (newlineAt === -1 || newlineAt >= headLen) {
      throw new Error(`transcript has no newline-terminated header: ${sessionId}`);
    }

    let headRow: Record<string, unknown>;
    try {
      headRow = JSON.parse(head.subarray(0, newlineAt).toString("utf8"));
    } catch {
      throw new Error(`transcript header is not valid JSON: ${sessionId}`);
    }
    if (headRow?.type !== "header") {
      throw new Error(`transcript first line is not a header: ${sessionId}`);
    }

    writeFd = openSync(tmp, "w");
    // 会话文件可能含敏感内容：保留原权限（Windows 上 fchmod 无效，跳过）
    const mode = stat.mode & 0o777;
    if (process.platform !== "win32" && mode !== 0) {
      try {
        fchmodSync(writeFd, mode);
      } catch {
        /* 权限保留尽力而为，不影响内容 */
      }
    }

    const nextHeader = mutate(headRow);

    writeAll(
      writeFd,
      Buffer.from(JSON.stringify(nextHeader) + "\n", "utf8"),
    );
    const chunk = Buffer.alloc(HEADER_COPY_CHUNK);
    let position = newlineAt + 1;
    let lastByte = 0x0a;
    for (;;) {
      const read = readSync(readFd, chunk, 0, HEADER_COPY_CHUNK, position);
      if (read === 0) break;
      lastByte = chunk[read - 1] ?? lastByte;
      writeAll(writeFd, chunk.subarray(0, read));
      position += read;
    }
    // 撕裂尾行会原样保留；补一个换行，保证下次 append 从行首开始
    if (lastByte !== 0x0a) writeAll(writeFd, Buffer.from("\n", "utf8"));

    fsyncSync(writeFd);
    closeSync(writeFd);
    writeFd = undefined;
    closeSync(readFd);
    readFd = undefined;

    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* tmp 未创建或已清理 */
    }
    throw err;
  } finally {
    if (writeFd !== undefined) {
      try {
        closeSync(writeFd);
      } catch {
        /* already closed */
      }
    }
    if (readFd !== undefined) {
      try {
        closeSync(readFd);
      } catch {
        /* already closed */
      }
    }
  }
}

/* ---------------- 上下文设定行（§6 M4 上游对齐） ----------------
 * 行事件溯源、不占 seq（queue_state/pending_interaction 同款机制）：变更点
 * 追加一行，scanTranscript 单遍 last-wins 回放。timestamp 对齐上游条目字段
 * （ISO 串，读端不用，纯溯源留档）。 */

function appendSettingRow(sessionId: string, row: Record<string, unknown>): void {
  appendTranscriptSync(sessionPath(sessionId), JSON.stringify(row) + "\n");
}

/** 换模型：set_model 会话定靶时落该会话一行（与偏好投影同步；绝不广播落行——会把各会话自身选择盖成同一个） */
export function appendModelChangeRow(
  sessionId: string,
  provider: string,
  modelId: string,
): void {
  appendSettingRow(sessionId, {
    type: "model_change",
    provider,
    modelId,
    timestamp: new Date().toISOString(),
  });
}

/** 思考档位变更：set_thinking 逐驻留会话落行（档位恢复 = 行回放，替代"只有全局"） */
export function appendThinkingLevelChangeRow(
  sessionId: string,
  level: string,
): void {
  appendSettingRow(sessionId, {
    type: "thinking_level_change",
    thinkingLevel: level,
    timestamp: new Date().toISOString(),
  });
}

/* ------------------------------- goal 状态行 ------------------------------- */

/**
 * 目标状态行：每次目标变更（设定/续跑结算/暂停/完成/清除）追加一行，
 * scanTranscript 单遍 last-wins 回放。与 queue_state 同款「不占 seq 的事件溯源」
 * 形态——目标状态是派生盘面而非模型消息，不该混进消息 seq 序列。
 *
 * goal 字段可为 null（清除）。与 queue_state 不同，清除必须也落行：目标停在
 * 「已完成」和「被用户清掉」在回放上要区分得开，否则重启后 UI 会把一个早就
 * 收工的目标重新当成进行中显示。
 */
export function appendGoalStateRow(
  sessionId: string,
  goal: Goal | null,
): void {
  appendSettingRow(sessionId, {
    type: "goal_state",
    goal: goal ?? null,
    timestamp: new Date().toISOString(),
  });
}

/** 追加一条目标验收时间线行（占 seq，调用方负责取号并递增 run.jsonlSeq） */
export function appendGoalVerificationRow(
  sessionId: string,
  row: GoalVerificationRow,
): void {
  appendSettingRow(sessionId, { type: "goal_verification", ...row });
}

/**
 * 从转录回放目标状态（无行 = 无目标）。
 * 畸形行不抛：normalizeLoadedGoal 整条判废，调用方按「无目标」处理——比让一条
 * 撕裂行把整个会话恢复链带崩划算。
 */
export function readGoalState(sessionId: string): Goal | undefined {
  const file = sessionPath(sessionId);
  if (!existsSync(file)) return undefined;
  let restored: Goal | undefined;
  for (const line of jsonlLines(file)) {
    if (!line.includes('"goal_state"')) continue;
    try {
      const row = JSON.parse(line) as { type?: string; goal?: unknown };
      if (row.type !== "goal_state") continue;
      if (row.goal == null) {
        // 清除语义：null 行必须把目标清掉（与撕裂/畸形行区分开）
        restored = undefined;
        continue;
      }
      const normalized = normalizeLoadedGoal(row.goal, Date.now());
      // 能解析但形状不合法的行按「畸形行」跳过，保留上一份有效状态——不能因为
      // 末尾一条脏行把整条目标判成不存在。
      if (normalized) restored = normalized;
    } catch {
      /* 撕裂行：保留上一份有效状态 */
    }
  }
  return restored;
}

/** 会话命名行：rename 命令与智能标题共用的落盘面 */
export function appendSessionInfoRow(sessionId: string, name: string): void {
  appendSettingRow(sessionId, {
    type: "session_info",
    name,
    timestamp: new Date().toISOString(),
  });
}

/**
 * 截断后的转录 seq 下限（会话级，进程内）。
 *
 * truncate_session 删掉 transcript 尾部（重发/编辑）后，若下一个 run 仍按
 * 「文件里最后一行 seq + 1」续号，会**复用刚被删掉的轮次 seq**。前端消息 id
 * 是 `pi-msg:<seq>`、轮次键取轮首消息 id——复用会让新一轮与旧一轮同键，
 * 时长台账/折叠态把重试当成同一轮继续累加（实测：重试后「已工作」从上次
 * 的时长接着走）。截断时把下限抬到历史最高 seq + 1，后续 run 整段跳过被删
 * 号段。进程重启丢失可接受：正常路径是截断后立刻重发，同一进程内完成。
 */
const seqFloors = new Map<string, number>();

export function raiseTranscriptSeqFloor(sessionId: string, floor: number): void {
  seqFloors.set(sessionId, Math.max(seqFloors.get(sessionId) ?? 0, floor));
}

export function transcriptSeqFloor(sessionId: string): number {
  return seqFloors.get(sessionId) ?? 0;
}

/**
 * 撤回单条已落盘的转录行（按 seq，幂等；只删第一处命中）。
 *
 * 使用面很窄：**只服务「并入（steer）未获回应回收」**——注入即真实 user 行
 * 落转录，但那条轮次始终没回应用户，回收把它塞回队列重发时必须连同这条行
 * 一起撤回，否则同一内容既有气泡（已并入徽标）又在队列条，重发还再落一条
 * 同文行（前端两条同文气泡，删队列行也撤不回）。常规截断走 truncate_session
 * （它连审计与 run 驱逐一起做），这里只做单行撤回，不动 run。
 *
 * 返回被移除的消息行数（0 = 行不在文件里，调用方无需修正计数）。
 */
export function removeTranscriptRow(sessionId: string, seq: number): number {
  const file = sessionPath(sessionId);
  if (!existsSync(file)) return 0;
  const lines = readFileSync(file, "utf8").split("\n");
  const kept: string[] = [];
  let removed = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (removed === 0) {
      let rowSeq: unknown;
      try {
        rowSeq = (JSON.parse(line) as { seq?: unknown }).seq;
      } catch {
        kept.push(line); // 坏行/撕裂尾行原样保留
        continue;
      }
      if (rowSeq === seq) {
        removed = 1;
        continue;
      }
    }
    kept.push(line);
  }
  if (!removed) return 0;
  writeFileSync(file, kept.length ? kept.join("\n") + "\n" : "");
  return removed;
}

/** 改名统一入口：先落 session_info 行（转录真值），再同步索引 title 列（投影）。
 *  行在前 = 崩溃窗口内真值不落后于投影；投影缺位（hostdb 未就绪）则整体抛给调用方。 */
export async function setSessionName(sessionId: string, name: string): Promise<void> {
  appendSessionInfoRow(sessionId, name);
  await sessionRename(sessionId, name);
}

/**
 * 长度截断自动续跑的注入消息哨兵前缀（见 context.makeAutoContinueMessage）。
 * 常量与判定放 pi-protocol 契约层单源（thread_snapshot 直出不经过本文件的
 * UI 投影，桌面投影层按同一前缀过滤），这里 re-export 维持既有引用面。
 * UI 双面不可见：直播流上 user 消息本就不发 chunk；历史投影在下边 toUiMessage
 * 里按前缀返回 null（行仍落盘，ui 为 null，与 toolResult 行同机制）。
 */
export { AUTO_CONTINUE_PREFIX, isAutoContinueText };

/**
 * 「连续截断把续跑预算烧到头」的最终中止行判定：assistant 以 length 截断收场
 * 且该轮零 toolCall（agent/context.needsLengthContinuation 的同款盘面——此处
 * 不直接引用它，因为 context.ts 反向依赖本文件的哨兵常量），且下一行不是自动
 * 续跑注入。中途截断的下一行必是哨兵续跑行；预算耗尽/终局的下一行是普通
 * user 行或 EOF，天然区分。thread_snapshot 直出与 historyToUiMessages 据此补
 * 「任务已中止」标记，与直播 data-truncation-stopped chunk 同构（data-stopped
 * 的三路径同款）。
 */
export function isTruncationStoppedRow(
  row: { agent: Message },
  next?: { agent: Message },
): boolean {
  const m = row.agent as
    | { role?: string; stopReason?: string; content?: unknown }
    | undefined;
  if (!m || m.role !== "assistant" || m.stopReason !== "length") return false;
  if (!Array.isArray(m.content)) return false;
  if (
    (m.content as { type?: string }[]).some((c) => c?.type === "toolCall")
  ) {
    return false;
  }
  if (next) {
    const n = next.agent as { role?: string } | undefined;
    // 三种内部注入（auto-continue / goal / 能力提醒）同口径：它们紧跟截断行
    // 说明循环仍在继续，本轮不算"预算耗尽的最终中止"
    if (
      n?.role === "user" &&
      (isAutoContinueMessage(n) ||
        isGoalInternalMessage(n) ||
        isCapabilityReminderMessage(n) ||
        isSubagentAlertMessage(n))
    )
      return false;
  }
  return true;
}

/**
 * 并入当前轮（steer）注入消息的哨兵前缀（注入点见 prompt-pipeline.steerIntoActiveRun）。
 * 注入即真实 user 消息落转录；历史重建按前缀识别，渲染带「已并入当前回复」标记
 * （与直播排队条徽标语义一致），避免刷新后被当成普通提问。模型侧前缀自解释，
 * 与 auto-continue 同款先例。
 */
export const STEER_PREFIX = "[[queued-steer]] ";

export function isSteeredText(text: string): boolean {
  return text.startsWith(STEER_PREFIX);
}

/**
 * 用户消息 content → UIMessage parts：text 合并（原语义）+ image content 回显为
 * file part（data URL）。直播侧 composer 附件就是以 file part 进 user UIMessage
 * 的，历史重建同形——刷新前后渲染相同（「刷新后 = 直播」构造性保证）。
 * 并入当前轮（steer）的注入消息：哨兵前缀剥掉，正文照常渲染，另补
 * data-steeredNote 标记 part（前端渲染「已并入当前回复」徽标）。
 * 纯图片无文字也返回消息（parts 非空即有效）；完全无内容返回 null。
 */
function userUiParts(
  msg: Extract<Message, { role: "user" }>,
  seq?: number,
): { text: string; parts: UIMessage["parts"] } | null {
  const content =
    typeof msg.content === "string"
      ? [{ type: "text" as const, text: msg.content }]
      : msg.content;
  const parts: UIMessage["parts"] = [];
  let text = content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  const steered = isSteeredText(text);
  if (steered) text = text.slice(STEER_PREFIX.length);
  // IM 群聊发言人哨兵（[[im-group:张三]]）只给模型看：展示层剥掉，
  // 气泡里是群成员的原话（模型上下文里仍保留发言人标记）
  const imGroup = parseImGroupPrompt(text);
  if (imGroup) text = imGroup.body;
  if (text.trim()) parts.push({ type: "text", text });
  let imgSeq = 0;
  for (const c of content) {
    if (c.type !== "image") continue;
    imgSeq += 1;
    // 转录是落盘 JSON，历史行可能来自旧格式/残缺数据：mimeType 缺失兜底 png
    const mime = c.mimeType || "image/png";
    const ext = mime.split("/")[1] ?? "png";
    parts.push({
      type: "file",
      mediaType: mime,
      filename: `image-${imgSeq}.${ext === "jpeg" ? "jpg" : ext}`,
      url: `data:${mime};base64,${c.data}`,
    });
  }
  if (steered && seq !== undefined) {
    // 标记 part 不就地渲染（未注册 data UI），由 UserMessage 检测存在后
    // 在气泡上方渲染徽标（stopped-marker 同款机制）
    parts.unshift({
      type: "data-steeredNote",
      id: `steered-${seq}`,
      data: "steerRequestId" in msg && typeof msg.steerRequestId === "string"
        ? { requestId: msg.steerRequestId } : {},
    } as UIMessage["parts"][number]);
  }
  return parts.length ? { text, parts } : null;
}

/** 崩溃轮次的错误占位 part。
 *
 * 空 content 的 assistant 消息（stopReason "error"，由 setupErrorMessage 合成）
 * 以前会被 `if (!parts.length) return null` 整个丢掉：页面上什么都不渲染，
 * 刷新后连转录重建也跳过，崩溃轮次凭空消失；折叠面板里也是空的，展开什么都没有。
 * 补一个与直播流同名同形的 data-errorAttribution part（pi-transport 错误分支
 * enqueue 的就是它），两条路径共用同一个渲染出口。
 */
function assistantErrorPart(
  msg: Extract<Message, { role: "assistant" }>,
): UIMessage["parts"][number] {
  const message =
    typeof (msg as { errorMessage?: unknown }).errorMessage === "string"
      ? ((msg as { errorMessage: string }).errorMessage || "").slice(0, 600)
      : "本回合因错误中断";
  return {
    type: "data",
    name: "errorAttribution",
    id: "errorAttribution",
    data: {
      code: "turn_error",
      source: "runtime",
      retryable: false,
      message,
    },
  } as unknown as UIMessage["parts"][number];
}

/** assistant 消息的收尾标记：错误轮补占位、其余照旧；返回 parts 是否该成消息 */
function finishAssistantParts(
  parts: UIMessage["parts"],
  msg: Extract<Message, { role: "assistant" }>,
): boolean {
  // 中止的残缺回复：补「已停止」分隔线 part（与直播流 data-stopped 同构，
  // 刷新后标记不丢）
  if (msg.stopReason === "aborted") {
    parts.push({
      type: "data-stopped",
      id: "stopped",
      data: {},
    } as UIMessage["parts"][number]);
  }
  // 崩溃轮次：错误占位 part 也保证「零内容轮」仍是一条可见消息，而不是消失
  if (msg.stopReason === "error") {
    parts.push(assistantErrorPart(msg));
  }
  return parts.length > 0;
}

/** pi-ai Message -> UIMessage（ui 字段快照；转换范围：text/reasoning/用户图片） */
export function toUiMessage(msg: Message, seq: number): UIMessage | null {
  if (msg.role === "user") {
    const up = userUiParts(msg, seq);
    if (!up) return null;
    // 系统注入（续跑/目标续跑/能力提醒/agent 后台报告/停滞提醒）统一隐藏：
    // 它们是写给模型的指令，不是用户说过的话——逐项枚举漏一项就是一次气泡
    // 泄漏（goal 续跑曾在桌面投影层漏过），判定收敛到契约层单源
    if (isHiddenInjectedUserText(up.text)) return null;
    return { id: `msg-${seq}`, role: "user", parts: up.parts };
  }
  if (msg.role === "assistant") {
    const parts: UIMessage["parts"] = [];
    for (const c of msg.content) {
      if (c.type === "text" && c.text.trim()) {
        parts.push({ type: "text", text: c.text });
      } else if (c.type === "thinking" && c.thinking.trim()) {
        parts.push({ type: "reasoning", text: c.thinking, state: "done" });
      }
    }
    if (!finishAssistantParts(parts, msg)) return null;
    return { id: `msg-${seq}`, role: "assistant", parts };
  }
  return null; // toolResult 等不产生独立 UI 消息
}

/** 压缩检查点 -> data-compaction part（phase 固定 complete：历史里都是终态） */
function compactionDividerPart(row: CompactionRow) {
  const details = row.details;
  const strategy = compactionStrategyOf(details);
  const handoffFrom = handoffFromOf(details);
  return {
    type: "data-compaction",
    id: `cmp-${row.seq}`,
    data: {
      phase: "complete",
      generation:
        typeof (details as { generation?: unknown } | undefined)?.generation ===
        "number"
          ? (details as { generation: number }).generation
          : 1,
      tokensBefore: row.tokensBefore,
      summarized: strategy !== "fresh_window",
      summary: row.summary,
      // 交接连接点：前端据此渲染交接卡（来源标题 + 可展开摘要），
      // 并把「已压缩」文案换成「从上一会话交接」。普通压缩不新增字段，
      // 保持既有 data-compaction 载荷逐字节不变（fresh_window 由 summarized 表达）。
      ...(strategy === "handoff"
        ? { strategy, ...(handoffFrom ? { handoffFrom } : {}) }
        : {}),
    },
  } as UIMessage["parts"][number];
}

/**
 * 从持久化的 agent 消息重建前端历史（含工具部件，get_history 用）。
 * assistant.toolCall → `tool-${name}` part（input-available）；后续 toolResult
 * 按 toolCallId 回填 output（output-available），与 live 流的 chunk 形状一致，
 * 刷新前后渲染相同。toolCallId 匹配不到的 toolResult 直接忽略。
 * toolResult 的 image 块经共用投影 projectToolResult（image-parts.ts）重建为
 * data-image part，紧跟对应 tool part 之后——与 live 流的 chunk 顺序同构。
 *
 * compactions 提供时在消息流里重建「上下文已压缩」分隔线（刷新后 live 横幅
 * 不丢）：以 checkpoint 落盘序 cp.seq（与消息 seq 共用单调编号）分流边界后
 * 消息——seq < cp.seq 的（轮中途压缩时已在转录）越过去挂线到首条 assistant
 * 顶部（与 live 分隔线位于该轮回答气泡顶部一致）；seq >= cp.seq 的（压缩
 * checkpoint 落盘后用户新发言）绝不越过，独立分隔线消息插在它之前——与 live
 * 流（线在压缩完成瞬间出现，其后消息都在线下方）保持同构。
 */
export function historyToUiMessages(
  rows: { agent: Message; seq?: number; hidden?: true }[],
  compactions: CompactionRow[] = [],
  opts?: { reachesSessionEnd?: boolean },
): UIMessage[] {
  type ToolPart = {
    type: string;
    toolCallId: string;
    state: "input-available" | "output-available" | "output-error";
    input?: unknown;
    output?: unknown;
    errorText?: unknown;
  };
  const messages: UIMessage[] = [];
  // 与 messages 平行：每条 UI 消息源行的 jsonl seq（独立分隔线消息用 -Infinity，
  // 永远视为「边界之前」，不会再当后续检查点的宿主）
  const srcSeqs: number[] = [];
  // host 存宿主消息的 parts 数组引用（同一数组对象已随消息入列，原位 splice 即生效）：
  // toolResult 的 data-image part 要插到对应 tool part 紧邻之后，与 live chunk 顺序同构
  const openTools = new Map<string, { part: ToolPart; host: UIMessage["parts"] }>();
  for (let i = 0; i < rows.length; i++) {
    const seq = rows[i].seq ?? i;
    const msg = rows[i].agent;
    // 辅助会话继承的父历史只喂养模型，不上屏（与 live 流同一行级约定）
    if (rows[i].hidden === true) continue;
    // 目标完成验收时间线行（占 seq）：由 get_history 合并进 rows，渲染为独立分隔线消息
    if ((msg.role as string) === "goalVerification") {
      const v = msg as unknown as GoalVerificationRow;
      messages.push({
        id: `msg-${seq}`,
        role: "assistant",
        parts: [
          {
            type: "data-goal-verification",
            id: `gv-${seq}`,
            data: {
              goalId: v.goalId,
              iteration: v.iteration,
              status: v.status,
              passed: v.passed,
              reason: v.reason,
              ...(v.nextAction ? { nextAction: v.nextAction } : {}),
              ...(v.verifierModel ? { verifierModel: v.verifierModel } : {}),
              ...(v.tokensUsed !== undefined ? { tokensUsed: v.tokensUsed } : {}),
            },
          } as UIMessage["parts"][number],
        ],
        ...(Number.isFinite(v.at) ? { metadata: { createdAt: v.at } } : {}),
      });
      srcSeqs.push(seq);
      continue;
    }
    // 消息 id 用 seq 而不是行下标：分页窗（beforeSeq 往后翻）里两窗的下标都从
    // 0 起、下标 id 必撞号，seq 会话内唯一（§6）。时间戳（ms）随 metadata 下发，
    // 前端折算每轮耗时（用户行≈轮初、assistant 行≈轮末）
    const metadata = msg.timestamp !== undefined ? { createdAt: msg.timestamp } : undefined;
    if (msg.role === "user") {
      const up = userUiParts(msg, seq);
      if (!up) continue;
      // 系统注入（与 toUiMessage 同口径）：历史重建不该把它渲染成用户提问
      if (isHiddenInjectedUserText(up.text)) continue;
      messages.push({ id: `msg-${seq}`, role: "user", parts: up.parts, metadata });
      srcSeqs.push(seq);
      continue;
    }
    if (msg.role === "assistant") {
      const parts: UIMessage["parts"] = [];
      for (const c of msg.content) {
        if (c.type === "text" && c.text.trim()) {
          parts.push({ type: "text", text: c.text });
        } else if (c.type === "thinking" && c.thinking.trim()) {
          parts.push({ type: "reasoning", text: c.thinking, state: "done" });
        } else if (c.type === "toolCall") {
          const part: ToolPart = {
            type: `tool-${c.name}`,
            toolCallId: c.id,
            state: "input-available",
            input: c.arguments ?? {},
          };
          parts.push(part as UIMessage["parts"][number]);
          openTools.set(c.id, { part, host: parts });
        }
      }
      // 最终中止标记（与直播 data-truncation-stopped chunk 同构，data-stopped
      // 三路径同款）：连续截断把续跑预算烧到头的那一轮。窗口末行的下一行在
      // 窗外，仅当调用方确认窗口触及会话末尾时才允许判「无续跑」，防分页窗
      // 恰好切在截断行与哨兵行之间造成误标。
      const next = i + 1 < rows.length ? rows[i + 1] : undefined;
      if (
        (next !== undefined || opts?.reachesSessionEnd !== false) &&
        isTruncationStoppedRow(rows[i], next)
      ) {
        parts.push({
          type: "data-truncation-stopped",
          id: "truncation-stopped",
          data: {},
        } as UIMessage["parts"][number]);
      }
      if (!finishAssistantParts(parts, msg)) continue;
      messages.push({ id: `msg-${seq}`, role: "assistant", parts, metadata });
      srcSeqs.push(seq);
      continue;
    }
    if (msg.role === "toolResult") {
      const entry = openTools.get(msg.toolCallId);
      if (entry) {
        // 与 live 流共用投影：output 文本（含超限占位行）+ data-image parts 逐字同构
        const toolName = entry.part.type.startsWith("tool-")
          ? entry.part.type.slice("tool-".length)
          : undefined;
        const { output, images } = projectToolResult(
          msg.content as ProjectableContentBlock[],
          { toolCallId: msg.toolCallId, toolName },
        );
        // 落盘的 isError 与 live 流的 tool-output-error chunk 同构（前端据此
        // 置 isError）：被拒/失败的工具调用刷新后仍判失败、不渲染产物卡。
        // 转录行一直带 isError（pi 库必填字段），旧会话回放同样生效
        if (msg.isError) {
          entry.part.state = "output-error";
          entry.part.errorText = output;
        } else {
          entry.part.state = "output-available";
          entry.part.output = output;
        }
        if (images.length) {
          // part 入列时同法 cast 过，按引用找回位置（ToolPart 与 UIMessagePart 结构不互容）
          const at = entry.host.indexOf(entry.part as UIMessage["parts"][number]);
          entry.host.splice(
            at + 1,
            0,
            ...images.map(
              (img) =>
                ({
                  type: "data-image",
                  id: img.id,
                  data: img.data,
                }) as UIMessage["parts"][number],
            ),
          );
        }
      }
    }
  }

  for (const cp of compactions
    .filter((cp) => cp.hidden !== true)
    .sort((a, b) => a.seq - b.seq)) {
    const part = compactionDividerPart(cp);
    let host = -1;
    for (let j = 0; j < messages.length; j++) {
      if (srcSeqs[j] <= cp.throughSeq) continue;
      // 边界后消息按与 checkpoint 落盘序（cp.seq 与消息 seq 共用单调编号）分流：
      // - seq < cp.seq：checkpoint 落盘前已在转录（轮中途压缩的常见情形，
      //   live 线在该轮回答顶部）→ 越过 user 消息找首条 assistant 挂线
      // - seq >= cp.seq：checkpoint 落盘后新增（压缩后用户先发言）→ 线绝不
      //   越过——live 线在压缩完成瞬间出现，其后消息不可能排在线上方
      if (srcSeqs[j] >= cp.seq) break;
      if (messages[j].role === "assistant") {
        host = j;
        break;
      }
    }
    if (host >= 0) {
      messages[host].parts.unshift(part);
      continue;
    }
    let pos = messages.length;
    for (let j = 0; j < messages.length; j++) {
      if (srcSeqs[j] >= cp.seq) {
        pos = j;
        break;
      }
    }
    messages.splice(pos, 0, {
      id: `cmp-${cp.seq}`,
      role: "assistant",
      parts: [part],
    });
    srcSeqs.splice(pos, 0, -Infinity);
  }
  return messages;
}

/** 标题总结防抖：每会话只尝试一次（进程内）；手动改名后不再覆盖 */
const titleSummarized = new Set<string>();
/** 标题总结测试 seam（transcript.test 注入假实现） */
export const titleSummarizeHook: {
  fn?: typeof summarizeSessionTitle;
} = {};

/** 取消息的首个文本块（string content 或 content[] 的 text）。 */
function messageText(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  const block = message.content.find(
    (item) => (item as { type?: string } | undefined)?.type === "text",
  ) as { text?: string } | undefined;
  return block?.text ?? "";
}

/**
 * 有继承上下文的会话（辅助会话，以及提升为普通会话后的它）的标题/首条消息
 * 只看边界提醒之后的副屏消息；普通会话原样返回。
 * 继承的父历史在转录里是 hidden 行，但仍在 agent.state.messages 里，直接取
 * first user 会拿到父会话内容（标题会变成父任务标题）。判定看转录事实
 * （inheritedContext：恢复时按 hidden 行算出）而不是只看 kind——辅助会话提升后
 * kind 已清空，继承的父历史却还在。
 */
function titleScopeMessages(
  messages: readonly Message[],
  run: Pick<Running, "sessionKind" | "inheritedContext">,
): readonly Message[] {
  if (!run.inheritedContext && run.sessionKind !== "side_chat") return messages;
  // 取最后一条边界提醒：提升后的会话再开辅助会话时，转录里会带着上一层的
  // 边界（hidden 继承行），从它之后取会把上一层会话自己的消息算进标题
  let boundary = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message?.role === "user" &&
      messageText(message).includes(SIDE_CHAT_BOUNDARY_TEXT)
    ) {
      boundary = i;
      break;
    }
  }
  if (boundary >= 0) return messages.slice(boundary + 1);
  // 上下文压缩后边界提醒可能被摘要替换：跳过最后一条压缩摘要，取之后的
  // 副屏消息（否则边界缺失会退回全量消息、把父会话首条当副屏标题）。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message?.role === "user" &&
      messageText(message).startsWith(COMPACTION_SUMMARY_PREFIX)
    ) {
      return messages.slice(i + 1);
    }
  }
  // 边界与压缩摘要都找不到（极旧/异常数据）：至少不要回退到继承的父历史，
  // 从最后一条真实用户消息起取（首轮即副屏自己的消息）。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "user" && !isInjectedUserMessage(message)) {
      return messages.slice(i);
    }
  }
  return [];
}

/**
 * 首轮回复完成后异步生成智能标题（PI-Desktop triggerAutoTitleSummarization 同设计）：
 * 仅当索引标题仍是 prompt 兜底（= first_message 截断串）时触发——手动改名后
 * 标题不再等于兜底串，自然跳过；one-shot 独立请求不进会话上下文；失败静默保留
 * fallback。每会话进程内只尝试一次（防抖 Set）。
 */
export async function maybeSummarizeSessionTitle(run: Running): Promise<void> {
  if (titleSummarized.has(run.sessionId)) return;
  // 有继承上下文的会话只取边界之后的副屏消息；继承的父历史不参与标题。
  const messages = titleScopeMessages(run.agent.state.messages, run);
  // 首条真实用户消息：跳过日期/技能更新等内部注入，否则标题会取到日期提醒。
  // 同时跳过空正文（仅注释/仅引用的发送），否则后续有文字的追问永远轮不到取标题。
  const firstUser = messages.find(
    (m) =>
      m.role === "user" &&
      !isInjectedUserMessage(m) &&
      messageText(m).trim().length > 0,
  ) as Message | undefined;
  if (!firstUser) return;
  const firstText = messageText(firstUser);
  if (!firstText.trim()) return;
  // 芯片标记剥掉后再截断：兜底标题与 AI 总结输入都不带 :skill[...]{...} 噪音
  const cleanText = stripDirectiveTokens(firstText);
  const fallback = cleanText.slice(0, 60);
  const legacyFallback = firstText.slice(0, 60);

  // 标题守卫：仍是兜底串（或为空）才总结；手动改名（≠兜底串）永不覆盖。
  // 辅助会话允许把创建时的占位名「辅助会话」当作可替换标题（新会话已改为
  // 空标题，这里兼容旧数据）。手动改名会写转录 session_info 行；有显式会话名
  // 时即使名字正好是「辅助会话」也视作人工锁定。只有旧数据的占位名才需要
  // 扫转录确认，新建副屏（标题已在 persist 写兜底串）不扫。
  // 一并认旧版落盘的未剥芯片兜底串，让改动上线前的会话还能补智能标题。
  const isAutoTitlable = (title: string): boolean => {
    if (title === "" || title === fallback || title === legacyFallback) {
      return true;
    }
    return (
      // 提升为普通会话的辅助会话（kind 已清空、继承上下文还在）同样适用
      (run.inheritedContext === true || run.sessionKind === "side_chat") &&
      title === "辅助会话" &&
      scanTranscript(run.sessionId).name === null
    );
  };
  const row = await sessionGet(run.sessionId);
  if (!row) return;
  if (row.title && !isAutoTitlable(row.title)) return;

  // 首条非错误/中止的助手回复文本（错误回复生成标题会误导）
  const firstAssistant = messages.find(
    (m) =>
      m.role === "assistant" &&
      (m as { stopReason?: string }).stopReason !== "error" &&
      (m as { stopReason?: string }).stopReason !== "aborted",
  ) as Extract<Message, { role: "assistant" }> | undefined;
  const replyText = firstAssistant
    ? firstAssistant.content
        .filter(
          (c): c is { type: "text"; text: string } =>
            c.type === "text" && typeof c.text === "string",
        )
        .map((c) => c.text)
        .join("\n")
    : "";

  titleSummarized.add(run.sessionId);
  const model = run.agent.state.model;
  if (!model) return;
  const title = await (titleSummarizeHook.fn ?? summarizeSessionTitle)(
    getModels().streamSimple.bind(getModels()),
    model,
    cleanText,
    replyText || undefined,
    { headers: makeSessionAffinityHeaders(run.sessionId) },
  );
  if (!title || title === fallback) return;
  // 总结调用期间用户可能手动改名：落盘前再查一次，别覆盖人工标题。
  const latest = await sessionGet(run.sessionId);
  if (!latest || (latest.title && !isAutoTitlable(latest.title))) return;
  try {
    // 行 + 投影双写（§6 M4）：转录里的 session_info 是真值，索引 title 是投影
    await setSessionName(run.sessionId, title);
    // 与 rename_session 同事件：智能标题落盘后即刻广播，前端顶栏/侧边栏的
    // 实时标题不必等整表 reload（列表快照里的 title 只在 list() 时刷新）
    emitThreadEvent(run.sessionId, { type: "session_info_changed", name: title });
  } catch (err) {
    logErr("session title rename failed:", err);
  }
}

/** 内部注入的 user 消息（非用户原话）：日期/技能更新、自动续跑、目标续跑。
 *  这些行照常落盘进上下文，但不参与会话首条消息/标题、轮锚点与草稿判定。 */
export function isInjectedUserMessage(message: {
  role?: string;
  content?: unknown;
}): boolean {
  if (message.role !== "user") return false;
  let text = "";
  if (typeof message.content === "string") {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    const block = message.content.find(
      (item) => (item as { type?: string } | undefined)?.type === "text",
    ) as { text?: string } | undefined;
    text = block?.text ?? "";
  }
  return isHiddenInjectedUserText(text);
}

/** 把新增消息增量 append 到 JSONL，并维护索引表（经 hostdb 数据访问层）。
 * 调用时机：轮初用户消息进入 state 后先以 earlyUser 补录一条（刷新后
 * get_history 才能看到在飞轮次的用户消息——重挂只重放 assistant chunk 流，
 * 补不回这条气泡）；agent_end 收尾落其余消息。
 * seq 取 run.jsonlSeq（文件内单调，压缩后 state.messages 变短也不会撞号）；
 * run.persistedSeq 之前的 state 消息视为已入账（压缩后合成摘要头由 runCompaction
 * 一并跳过），这里只写增量。 */
export async function persist(
  run: Running,
  opts: { earlyUser?: boolean; markUnread?: boolean } = {},
): Promise<void> {
  const messages = run.agent.state.messages;
  if (messages.length <= run.persistedSeq) return;
  // 本 run 此前没有**非 system 行**落过盘 = 会话首条消息即将可见
  // （list_sessions 过滤 messageCount>0）。不能只看 persistedSeq === 0：
  // Agent 构造时会先 unshift leading system，首轮它就已是 1。逐条扫前缀，
  // 遇到第一条非 system 即停（典型是新会话首轮 O(1)，不是每轮 O(n)）。
  let wasEmpty = true;
  for (let i = 0; i < run.persistedSeq && i < messages.length; i++) {
    const role = (messages[i] as { role?: string } | undefined)?.role;
    if (role && role !== "system") {
      wasEmpty = false;
      break;
    }
  }
  const file = sessionPath(run.sessionId);
  const lines: string[] = [];
  /** 本次是否是本轮首条真实用户 prompt 落盘（steer 追加与内部注入都不算） */
  let persistedPromptLine = false;
  /** 本次真正写盘成功的并入行（append 之后才发 recorded，不能按预分配的 seq 提前宣称） */
  const recordedSteers: {
    requestId: string;
    seq: number;
    entry: NonNullable<Running["steerEntries"]>[number];
    previousSeq: number | undefined;
  }[] = [];
  // 落盘失败回滚基线：seq/轮锚点/并入行 seq 都在本条消息循环里预分配，
  // 只回 persistedSeq 会让重试的 turn_timing 锚到不存在的 seq、earlyUser
  // 的即时落库条件失真（见下方 catch）。
  const seqBefore = run.jsonlSeq;
  const turnAnchorBefore = run.turnAnchorSeq;
  for (let i = run.persistedSeq; i < messages.length; i++) {
    const agent = messages[i] as Message;
    // leading system 消息不落盘（0.99 起提示词进转录）：恢复时由
    // initialState.systemPrompt 重建并 unshift，落盘反而会让恢复链拿到
    // 过期提示词（热换只改内存首条，已落盘的旧行不会重写）
    if ((agent as { role?: string }).role === "system") continue;
    // 内部注入的 user 行（日期/技能更新、auto-continue、goal 续跑）不是用户
    // 说的话：它们可以进上下文，但不能成为轮锚点或会话首条消息/标题。
    const injectedUser = isInjectedUserMessage(agent);
    // 每条 agent 消息都落盘（含纯工具调用与 toolResult）：恢复模型上下文需要完整
    // 的 toolCall/toolResult 对，前端历史重建也需要工具部件
    const seq = run.jsonlSeq++;
    // 轮锚点：本轮首条 user 行（prompt 行）的 seq。steer 注入行晚于它落盘，
    // 不会抢锚；锚点用于轮收尾时写 turn_timing 行（见 prompt-pipeline）。
    if (run.turnAnchorSeq === undefined && (agent as { role?: string }).role === "user" && !injectedUser) {
      run.turnAnchorSeq = seq;
      persistedPromptLine = true;
    }
    // 并入（steer）注入的行登记 seq：轮末「未获回应回收」要按它把这条行从
    // 转录与内存上下文里撤回（见 reconcileUnansweredSteers）——同一内容不能
    // 既留一条气泡又回队重发。身份比较（对象引用）与 findUnansweredSteers 同款
    const steerEntry = run.steerEntries?.find((entry) => entry.message === agent);
    if (steerEntry) {
      const previousSeq = steerEntry.seq;
      steerEntry.seq = seq;
      recordedSteers.push({
        requestId: steerEntry.reqId,
        seq,
        entry: steerEntry,
        previousSeq,
      });
    }
    // 归一后再落盘：脏块（text/data 缺失）在文件里只是"少个字段"，事后无法
    // 定位，且每次请求前的上下文估算都会撞上它——绝不能写进去
    const safe = normalizeMessage(agent);
    const ui = toUiMessage(safe, seq);
    lines.push(JSON.stringify({ type: "message", seq, ui, agent: safe }));
  }
  // 先同步预占 persistedSeq 再 await 异步落盘：persist 可能被并发调用
  // （Stop 补录 prompt 是 void fire-and-forget，可能与轮末 persist 重叠）；
  // 若等写完才推进，第二笔会把同一批消息再写一遍（重复 seq 行）。
  const persistedBefore = run.persistedSeq;
  run.persistedSeq = messages.length;
  if (lines.length) {
    try {
      await appendTranscriptAsync(file, lines.join("\n") + "\n");
    } catch (err) {
      // 仍是最后一笔时完整回退，允许下次 persist 重试；已有后续 persist 占用
      // 则保持现状（避免回退把后续消息的边界打乱）。回滚面必须覆盖本条循环里
      // 预分配的全部状态：persistedSeq 之外还有 jsonlSeq（否则重试拿新 seq，
      // turn_timing 锚到未写入的行）、turnAnchorSeq（否则重试的 prompt 行不再
      // 被认成轮锚/earlyUser）与并入行 seq（撤回时机按它定位转录行）。
      if (run.persistedSeq === messages.length) {
        run.persistedSeq = persistedBefore;
        run.jsonlSeq = seqBefore;
        run.turnAnchorSeq = turnAnchorBefore;
        for (const recorded of recordedSteers) {
          if (recorded.entry.seq === recorded.seq) {
            recorded.entry.seq = recorded.previousSeq;
          }
        }
      }
      throw err;
    }
  }
  // 写盘成功后才声明 recorded：预分配的 seq 只代表「将写入的位置」，不代表
  // 真落盘。前端据此保留等待行，直到消息投影里出现同 steerRequestId 的气泡。
  for (const recorded of recordedSteers) {
    noteSteerRecorded(run.sessionId, recorded.requestId, recorded.seq);
  }

  // 0.99 起首条是 leading system 消息：标题取第一条 user 消息（行为同旧版，
  // 旧版转录首条即 user）。有继承上下文的会话（辅助会话 / 提升后的它）标题/
  // 首条消息取边界提醒之后副屏自己的第一条用户消息——否则会把父会话的 prompt
  // 写进副屏索引。
  const titleMessages = titleScopeMessages(messages, run);
  const first = titleMessages.find(
    (m) =>
      (m as { role?: string }).role === "user" &&
      !isInjectedUserMessage(m as Message) &&
      messageText(m).trim().length > 0,
  ) as Message | undefined;
  const firstText = first && first.role === "user" ? messageText(first) : "";
  // IM 群聊的发言人哨兵只服务模型上下文：兜底标题/首条消息预览都按
  // 用户原文落库，避免侧栏/列表出现 `[[im-group:...]]` 元数据
  const firstDisplayText = stripImGroupPrompt(firstText);
  // 迭代 4：本轮新落盘的消息行数随 touch 增量进索引表，list_sessions 不再扫文件。
  // 兜底标题剥掉指令芯片标记；群聊发言人哨兵只服务模型上下文，标题与首条消息
  // 预览都按用户原文落库（避免侧栏出现 [[im-group:...]] 元数据）
  const touchTitle = stripDirectiveTokens(firstDisplayText).slice(0, 60);
  const touchFirst = firstDisplayText;
  const touchAdded = lines.length;
  // 首条可见消息 / 首轮兜底标题必须即时落库（列表过滤 message_count>0，广播
  // 前索引就得就位）；其它消息批量合并到短窗口，避免每个工具结果一次全表 UPDATE。
  // 只有「首条可见消息 / 新轮首条真实 user prompt」需要即时写库与随后广播
  // 对账；title/firstMessage 每次都从历史首条重算，不能用非空判断即时分支，
  // 否则同一轮后续的 assistant/toolResult 也会各打一次全表 UPDATE。
  if (touchAdded > 0 && (wasEmpty || (opts.earlyUser && persistedPromptLine))) {
    const pendingAdded = takePendingSessionTouchAdded(run.sessionId);
    await sessionTouch(run.sessionId, touchTitle, touchFirst, touchAdded + pendingAdded);
  } else if (touchAdded > 0) {
    queueSessionTouchAdded(run.sessionId, touchAdded);
  }
  // 本轮首条真实用户 prompt 落盘就广播：会话首次进入可见集合（messageCount
  // 0→>0）、updated_at/标题预览变化都要让其它端（IM/移动/桌面另一窗口）刷新列表。
  // steer 追加、内部注入的 auto-continue/提醒、助手/工具结果的后续 persist 都不发，
  // 避免一轮内多次整表 reload。
  if (lines.length && (wasEmpty || (opts.earlyUser && persistedPromptLine))) {
    sendSessionsChanged("updated", run.sessionId);
  }

  // earlyUser：轮初补录还没有助手回复，此时总结标题会缺回答上下文，
  // 且每会话 one-shot 防抖会被白白消费——留给 agent_end 那次触发
  if (opts.earlyUser) return;

  // 首轮回复后的智能标题：fire-and-forget。pi-agent-core 的 run 要等 agent_end
  // 监听器 settle 才结束，若在此 await 标题 LLM 调用，finish chunk 会被推迟数秒
  // （前端表现为"正文完了还在转圈"）。one-shot 防抖在 maybeSummarizeSessionTitle
  // 内部（先占坑再调用），重复触发安全；失败静默
  void maybeSummarizeSessionTitle(run).catch((err) => {
    logErr("session title summarize trigger failed:", err);
  });

  // 内容搜索索引增量（fire-and-forget）：动态 import 打破与本模块的环
  // （search-index 读转录依赖本文件）。内部互斥合并连发触发，水位表保证只
  // 重扫 mtime 变化的会话；失败静默——搜索不可用不应拖垮会话写入
  void import("../search/search-index")
    .then((m) => m.refreshSearchIndex())
    .catch(() => {});
}

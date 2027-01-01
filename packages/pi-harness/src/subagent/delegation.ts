/**
 * 委派注册表与活动流（面板可观测性）+ 收敛原语。
 *
 * delegate 的内部过程不进父转录，但归一化成 SubagentActivityItem 后：
 * - 进 DelegationRecord.activity（内存环形缓冲，get_subagent_activity 快照读它）
 * - 以无 id 通知行 {type:"subagent_activity", delegationId, item} 广播
 *   （宿主原样转发，同 turn_changed；父 turn 已结束后台委派仍在跑也送达）
 * Task 工具组见 tools.ts，delegate 执行循环见 run.ts。
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { send } from "../protocol/stream";
import { SUBAGENT_ALERT_PREFIX, SUBAGENT_MAX_CONCURRENCY_DEFAULT } from "pi-protocol";
import { buildSubagentItem } from "../inbox/items";
import { upsertInboxItem } from "../inbox/store";
import { logErr } from "../log";
import type {
  DelegationRecord,
  Running,
  SubagentActivityItem,
  SubagentAlert,
  SubagentRunResult,
  SubagentRunStatus,
} from "../types";
import {
  applyActivityToProgress,
  formatSubagentStallNotification,
  isSubagentAlertCurrent,
  noteSubagentProgress,
  noteSubagentRetry,
  stopSubagentStallClock,
} from "./stall";
import {
  appendDelegationActivity,
  appendDelegationTranscript,
  findActivityFileId,
  openDelegationActivity,
  pruneActivityFiles,
  readDelegationActivity,
} from "./activity-store";
import { enqueueDetachedReport } from "./delivery";

export const SUBAGENT_TOOL_NAME = "Task";
/** 收敛运行中的委派并读取报告 */
export const SUBAGENT_WAIT_TOOL_NAME = "TaskWait";
/** 不等待、只汇报会话内的委派状态 */
export const SUBAGENT_LIST_TOOL_NAME = "TaskList";
/** 停止运行中的委派 */
export const SUBAGENT_STOP_TOOL_NAME = "TaskStop";
/** 给委派发消息（running=插话下轮消费；finished=resume 续聊） */
export const SUBAGENT_MESSAGE_TOOL_NAME = "SendMessage";

/** 报告是唯一进入父代理上下文的内容，别让它变成委派本想避免的上下文问题 */
export const MAX_SUBAGENT_REPORT_CHARS = 12_000;
/** 默认单会话并发委派上限；运行期以设置页为准（见 subagent/settings.ts） */
export const DEFAULT_SUBAGENT_CONCURRENCY = SUBAGENT_MAX_CONCURRENCY_DEFAULT;
/** @deprecated 运行时上限改用 getSubagentMaxConcurrency()；保留别名兼容旧引用 */
export const MAX_SUBAGENT_CONCURRENCY = DEFAULT_SUBAGENT_CONCURRENCY;
/** 已完成委派记录的保留上限（最旧的先丢弃，running 永不丢弃） */
const MAX_RETAINED_DELEGATIONS = 50;
/** 活动缓冲上限：满时优先丢最旧的 thinking/text 增量（结构事件永不主动丢） */
export const MAX_ACTIVITY_ITEMS = 400;
/** 文本/思考增量的合并窗口与单次上限：50 个 subagent 并发时把逐 token
 *  广播压到每 50ms 一条（内容不丢，消费端仍按 delta 拼接）。 */
const ACTIVITY_DELTA_FLUSH_MS = 50;
const ACTIVITY_DELTA_MAX_CHARS = 8 * 1024;
type PendingActivityDelta = {
  kind: "text" | "thinking";
  id: string;
  delta: string;
  at: number;
};
const pendingActivityDeltas = new Map<
  string,
  { record: DelegationRecord; items: PendingActivityDelta[] }
>();
const pendingActivityTimers = new Map<string, ReturnType<typeof setTimeout>>();

/* ----------------------- 运行活动流（面板可观测性） -----------------------
 * delegate 的内部过程不进父转录，但归一化成 SubagentActivityItem 后：
 * - 进 DelegationRecord.activity（内存环形缓冲，get_subagent_activity 快照读它）
 * - 以无 id 通知行 {type:"subagent_activity", delegationId, item} 广播
 *   （宿主原样转发，同 turn_changed；父 turn 已结束后台委派仍在跑也送达）
 */

/** delegationId -> 记录（全局索引：delegationId 是 uuid，快照查询不必先定位会话） */
const delegationIndex = new Map<string, DelegationRecord>();

/** 委派进全局索引（Task 启动时调用；快照查询与 prune 清理共用同一份）。
 *  同时开启活动落盘（meta 先行）——sidecar 重启后据此回读。 */
export function registerDelegation(record: DelegationRecord): void {
  delegationIndex.set(record.delegationId, record);
  openDelegationActivity(record);
}

/** 活动条目入缓冲（超限先丢最旧的增量项）并广播通知行；同时边干边落盘 */
export function pushActivity(record: DelegationRecord, item: SubagentActivityItem): void {
  if (
    (item.kind === "text" || item.kind === "thinking") &&
    item.op === "delta" &&
    typeof item.delta === "string"
  ) {
    // 文本/思考增量按 delegation 合并（50ms / 8KB 封顶）：团队模式几十个
    // subagent 并发时，逐 token 的 subagent_activity 行会占满 stdout 单管道
    // 和桌面全局 store；合并后语义不变（消费端本来就是 delta 拼接）。
    const pending = pendingActivityDeltas.get(record.delegationId) ?? {
      record,
      items: [],
    };
    const delta = item.delta;
    const kind = item.kind;
    const last = pending.items.at(-1);
    if (last && last.kind === kind && last.id === item.id) {
      last.delta += delta;
      last.at = item.at;
    } else {
      pending.items.push({
        kind,
        id: item.id,
        delta,
        at: item.at,
      });
    }
    pendingActivityDeltas.set(record.delegationId, pending);
    const chars = pending.items.reduce((sum, entry) => sum + entry.delta.length, 0);
    if (chars >= ACTIVITY_DELTA_MAX_CHARS) {
      flushPendingActivityDeltas(record.delegationId);
      return;
    }
    if (!pendingActivityTimers.has(record.delegationId)) {
      const timer = setTimeout(() => {
        pendingActivityTimers.delete(record.delegationId);
        flushPendingActivityDeltas(record.delegationId);
      }, ACTIVITY_DELTA_FLUSH_MS);
      (timer as { unref?: () => void }).unref?.();
      pendingActivityTimers.set(record.delegationId, timer);
    }
    return;
  }
  // 结构事件/起止帧先冲刷挂起的增量，保证顺序（end 一定在文本之后）
  flushPendingActivityDeltas(record.delegationId);
  pushActivityNow(record, item);
}

/** 冲刷某条（或全部）委派的挂起文本增量。get_subagent_activity / 结算前调用。 */
export function flushPendingActivityDeltas(delegationId?: string): void {
  const ids = delegationId ? [delegationId] : [...pendingActivityDeltas.keys()];
  for (const id of ids) {
    const timer = pendingActivityTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      pendingActivityTimers.delete(id);
    }
    const pending = pendingActivityDeltas.get(id);
    if (!pending) continue;
    pendingActivityDeltas.delete(id);
    for (const entry of pending.items) {
      pushActivityNow(pending.record, {
        kind: entry.kind,
        op: "delta",
        id: entry.id,
        delta: entry.delta,
        at: entry.at,
      });
    }
  }
}

function pushActivityNow(record: DelegationRecord, item: SubagentActivityItem): void {
  const buf = record.activity;
  if (buf.length >= MAX_ACTIVITY_ITEMS) {
    const dropAt = buf.findIndex(
      (x) => (x.kind === "thinking" || x.kind === "text") && x.op === "delta",
    );
    buf.splice(dropAt >= 0 ? dropAt : 0, 1);
  }
  buf.push(item);
  appendDelegationActivity(record.delegationId, item);
  // 进展快照与活动流同源：停滞钟/心跳读同一份事实，避免两处状态漂移。
  // 重试不是进展，但可能几十秒就耗尽预算：单独通知停滞钟按 retry 阈值提前检查。
  if (applyActivityToProgress(record, item)) noteSubagentProgress(record);
  else if (item.kind === "retry") noteSubagentRetry(record);
  send({ type: "subagent_activity", delegationId: record.delegationId, item });
}

/* ----------------------- 停滞提醒队列（父代理投递） -----------------------
 * 提醒不写 activity/Inbox/面板终态：委派仍在 running，它只是「还没进展」的
 * 状态报告。队列与常驻监听者配对——任何等待方（TaskWait/收敛循环）都能被
 * 新提醒唤醒，先消费者胜出，避免重复投递；父代理正忙时由模型请求前的
 * prepareRequest 消费并注入上下文。
 */

/** 新提醒入队并通知所有等待方；已结算的委派直接丢弃 */
export function raiseDelegationAlert(record: DelegationRecord, alert: SubagentAlert): void {
  if (record.status !== "running") return;
  (record.alerts ??= []).push(alert);
  // 监听者按集合常驻：一次唤醒后不注销，失效提醒之后的新提醒仍能叫醒它。
  // 复制一份再通知，允许监听者在自己回调里退订。
  for (const listener of [...(record.alertListeners ?? [])]) listener();
}

/** 父会话审批表里是否有该委派挂起的审批（等人期间不发停滞提醒） */
export function delegationWaitingForApproval(
  run: Running,
  record: DelegationRecord,
): boolean {
  for (const pending of run.pendingToolApprovals.values()) {
    if (pending.delegationId === record.delegationId) return true;
  }
  return false;
}

export type DelegationAlertTextOptions = {
  /** false = 不带上屏隐藏哨兵（TaskWait 的工具结果用）；缺省带 */
  sentinel?: boolean;
  /** 出队时仍在等人的提醒直接丢弃（等人不是「无进展」） */
  isWaiting?: (record: DelegationRecord) => boolean;
};

/**
 * 消费给定委派的未投递提醒并拼成父代理可读文本。
 * 出队校验：委派已结算、生成后有了新进展、或正在等审批 → 丢弃（情况已变，
 * 过时的「无进展」报告会误导主代理）。
 */
export function delegationAlertText(
  records: readonly DelegationRecord[],
  options: DelegationAlertTextOptions = {},
): string {
  const parts: string[] = [];
  for (const record of records) {
    const alerts = record.alerts;
    if (!alerts?.length) continue;
    record.alerts = undefined;
    for (const alert of alerts) {
      if (!isSubagentAlertCurrent(record, alert)) {
        logErr(
          `subagent stall reminder dropped: ${record.agentName} (${record.delegationId.slice(0, 8)}) — agent settled or made progress`,
        );
        continue;
      }
      if (options.isWaiting?.(record)) {
        logErr(
          `subagent stall reminder dropped: ${record.agentName} (${record.delegationId.slice(0, 8)}) — waiting for approval`,
        );
        continue;
      }
      parts.push(formatSubagentStallNotification(alert));
    }
  }
  if (parts.length === 0) return "";
  const body = parts.join("\n\n");
  return options.sentinel === false ? body : `${SUBAGENT_ALERT_PREFIX}${body}`;
}

/**
 * 父代理「正忙」时的回合内投递：在每次模型请求前（resolve.ts 的 prepareRequest）
 * 消费当前仍成立的提醒，作为一条隐藏 user 消息追加进本次请求的上下文。
 *
 * 为什么不走 agent.steer：steering 在「本次模型响应中的工具执行完」之后才被
 * 消费；响应恰好返回 TaskWait 时，工具先阻塞，提醒又被消费出队列，TaskWait
 * 反而等不到它。放进 prepareRequest 则：
 * - 提醒在消费前一直留在 record.alerts，TaskWait/收敛等待随时能唤醒；
 * - 只有模型真正要发请求时才校验并消费，过时/已结算的提醒不会送进上下文。
 */
export function delegationAlertRequestMessage(run: Running): AgentMessage | undefined {
  // Stop 之后不再往父上下文塞状态报告（委派正在中止）
  if (run.stopRequested) return undefined;
  // 只看 attached：detached 后台任务不阻塞父轮，它的停滞提醒不该在父会话
  // 的模型请求前突然注入（父轮根本不在等它，注入只会让模型误以为要收敛）
  const text = delegationAlertText(attachedDelegations(run), {
    isWaiting: (record) => delegationWaitingForApproval(run, record),
  });
  if (!text) return undefined;
  const message = { role: "user", content: text, timestamp: Date.now() } as AgentMessage;
  // 同时写进 Agent 消息历史：提醒在本次请求里被模型看到，也应进入持久化转录，
  // 这样请求失败/溢出恢复/轮间压缩重建上下文后它仍然在，不会因为一次失败就消失。
  // 不变量：提醒文本带 [[subagent-alert]] 哨兵，UI 投影/搜索/标题按前缀隐藏，
  // 模型历史里保留；消费只发生一次（record.alerts 已清空），不会重复写入。
  run.agent.state.messages.push(message);
  return message;
}

/** 工具参数的一行摘要（面板工具行展示用）：取首个有值的常见目标字段 */
export function summarizeToolArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const a = args as Record<string, unknown>;
  for (const key of ["command", "file_path", "path", "pattern", "query", "url", "description"]) {
    const v = a[key];
    if (typeof v === "string" && v.trim()) {
      const line = v.trim().split("\n")[0]!;
      return line.length > 100 ? `${line.slice(0, 100)}…` : line;
    }
  }
  return undefined;
}

/**
 * write/edit 的结构化文件路径：产物卡只认路径，不要从 100 字符截断的
 * argsSummary 里再解析。其他工具（bash/MCP/插件）不返回。
 */
export function toolFilePath(
  toolName: string,
  args: unknown,
): string | undefined {
  if (toolName !== "write" && toolName !== "edit") return undefined;
  if (!args || typeof args !== "object") return undefined;
  const a = args as Record<string, unknown>;
  const value = a.file_path ?? a.path;
  return typeof value === "string" && value.trim()
    ? value.trim()
    : undefined;
}

/**
 * 从磁盘活动文件重建一个委派记录（内存未命中时调用）。
 * 无终态记录的委派由 readDelegationActivity 判为 interrupted——进程没了、没跑完。
 * 重建项只服务回放：completion 立即 resolve、abort 为 no-op，不参与执行链。
 */
function restoreDelegation(idOrPrefix: string): DelegationRecord | undefined {
  const fileId = findActivityFileId(idOrPrefix);
  if (!fileId) return undefined;
  const restored = readDelegationActivity(fileId);
  if (!restored) return undefined;
  const r = restored.record;
  const record: DelegationRecord = {
    delegationId: r.delegationId,
    agentName: r.agentName,
    modelId: r.modelId,
    status: r.status,
    ...(r.description ? { description: r.description } : {}),
    ...(r.externalResponseId ? { externalResponseId: r.externalResponseId } : {}),
    // 跨重启保留运行模式：面板徽标/快照 mode 不回退成 attached
    ...(r.mode ? { mode: r.mode } : {}),
    ...(r.groupId ? { groupId: r.groupId } : {}),
    ...(r.notify !== undefined ? { notify: r.notify } : {}),
    activity: restored.items,
    stopRequested: false,
    startedAt: r.startedAt,
    ...(r.completedAt !== undefined ? { completedAt: r.completedAt } : {}),
    turns: r.turns,
    toolCalls: r.toolCalls,
    ...(r.report
      ? {
          result: {
            agentName: r.agentName,
            modelId: r.modelId,
            status: r.status,
            report: r.report,
            turns: r.turns,
            toolCalls: r.toolCalls,
          } satisfies SubagentRunResult,
        }
      : {}),
    reportedToParent: true,
    ...(restored.history?.length ? { history: restored.history } : {}),
    ...(restored.record.ownerSession ? { ownerSession: restored.record.ownerSession } : {}),
    completion: Promise.resolve(),
    resolveCompletion: () => {},
    abort: () => {},
  };
  delegationIndex.set(record.delegationId, record);
  return record;
}

/**
 * 全局查一条委派记录（协议 handler 用；工具走会话内的 findDelegation）。
 * 完整 id 或 ≥4 位前缀；内存未命中回读磁盘（重启/裁剪后仍可寻址，回放的
 * 记录 completion 立即 resolve、abort no-op——只服务 resume/回放，不参与执行链）。
 */
export function findDelegationRecord(idOrPrefix: string): DelegationRecord | undefined {
  if (idOrPrefix.length < 4) return undefined;
  for (const r of delegationIndex.values()) {
    if (r.delegationId.startsWith(idOrPrefix)) return r;
  }
  return restoreDelegation(idOrPrefix);
}

/** 快照应答载荷（protocol.ts get_subagent_activity 用） */
export function getDelegationSnapshot(delegationId: string):
  | {
      record: {
        /** 规范全量 id：前端按 ≥4 位前缀查询时据此把别名条目迁回正式键 */
        delegationId: string;
        agentName: string;
        /** 本次委派实际使用的模型（消息卡展示用） */
        modelId: string;
        description?: string;
        status: SubagentRunStatus;
        /** 运行模式：detached = 后台任务（面板据此显示徽标与停止按钮） */
        mode: "attached" | "detached";
        startedAt: number;
        completedAt?: number;
        turns: number;
        toolCalls: number;
        report?: string;
        /** 终态且留有存档历史 = 可以 resume 续聊 */
        canResume: boolean;
        /** 本轮运行起点（resume 标记时间）；缺省 = 初次 Task 的 startedAt */
        activeSince?: number;
      };
      items: SubagentActivityItem[];
    }
  | undefined {
  let record = delegationIndex.get(delegationId);
  if (!record && delegationId.length >= 4) {
    // 短 id（Task 结果里给模型/用户看的 8 位前缀）同样可查，同 findDelegation 语义
    for (const [id, r] of delegationIndex) {
      if (id.startsWith(delegationId)) {
        record = r;
        break;
      }
    }
  }
  // 内存未命中 → 回读磁盘（sidecar 重启/记录被裁后仍能回放；无文件则保持 undefined）
  if (!record) record = restoreDelegation(delegationId);
  if (!record) return undefined;
  // 打开面板/刷新时要看到当前挂起的文本增量（合并窗口内尚未广播的）
  flushPendingActivityDeltas(record.delegationId);
  // resume 后的本轮起点：面板用时按本轮算，不把上一轮/上几天的时长算进来。
  // 只在最后一条 status 是 running（resume 标记）时给出；初次 Task 没有标记。
  let activeSince: number | undefined;
  if (record.status === "running") {
    for (let i = record.activity.length - 1; i >= 0; i--) {
      const item = record.activity[i]!;
      if (item.kind !== "status") continue;
      if (item.status === "running") activeSince = item.at;
      break;
    }
  }
  return {
    record: {
      delegationId: record.delegationId,
      agentName: record.agentName,
      modelId: record.modelId,
      description: record.description,
      status: record.status,
      // 缺省视为 attached：老记录（磁盘回读）没有 mode 字段，不迁移
      mode: record.mode === "detached" ? "detached" : "attached",
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      turns: record.turns,
      toolCalls: record.toolCalls,
      report: record.result?.report,
      // 面板只能按记录里的 ownerSession 物化父会话：老记录即使有历史，
      // 缺这个字段也无法从面板续聊，输入行应直接禁用而不是发送后才报错。
      canResume:
        record.status !== "running" &&
        (record.history?.length ?? 0) > 0 &&
        record.ownerSession !== undefined,
      ...(activeSince !== undefined ? { activeSince } : {}),
    },
    // 状态条目不回放进 items：快照 record 的 status/report/turns/toolCalls
    // 才是权威值。回放旧 status 会把磁盘上已判 interrupted 的记录重新翻成
    // completed（上一轮的终态）或 running（本轮 resume 标记），盖掉真实状态。
    items: record.activity.filter((item) => item.kind !== "status"),
  };
}

/** 超长报告保留头尾、中间截断 */
export function boundedReport(value: string): string {
  const text = value.trim();
  if (text.length <= MAX_SUBAGENT_REPORT_CHARS) return text;
  const marker = "\n\n[subagent report truncated]\n\n";
  const available = MAX_SUBAGENT_REPORT_CHARS - marker.length;
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** "provider/modelId" → { provider, modelId }（首个 "/" 分隔） */
export function parseModelKey(key: string): { provider: string; modelId: string } | undefined {
  const idx = key.indexOf("/");
  if (idx <= 0 || idx === key.length - 1) return undefined;
  return { provider: key.slice(0, idx), modelId: key.slice(idx + 1) };
}

/** 运行中的委派记录 */
export function runningDelegations(run: Running): DelegationRecord[] {
  return [...run.delegations.values()].filter((r) => r.status === "running");
}

/**
 * attached（轮末收敛）的运行中委派：收敛循环、停滞提醒、回合内状态注入只
 * 等这一类。detached 由 delivery.ts 的投递通道负责，父轮结束不等待它——
 * 若收敛循环也等 detached，「后台任务」就退化回轮内并行了。
 */
export function attachedDelegations(run: Running): DelegationRecord[] {
  return [...run.delegations.values()].filter(
    (r) => r.status === "running" && r.mode !== "detached",
  );
}

/** 已删除会话的墓碑：迟到 settle 不入队、不留指向死会话的 Inbox 行。
 *  镜像 tools/bg-tasks.ts 的 closedThreads 纪律；量级 = 被删会话数，不清理。 */
const closedOwnerSessions = new Set<string>();

/** 会话删除前登记墓碑（调用方先 stop 再删行） */
export function markOwnerSessionClosed(sessionId: string): void {
  if (sessionId) closedOwnerSessions.add(sessionId);
}

/**
 * 会话删除：中止该会话名下全部运行中委派并记墓碑。会话行删了没人再能看见/
 * 停止这些委派，不杀就是无人认领的后台模型调用；settle 走 stopRequested →
 * stopped（附带的审批由 launch 链的 clearApprovalsForDelegation 结算）。
 */
export function stopDelegationsForSession(sessionId: string): void {
  if (!sessionId) return;
  markOwnerSessionClosed(sessionId);
  for (const record of delegationIndex.values()) {
    if (record.ownerSession?.sessionId !== sessionId) continue;
    if (record.status !== "running") continue;
    record.stopRequested = true;
    record.abort();
  }
}

/** 结算一次委派并唤醒所有等待它的 TaskWait */
export function settleDelegation(
  run: Running,
  record: DelegationRecord,
  result: SubagentRunResult,
): void {
  if (record.status !== "running") return;
  // 超时定时器先收（终态后不再有意义）
  record.clearTimer?.();
  record.clearTimer = undefined;
  // 子代理的用量记到父 run 的目标账上：它的消耗不进父会话转录，不收在这里就永远看不到
  run.usagePending += result.tokens ?? 0;
  // 后台超时不是用户主动停止：按失败结算（Inbox 文案「失败」比「已停止」更接近
  // 事实——任务没做完是被运行时限收掉的），报告里说明超时边界。只认 aborted
  // 结果：定时器可能在「子代理已完成、settle 尚未执行」的窗口里置位，此时
  // 任务实际做完了，按 completed 结算（超时标记作废）。
  const timedOut = record.stopReason === "timeout" && result.status === "aborted";
  const timeoutNote = timedOut
    ? `The ${record.agentName} subagent exceeded its ${Math.max(1, Math.round((record.timeoutMs ?? 0) / 1000))}s background timeout and was stopped.`
    : "";
  const settled: SubagentRunResult = timedOut
    ? {
        ...result,
        status: "failed",
        report: [timeoutNote, result.report?.trim()]
          .filter((part) => part && part.length > 0)
          .join("\n\n"),
        error: {
          code: "TASK_TIMEOUT",
          message: timeoutNote,
        },
      }
    : result;
  record.status =
    timedOut
      ? "failed"
      : record.stopRequested && result.status === "aborted"
        ? "stopped"
        : result.status;
  record.result = settled;
  record.turns = settled.turns;
  record.toolCalls = settled.toolCalls;
  record.completedAt = Date.now();
  // 终态后停滞钟不再有意义；未投递的停滞提醒也一并作废（失败/完成报告
  // 本身已带最终状态，过时的「无进展」提醒会误导父代理）
  stopSubagentStallClock(record);
  record.alerts = undefined;
  // 会话历史存档（resume 的初始上下文）：先写 transcript 再发 status——
  // 反向顺序下进程若在两次刷盘之间被杀，会留下"已完成但没有历史"的记录。
  // archive 自身同步刷盘，保证 resume 数据绝不因节流丢失。
  if (record.archiveHistory) {
    const history = record.archiveHistory();
    if (history.length) {
      record.history = history;
      appendDelegationTranscript(record.delegationId, history);
    }
  }
  pushActivity(record, {
    kind: "status",
    status: record.status,
    turns: record.turns,
    toolCalls: record.toolCalls,
    report: settled.report,
    canResume:
      (record.history?.length ?? 0) > 0 && record.ownerSession !== undefined,
    at: record.completedAt,
  });
  // Inbox 投影：只收终态；reportedToParent 是模型投递标记，不是用户已读。
  // 已删除会话（墓碑）不再补 Inbox 行——行里挂着的 sessionId 已无人能打开。
  const inboxItem = buildSubagentItem({
    delegationId: record.delegationId,
    agentName: record.agentName,
    status: record.status,
    ...(settled.report ? { report: settled.report } : {}),
    turns: record.turns,
    toolCalls: record.toolCalls,
    completedAt: record.completedAt,
    ...(record.ownerSession
      ? {
          sessionId: record.ownerSession.sessionId,
          threadId: record.ownerSession.threadId,
        }
      : {}),
  });
  // 用户主动停止的委派已经处理完，直接进历史；失败/完成仍需用户查看
  if (inboxItem && !closedOwnerSessions.has(record.ownerSession?.sessionId ?? "")) {
    upsertInboxItem(inboxItem, {
      markRead: record.status === "stopped" || record.status === "aborted",
    });
  }
  record.resolveCompletion();
  // detached：报告经投递通道回 owner 会话（空闲自动续一轮 / 忙时排队 / 只进
  // Inbox）。attached 的报告由收敛循环或 TaskWait 投递，不走这里；owner 已删
  // （墓碑）时投递与 Inbox 都已抑制；用户自己停止（stopped）的任务不再唤醒
  // 会话——是谁停的他知道，只留 Inbox 历史。
  if (
    record.mode === "detached" &&
    !record.reportedToParent &&
    record.status !== "stopped" &&
    record.status !== "aborted" &&
    !closedOwnerSessions.has(record.ownerSession?.sessionId ?? "")
  ) {
    void enqueueDetachedReport(record);
  }
  pruneFinishedDelegations(run);
  // 活动文件目录级清理（扫盘，跳过仍在跑的委派）
  pruneActivityFiles((id) => delegationIndex.get(id)?.status === "running");
}

/** 已完成记录超上限时丢弃最旧的；running 永不丢弃 */
function pruneFinishedDelegations(run: Running): void {
  const finished = [...run.delegations.values()]
    .filter((r) => r.status !== "running")
    .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
  const excess = finished.length - MAX_RETAINED_DELEGATIONS;
  for (const record of finished.slice(0, Math.max(0, excess))) {
    run.delegations.delete(record.delegationId);
    delegationIndex.delete(record.delegationId);
  }
}

/** 单行进度描述（TaskList 与等待心跳共用；与停滞提醒读同一份进度快照） */
export function delegationHeartbeat(record: DelegationRecord): string {
  const end = record.completedAt ?? Date.now();
  // 运行时长按当前执行起点算：resume 后不把两轮之间的空闲算成运行时间
  const executionStartedAt = record.executionStartedAt ?? record.startedAt;
  const secs = Math.max(0, Math.round((end - executionStartedAt) / 1000));
  const id = record.delegationId.slice(0, 8);
  // detached 打 [background] 标记：模型据此区分「本轮会等它」与「跑完再回来」
  const tag = record.mode === "detached" ? "[background] " : "";
  if (record.status !== "running") {
    return `${record.agentName} (${id}): ${tag}${record.status} after ${secs}s`;
  }
  const parts = [`${tag}running ${secs}s`];
  const progress = record.progress;
  if (progress) {
    const noProgress = Math.max(0, Math.round((end - progress.lastProgressAt) / 1000));
    if (noProgress >= 5) parts.push(`no progress ${noProgress}s`);
    const tool = [...progress.runningTools].sort((a, b) => a.startedAt - b.startedAt)[0];
    if (tool) {
      const runningFor = Math.max(0, Math.round((end - tool.startedAt) / 1000));
      parts.push(
        `in ${tool.toolName} ${runningFor}s${tool.summary ? ` (${tool.summary.slice(0, 60)})` : ""}`,
      );
    }
    if (progress.lastRetry && progress.lastRetry.maxRetries > 0) {
      parts.push(
        `retrying ${progress.lastRetry.attempt}/${progress.lastRetry.maxRetries} (${progress.lastRetry.code})`,
      );
    }
  }
  return `${record.agentName} (${id}): ${parts.join(", ")}`;
}

/**
 * 生成给父代理的恢复 prompt：所有尚未投递的已结算报告 + 仍在运行的进度行。
 * 没有可投递内容时返回空串（调用方据此退出收敛循环）。投递过的记录就地标记。
 * 只收敛 attached：detached 的报告走 delivery.ts 投递通道，不进收敛循环。
 */
export function delegationResumeText(run: Running): string {
  const settled = [...run.delegations.values()]
    .filter(
      (r) =>
        r.mode !== "detached" &&
        r.status !== "running" &&
        r.result &&
        !r.reportedToParent,
    )
    .sort((a, b) => a.startedAt - b.startedAt);
  if (settled.length === 0) return "";
  for (const record of settled) record.reportedToParent = true;
  // 只列 attached：detached 不参与本轮收敛，列进「Still running」会误导模型
  // 继续等一个它本就不该等的任务
  const still = attachedDelegations(run).sort((a, b) => a.startedAt - b.startedAt);
  const reports = settled
    .map(
      (r) =>
        `[${r.agentName} (delegation ${r.delegationId.slice(0, 8)}, ${r.status})]\n${r.result!.report}`,
    )
    .join("\n\n");
  const heartbeat = still.length
    ? `Still running:\n${still.map(delegationHeartbeat).join("\n")}`
    : "";
  return [
    // 哨兵前缀（pi-protocol 单源判定）：这条注入以 user 角色落转录，UI 各路径
    // 按前缀隐藏——不带哨兵会在刷新后渲染成用户气泡（capability-reminder 同款泄漏）
    `[[subagent-report]] Background subagents you started with Task have finished. Their reports follow. Use them to continue your work; do not re-delegate the same tasks.`,
    reports,
    heartbeat,
  ]
    .filter((part) => part.trim())
    .join("\n\n");
}

export type DelegationWaitResult = {
  /** 截止时间到 / 被中止（未全部结算） */
  timedOut: boolean;
  /** 被停滞提醒提前唤醒（目标仍在运行，不是失败） */
  alerted: boolean;
};

/**
 * 等到 targetCompleted 条记录结算、任一目标出现停滞提醒、或超时/中止。
 * 结算优先于提醒：全部结算时即使还有残留提醒也按完成返回。
 */
export function waitForDelegations(
  targets: readonly DelegationRecord[],
  targetCompleted: number,
  deadline: number | null,
  signal?: AbortSignal,
): Promise<DelegationWaitResult> {
  const settledCount = () => targets.filter((r) => r.status !== "running").length;
  // 只认仍成立的提醒：生成后已有新进展/已结算的条目留给消费方清理，
  // 不拿它做提前唤醒（否则 TaskWait 会为一条过时报告白开一轮）。
  const hasAlert = () =>
    targets.some((record) =>
      (record.alerts ?? []).some((alert) => isSubagentAlertCurrent(record, alert)),
    );
  if (settledCount() >= targetCompleted) {
    return Promise.resolve({ timedOut: false, alerted: false });
  }
  if (hasAlert()) return Promise.resolve({ timedOut: false, alerted: true });
  return new Promise<DelegationWaitResult>((resolve) => {
    let done = false;
    /** 本等待者注册到各委派上的提醒监听（finish 时逐个注销） */
    const alertListeners: Array<{ record: DelegationRecord; listener: () => void }> = [];
    const finish = (outcome: DelegationWaitResult) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const { record, listener } of alertListeners) {
        record.alertListeners?.delete(listener);
      }
      resolve(outcome);
    };
    const check = () => {
      if (settledCount() >= targetCompleted) finish({ timedOut: false, alerted: false });
      else if (hasAlert()) finish({ timedOut: false, alerted: true });
    };
    for (const record of targets) {
      if (record.status !== "running") continue;
      record.completion.then(check);
      // 提醒唤醒：父代理卡在 TaskWait 时不必等超时。监听常驻到 finish，
      // 一次失效提醒不会让等待者错过后续真正成立的提醒。
      const listener = () => check();
      (record.alertListeners ??= new Set()).add(listener);
      alertListeners.push({ record, listener });
    }
    const onAbort = () => finish({ timedOut: true, alerted: false });
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      deadline === null
        ? undefined
        : setTimeout(
            () => finish({ timedOut: true, alerted: false }),
            Math.max(0, deadline - Date.now()),
          );
    // 注册监听前可能已有提醒/结算：补一次检查，避免丢唤醒
    check();
  });
}

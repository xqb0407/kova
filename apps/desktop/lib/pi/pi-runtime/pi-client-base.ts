"use client";

/**
 * PiClientBase：PiClient 契约的传输无关基座（react-pi 迁移阶段 5c）。
 *
 * DesktopPiClient（桌面）与 WsPiClient（远程网页）都是它的薄适配，只注入
 * 传输依赖（管理请求 / prompt 直发 / 中断 / 原始 NDJSON 行回流 / 事件源换代），
 * 其余全部逻辑在此共享：
 * - 管理类方法走 request 通道（管理队列串行）；
 * - getThread 走 sidecar 命令 thread_snapshot（JSONL 转录 + 在飞 partial →
 *   PiThreadSnapshot，阶段 3c）；
 * - sendMessage 复用现有 pi_prompt（带 sessionId 定靶），不消费 AI SDK chunk 流；
 * - subscribe 完整实现（阶段 3b）：监听原始 NDJSON 行里的 thread_event 行
 *   （sidecar delta 化原生事件，计划 §3a），按 threadId 分流 + 在 accumulator
 *   上重建 partial 再 dispatch；快照权威兜底（订阅首帧 / 收尾帧 / 事件源换代）。
 *
 * 线程身份 = pi sessionId（metadata.id）：usePiRuntime 的 controller 以它为键，
 * sidecar 侧 prompt/abort 的 running 键同样用 sessionId，两端一致。
 */
import type { PiResponse, PiSessionSummary } from "@/lib/pi/pi-bridge";
import type { PiPromptAttachment } from "@/lib/pi/pi-channel";
import { canonicalizeSnapshotImages } from "@/lib/pi/snapshot-images";
import { parsePartialJsonObject } from "pi-runtime";
import {
  findRemoteProjectByPath,
  resolveRemoteTargetPayload,
  type RemoteTargetPayload,
} from "@/lib/workspace/remote-projects";
import { sessionModeSnapshot, fetchPlanningState } from "@/lib/pi/pi-session-mode";
import {
  goalAcceptanceModeForSend,
  goalDurationDraftForSend,
  goalTurnDraftForSend,
} from "@/lib/pi/pi-goal-limit-draft";
import {
  applyHistoryPending,
  removeResolvedInteraction,
} from "@/lib/pi/pi-interactions";
import { applyQuestionChunk, clearQuestions } from "@/lib/pi/pi-question";
import {
  applyToolApprovalChunk,
  clearToolApprovals,
} from "@/lib/pi/pi-tool-approval";
import { applyAskNeedsWorkChunk } from "@/lib/pi/pi-ask-needs-work";
import { updateMcpTaskProgress } from "@/lib/pi/pi-mcp-tasks";
import { applyPlanningChunk } from "@/lib/pi/pi-session-mode";
import {
  applyTodoChunk,
  fetchTodoState,
  normalizeTodoPayload,
} from "@/lib/pi/pi-todo";
import { applyGoalChunk, fetchGoalState } from "@/lib/pi/pi-goal";
import { applyRetryChunk, clearRetryState } from "@/lib/pi/pi-retry-state";
import {
  applyModelGateChunk,
  clearModelGateState,
  syncModelGateSnapshot,
} from "@/lib/pi/pi-model-gate-state";
import { refreshContextMirror } from "@/lib/pi/pi-context";
import { piResumableStorage } from "@/lib/pi/pi-resume-storage";
import { readLastThread, syncClearLastThread } from "@/lib/pi/pi-last-thread";
import {
  applyDelegationChunk,
  emitAgentEvent,
  focusPanelTabFor,
  focusPluginPanelFor,
  getCurrentPanelThreadId,
  refreshFileTree,
  resyncPiRunning,
  setActivePanelTabFor,
} from "@/lib/host-effects";
import {
  getTurnTiming,
  scopedTurnKey,
  seedTurnTimings,
} from "@/lib/panels/turn-collapse";
import { extractPromptAttachments } from "@/lib/attachments/prompt-attachments";
import { setThreadTitle } from "@/lib/pi/pi-thread-titles";
import { getProjectId, getWorkspace } from "@/lib/workspace/workspace-store";
import {
  applySessionSummaries,
  piSessionCwdMap,
  piSessionProjectIdMap,
  piSessionWorktreeMap,
  piSessionWorktreeIdMap,
} from "@/lib/pi/pi-thread-adapter";
import { taskWorkspaceSessionDir } from "@/lib/workspace/task-workspace";
import { pruneRunCheckpoints } from "@/lib/pi/pi-checkpoints";
import {
  pruneTurnShots,
  recordTurnShot,
} from "@/lib/pi/pi-turn-shots";
import {
  TurnCheckpointTracker,
  type ThreadCheckpointMeta,
  type TurnCheckpointObserver,
} from "./turn-checkpoints";
import {
  isHiddenInjectedUserMessage,
  type PendingInteraction,
  type QueueAttachment,
} from "pi-protocol";
import type {
  PiAgentMessage,
  PiAssistantMessageDelta,
  PiClearedQueue,
  PiClient,
  PiClientEvent,
  PiHostUiResponse,
  PiModelInfo,
  PiQueueEntry,
  PiImageContent,
  PiSendMessageInput,
  PiThinkingLevel,
  PiThreadMetadata,
  PiThreadSnapshot,
} from "./types";

/**
 * 活跃轮 turnId 的模块级台账（sessionId → 最近 prompt requestId，与
 * DesktopPiClient.sessionTurn 同步维护）：产物卡/轮尾截图卡在检查点条目缺失时
 * （非 git 工作区、快照链竞态导致 settle 没落条目）按它给**活跃轮**配对
 * 所有权清单（checkpoint_status）与轮尾截图。历史轮没有活跃映射，只能靠
 * 检查点条目（pi-checkpoints）——两条路互补，见 artifact-card / turn-shot-card。
 */
const liveTurnIds = new Map<string, string>();

/** 该会话最近发起的 prompt requestId；无活跃映射（历史轮/会话已删）返回 null */
export function getLiveTurnId(threadId: string | null | undefined): string | null {
  if (!threadId) return null;
  return liveTurnIds.get(threadId) ?? null;
}


/** thread_snapshot 应答载荷 */
type SnapshotReply = { type: "thread_snapshot"; snapshot: PiThreadSnapshot };
/** thread_checkpoint_meta 应答：只含 cwd + seq 读数，不含消息正文 */
type CheckpointMetaReply = {
  type: "thread_checkpoint_meta";
  cwd?: string | null;
  maxSeq?: number | null;
  lastVisibleUserSeq?: number | null;
  lastVisibleRole?: string | null;
};

/** 原始 NDJSON 行的解析形状：thread_event 帧或带 requestId 的 chunk 帧 */
type WireMsg = {
  id?: string | null;
  chunk?: { type?: string };
  type?: string;
  sessionId?: string;
  eventSeq?: number;
  event?: Record<string, unknown>;
  /** 顶层错误帧（网关转发失败/认证类）的说明文本 */
  errorText?: string;
};

/** 每线程流式重建 accumulator：sidecar 只发 delta（O(n²) wire 治理），
 *  客户端就地补丁出完整 partial 再 dispatch（reducer 的 message_update
 *  消费完整 message，见 threadState.ts）。 */
type StreamAcc = {
  message: Record<string, unknown> & { content?: unknown[] };
  /** toolcall_delta 的参数 JSON 串缓冲（按 contentIndex；toolcall_end 整体替换） */
  args: Map<number, string>;
};

/** 工具参数预览缓冲上限：只需要取出 file_path/command 这类前置字段；write
 *  正文可达 MB 级，整段攒下来既浪费内存，字符串 += 还会退化成 O(n²)。
 *  超限后停止缓冲——toolcall_end 带完整参数整体替换，预览缺失不影响正确性。 */
const MAX_PARTIAL_ARGS_BYTES = 64 * 1024;

/** delta → partial 重建（计划 §3b）：按 contentIndex 在 accumulator 上就地
 *  补丁——text/thinking 追加、toolcall 参数缓冲（end 帧整体替换）、done/error
 *  用终态消息整体替换。start 变体无内容可补。 */
function applyStreamDelta(
  acc: StreamAcc,
  e: Record<string, unknown> & {
    type?: string;
    contentIndex?: number;
    delta?: string;
    content?: string;
    toolCall?: Record<string, unknown>;
    message?: Record<string, unknown>;
    error?: Record<string, unknown>;
  },
): void {
  if (!Array.isArray(acc.message.content)) acc.message.content = [];
  const blocks = acc.message.content as Record<string, unknown>[];
  const i = e.contentIndex ?? -1;
  const ensure = (init: Record<string, unknown>): Record<string, unknown> => {
    let block = blocks[i];
    if (!block || block.type !== init.type) {
      block = { ...init };
      blocks[i] = block;
    }
    return block;
  };
  switch (e.type) {
    case "text_start":
      ensure({ type: "text", text: "" });
      break;
    case "text_delta":
      (ensure({ type: "text", text: "" }) as { text: string }).text += e.delta ?? "";
      break;
    case "text_end":
      (ensure({ type: "text", text: "" }) as { text: string }).text = e.content ?? "";
      break;
    case "thinking_start":
      ensure({ type: "thinking", thinking: "" });
      break;
    case "thinking_delta":
      (ensure({ type: "thinking", thinking: "" }) as { thinking: string }).thinking +=
        e.delta ?? "";
      break;
    case "thinking_end":
      (ensure({ type: "thinking", thinking: "" }) as { thinking: string }).thinking =
        e.content ?? "";
      break;
    case "toolcall_start":
      ensure({
        type: "toolCall",
        id: (e.toolCall as { id?: string } | undefined)?.id ?? "",
        name: (e.toolCall as { name?: string } | undefined)?.name ?? "",
        arguments: {},
      });
      acc.args.set(i, "");
      break;
    case "toolcall_delta": {
      const block = blocks[i];
      if (!block || block.type !== "toolCall") break;
      const args = block.arguments;
      const filled =
        args != null &&
        typeof args === "object" &&
        !Array.isArray(args) &&
        Object.keys(args).length > 0;
      // 预览字段已拿到（或没有 toolcall_start 可补）：不再缓冲正文。
      if (filled) break;
      const prev = acc.args.get(i) ?? "";
      if (prev.length >= MAX_PARTIAL_ARGS_BYTES) break;
      const buffer = `${prev}${e.delta ?? ""}`;
      // 只补第一次解析出的完整字段（通常是 file_path/command）；一旦拿到就
      // 立即释放缓冲，后续长正文不再进内存。最终仍以 toolcall_end 的整体
      // 替换为权威值。
      const partial = parsePartialJsonObject(buffer);
      if (partial) {
        block.arguments = partial;
        acc.args.delete(i);
      } else {
        acc.args.set(i, buffer);
      }
      break;
    }
    case "toolcall_end":
      if (e.toolCall) blocks[i] = e.toolCall;
      acc.args.delete(i);
      break;
    case "done":
      if (e.message) acc.message = e.message as StreamAcc["message"];
      break;
    case "error":
      if (e.error) acc.message = e.error as StreamAcc["message"];
      break;
  }
}

/** 传输依赖（构造注入）：桌面 = 桌面壳 invoke/event，远程 = WebSocket 通道。 */
/** 显式改过才带这些字段（见 pi-goal-limit-draft 的分层说明） */
function sendGoalCreationPrefs(threadId: string): {
  goalMaxAutoTurns?: number;
  goalAcceptanceMode?: "auto" | "manual" | "skip";
  goalMaxDurationMinutes?: number;
} {
  const turns = goalTurnDraftForSend(threadId);
  const mode = goalAcceptanceModeForSend(threadId);
  const duration = goalDurationDraftForSend(threadId);
  return {
    ...(turns === undefined ? {} : { goalMaxAutoTurns: turns }),
    ...(mode === undefined ? {} : { goalAcceptanceMode: mode }),
    ...(duration === undefined ? {} : { goalMaxDurationMinutes: duration }),
  };
}

export type PiClientTransport = {
  /** 管理类请求-响应（error 应答归一为异常，语义同 piRequest） */
  request<T extends PiResponse>(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  /** 发起 prompt：fire-and-forget，chunk/thread_event 行经 watchLines 回流 */
  sendPrompt(args: {
    requestId: string;
    text: string;
    threadId: string;
    cwd: string | null;
    /** 远程项目绑定：cwd 命中远程项目时携带（草稿会话在 sidecar 侧补绑） */
    remote?: RemoteTargetPayload | null;
    attachments: PiPromptAttachment[] | null;
    steer: boolean;
    /** goal 档建目标时随首条消息带过去的轮次上限（0 = 不限；非 goal 档不发） */
    goalMaxAutoTurns?: number;
    /** goal 档建目标时的验收标准启动模式（显式改过才带） */
    goalAcceptanceMode?: "auto" | "manual" | "skip";
    /** goal 档建目标时的时长上限（分钟；0 = 不限；显式改过才带） */
    goalMaxDurationMinutes?: number;
    /** 内部注入（后台任务报告重放）：sidecar 据此跳过用户发言路径 */
    internal?: boolean;
    /** 条目来源（队列条渲染/恢复标记） */
    source?: "user" | "task" | "session-report";
  }): Promise<void>;
  /** 中断线程的运行轮 */
  abort(threadId: string): Promise<void>;
  /** 订阅原始 sidecar NDJSON 行（批量事件逐行回调）；返回退订 */
  watchLines(cb: (raw: string) => void): Promise<() => void>;
  /** 事件源换代（sidecar 退出 / WS 断开+重连 authed）：基座清流式台账并
   *  逐订阅线程拉快照自愈；同一 cb 可能被多次调用 */
  watchGeneration(cb: () => void): Promise<() => void>;
  /** 声明本窗口在看的会话（桌面壳据此把后台会话的逐 token 增量挡在主进程，
   *  不跨进程送过来）；可缺省——远程 WS 通道不做窗口级裁剪 */
  watchSessions?(sessionIds: string[]): void;
};

/** queue_update 事件里的排队 reqId 集合（两条车道都算；条目 id = 真实 reqId，
 *  与 inflight 台账同键）。 */
const queuedRequestIdsOf = (body: Record<string, unknown>): Set<string> => {
  const ids = new Set<string>();
  for (const lane of ["steering", "followUp"] as const) {
    const entries = body[lane];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const id = (entry as { id?: unknown } | null)?.id;
      if (typeof id === "string") ids.add(id);
    }
  }
  return ids;
};

export class PiClientBase implements PiClient {
  private readonly listeners = new Map<string, Set<(e: PiClientEvent) => void>>();
  /** 每线程上次派发 seq（快照/事件共用 per-session 号段） */
  private readonly lastSeq = new Map<string, number>();
  /** 快照指纹（去重防抖动；订阅首帧 force 绕过） */
  private readonly stamps = new Map<string, string>();
  /**
   * 每会话本地已应用的最后一条**已落盘消息** seq：增量快照的 base。
   * 只在有 listener（controller 真正持有状态）且快照已派发/冷读落定后推进；
   * 最后一个 listener 退订即清除，下次冷读重新全量。
   */
  private readonly lastMessageSeq = new Map<string, number>();
  /** 该会话当前使用的尾窗大小（由 getThread 带 tail 的调用记住）：后续
   *  refreshNow 的 full/reset 兜底快照也带同一 tail，避免一次换代/失配
   *  就把整份长转录重新全量拉回（分页失效、内存回弹）。 */
  private readonly snapshotTail = new Map<string, number>();
  /**
   * 同会话在飞快照合并：一轮里 agent_start 的检查点基线（TurnCheckpointTracker）
   * 与排队项刷新、agent_end 的结算补拉与 finish 兜底刷新都会各自拉一份整份
   * 转录，且常在同一 tick / 同一收尾窗口发起。合并后两者共享同一份只读快照，
   * 少一次全量扫描 + 传输 + JSON.parse（4 会话并发时是主要放大器）。
   */
  private readonly snapshotsInflight = new Map<string, Promise<PiThreadSnapshot>>();
  /** 流式重建台账（message_start 建、message_end/agent_end 清） */
  private readonly streams = new Map<string, StreamAcc>();
  /** 在飞 prompt requestId → sessionId（收尾帧触发即时快照刷新：
   *  prompt 起跑前失败等不走 agent 事件的路径的兜底，阶段 5 随 chunk 流退役） */
  private readonly inflight = new Map<string, string>();
  /** agent_end 先于 finish 帧到达时收口掉的请求墓碑：reqId → sessionId。
   *  finish/error 稍后到达仍凭它触发收尾快照刷新（否则 live thread_event 里
   *  没有快照重建的行——如 goal_verification 分隔线——只能等下次刷新才出现，
   *  且 runStatus 可能停在 running）。键控请求 id，封顶防无限增长。 */
  private readonly endedRequests = new Map<string, string>();
  /** 最近快照里的排队请求 id：agent_end 收尾时区分「仍在队列」与「已结束/丢失」，
   *  避免重连后重发命中去重的 prompt 永远占着 inflight 台账 */
  private readonly queuedIds = new Map<string, Set<string>>();
  /** 自动 run_resume 去重键（sessionId:runId）：同一崩溃轮只自动派发一次 */
  private readonly autoResumedRuns = new Set<string>();
  /** 每会话最近一次发起的 prompt requestId（sessionId → requestId）：检查点
   *  条目所有权层的回合键（checkpoint_status 按它查，见 lib/pi/pi-edits.ts）。
   *  跨轮驻留语义与 lastPrompts 相同——排队项在派发时才开轮，但 agent_start
   *  一定晚于其 sendMessage 登记，取"最近发起"与"正在跑"在该路径同值；
   *  steer 并入当前轮不改写（轮键保持首轮，卡片按首轮查）。会话删除时摘除。 */
  private readonly sessionTurn = new Map<string, string>();
  /** 每会话最近一次发送的 prompt **摘要**（完成提醒正文用，消费方只取前
   *  120 字符，存 200 留余量——整段原文驻留是白花的内存）；仅本实例发起的
   *  会话入表——automation/他窗发起的 turn 不在表内，不重复提醒（旧链路同
   *  语义）。跨轮驻留（重试路径不再经 sendMessage 重登记），会话删除时摘除
   *  （deleteThread）。 */
  private readonly lastPrompts = new Map<string, string>();
  /** prompt 起跑通知台账（sessionId → 监听者）：start 帧是「这条消息真的
   *  开跑了」的权威信号，控制器据此摘掉本地乐观队列条目（见 onPromptStart） */
  private readonly promptStartListeners = new Map<
    string,
    Set<(requestId: string) => void>
  >();
  /** prompt 终结通知台账（sessionId → 监听者）：finish/error 帧是「这条
   *  prompt 不会再回显了」的权威信号，控制器据此撤掉起跑时上屏的乐观消息
   *  （见 onPromptEnd） */
  private readonly promptEndListeners = new Map<
    string,
    Set<(requestId: string) => void>
  >();
  /** 检查点卡观察者（缺口2）：agent_start 打影子仓库快照、agent_end 结算。
   *  默认实现走 turn-checkpoints 的真实依赖；测试可注入记录型假件 */
  private readonly checkpoints: TurnCheckpointObserver;
  private unlistenLines: (() => void) | null = null;
  /** ensureEventWatcher 的在飞注册锁（防同 tick 双监听，见该方法注释） */
  private eventWatcher: Promise<void> | null = null;
  /** 上次上报给桌面壳的观看集合指纹（只在集合真变时发命令） */
  private watchedKey = "";

  constructor(
    private readonly transport: PiClientTransport,
    checkpoints?: TurnCheckpointObserver,
  ) {
    this.checkpoints =
      checkpoints ??
      new TurnCheckpointTracker({
        fetchSnapshot: (sessionId) =>
          this.fetchSnapshot(sessionId).catch(() => undefined),
        fetchMeta: (sessionId) =>
          this.fetchCheckpointMeta(sessionId).catch(() => undefined),
        // 无目录会话的任务目录兜底：与 usePanelCwd 第三级同源，保证 settle 的
        // ownership 查询 cwd 与 sidecar manifest cwd（taskSessionCwd）一致
        resolveTaskSessionCwd: (sessionId) =>
          taskWorkspaceSessionDir(sessionId),
      });
  }

  // ---------- 快照 ----------

  /** 快照里已落盘行的最大 seq（增量 base 的播种值）。
   *  不能只看 lastSeq：最后一行可能是落在末条消息之后的压缩检查点行（带
   *  __seq、seq 大于末条消息），只看 lastSeq 会让 base 落后于本地 messages
   *  的最大 seq，下一次增量被控制器判成 base 不连续而反复重拉全量。 */
  private static lastMessageSeqOf(snapshot: PiThreadSnapshot): number | undefined {
    let max = typeof snapshot.lastSeq === "number" ? snapshot.lastSeq : undefined;
    for (let i = snapshot.messages.length - 1; i >= 0; i -= 1) {
      const seq = (snapshot.messages[i] as { __seq?: unknown }).__seq;
      if (typeof seq === "number" && (max === undefined || seq > max)) {
        max = seq;
      }
    }
    return max;
  }

  /** 同会话在飞快照合并（见 snapshotsInflight）：并发调用共享一次请求。
   *  key 带 full/delta(afterSeq)/分页参数（tail/beforeSeq），不同语义的请求
   *  不能互相顶替（冷开尾窗与增量 delta 撞 key 会拿错数据）。 */
  private fetchSnapshot(
    sessionId: string,
    opts: { afterSeq?: number; full?: boolean; tail?: number; beforeSeq?: number } = {},
  ): Promise<PiThreadSnapshot> {
    const afterSeq = opts.full ? undefined : opts.afterSeq;
    // tail 可以与 afterSeq 同传：服务端 base 连续时忽略 tail 只回 delta；base
    // 失效（reset）时按 tail 回尾窗，而不是退回整份长转录全量。
    const tail = opts.tail;
    const beforeSeq = afterSeq === undefined ? opts.beforeSeq : undefined;
    const key = `${sessionId}\u0000${
      afterSeq === undefined
        ? `full:${tail ?? ""}:${beforeSeq ?? ""}`
        : `delta:${afterSeq}:${tail ?? ""}`
    }`;
    const inflight = this.snapshotsInflight.get(key);
    if (inflight) return inflight;
    let request: Promise<PiThreadSnapshot>;
    request = this.loadSnapshot(sessionId, { afterSeq, tail, beforeSeq }).finally(() => {
      if (this.snapshotsInflight.get(key) === request) {
        this.snapshotsInflight.delete(key);
      }
    });
    this.snapshotsInflight.set(key, request);
    return request;
  }

  /** 检查点轻量读数：cwd + 最大转录 seq + 最后一条可见 user；不发消息正文。 */
  private async fetchCheckpointMeta(
    sessionId: string,
  ): Promise<ThreadCheckpointMeta | undefined> {
    const res = await this.transport.request<CheckpointMetaReply & PiResponse>({
      type: "thread_checkpoint_meta",
      sessionId,
    });
    return {
      cwd: typeof res.cwd === "string" && res.cwd ? res.cwd : null,
      maxSeq: typeof res.maxSeq === "number" ? res.maxSeq : null,
      lastVisibleUserSeq:
        typeof res.lastVisibleUserSeq === "number"
          ? res.lastVisibleUserSeq
          : null,
      lastVisibleRole:
        typeof res.lastVisibleRole === "string" ? res.lastVisibleRole : null,
    };
  }

  private async loadSnapshot(
    sessionId: string,
    opts: { afterSeq?: number; tail?: number; beforeSeq?: number } = {},
  ): Promise<PiThreadSnapshot> {
    const { afterSeq, tail, beforeSeq } = opts;
    const res = await this.transport.request<SnapshotReply & PiResponse>({
      type: "thread_snapshot",
      sessionId,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(tail !== undefined ? { tail } : {}),
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      ...(tail !== undefined || beforeSeq !== undefined ? { alignTurnStart: true } : {}),
    });
    // 图片块 base64 → 共享 data URL（原地）：投影与 state 复用同一字符串引用，
    // 避免长会话图片在堆里长期存两份（见 lib/pi/snapshot-images.ts）
    canonicalizeSnapshotImages(res.snapshot);
    // 耗时台账播种放在这条**唯一汇聚点**：refreshNow 派发路径之外，controller
    // .load() 的冷读（空闲线程从不 connect → 不订阅 → 不派发；刷新页面/切换
    // 会话正是这条路径）也只在这拿快照——播种若只挂 dispatch，空闲装载后全部
    // 轮次时长缺失、摘要行退回「X 条较早消息」（2026-10-02 修复）。同一份快照
    // 会经 refreshNow→dispatch 再播一次，由等值跳过兜住，无 notify 风暴。
    this.seedHistoryTurnTimings(res.snapshot);
    const metadata = res.snapshot.metadata;
    if (metadata.workspacePath) piSessionCwdMap.set(sessionId, metadata.workspacePath);
    if (metadata.projectId) piSessionProjectIdMap.set(sessionId, metadata.projectId);
    if (metadata.worktreeId) piSessionWorktreeIdMap.set(sessionId, metadata.worktreeId);
    if (metadata.worktree) piSessionWorktreeMap.set(sessionId, metadata.worktree);
    // 全量快照（含 delta 请求被服务端 reset 回退的全量）播种 base；增量响应
    // 由 refreshNow 在真正派发后推进，避免把未落地的 delta 当成 base。
    if (!res.snapshot.incremental && beforeSeq === undefined) {
      const last = PiClientBase.lastMessageSeqOf(res.snapshot);
      if (last !== undefined) this.lastMessageSeq.set(sessionId, last);
      else this.lastMessageSeq.delete(sessionId);
    }
    if (beforeSeq === undefined) {
      syncModelGateSnapshot(sessionId, metadata.modelQueue);
      this.maybeAutoResume(metadata);
    }
    return res.snapshot;
  }

  /**
   * 崩溃恢复：快照带 pendingRun + recovery=auto 时自动发一次 run_resume。
   * 手工模式（manual）由 UI 的「继续」按钮触发；user_stop / app_quit 等
   * 由 sidecar 分类后不会给出 auto。同 runId 只发一次，失败才允许下次快照重试。
   */
  private maybeAutoResume(metadata: PiThreadMetadata): void {
    const pending = metadata.pendingRun;
    if (!pending || pending.recovery !== "auto") return;
    const key = `${metadata.id}:${pending.runId}`;
    if (this.autoResumedRuns.has(key)) return;
    this.autoResumedRuns.add(key);
    void this.transport
      .request<Extract<PiResponse, { type: "run_resume" }>>({
        type: "run_resume",
        sessionId: metadata.id,
        runId: pending.runId,
        // 标记这是自动建议：sidecar 在当前设置已切到 manual 时会拒绝，
        // 避免旧快照的 auto 绕过用户刚改的设置。
        source: "auto",
      })
      .then((res) => {
        // started/already_running = 恢复已被受理；其余（disabled/not_recoverable/
        // settled/restart_limit）不应永久占着去重键，否则后续快照/队列变化
        // 都无法再尝试，auto 提示会粘住。
        if (res.result !== "started" && res.result !== "already_running") {
          this.autoResumedRuns.delete(key);
          // 拒绝路径不补快照：去重键刚被删掉，若快照仍带同一个 pendingRun，
          // 补拉会立刻再次触发 run_resume，形成高频循环。留给下一次自然快照。
          return;
        }
        // 恢复受理后必须再播一次权威快照：run_resume 的 agent_start 可能早于
        // 本端订阅建立（重启回切窗口里 subscribe 的线监听是异步挂上的）而被
        // 丢掉；此后没有任何事件会把 runStatus 从 idle 翻回来——侧边栏（全局
        // 运行集合）在转、输入框却停在「发送」，直到用户重新点进会话才自愈。
        // sidecar 是先应答 started、再异步派发恢复轮，所以单次补快照可能仍抢在
        // agent_start 之前；有界重试到快照报告 running 为止。
        void this.refreshAfterResume(metadata.id);
      })
      .catch(() => {
        // sidecar 暂时不可用：删掉去重键，下次快照再试
        this.autoResumedRuns.delete(key);
      });
  }

  /**
   * 恢复受理后的补快照（有界重试）。run_resume 应答早于实际派发，首次快照
   * 可能仍是 interrupted/idle；最多等约 1.2s，快照翻成 running 即停。
   * 只有「running 且 seq 不落后于已接收事件」的快照才派发：快照是权威覆盖，
   * 陈旧快照会把刚流式的几个 token 回退掉；落后就继续等下一次。
   * 仍失败就放弃——后续事件/自然快照照常兜底，不能无限轮询。
   */
  private async refreshAfterResume(sessionId: string): Promise<void> {
    for (const delay of [0, 100, 300, 800]) {
      if (delay > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
      }
      let snapshot: PiThreadSnapshot;
      try {
        snapshot = await this.fetchSnapshot(sessionId, {
          tail: this.snapshotTail.get(sessionId),
        });
      } catch {
        continue;
      }
      const prevSeq = this.lastSeq.get(sessionId) ?? 0;
      if (snapshot.metadata.status !== "running") continue;
      // 协议语义（event-seq.ts）：无 seq = 冷读未盖章，前端跳过去重判定——
      // 不能把 undefined 当 0 误判成陈旧；只有明确落后才跳过
      if (snapshot.seq !== undefined && snapshot.seq < prevSeq) continue;
      this.stamps.set(sessionId, PiClientBase.fingerprint(snapshot));
      this.dispatch(snapshot);
      return;
    }
  }

  /** 快照指纹：seq/状态/条数/末条时间戳/挂起审批数/排队数/权威工时——任一变化
   *  才派发，防每秒抖动（4a：排队条目入指纹，快照采纳恢复的队列能触发派发；
   *  turn_timing 行不占 seq，必须单独入指纹，否则收尾快照可能被判为未变化） */
  private static fingerprint(s: PiThreadSnapshot): string {
    const last = s.messages.at(-1) as { timestamp?: number } | undefined;
    return [
      s.seq ?? "-",
      s.metadata.status,
      s.messages.length,
      last?.timestamp ?? "-",
      s.hostUiRequests?.length ?? 0,
      s.hostUiRequests?.[0]?.id ?? "",
      s.metadata.queuedMessages?.length ?? 0,
      s.metadata.queuedMessages?.[0]?.id ?? "",
      s.metadata.pendingRun?.runId ?? "-",
      s.metadata.pendingRun?.recovery ?? "-",
      s.metadata.pendingRun?.reason ?? "-",
      s.metadata.turnTimings?.length ?? 0,
      s.metadata.turnTimings?.at(-1)?.endedAt ?? "-",
      s.metadata.modelQueue?.queued
        ? `q${s.metadata.modelQueue.position ?? "?"}`
        : "-",
    ].join("|");
  }

  /**
   * 历史轮耗时播种（取代旧链路 loadPiHistory→seedHistoryTurnTimings——该路径
   * 随阶段 5b 退役，导致所有历史轮 durationMs 缺失、摘要行退回计数文案）。
   * 调用点：fetchSnapshot（唯一快照汇聚点）——2026-10-02 从 dispatch 下沉，
   * 覆盖 controller.load() 的冷读（空闲线程从不 connect/派发，刷新与切会话
   * 正是这条路径，此前时长全缺失）。
   *
   * 两级来源：
   *  1. 权威：sidecar 转录里的 turn_timing 行（快照 metadata.turnTimings）——
   *     轮收尾时由后端写下的真实起止，覆盖本地推导值。
   *  2. 兜底：旧转录没有 turn_timing 行时，用转录行时间戳推导：user 行做轮锚
   *     （轮次键 = 投影稳定 id `pi-msg:${seq}`，与 message-turns 的 turnKey
   *     同值），结束 = 轮内最后一条非 user 行的 timestamp。
   *     已结束的历史轮起点 = user 行 timestamp（旧口径，保持历史时长稳定）；
   *     在飞轮已出现 assistant 内容时起点 = 首条 assistant timestamp（从回复
   *     起算，不含连接中）；只有 user 行的在飞轮不预记开始，等首条内容由
   *     TurnTimingRecorder 打点。
   * 跳过：锚行无 seq（在飞未落盘，轮次键无从预测）；时间戳兜底遇到台账已有
   * live:true 条目（本窗口盯着跑的轮由 Date.now 计时，更准）；值相等
   * （store.set 无条件 notify，快照反复派发不能引发重渲风暴）。
   */
  private seedHistoryTurnTimings(
    snapshot: PiThreadSnapshot,
    opts: { historicalOnly?: boolean } = {},
  ): void {
    type SeedableLine = {
      role?: string;
      content?: unknown;
      __seq?: number;
      timestamp?: number;
    };
    // 注入行判定统一走契约层门禁（新增哨兵不改这里）
    const isInjectedUserLine = (line: SeedableLine): boolean =>
      isHiddenInjectedUserMessage(line);
    const threadId = snapshot.metadata.id;
    // 翻旧页（getThreadPage）不含在飞尾轮：强制按历史轮处理，避免把旧页最后
    // 一条 user 行误判成运行中的轮而用 assistant 起点污染时长。
    const threadRunning =
      !opts.historicalOnly && snapshot.metadata.status === "running";
    let anchorSeq: number | undefined;
    let anchorTs: number | undefined;
    let firstAssistantTs: number | undefined;
    let endTs: number | undefined;
    // 逐轮写曾是「每写一次整表复制 + 全量 notify」，200 轮的会话首开就是
    // O(n²)；先收集再 seedTurnTimings 一次落账、一次通知
    const entries = new Map<
      string,
      {
        start: number;
        end?: number;
        live?: boolean;
        authoritative?: boolean;
        interrupted?: boolean;
      }
    >();
    const sameTiming = (
      a:
        | {
            start?: number;
            end?: number;
            live?: boolean;
            authoritative?: boolean;
            interrupted?: boolean;
          }
        | undefined,
      b: {
        start: number;
        end?: number;
        live?: boolean;
        authoritative?: boolean;
        interrupted?: boolean;
      },
    ) =>
      a?.start === b.start &&
      a?.end === b.end &&
      (a?.live === true) === (b.live === true) &&
      (a?.authoritative === true) === (b.authoritative === true) &&
      (a?.interrupted === true) === (b.interrupted === true);
    const put = (
      scoped: string,
      value: {
        start: number;
        end?: number;
        live?: boolean;
        authoritative?: boolean;
        interrupted?: boolean;
      },
    ) => {
      if (sameTiming(getTurnTiming(scoped), value)) {
        // 权威值已与台账一致：撤销本轮可能暂存的时间戳候选，别让它反向覆盖
        entries.delete(scoped);
        return;
      }
      if (sameTiming(entries.get(scoped), value)) return;
      entries.set(scoped, value);
    };
    const flush = (isLast: boolean) => {
      if (anchorSeq === undefined || anchorTs === undefined) return;
      const scoped = scopedTurnKey(threadId, `pi-msg:${anchorSeq}`);
      const cur = getTurnTiming(scoped);
      // 权威条目与直播条目都不接受时间戳兜底（前者是后端事实，后者更准）
      if (cur?.live === true || cur?.authoritative === true) return;
      if (endTs !== undefined) {
        // 在飞轮已出现 assistant 内容：起点用首条 assistant 时间戳（回复起算），
        // 不再把「连接中」等待算进耗时；已结束的历史轮仍用 user 行时间戳兜底
        const start = isLast && threadRunning ? (firstAssistantTs ?? anchorTs) : anchorTs;
        put(scoped, { start, end: endTs });
      }
      // 只有 user 行的在飞轮不预记开始：由 TurnTimingRecorder 在首条 assistant
      // 实质内容出现时打点，权威行到达后再覆盖。
    };
    for (const line of snapshot.messages as unknown as SeedableLine[]) {
      if (line.role === "user") {
        // 内部注入的 user 行（日期/技能更新、auto-continue、goal 续跑）不是
        // 用户发起的轮次：整行跳过，既不抢锚也不污染上一轮的 endTs。
        if (isInjectedUserLine(line)) continue;
        flush(false);
        anchorSeq = line.__seq;
        anchorTs = line.timestamp;
        firstAssistantTs = undefined;
        endTs = undefined;
        continue;
      }
      if (anchorSeq !== undefined && typeof line.timestamp === "number") {
        endTs = line.timestamp;
        if (line.role === "assistant" && firstAssistantTs === undefined) {
          firstAssistantTs = line.timestamp;
        }
      }
    }
    flush(true);
    // 权威工时覆盖本地推导：已收尾的轮两端都以后端记录为准并打上 authoritative
    // （时间戳兜底从此让位）；运行中的轮（endedAt 缺失，前向兼容）只给开始，
    // 本地已补记的结束保留。
    for (const timing of snapshot.metadata.turnTimings ?? []) {
      const scoped = scopedTurnKey(threadId, `pi-msg:${timing.anchorSeq}`);
      // 展示起点优先用首响应时刻；旧记录没有这个字段时回落到派发时刻
      const start =
        typeof timing.firstResponseAt === "number"
          ? timing.firstResponseAt
          : timing.startedAt;
      if (typeof timing.endedAt === "number") {
        put(scoped, {
          start,
          end: timing.endedAt,
          authoritative: true,
          ...(timing.interrupted === true ? { interrupted: true } : {}),
        });
        continue;
      }
      if (opts.historicalOnly) continue;
      const cur = getTurnTiming(scoped);
      if (cur?.end === undefined) {
        put(scoped, { start, live: true, authoritative: true });
      } else if (cur.live === true && cur.start !== start) {
        put(scoped, { start, end: cur.end, live: true });
      }
    }
    if (entries.size > 0) seedTurnTimings(entries);
  }

  private dispatch(snapshot: PiThreadSnapshot) {
    const id = snapshot.metadata.id;
    const prevSeq = this.lastSeq.get(id) ?? 0;
    const snapSeq = snapshot.seq ?? 0;
    this.lastSeq.set(id, Math.max(prevSeq, snapSeq));
    this.queuedIds.set(
      id,
      new Set((snapshot.metadata.queuedMessages ?? []).map((m) => m.id)),
    );
    // 流式 accumulator 对齐（3b/3c 合缝）：running 且末条是 assistant → 以
    // 快照里的在飞 partial 为重建基底（线程中途打开时没有 message_start 可
    // 依赖）；陈旧快照（seq 落后于已流式状态）不回退基底
    const last = snapshot.messages.at(-1) as { role?: string } | undefined;
    if (snapshot.metadata.status === "running" && last?.role === "assistant") {
      if (snapSeq >= prevSeq || !this.streams.has(id)) {
        this.streams.set(id, {
          message: last as StreamAcc["message"],
          args: new Map(),
        });
      }
    } else {
      this.streams.delete(id);
    }
    const set = this.listeners.get(id);
    if (!set) return;
    // 快照真正派发给 controller 后才推进增量 base；未订阅的会话不记 base。
    if (snapshot.incremental) {
      const next = PiClientBase.lastMessageSeqOf(snapshot) ?? snapshot.afterSeq;
      if (typeof next === "number") this.lastMessageSeq.set(id, next);
    } else {
      const lastSeq = PiClientBase.lastMessageSeqOf(snapshot);
      if (lastSeq !== undefined) this.lastMessageSeq.set(id, lastSeq);
    }
    const event: PiClientEvent = {
      type: "snapshot",
      snapshot,
      threadId: id,
      seq: snapshot.seq ?? 0,
    };
    for (const listener of set) {
      try {
        listener(event);
      } catch (err) {
        console.error("[PiClientBase] listener threw", err);
      }
    }
  }

  /** 拉一次快照并派发（订阅首帧 / 收尾帧 / 事件源换代共用）。
   *  - force：绕过指纹去重（重订阅/收尾也要拿到权威帧）；
   *  - full：忽略本地 base 强制整份快照（冷开、换代、reset 兜底）。
   *  有 base 的稳态刷新走增量（afterSeq），只回新增行。 */
  private async refreshNow(
    sessionId: string,
    opts: { force?: boolean; full?: boolean } = {},
  ): Promise<boolean> {
    // 没有订阅者时 dispatch 也只会早退（见 dispatch），这份整转录快照纯属
    // 白拉：后台线程（本窗口发起但当前不可见）的 agent_start / finish 不该
    // 把整份转录再传输、再 JSON.parse 一遍。订阅路径在 subscribe() 里先登记
    // listener 再调用，不受影响；真正需要冷读的 load() 走 fetchSnapshot 直连。
    if (!this.listeners.has(sessionId)) return true;
    const force = opts.force === true;
    // 调试开关 kova.snapshotMode=full 是要看整份转录（排障/回退），此时连
    // 分页 tail 也不能带；其余 full（换代/reset 兜底）仍保留分页尾窗。
    const debugFull =
      typeof localStorage !== "undefined" &&
      localStorage.getItem("kova.snapshotMode") === "full";
    const full = opts.full === true || debugFull;
    const afterSeq = full ? undefined : this.lastMessageSeq.get(sessionId);
    const tail = debugFull ? undefined : this.snapshotTail.get(sessionId);
    try {
      const snapshot = await this.fetchSnapshot(sessionId, { afterSeq, tail });
      if (snapshot.incremental) {
        const base = snapshot.afterSeq ?? snapshot.baseSeq;
        if (afterSeq === undefined || base !== afterSeq) {
          // 服务端确认的 base 与会话不一致：不能把 delta 当全量，重拉全量。
          return this.refreshNow(sessionId, { force: true, full: true });
        }
        this.dispatch(snapshot);
        const next = PiClientBase.lastMessageSeqOf(snapshot) ?? afterSeq;
        if (typeof next === "number") this.lastMessageSeq.set(sessionId, next);
        return true;
      }
      const stamp = PiClientBase.fingerprint(snapshot);
      if (!force && this.stamps.get(sessionId) === stamp) return true;
      this.stamps.set(sessionId, stamp);
      this.dispatch(snapshot);
      const last = PiClientBase.lastMessageSeqOf(snapshot);
      if (last !== undefined) this.lastMessageSeq.set(sessionId, last);
      return true;
    } catch {
      // sidecar 不可用/会话已删：静默（重订阅/收尾帧会再触发）
      return false;
    }
  }

  /**
   * 换代后补外围状态：thread_snapshot 只覆盖消息/队列/审批，todo、goal、
   * 模式、上下文读数不在里面。断线期间这些状态若发生变化，重连后必须重拉一次，
   * 否则界面会一直停在断线前的旧值（直到用户切会话/刷新）。
   */
  private rehydrateSideState(threadId: string): void {
    try {
      fetchTodoState(threadId);
    } catch {
      /* 草稿/旧通道：跳过 */
    }
    void fetchGoalState(threadId).catch(() => {});
    void fetchPlanningState(threadId).catch(() => {});
    refreshContextMirror(threadId);
  }

  /** list_pending 权威拉取（4b 刷新恢复）：新链路 threadId 即 sessionId，必须
   *  带 sessionId 定址——sidecar threadSessions 的键是建会话时的随机 t，
   *  按 threadId 反查会落空。applyHistoryPending 幂等并入（与直播流按 id 去重），
   *  不用整表替换语义，防拉空时清掉直播流刚送的卡。 */
  private async pullPendingInteractions(threadId: string): Promise<void> {
    try {
      const res = await this.transport.request<
        Extract<PiResponse, { type: "pending" }>
      >({
        type: "list_pending",
        sessionId: threadId,
      });
      const items = Array.isArray(res.items)
        ? (res.items as PendingInteraction[])
        : [];
      applyHistoryPending(threadId, items);
    } catch {
      // sidecar 不可用/会话已删：静默（直播流与结算路径照常工作）
    }
  }

  // ---------- 事件路由（阶段 3b） ----------

  /** 事件源注册（幂等）。⚠ 必须 promise 锁收口：unlistenLines 要等
   *  transport.watchLines 的异步注册完成才有值，同一 tick 内两次进入
   *  （多线程序订阅并发、StrictMode 挂载-卸载-重挂、订阅+发送同帧）若只查
   *  空值会双双通过检查、各注册一份监听——桌面壳 listen 每次都是独立订阅，
   *  于是每行 NDJSON 喂两遍、流式 delta 应用两遍（文本成倍重复，终态整条
   *  替换后才恢复正常）。 */
  private ensureEventWatcher(): Promise<void> {
    if (this.unlistenLines) return Promise.resolve();
    if (!this.eventWatcher) {
      const registering = this.registerEventWatcher();
      this.eventWatcher = registering;
      // 注册失败不留锁：后续订阅/发送可重试（监听未成，无泄漏可言）
      registering.catch(() => {
        if (this.eventWatcher === registering) this.eventWatcher = null;
      });
    }
    return this.eventWatcher;
  }

  private async registerEventWatcher(): Promise<void> {
    const unlisten = await this.transport.watchLines((raw) =>
      this.handleWireLine(raw),
    );
    await this.transport.watchGeneration(() => this.handleGenerationChange());
    this.unlistenLines = unlisten;
  }

  /** 事件源换代：清重建台账，逐订阅线程拉快照自愈（空闲态 + 已落盘内容）。
   *  快照取到后再补拉 pending/todo/goal/模式/上下文（断线期间独立变化的状态
   *  不在这份快照里）；断线中的一次换代取快照必失败，自然跳过外围请求。 */
  private handleGenerationChange() {
    this.streams.clear();
    for (const sessionId of this.listeners.keys()) {
      void this.refreshNow(sessionId, { force: true, full: true }).then((ok) => {
        if (!ok) return;
        void this.pullPendingInteractions(sessionId);
        this.rehydrateSideState(sessionId);
      });
    }
  }

  /** session_info_changed 行 → 本地实时标题表（渲染侧优先于列表快照） */
  private applySessionInfoLine(raw: string) {
    let parsed: WireMsg;
    try {
      parsed = JSON.parse(raw) as WireMsg;
    } catch {
      return;
    }
    if (parsed.type !== "thread_event") return;
    const event = parsed.event;
    if (event?.type !== "session_info_changed") return;
    const name = event.name;
    setThreadTitle(
      String(parsed.sessionId ?? ""),
      typeof name === "string" ? name : undefined,
    );
  }

  private handleWireLine(raw: string) {
    // 会话标题单独一条捷径：列表快照的 title 只在整表 reload 时刷新，标题
    // 事件（智能标题/改名）必须即时透传才能让顶栏与侧边栏跟着变。放在
    // 「有无订阅者」早退之前，后台会话（定时任务等无订阅）的改名同样生效。
    if (raw.includes('"session_info_changed"')) this.applySessionInfoLine(raw);
    if (this.listeners.size === 0 && this.inflight.size === 0) return;
    // 预筛：thread_event 行（原生事件）+ finish/error/start 帧（收尾观察）
    // + data-* 旁路行（4b 交互卡 / 4c 委派 / 4d 模式与清单与面板唤起）；
    // 其余 token 级 chunk 行（AI SDK 遗留流）不解析
    const looksEvent = raw.includes('"thread_event"');
    const looksDelegation = raw.includes('"data-subagentDelegation"');
    const looksBypass =
      looksDelegation ||
      raw.includes('"data-toolApproval"') ||
      raw.includes('"data-question"') ||
      raw.includes('"data-interactionResolved"') ||
      raw.includes('"data-planningState"') ||
      raw.includes('"data-askNeedsWork"') ||
      raw.includes('"data-todo"') ||
      raw.includes('"data-goal-state"') ||
      raw.includes('"data-retry"') ||
      raw.includes('"data-modelGate"') ||
      raw.includes('"data-panelOpen"') ||
      raw.includes('"data-pluginOpen"') ||
      raw.includes('"data-mcpTask"') ||
      raw.includes('"data-turnShot"');
    if (
      !looksEvent &&
      !looksBypass &&
      !raw.includes('"finish"') &&
      !raw.includes('"error"') &&
      !raw.includes('"start"')
    ) {
      return;
    }
    let parsed: WireMsg;
    try {
      parsed = JSON.parse(raw) as WireMsg;
    } catch {
      return;
    }
    if (parsed.type === "thread_event") {
      if (looksEvent) {
        const sid = String(parsed.sessionId ?? "");
        const body = parsed.event ?? {};
        // 检查点卡（缺口2，迁移后接回）：agent_start 打影子仓库快照、
        // agent_end 结算 diff。只跟踪本窗口相关的会话——打开中的
        // （listeners）或本实例发起过 prompt 的（lastPrompts，覆盖后台
        // 线程）；subagent 等旁路会话两表皆无，不做影子快照
        if (body.type === "agent_start" || body.type === "agent_end") {
          if (this.listeners.has(sid) || this.lastPrompts.has(sid)) {
            if (body.type === "agent_start") {
              // turnId 以帧内 sidecar 权威值为准（= 本轮 prompt requestId）：
              // 本实例的 sessionTurn 只记录「经我发起」的 prompt，多窗口/HMR
              // 残留实例会停在旧轮——拿旧 turnId 查所有权会把旧轮的文件挂到
              // 新轮卡上（产物卡/检查点卡串轮，实测 148/154/167 轮全带旧轮
              // turnId）。帧内缺 turnId（旧 sidecar）才回落本实例台账。
              const wireTurnId =
                typeof body.turnId === "string" && body.turnId.length > 0
                  ? body.turnId
                  : null;
              if (wireTurnId) {
                this.sessionTurn.set(sid, wireTurnId);
                liveTurnIds.set(sid, wireTurnId);
              }
              this.checkpoints.begin(
                sid,
                wireTurnId ?? this.sessionTurn.get(sid) ?? null,
              );
              // 排队项派发即见：引擎派发在 agent.prompt 落转录之后，
              // agent_start 拉一次快照把排队 user 消息补进列表（否则要
              // 等本轮 finish 帧才可见）；顺带自愈运行起点前的转录漂移
              void this.refreshNow(sid);
            } else {
              this.checkpoints.settle(sid);
              // 侧边栏运行集合种子纠偏（旧链路 finish 的 resyncPiRunning
              // 同语义）：补漏掉的 agent_end 增量，防 spinner 挂死
              resyncPiRunning();
            }
          }
        }
        // 完成提醒（缺口3，迁移后接回）：agent_end 收尾定调全局生效——
        // 不依赖该线程是否有订阅者，后台线程同样提醒（旧 transport 对齐）
        if (body.type === "agent_end") this.notifyTurnSettled(sid, body);
        this.routeThreadEvent(sid, Number(parsed.eventSeq ?? 0), body);
      }
      return;
    }
    // ---- 委派绑定（4c）：Task 工具启动瞬间随活跃请求流发出。旧链路靠
    // transport postTransform 拦同一 chunk；新链路在此拦截喂给
    // subagent-runs（旁路 chunk 不进消息流，绑定语义不变）
    const chunkData = parsed.chunk as
      | { type?: string; data?: unknown }
      | undefined;
    // 旧端 sendChunk({ id, chunk }) 帧不带 sessionId：用本实例 inflight
    // 台账（prompt requestId → sessionId）兜底，data-* 旁路仍能落到会话键
    const chunkSid =
      parsed.sessionId ??
      (typeof parsed.id === "string" ? this.inflight.get(parsed.id) : undefined);
    if (chunkData?.type === "data-subagentDelegation") {
      // 会话 sid 一起交给台账：委派记入会话归属索引（输入框上方胶囊的
      // 按会话计数用）；确实取不到时退化为不归属，其余不变
      applyDelegationChunk(chunkData.data, chunkSid);
      return;
    }
    // ---- 交互卡（4b）：审批/提问/结算广播。旧链路靠 transport tap 拦同一
    // chunk；新链路在此喂 pi-interactions（台账键 = 线上 sessionId，与卡片
    // 组件的 mainThreadId 同一命名空间），chunk 不进消息流。正常结算由
    // resolved 帧移除卡片；abort/异常残留由 agent_end 兜底清空
    const sid = chunkSid;
    if (sid) {
      if (chunkData?.type === "data-toolApproval") {
        applyToolApprovalChunk(sid, chunkData.data);
        return;
      }
      if (chunkData?.type === "data-question") {
        applyQuestionChunk(sid, chunkData.data);
        return;
      }
      if (chunkData?.type === "data-interactionResolved") {
        const d = chunkData.data as { interactionId?: unknown } | undefined;
        if (d && typeof d.interactionId === "string") {
          removeResolvedInteraction(sid, d.interactionId);
        }
        return;
      }
      // ---- 模式/切档提议/任务清单（4d）：同为 per-thread store 直更
      if (chunkData?.type === "data-planningState") {
        applyPlanningChunk(sid, chunkData.data);
        return;
      }
      if (chunkData?.type === "data-askNeedsWork") {
        applyAskNeedsWorkChunk(sid, chunkData.data);
        return;
      }
      if (chunkData?.type === "data-todo") {
        // 结构校验放在拦截口：外层形状不对整帧丢弃，任务项缺 priority 按
        // medium 归一、写了非法 priority 的整项丢弃（归一幂等，store 侧
        // 再校验一次不冲突）
        applyTodoChunk(sid, normalizeTodoPayload(chunkData.data));
        return;
      }
      // ---- 目标状态（goal 档常驻条）：同为 per-thread store 直更
      if (chunkData?.type === "data-goal-state") {
        applyGoalChunk(sid, chunkData.data);
        return;
      }
      // ---- provider 重试（流尾倒计时行）：per-thread store 直更。
      // 行带 sessionId 盖章（sidecar sendEventChunk 第三参），无章行丢弃——
      // 老版 sidecar 的 data-retry 行没有 sessionId，键不了桶也不能乱挂
      if (chunkData?.type === "data-retry") {
        if (sid) applyRetryChunk(sid, chunkData.data);
        return;
      }
      // ---- 全局模型闸门排队状态：per-thread store 直更（排队位置/放行）
      if (chunkData?.type === "data-modelGate") {
        if (sid) applyModelGateChunk(sid, chunkData.data);
        return;
      }
      // ---- 轮尾截图（浏览器轮尾截图卡）：行带 sessionId 盖章，无章行丢弃。
      // turnId 缺失（老 sidecar）也无法与轮次配对，同样丢弃；字节不在帧里，
      // 卡片挂载时经 turn_shot_read 按需取回（pi-turn-shots.ts）
      if (chunkData?.type === "data-turnShot") {
        const d = chunkData.data as
          | {
              turnId?: unknown;
              ref?: unknown;
              mimeType?: unknown;
              bytes?: unknown;
              width?: unknown;
              height?: unknown;
              url?: unknown;
            }
          | undefined;
        if (
          sid &&
          d &&
          typeof d.turnId === "string" &&
          d.turnId.length > 0 &&
          typeof d.ref === "string" &&
          d.ref.length > 0 &&
          typeof d.mimeType === "string" &&
          d.mimeType.length > 0
        ) {
          recordTurnShot(sid, {
            turnId: d.turnId,
            ref: d.ref,
            mimeType: d.mimeType,
            ...(typeof d.bytes === "number" ? { bytes: d.bytes } : {}),
            ...(typeof d.width === "number" ? { width: d.width } : {}),
            ...(typeof d.height === "number" ? { height: d.height } : {}),
            ...(typeof d.url === "string" && d.url ? { url: d.url } : {}),
            capturedAt: Date.now(),
          });
        }
        return;
      }
    }
    // ---- 面板唤起（4d）：browser_*/open_file/open_plugin_panel 发起的
    // UI 副作用（形状校验与 pi-transport tap 同款）。按帧属主定靶落桶：
    // sessionId 即分桶键（rekey 后一致），后台会话的工具不得写进用户正在
    // 看的会话；展开/刷新事件只在属主=当前显示时派发，否则静默落桶、
    // 切回属主会话时标签自然出现。
    if (chunkData?.type === "data-mcpTask") {
      const d = chunkData.data as { taskId?: unknown; tool?: unknown; server?: unknown; status?: unknown; message?: unknown } | undefined;
      if (sid && d && typeof d.taskId === "string" && typeof d.status === "string") {
        updateMcpTaskProgress(sid, {
          taskId: d.taskId,
          ...(typeof d.tool === "string" ? { tool: d.tool } : {}),
          ...(typeof d.server === "string" ? { server: d.server } : {}),
          status: d.status,
          ...(typeof d.message === "string" ? { message: d.message } : {}),
        });
      }
      return;
    }
    if (chunkData?.type === "data-panelOpen") {
      const d = chunkData.data as
        | { type?: unknown; url?: unknown; path?: unknown; cwd?: unknown; tabId?: unknown; rootId?: unknown }
        | undefined;
      const owner = sid ?? getCurrentPanelThreadId();
      if (!owner) return;
      const displayed = owner === getCurrentPanelThreadId();
      if (d && d.type === "browser") {
        const tabId = typeof d.tabId === "string" && d.tabId ? d.tabId : "";
        const url =
          typeof d.url === "string" && d.url ? { url: d.url } : undefined;
        // 指定了 tabId（agent 多标签定靶）：激活那个标签，别把当前活动标签复写成它；
        // 没指定：沿用同型复用（一个会话只有一个浏览器标签时即老行为）
        if (tabId) setActivePanelTabFor(owner, tabId);
        else focusPanelTabFor(owner, "browser", url);
        if (displayed) window.dispatchEvent(new Event("agent-panel:open"));
        return;
      }
      // 电脑控制唤起（computer-tools.ts）：把「电脑」标签落到属主会话并带上
      // 目标窗口 rootId，用户能立刻看到 agent 在操作哪个窗口。
      if (d && d.type === "computer") {
        const rootId = typeof d.rootId === "string" && d.rootId ? d.rootId : undefined;
        focusPanelTabFor(owner, "computer", rootId ? { rootId } : undefined);
        if (displayed) window.dispatchEvent(new Event("agent-panel:open"));
        return;
      }
      // 文件唤起（sidecar open-file-tool.ts）：文件 tab 磁盘实时模式；
      // focus:undefined 清掉该 tab 可能残留的 read/plan 快照上下文
      if (d && d.type === "file" && typeof d.path === "string" && d.path) {
        focusPanelTabFor(owner, "file", {
          cwd: typeof d.cwd === "string" && d.cwd ? d.cwd : undefined,
          path: d.path,
          focus: undefined,
        });
        if (displayed) window.dispatchEvent(new Event("agent-panel:open"));
      }
      return;
    }
    if (chunkData?.type === "data-pluginOpen") {
      const d = chunkData.data as
        | { plugin?: unknown; panel?: unknown; path?: unknown; cwd?: unknown }
        | undefined;
      const plugin = typeof d?.plugin === "string" && d.plugin ? d.plugin : "";
      const panel = typeof d?.panel === "string" && d.panel ? d.panel : "";
      if (d && plugin && panel) {
        const path = typeof d.path === "string" && d.path ? d.path : undefined;
        const cwd = typeof d.cwd === "string" && d.cwd ? d.cwd : undefined;
        const owner = sid ?? getCurrentPanelThreadId();
        if (!owner) return;
        // 不传 path/cwd 键 = 保留该 tab 现有文档绑定（纯唤起不清绑）；
        // 属主定靶同 data-panelOpen：后台会话静默落桶，不抢面板。
        // 刷新事件只在属主=显示会话时派发（视图挂载中才需要推文档）；
        // 否则 path/cwd 已写进 tab extra，属主会话重挂载时自取。
        focusPluginPanelFor(owner, plugin, panel, {
          ...(cwd ? { cwd } : {}),
          ...(path ? { path } : {}),
        });
        if (owner === getCurrentPanelThreadId()) {
          window.dispatchEvent(
            new CustomEvent("plugin-panel:refresh", {
              detail: { plugin, panel, path, cwd },
            }),
          );
          window.dispatchEvent(new Event("agent-panel:open"));
        }
      }
      return;
    }
    // ---- 收尾帧观察：finish/error 即时拉快照（起跑前失败兜底）----
    if (this.inflight.size === 0 && this.endedRequests.size === 0) return;
    const requestId = parsed.id;
    if (!requestId) return;
    const activeSession = this.inflight.get(requestId);
    const endedSession =
      activeSession === undefined ? this.endedRequests.get(requestId) : undefined;
    if (activeSession === undefined && endedSession === undefined) return;
    const type = parsed.chunk?.type;
    // 起跑帧（start）：通知控制器「这条消息真的开跑了」。此前只观察 finish/error，
    // 控制器无从知道某条本地乐观队列条目其实没在服务端排队（空闲直接执行），
    // 那条幽灵永远等不到 queue_update 来清——气泡已渲染、队列条还挂着它。
    if (type === "start") {
      if (activeSession === undefined) return;
      const sessionId = activeSession;
      // 新轮开跑即清重试态：store 里最多允许残留到上一轮收尾（idle chunk 是
      // 主动清台，这里是被动的二道闸）
      clearRetryState(sessionId);
      clearModelGateState(sessionId);
      for (const listener of this.promptStartListeners.get(sessionId) ?? []) {
        try {
          listener(requestId);
        } catch (err) {
          console.error("[PiClientBase] promptStart listener threw", err);
        }
      }
      return;
    }
    if (type === "finish" || type === "error") {
      const sessionId = activeSession ?? endedSession!;
      if (activeSession !== undefined) {
        this.inflight.delete(requestId);
        // 轮收尾清重试态：倒计时是纯直播呈现，结算后不留痕
        clearRetryState(sessionId);
        clearModelGateState(sessionId);
        this.notifyPromptEnd(sessionId, requestId);
      } else {
        // agent_end 已收口（并通知过 promptEnd）：不再重复通知，但收尾帧仍须
        // 触发强制快照刷新，把仅由快照重建的行（验收分隔线/压缩线等）补上屏。
        this.endedRequests.delete(requestId);
        clearRetryState(sessionId);
        clearModelGateState(sessionId);
      }
      // force：收尾帧是「本轮已结束」的权威信号，快照必须派发——指纹去重
      // 在这里会吞掉自愈（并入退化流等场景 live 的 agent_end 可能缺失，
      // 不强制刷新 runStatus 就永远停在 running，转圈/停止键永挂）
      void this.refreshNow(sessionId, { force: true });
      return;
    }
    // 顶层错误帧（网关转发失败等，无 chunk）：同样终结该 prompt。先拉快照
    // 清掉乐观消息，再把失败原因写进线程错误位，避免消息无声消失。
    if (!type && parsed.type === "error") {
      const sessionId = activeSession ?? endedSession!;
      if (activeSession !== undefined) {
        this.inflight.delete(requestId);
        this.notifyPromptEnd(sessionId, requestId);
      } else {
        this.endedRequests.delete(requestId);
      }
      const errorText =
        typeof parsed.errorText === "string" && parsed.errorText
          ? parsed.errorText
          : "消息发送失败";
      void this.refreshNow(sessionId, { force: true }).then(() => {
        const event = {
          type: "error",
          error: errorText,
          threadId: sessionId,
          seq: this.lastSeq.get(sessionId) ?? 0,
        } as PiClientEvent;
        for (const listener of this.listeners.get(sessionId) ?? []) {
          try {
            listener(event);
          } catch (err) {
            console.error("[PiClientBase] listener threw", err);
          }
        }
      });
    }
  }

  /** turn 收尾 → agent-events 总线（失焦弹窗/提示音/webhook 订阅者消费）。
   *  只对本实例发起过 prompt 的会话生效（lastPrompts 台账）——automation 与
   *  他窗的 turn 自有各自的提醒通道，不在这里重复。aborted（用户主动停止）
   *  不算完成不提醒；stopReason=error 走 agent.turn.error，与旧链路 finish
   *  分支的 sawAborted/sawError 语义一致。 */
  private notifyTurnSettled(sessionId: string, body: Record<string, unknown>) {
    // 台账跨轮驻留（不随结算摘除）：重试/重新生成等路径可能不经 sendMessage
    // 重登记，摘了后续 turn 的提醒就哑了。内存口径靠「只存 200 字符摘要 +
    // deleteThread 摘除」收口，见 lastPrompts 声明
    const promptNote = this.lastPrompts.get(sessionId);
    if (promptNote === undefined) return;
    const stopReason = typeof body.stopReason === "string" ? body.stopReason : undefined;
    if (stopReason === "aborted") {
      // 用户主动停止：不算完成也不算错误（不弹提醒），但要发停止信号——
      // 否则桌宠这类"工作中"态的消费者会永远卡在忙碌
      emitAgentEvent("agent.turn.stopped", { threadId: sessionId });
      return;
    }
    if (stopReason === "error") {
      emitAgentEvent("agent.turn.error", {
        threadId: sessionId,
        data: {
          message:
            typeof body.errorMessage === "string" && body.errorMessage
              ? body.errorMessage
              : "pi agent error",
        },
      });
      return;
    }
    emitAgentEvent("agent.turn.completed", {
      threadId: sessionId,
      data: { prompt: promptNote.slice(0, 120) },
    });
  }

  /** thread_event 分流 + partial 重建后按契约信封 dispatch */
  private routeThreadEvent(
    sessionId: string,
    seq: number,
    body: Record<string, unknown>,
  ) {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    // 排队台账随 queue_update 实时维护（不能只靠快照）：轮中入队的消息还没进过
    // 快照，台账停在旧值时上一轮 agent_end 的 inflight 收口会把它误删，派发时
    // 的 start 帧就再也唤不醒 onPromptStart（排队消息起跑时不上屏）。
    if (body.type === "queue_update") {
      this.queuedIds.set(sessionId, queuedRequestIdsOf(body));
    }
    const prevSeq = this.lastSeq.get(sessionId) ?? 0;
    // delta 帧幂等兑底：文本增量是台账上唯一非幂等的操作（+= 追加），
    // seq 不大于已见水位 = 重复帧（传输层双投递）或快照水位已涵盖的在飞帧
    // （其内容已在快照基底里），再应用即成倍重复——直接丢弃。其余帧
    // （start/end/agent_*）本身幂等，照常派发推进水位。
    if (body.type === "message_update" && seq <= prevSeq) return;
    this.lastSeq.set(sessionId, Math.max(prevSeq, seq));
    let event: PiClientEvent;
    if (body.type === "message_update") {
      // delta 帧：在 accumulator 上重建完整 partial（无基底 = 监听中途挂上且
      // 快照未到，丢弃等 message_start/快照）
      const acc = this.streams.get(sessionId);
      const delta = body.assistantMessageEvent as
        | (Record<string, unknown> & Parameters<typeof applyStreamDelta>[1])
        | undefined;
      if (!acc || !delta) return;
      applyStreamDelta(acc, delta);
      event = {
        type: "message_update",
        message: acc.message as PiAgentMessage,
        assistantMessageEvent: delta as unknown as PiAssistantMessageDelta,
        threadId: sessionId,
        seq,
      } as unknown as PiClientEvent;
    } else {
      if (body.type === "message_start") {
        this.streams.set(sessionId, {
          message: (body.message ?? { content: [] }) as StreamAcc["message"],
          args: new Map(),
        });
      }
      if (body.type === "message_end" || body.type === "agent_end") {
        this.streams.delete(sessionId);
      }
      if (body.type === "agent_end") {
        // turn 收尾清残留（4b，abort/异常的兜底出口）：正常结算路径由
        // data-interactionResolved 先行移除，此处通常为空操作
        clearToolApprovals(sessionId);
        clearQuestions(sessionId);
        // 文件树失效（旧链路 finish/error 同款）：非 git 工作区 agent 也在改
        // 盘上文件；跨工作区后台线程收尾时刷的是当前工作区树，视觉无害
        refreshFileTree(getWorkspace() ?? null);
        // inflight 收口：不在最新快照队列里的请求已经跑完/失败（重连重发命中
        // 网关去重时收尾帧不会回到本连接），摘掉防台账无限增长。仍在队列的
        // 条目保留，等它们真正开跑时 start 帧还能唤醒 onPromptStart 对账。
        // 被摘掉的请求不会再等到 finish（下一次收尾帧进来时 inflight 已空），
        // 这里补一次终结通知：控制器据此撤掉起跑上屏但始终没回显的乐观消息。
        const queued = this.queuedIds.get(sessionId);
        for (const [requestId, sid] of this.inflight) {
          if (sid === sessionId && !queued?.has(requestId)) {
            this.inflight.delete(requestId);
            this.endedRequests.set(requestId, sessionId);
            if (this.endedRequests.size > 200) {
              const oldest = this.endedRequests.keys().next().value;
              if (oldest !== undefined) this.endedRequests.delete(oldest);
            }
            this.notifyPromptEnd(sessionId, requestId);
          }
        }
      }
      event = { ...body, threadId: sessionId, seq } as unknown as PiClientEvent;
    }
    for (const listener of set) {
      try {
        listener(event);
      } catch (err) {
        console.error("[PiClientBase] listener threw", err);
      }
    }
  }

  // ---------- PiClient 契约 ----------

  async listThreads(): Promise<PiThreadMetadata[]> {
    const [sessionsRes, runningRes] = await Promise.all([
      this.transport.request<{ type: "sessions"; sessions: PiSessionSummary[] }>({
        type: "list_sessions",
      }),
      this.transport.request<{ type: "running"; sessionIds: string[] }>({
        type: "list_running",
      }),
    ]);
    // 会话镜像落点（阶段 5b 随旧 adapter 删除而断供）：cwd 分组 / 偏好水合
    // 全靠这份快照——不补写的话侧边栏项目分组整体消失、胶囊不跟随、
    // mode/model picker 切回会话拿不到偏好。
    applySessionSummaries(sessionsRes.sessions);
    // 检查点持久层 GC：清掉已归档太久的会话卡片，避免 localStorage 随会话数
    // 无限增长（只动归档超期项；副屏/列表外会话保守保留）
    pruneRunCheckpoints(sessionsRes.sessions);
    // 轮尾截图台账 GC 同规（台账只有 ref，条目极小，但仍随归档清理）
    pruneTurnShots(sessionsRes.sessions);
    const running = new Set(runningRes.sessionIds);
    return sessionsRes.sessions.map((s) => ({
      id: s.sessionId,
      title: s.name || s.firstMessage?.slice(0, 50) || "新会话",
      workspacePath: s.cwd || undefined,
      archived: s.archived,
      status: running.has(s.sessionId) ? ("running" as const) : ("idle" as const),
      config: {
        provider: s.modelProvider,
        modelId: s.modelId,
      },
      messageCount: s.messageCount,
      updatedAt: s.modified,
    }));
  }

  async createThread(input?: {
    workspacePath?: string;
    worktree?: import("pi-protocol").WorktreeSessionRequest;
    model?: { provider: string; modelId: string };
  }): Promise<PiThreadSnapshot> {
    // threadId 形参只是 running 键：真正身份由 sidecar 生成的 sessionId 承担
    const cwd = input?.workspacePath ?? getWorkspace() ?? undefined;
    const projectId = input?.worktree?.projectId ?? getProjectId() ?? undefined;
    // 远程项目绑定：按 workspace 路径反查远程项目（不依赖临时选中态），
    // 命中即随 new_session 携带 remote 载荷——sidecar 据此把工具执行分流到 SSH。
    // 主机已删除/停用时回落本地语义（target 为 null，远端命令自然报错暴露）
    let remote: RemoteTargetPayload | undefined;
    if (cwd) {
      const project = findRemoteProjectByPath(cwd);
      if (project) {
        const target = await resolveRemoteTargetPayload(project);
        if (target) remote = target;
        else {
          // 远程项目的主机被删除/停用：绝不能静默按本地会话创建
          //（cwd 是远端路径，本地执行只会报目录不存在——错误且误导）
          throw new Error(
            `远程项目「${project.name}」的 SSH 主机不存在或已停用，无法创建会话。` +
              `请到 设置 → 系统 → SSH 主机 修复后重试。`,
          );
        }
      }
    }
    const res = await this.transport.request<
      Extract<PiResponse, { type: "session" }>
    >({
      type: "new_session",
      threadId: `pi-${crypto.randomUUID()}`,
      cwd,
      // 界面当前显示的模型随建会话下发：sidecar 以它为初始模型（校验可用后
      // 钉进偏好列）。不带的话 sidecar 只能按自己的 lastUsed/默认解析，缓存
      // 与界面不同步时首轮就会换一个模型应答
      ...(input?.model ? { model: input.model } : {}),
      ...(projectId ? { projectId } : {}),
      ...(remote ? { remote } : {}),
      ...(input?.worktree ? { worktree: input.worktree } : {}),
    }, input?.worktree ? 120_000 : undefined);
    // 镜像先登记再返回（对齐阶段 5b 前 piEnsureThreadSession 的语义）：
    // 列表回程（~一次刷新）前新会话的分组归属就已正确；广播一声让
    // usePanelCwd 等按 sessionId 解析产物目录的视图重取兜底 cwd。
    const created = res as typeof res & { cwd?: string; projectId?: string };
    const executionCwd = created.cwd ?? cwd;
    const ownerProjectId = created.projectId ?? projectId;
    if (executionCwd) piSessionCwdMap.set(res.sessionId, executionCwd);
    if (ownerProjectId) piSessionProjectIdMap.set(res.sessionId, ownerProjectId);
    window.dispatchEvent(new Event("pi:session-bound"));
    return this.fetchSnapshot(res.sessionId);
  }

  async getThread(
    threadId: string,
    input?: { tail?: number; rememberWindow?: boolean },
  ): Promise<PiThreadSnapshot> {
    if (input?.rememberWindow !== false) {
      if (input?.tail !== undefined) this.snapshotTail.set(threadId, input.tail);
      else this.snapshotTail.delete(threadId);
    }
    return this.fetchSnapshot(threadId, { tail: input?.tail });
  }

  /** 分页窗拉取（§6）：beforeSeq = 当前已加载的最早行 seq，返回该游标之前的
   *  旧页。不复用 fetchSnapshot 的 base 播种/自动恢复副作用——旧页的 lastSeq
   *  是历史水位，不能覆盖增量 base 或触发恢复判断；只做图片归一与耗时播种。 */
  async getThreadPage(
    threadId: string,
    input: { beforeSeq: number; tail?: number },
  ): Promise<PiThreadSnapshot> {
    const res = await this.transport.request<SnapshotReply & PiResponse>({
      type: "thread_snapshot",
      sessionId: threadId,
      beforeSeq: input.beforeSeq,
      ...(input.tail !== undefined ? { tail: input.tail } : {}),
      alignTurnStart: true,
    });
    canonicalizeSnapshotImages(res.snapshot);
    this.seedHistoryTurnTimings(res.snapshot, { historicalOnly: true });
    return res.snapshot;
  }

  async sendMessage(threadId: string, input: PiSendMessageInput): Promise<void> {
    // requestId 可由调用方预生成（队列条目 id 与真实 reqId 同值，见控制器
    // sendQueued/queueResend）：撤销/并入/立即发送拿到的 id 必须 sidecar 认得
    const requestId = input.requestId ?? `pi-${crypto.randomUUID()}`;
    // steer 车道由显式 streamingBehavior 声明（v3.1 清理：旧 markSteerNextSend
    // 模块级单跳信号已无人 mark，兼容位连同 pi-steer-intent 模块一并删除）
    const steer = input.streamingBehavior === "steer";
    // composer file parts（对话框直选的图片/文档）→ 协议附件：合成消息复用
    // 旧链路 extractPromptAttachments 的全部裁决（file:// 零拷贝带路径、文档
    // 经 attachment_stage 落盘中转、data:/blob: 解析内联）。FileMessagePart 的
    // 裸 base64 约定（sourceType 非 url 且非已知 scheme）就地包成 data: URL
    const fileAttachments = input.files?.length
      ? await extractPromptAttachments(
          {
            parts: input.files.map((f) => ({
              type: "file" as const,
              url:
                /^(?:data:|blob:|https?:|file:\/\/|[A-Za-z]:[\\/])/i.test(f.data) ||
                f.data.startsWith("/")
                  ? f.data
                  : `data:${f.mimeType};base64,${f.data}`,
              mediaType: f.mimeType,
              ...(f.filename ? { filename: f.filename } : {}),
            })),
          } as Parameters<typeof extractPromptAttachments>[0],
          threadId,
        )
      : null;
    // 运行中发送 = followUp（sidecar 自动排队）；steer 显式并入当前轮
    this.inflight.set(requestId, threadId);
    this.sessionTurn.set(threadId, requestId);
    liveTurnIds.set(threadId, requestId);
    // 过程性状态信号（不在 AGENT_EVENT_REGISTRY，不触发弹窗/提示音/webhook）：
    // 桌宠等氛围消费者据此进入"工作中"态
    emitAgentEvent("agent.turn.started", { threadId });
    // 完成提醒台账（缺口3）：排队项每条都经这里发出，agent_end 时取最新。
    // 只存摘要：消费方（弹窗正文）用前 120 字符，留 200 的余量足够
    this.lastPrompts.set(threadId, input.content.slice(0, 200));
    void this.ensureEventWatcher();
    const inlineImages =
      input.attachments?.map((a, i) => ({
        name: `image-${i}.${a.mimeType.split("/")[1] ?? "png"}`,
        mimeType: a.mimeType,
        data: a.data,
      })) ?? [];
    const attachments: PiPromptAttachment[] = [...inlineImages, ...(fileAttachments ?? [])];
    // 远程项目绑定：与 createThread 同一反查逻辑（按当前 workspace 路径）。
    // prompt 恒携带全局 workspace，这里同步携带 remote——「先开对话、后选
    // 远程项目」的草稿会话才能在 sidecar 侧补绑（createThread 已错过了）
    const promptWorkspace = piSessionCwdMap.get(threadId) || getWorkspace() || null;
    let promptRemote: RemoteTargetPayload | null = null;
    if (promptWorkspace) {
      const project = findRemoteProjectByPath(promptWorkspace);
      if (project) promptRemote = await resolveRemoteTargetPayload(project);
    }
    try {
      await this.transport.sendPrompt({
        requestId,
        text: input.content,
        // running 键统一用 sessionId：abort/steer/队列按同键命中
        threadId,
        cwd: promptWorkspace,
        remote: promptRemote,
        attachments: attachments.length ? attachments : null,
        steer,
        // 目标轮数上限只在 goal 档、且用户本次运行显式改过时才发。没改过就不带字段：
        // sidecar 按「会话偏好 → 默认」自己裁决，前端补默认值只会冲掉会话记忆
        ...(input.internal ? { internal: true } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(sessionModeSnapshot(threadId).mode === "goal"
          ? sendGoalCreationPrefs(threadId)
          : {}),
      });
    } catch (err) {
      this.inflight.delete(requestId);
      throw err;
    }
  }

  async cancelRun(threadId: string): Promise<void> {
    await this.transport.abort(threadId);
  }

  /** 编辑/重新生成的服务端截断（vendored 基座扩展，配套 sidecar
   *  truncate_session）：丢 seq >= beforeSeq 的转录行。busy 时 sidecar 抛错，
   *  原样透传给调用方；截断结果由随后的 prompt → 快照回流，无需单独刷新。 */
  async truncateToSeq(threadId: string, beforeSeq: number): Promise<void> {
    await this.transport.request<{ removed?: number } & PiResponse>({
      type: "truncate_session",
      threadId,
      sessionId: threadId,
      beforeSeq,
    });
  }

  /** 整队清空（4a 实装）：queue_clear 命令，返回被清条目载荷（文本 + 图片
   *  附件）——「停止生成」把排队内容原样回填 composer（文本进草稿、图片还原
   *  成附件），不再静默丢弃。 */
  async clearQueue(threadId: string): Promise<PiClearedQueue> {
    const res = await this.transport.request<{
      cleared?: string[];
      items?: {
        reqId?: string;
        text?: string;
        attachments?: QueueAttachment[];
      }[];
    } & PiResponse>({ type: "queue_clear", threadId });
    const items: PiQueueEntry[] = (res.items ?? []).flatMap((item) =>
      typeof item.reqId === "string" && typeof item.text === "string"
        ? [
            {
              id: item.reqId,
              content: item.text,
              ...(item.attachments && item.attachments.length > 0
                ? { attachments: item.attachments }
                : {}),
            },
          ]
        : [],
    );
    // 旧 sidecar 只回 cleared（无 items）：退化成纯文本条目，后端能力不一致时
    // 也不丢「回填文本」这个主诉求
    const fallback =
      items.length === 0
        ? (res.cleared ?? []).map((text, index) => ({
            id: `queue-cleared-${index}`,
            content: text,
          }))
        : items;
    return { steering: [], followUp: fallback.map((i) => i.content), items: fallback };
  }

  /** 逐项队列操作（4a）：id = 真实 reqId，直通 sidecar 队列引擎。
   *  状态更新由引擎的 queue_update 事件回流，客户端不做本地乐观改写。 */
  async queueCancel(threadId: string, id: string): Promise<void> {
    await this.transport.request({ type: "queue_cancel", requestId: id });
    void threadId;
  }

  async queuePromote(threadId: string, id: string): Promise<void> {
    await this.transport.request({ type: "queue_promote", requestId: id });
    void threadId;
  }

  async queueSteer(threadId: string, id: string, expectedTurnId?: string | null): Promise<void> {
    await this.transport.request({ type: "queue_steer", requestId: id, expectedTurnId });
    void threadId;
  }

  /** 弹出队首（4a：刷新接力泵的孤儿队列场景）。线程忙、链节仍在或队列
   *  暂停时 popped 为 null（sidecar 三保险），泵据此判定无孤儿、转由事件流
   *  接力。附件为协议形状（{ name, mimeType, data | path }）：图片的 path-only
   *  项已由 sidecar 读盘内联，文档 path 原样透传（重发按路径引用）。 */
  async queuePop(threadId: string): Promise<PiQueueEntry | null> {
    const res = await this.transport.request<{
      popped?: {
        reqId: string;
        text: string;
        sessionId?: string;
        attachments?: QueueAttachment[];
        source?: "user" | "task" | "session-report";
        taskCount?: number;
      } | null;
    } & PiResponse>({ type: "queue_pop", threadId });
    const popped = res.popped;
    if (!popped) return null;
    return {
      id: popped.reqId,
      content: popped.text,
      ...(popped.attachments && popped.attachments.length > 0
        ? { attachments: popped.attachments }
        : {}),
      // 来源随条目回放：接力泵重发据此恢复 internal（报告不能被当成用户发言）
      ...(popped.source ? { source: popped.source } : {}),
      ...(popped.taskCount !== undefined ? { taskCount: popped.taskCount } : {}),
    };
  }

  /** 队列暂停/恢复（v3.1）：冻结/解冻自动派发，状态由引擎 queue_update
   *  事件回流，客户端不做本地乐观改写。 */
  async queuePause(threadId: string): Promise<void> {
    await this.transport.request({ type: "queue_pause", threadId });
  }

  async queueResume(threadId: string): Promise<void> {
    await this.transport.request({ type: "queue_resume", threadId });
  }

  /** 排序（v3.1）：把排队项移到 toIndex（移动后最终下标，sidecar clamp）。 */
  async queueMove(threadId: string, id: string, toIndex: number): Promise<void> {
    await this.transport.request({
      type: "queue_move",
      requestId: id,
      toIndex,
    });
    void threadId;
  }

  async getAvailableModels(): Promise<PiModelInfo[]> {
    const res = await this.transport.request<
      Extract<PiResponse, { type: "models" }>
    >({
      type: "list_models",
    });
    return res.models.map((m) => ({
      provider: m.provider,
      modelId: m.id,
      name: m.name,
      supportsThinking: m.reasoning,
      availableThinkingLevels: m.supportedThinkingLevels?.filter(
        (l) => l !== "off",
      ) as PiModelInfo["availableThinkingLevels"],
    }));
  }

  async setModel(
    threadId: string,
    input: { provider: string; modelId: string },
  ): Promise<void> {
    // sessionId 定靶：只落该会话（转录 model_change 行 + 偏好列）
    await this.transport.request({ type: "set_model", ...input, sessionId: threadId });
  }

  async setThinkingLevel(threadId: string, level: PiThinkingLevel): Promise<void> {
    // sessionId 定靶（迁移阶段 4 已具备协议形态）：只落该会话的转录档位行 +
    // 偏好列，不广播、不写全局默认档位 kv。新链路 threadId = remoteId = sessionId。
    await this.transport.request({ type: "set_thinking", level, sessionId: threadId });
  }

  async renameThread(threadId: string, title: string): Promise<void> {
    await this.transport.request({ type: "rename_session", sessionId: threadId, name: title });
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.transport.request({ type: "archive_session", sessionId: threadId, archived: true });
  }

  async unarchiveThread(threadId: string): Promise<void> {
    await this.transport.request({ type: "archive_session", sessionId: threadId, archived: false });
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.transport.request({ type: "delete_session", sessionId: threadId });
    // 启动回切指针清扫：残留指针（在飞登记/最近会话）会让下次启动的回切把
    // 已删会话当目标——switchToThread 对不在列表的 id 走 adapter.fetch，
    // 空快照被 RemoteThreadList 收编成列表项，就是侧边栏那行幽灵「新对话」
    //（2026-10-22 用户报：任务运行中删对话，重启后多出一行）。删除即作废。
    piResumableStorage.clear(threadId);
    if (readLastThread() === threadId) syncClearLastThread();
    // 检查点渲染轮基线随会话作废（引用的影子快照 hash 已无意义）
    this.checkpoints.forgetSession?.(threadId);
    // 会话级台账终清：unsubscribe 已负责 listeners/streams/stamps/lastSeq，
    // lastPrompts 与 inflight 不在其作用域——会话没了就一并摘
    this.lastPrompts.delete(threadId);
    this.sessionTurn.delete(threadId);
    liveTurnIds.delete(threadId);
    this.lastMessageSeq.delete(threadId);
    this.snapshotTail.delete(threadId);
    clearModelGateState(threadId);
    this.queuedIds.delete(threadId);
    for (const key of this.autoResumedRuns) {
      if (key.startsWith(`${threadId}:`)) this.autoResumedRuns.delete(key);
    }
    for (const [reqId, sid] of this.inflight) {
      if (sid === threadId) this.inflight.delete(reqId);
    }
    for (const [reqId, sid] of this.endedRequests) {
      if (sid === threadId) this.endedRequests.delete(reqId);
    }
  }

  /** dev 探针（window.__kovaPerf 经 app-runtime-provider 注册）：各台账当前
   *  规模。增长型泄漏验证口径：翻 N 个会话前后各读一次，条数应只跟「最近
   *  活跃窗口」挂钩，而不是单调爬。 */
  debugLedgerSizes(): Record<string, number> {
    return {
      listeners: this.listeners.size,
      streams: this.streams.size,
      stamps: this.stamps.size,
      lastSeq: this.lastSeq.size,
      snapshotTail: this.snapshotTail.size,
      queuedIds: this.queuedIds.size,
      autoResumedRuns: this.autoResumedRuns.size,
      inflight: this.inflight.size,
      lastPrompts: this.lastPrompts.size,
      promptStartListeners: this.promptStartListeners.size,
      promptEndListeners: this.promptEndListeners.size,
    };
  }

  /** host-UI 契约应答（阶段 4b 决策：审批/提问走 pi-interactions 工具卡原路径
   *  ——data-toolApproval/data-question chunk 直拦喂 store，快照 hostUiRequests
   *  恒空，本方法实际不会被走到；confirm 映射保留兜底，select/input/editor
   *  维持拒绝结算防悬挂） */
  async respondToHostUiRequest(
    threadId: string,
    response: PiHostUiResponse,
  ): Promise<void> {
    if ("confirmed" in response) {
      await this.transport.request({
        type: "tool_confirm",
        threadId,
        approvalId: response.requestId,
        approved: response.confirmed,
      });
      return;
    }
    // select/input/editor 应答无处可去：按拒绝结算，别让审批永久挂起
    await this.transport.request({
      type: "tool_confirm",
      threadId,
      approvalId: response.requestId,
      approved: false,
    });
  }

  subscribe(
    threadId: string,
    listener: (event: PiClientEvent) => void,
    options?: { includeSnapshot?: boolean },
  ): () => void {
    let set = this.listeners.get(threadId);
    if (!set) {
      set = new Set();
      this.listeners.set(threadId, set);
    }
    set.add(listener);
    this.publishWatchedSessions();
    void this.ensureEventWatcher();
    // 契约默认快照先行：冷读直接落定（force：重订阅同指纹也要拿到初帧），
    // 之后实时事件增量，收尾帧/换代兜底拉快照
    if (options?.includeSnapshot !== false) {
      void this.refreshNow(threadId, { force: true, full: true });
      // 刷新/挂载恢复（4b）：权威拉取补挂起审批/提问卡（幂等并入）
      void this.pullPendingInteractions(threadId);
    }
    return () => {
      const current = this.listeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(threadId);
        this.streams.delete(threadId);
        this.stamps.delete(threadId);
        this.lastSeq.delete(threadId);
        this.lastMessageSeq.delete(threadId);
        this.snapshotTail.delete(threadId);
        clearModelGateState(threadId);
        this.queuedIds.delete(threadId);
      }
      this.publishWatchedSessions();
    };
  }

  /**
   * 把「本窗口正在看的会话」同步给桌面壳：主进程据此裁掉后台会话的逐 token
   * 增量（多会话并发时不再逐帧跨进程送给完全不看它的窗口）。集合没变就不发，
   * 订阅/退订本身是高频动作。
   */
  private publishWatchedSessions(): void {
    const report = this.transport.watchSessions;
    if (!report) return;
    const ids = [...this.listeners.keys()].sort();
    const key = ids.join("\n");
    if (key === this.watchedKey) return;
    this.watchedKey = key;
    report(ids);
  }

  /** prompt 终结（finish/error 帧）：通知观察席一次。调用点已先删 inflight，
   *  同一 reqId 的后续帧不会再进来，天然只通知一次。 */
  private notifyPromptEnd(sessionId: string, requestId: string) {
    for (const listener of this.promptEndListeners.get(sessionId) ?? []) {
      try {
        listener(requestId);
      } catch (err) {
        console.error("[PiClientBase] promptEnd listener threw", err);
      }
    }
  }

  /** prompt 真的开跑（start 帧）的观察席：控制器用它把「本地乐观队列条目」与
   *  「服务端实际没排队、已直接执行」的对账收敛（见 ThreadController 的
   *  dropLocalQueueEntry）。同一 id 只会通知一次（start 每流一帧）。 */
  onPromptStart(
    threadId: string,
    listener: (requestId: string) => void,
  ): () => void {
    let set = this.promptStartListeners.get(threadId);
    if (!set) {
      set = new Set();
      this.promptStartListeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      const current = this.promptStartListeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.promptStartListeners.delete(threadId);
    };
  }

  /** prompt 终结（finish/error 帧）的观察席：控制器用它撤掉起跑时上屏、
   *  却始终没等到回显的乐观用户消息（见 ThreadController 的
   *  finishPendingPrompt）。与 onPromptStart 同款登退订。 */
  onPromptEnd(
    threadId: string,
    listener: (requestId: string) => void,
  ): () => void {
    let set = this.promptEndListeners.get(threadId);
    if (!set) {
      set = new Set();
      this.promptEndListeners.set(threadId, set);
    }
    set.add(listener);
    return () => {
      const current = this.promptEndListeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.promptEndListeners.delete(threadId);
    };
  }
}

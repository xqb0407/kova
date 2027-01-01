// vendored from assistant-ui `@assistant-ui/react-pi@0.0.25` (MIT) —
// https://github.com/assistant-ui/assistant-ui/tree/main/packages/react-pi
// 保留上游文件名与结构以便对照上游 cherry-pick；改动需在此注明：
// vendored path: src/threadState.ts（runtime/ 子目录对应上游 src/runtime/）

/**
 * Pure, incremental per-thread reducer.
 *
 * Design:
 * - The canonical transcript is `PiAgentMessage[]`. A `snapshot` event replaces
 *   it wholesale and is **authoritative** — so the reducer never depends on
 *   fragile event ordering; any divergence self-heals on the next snapshot.
 * - Between snapshots, streaming events patch only the changed tail:
 *   `message_start` appends, `message_update` replaces the streaming assistant
 *   message in place (Pi guarantees `start` before partial updates), and
 *   `tool_execution_update` buffers live partial output by `toolCallId`.
 * - Unknown event types are tolerated: they bump `lastSeq` and are otherwise
 *   ignored (the controller layers a full-refresh fallback on top).
 *
 * This module is browser-safe and imports no `@earendil-works/*` packages.
 */

import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiClientEvent,
  PiContextUsage,
  PiHostUiRequest,
  PiQueueEntry,
  PiRuntimeReadiness,
  PiThreadMetadata,
  PiThreadSnapshot,
  PiUsage,
  SteerDelivery,
} from "../types";
import { seqOf } from "./messageIdPins";
export type PiRunStatus = "idle" | "running" | "failed";

/** 投递阶段只升不降：事件/快照乱序时保留更靠后的阶段。 */
const STEER_DELIVERY_PHASE_RANK: Record<SteerDelivery["phase"], number> = {
  submitting: 0,
  accepted: 1,
  recorded: 2,
  requeued: 3,
  cancelled: 4,
  rejected: 4,
};

export type PiLoadState = "pending" | "loading" | "loaded";

export interface PiToolExecutionState {
  toolCallId: string;
  toolName?: string;
  args?: unknown;
  /** Latest streaming partial result (same shape as the final tool result:
   * `{ content: [{ type: "text", text }], details? }`). Superseded by the
   * `toolResult` message once it lands in the transcript. */
  partialResult?: unknown;
  status: "running" | "complete" | "error";
  /** 工具 execute() 的权威耗时（pi-agent-core 1.1+，客户端 wall clock 无关）。 */
  durationMs?: number;
  /** 结束时刻（客户端收到 end 帧的 wall clock；用于 timing 的 completedAt）。 */
  completedAt?: number;
  /** 工具自身返回的 usage（如图片生成消耗的 token）。 */
  usage?: PiUsage;
  /** MCP/工具返回的结构化结果（仅直播态；历史消息不落此字段）。 */
  structuredContent?: unknown;
}

export interface PiThreadState {
  threadId: string;
  metadata: PiThreadMetadata;
  /** Canonical transcript — source of truth for projection. */
  messages: readonly PiAgentMessage[];
  /** 分页窗（§6）：本窗之前的更早转录行（loadMoreHistory 逐页前置；seq 升序，
   *  与本窗衔接）。投影输入 = olderMessages + messages；快照替换只动 messages，
   *  旧页因此不会被后台刷新冲掉。 */
  olderMessages: readonly PiAgentMessage[];
  /** 本窗/已加载页之前还有更早行（列表上沿「加载更多」的开关）。 */
  historyHasMore: boolean;
  /** 上一页拉取在途（列表上沿 loading 态；防重复触发）。 */
  historyLoading: boolean;
  /** Index into `messages` of the assistant message currently streaming, or
   * `undefined` when not streaming. */
  streamingMessageIndex: number | undefined;
  /** Live streaming tool output, keyed by `toolCallId`. */
  toolExecutions: Readonly<Record<string, PiToolExecutionState>>;
  runStatus: PiRunStatus;
  // 改动（4a）：条目化队列（id = 真实 reqId），支撑逐项操作；上游为内容字符串
  // 改动（v3.1）：paused = 队列暂停位（sidecar 快照 queuePaused / queue_update
  // 透传），缺省 false——旧快照/旧事件照常回放
  queue: {
    steering: readonly PiQueueEntry[];
    followUp: readonly PiQueueEntry[];
    paused: boolean;
  };
  /** 并入投递状态（独立于普通队列）：已受理、尚未形成气泡的并入项。
   *  与 queue.steering 分离——不参与容量、派发、暂停与发送锁。 */
  steerDeliveries: readonly SteerDelivery[];
  contextUsage: PiContextUsage | undefined;
  compaction: { active: boolean; reason?: "manual" | "threshold" | "overflow" };
  retry: { active: boolean; attempt: number };
  /** Pending blocking host-UI requests (Pi's approval surface). */
  hostUiRequests: readonly PiHostUiRequest[];
  readiness: PiRuntimeReadiness | undefined;
  lastError: string | undefined;
  loadState: PiLoadState;
  /** Sequence watermark for ordering/dedup. An authoritative snapshot can
   * lower it when the supervisor starts a new sequence. */
  lastSeq: number;
}

const EMPTY_METADATA = (threadId: string): PiThreadMetadata => ({
  id: threadId,
  status: "idle",
});

export const createPiThreadState = (threadId: string): PiThreadState => ({
  threadId,
  metadata: EMPTY_METADATA(threadId),
  messages: [],
  olderMessages: [],
  historyHasMore: false,
  historyLoading: false,
  streamingMessageIndex: undefined,
  toolExecutions: {},
  runStatus: "idle",
  queue: { steering: [], followUp: [], paused: false },
  steerDeliveries: [],
  contextUsage: undefined,
  compaction: { active: false },
  retry: { active: false, attempt: 0 },
  hostUiRequests: [],
  readiness: undefined,
  lastError: undefined,
  loadState: "pending",
  lastSeq: 0,
});

const isAssistantMessage = (
  message: PiAgentMessage | undefined,
): message is PiAssistantMessage => message?.role === "assistant";

const withMetadataStatus = (
  metadata: PiThreadMetadata,
  status: PiThreadState["metadata"]["status"],
): PiThreadMetadata =>
  metadata.status === status ? metadata : { ...metadata, status };

const withMetadataActivity = (
  metadata: PiThreadMetadata,
  compaction: PiThreadState["compaction"],
  retry: PiThreadState["retry"],
): PiThreadMetadata =>
  metadata.compactionActive === compaction.active &&
  metadata.retryActive === retry.active &&
  metadata.retryAttempt === retry.attempt
    ? metadata
    : {
        ...metadata,
        compactionActive: compaction.active,
        retryActive: retry.active,
        retryAttempt: retry.attempt,
      };

/** 按 seq 归并「旧于 windowFirst」的行（olderMessages + 上一窗的行），seq 升序去重。
 *  分页窗上任一快照替换 messages 时用它捡回本窗之前的已加载行：
 *  ① 此前逐页前置的旧页；② 上一窗里落在新窗首之前的部分——转录增长后新窗首
 *  右移，两窗之间的行只能从旧窗捡，否则上翻出现空档。
 *  只有带分页元数据（firstSeq）的窗口才捡：全量快照本身已含全部行，捡了重复。
 *  无 seq 的行（在飞 partial）恒属尾部，不捡。 */
const carryOlderRows = (
  older: readonly PiAgentMessage[],
  previous: readonly PiAgentMessage[],
  windowFirst: number | undefined,
): readonly PiAgentMessage[] => {
  if (windowFirst === undefined) return older.length ? [] : older;
  // 合并已加载旧页与当前/上一窗中落在新窗首之前的行，保持严格时间序：
  // - 有 __seq 的行按 seq 排序（prependOlderHistory 传入的新旧页顺序可能相反）；
  // - 无 __seq 但带 __stableId 的合成行（model_change 分隔线）锚定在它前面
  //   最近一条带 seq 的行之后（compaction 行也带 __seq，可做锚点），不能像
  //   旧实现那样被 seq Map 静默丢掉，也不能在 prepend 时被排到错误位置。
  const entries: Array<{
    message: PiAgentMessage;
    anchor: number;
    /* 0 = 带 seq 的真实行；1 = 锚在 anchor 行之后的合成行；2 = 无任何 seq 锚的前置合成行 */
    kind: 0 | 1 | 2;
    order: number;
  }> = [];
  const seenSeq = new Set<number>();
  const seenStable = new Set<string>();
  // 先见者胜：older 优先于 previous（旧页对象身份保留，重放不换行身份）；
  // 对 prependOlderHistory 来说两页本来不重叠，谁先谁后不影响去重结果。
  for (const source of [older, previous]) {
    let firstSeq: number | undefined;
    for (const message of source) {
      const seq = seqOf(message);
      if (seq !== undefined && (firstSeq === undefined || seq < firstSeq)) firstSeq = seq;
    }
    let lastSeq: number | undefined;
    let order = 0;
    for (const message of source) {
      const seq = seqOf(message);
      if (seq !== undefined) {
        lastSeq = seq;
        if (seq >= windowFirst) continue;
        if (seenSeq.has(seq)) continue;
        seenSeq.add(seq);
        entries.push({ message, anchor: seq, kind: 0, order: order++ });
        continue;
      }
      const stableId = (message as { __stableId?: unknown }).__stableId;
      if (typeof stableId !== "string" || stableId.length === 0) continue;
      if (seenStable.has(stableId)) continue;
      if (lastSeq !== undefined) {
        if (lastSeq >= windowFirst) continue; // 属于新窗，新快照会自带
      } else if (firstSeq !== undefined && firstSeq >= windowFirst) {
        // 源数组开头的合成行（前导隐藏行被跳过后可能出现）：它属于新窗，
        // 不能搬进 older，否则和当前快照里的同一 stableId 重复。
        continue;
      }
      seenStable.add(stableId);
      // 前导合成行锚在源数组第一条 seq 之前（0.5 个 seq 间隔），这样更早页
      // 的 seq 行仍排在它前面，不会因为 anchor=-1 被顶到整个历史最前。
      const anchor =
        lastSeq !== undefined
          ? lastSeq
          : firstSeq !== undefined
            ? firstSeq - 0.5
            : -1;
      entries.push({
        message,
        anchor,
        kind: lastSeq === undefined ? 2 : 1,
        order: order++,
      });
    }
  }
  if (entries.length === 0) {
    return older.length ? [] : older;
  }
  entries.sort(
    (a, b) =>
      a.anchor - b.anchor ||
      a.kind - b.kind ||
      (a.kind === 0 ? 0 : a.order - b.order),
  );
  const out = entries.map((entry) => entry.message);
  // 内容与旧数组一致（同序同行）时保持引用：快照反复派发不产生新的投影输入
  if (
    out.length === older.length &&
    out.every((message, index) => message === older[index])
  ) {
    return older;
  }
  return out;
};

/** 同一次并入尝试的阶段合并：阶段只升不降；turnId 不同说明是旧轮/旧尝试的
 *  迟到事件，不能覆盖当前轮或本地新尝试。 */
const mergeSteerDelivery = (
  previous: SteerDelivery | undefined,
  incoming: SteerDelivery,
  activeTurnId: string | undefined,
): SteerDelivery => {
  if (previous?.turnId && incoming.turnId && previous.turnId !== incoming.turnId) {
    const incomingCurrent = incoming.turnId === activeTurnId;
    const previousCurrent = previous.turnId === activeTurnId;
    // 当前轮的本地等待项不能被旧轮事件覆盖
    if (previousCurrent && !incomingCurrent) return previous;
    // 本地新尝试（submitting）等自己的受理事件
    if (previous.phase === "submitting" && !incomingCurrent) return previous;
    // 当前轮的新事件可以推进旧轮留下的阶段
    return { ...previous, ...incoming };
  }
  const phase =
    previous &&
    STEER_DELIVERY_PHASE_RANK[previous.phase] >
      STEER_DELIVERY_PHASE_RANK[incoming.phase]
      ? previous.phase
      : incoming.phase;
  const merged: SteerDelivery = { ...previous, ...incoming, phase };
  if (!incoming.text && previous?.text) merged.text = previous.text;
  if (
    (!incoming.attachments || incoming.attachments.length === 0) &&
    previous?.attachments
  ) {
    merged.attachments = previous.attachments;
  }
  return merged;
};

/** 快照里的并入投递集合是权威的，但服务端 active 集合里没有的本地条目不能
 *  因为显式 [] 就提前撤条：只有气泡/回队行（pruneSteerDeliveries）或明确
 *  终止（cancelled/rejected）才能结束等待。旧端快照没有该字段时保留本地状态。 */
const mergeSnapshotSteerDeliveries = (
  state: PiThreadState,
  snapshot: PiThreadSnapshot,
): readonly SteerDelivery[] => {
  const server = snapshot.metadata.steerDeliveries;
  if (server === undefined) return state.steerDeliveries;
  const byId = new Map<string, SteerDelivery>(
    state.steerDeliveries.map((delivery) => [delivery.requestId, delivery]),
  );
  const serverIds = new Set(server.map((delivery) => delivery.requestId));
  const activeTurnId =
    snapshot.metadata.activeTurnId ?? state.metadata.activeTurnId;
  const settledSnapshot = snapshot.metadata.status !== "running";
  for (const delivery of server) {
    byId.set(
      delivery.requestId,
      mergeSteerDelivery(
        byId.get(delivery.requestId),
        delivery,
        activeTurnId,
      ),
    );
  }
  for (const [requestId, delivery] of byId) {
    if (serverIds.has(requestId)) continue;
    if (delivery.phase === "cancelled" || delivery.phase === "rejected") {
      byId.delete(requestId);
      continue;
    }
    // 快照明确表明线程已空闲，且服务端 active 集合里没有它：没有进行中的
    // 宿主轮可继续承载这条并入，保留只会留下永久等待行。submitting 例外
    // （请求可能仍在途，等它自己的结果）。
    if (settledSnapshot && delivery.phase !== "submitting") {
      byId.delete(requestId);
    }
  }
  return [...byId.values()];
};

/** 增量快照：保留本地 prefix（seq <= afterSeq 的行），只并入新行。
 *
 *  - 有 seq 的行按 seq 过滤；
 *  - 无 seq 但带 `__stableId` 的合成行（model_change 分隔线）保留，并按
 *    stableId 去重——设定行不占 seq，delta 无法用 seq 判断是否已存在；
 *  - 无 seq 的在飞 partial 只在 delta 没有新正文时保留（下一次持久化行接管）。
 *
 * 返回 null = base 不连续（本地最后一条已落盘 seq 与 afterSeq 不符），调用方
 * 应走全量兜底，绝不能把 delta 当全量直接替换 messages。 */
const mergeIncrementalSnapshot = (
  previous: readonly PiAgentMessage[],
  incoming: readonly PiAgentMessage[],
  afterSeq: number,
  baseSeq: number | undefined,
): readonly PiAgentMessage[] | null => {
  const prefix: PiAgentMessage[] = [];
  const stableIds = new Set<string>();
  let lastSeq: number | undefined;
  for (const message of previous) {
    const seq = seqOf(message);
    if (seq !== undefined) {
      if (seq <= afterSeq) {
        prefix.push(message);
        lastSeq = seq;
      }
      continue;
    }
    const stableId = (message as { __stableId?: unknown }).__stableId;
    if (typeof stableId === "string" && stableId.length > 0) {
      prefix.push(message);
      stableIds.add(stableId);
      continue;
    }
    // 无 seq 的流式尾巴：delta 带新正文时丢弃（快照行才是权威）；
    // 只更新 metadata 的空 delta 保留它，避免画面闪断。
    if (incoming.length === 0) prefix.push(message);
  }
  if (baseSeq !== undefined && lastSeq !== baseSeq) return null;
  if (baseSeq === undefined && afterSeq > 0 && lastSeq !== afterSeq) return null;

  const appended: PiAgentMessage[] = [];
  for (const message of incoming) {
    const seq = seqOf(message);
    if (seq !== undefined && seq <= afterSeq) continue;
    const stableId = (message as { __stableId?: unknown }).__stableId;
    if (typeof stableId === "string" && stableId.length > 0) {
      if (stableIds.has(stableId)) continue;
      stableIds.add(stableId);
    }
    appended.push(message);
  }
  return [...prefix, ...appended];
};

const applySnapshot = (
  state: PiThreadState,
  snapshot: PiThreadSnapshot,
): PiThreadState => {
  const runStatus: PiRunStatus =
    snapshot.metadata.status === "running"
      ? "running"
      : snapshot.metadata.status === "failed"
        ? "failed"
        : "idle";
  // Older supervisors omit activity flags, so settled status remains their
  // only signal that neither operation is in flight.
  const settled = runStatus !== "running";
  const compactionActive =
    snapshot.metadata.compactionActive ??
    (settled ? false : state.compaction.active);
  const retryActive =
    snapshot.metadata.retryActive ?? (settled ? false : state.retry.active);

  const compaction = compactionActive
    ? { ...state.compaction, active: true }
    : { active: false };
  const retry = retryActive
    ? {
        active: true,
        attempt: snapshot.metadata.retryAttempt ?? state.retry.attempt,
      }
    : { active: false, attempt: 0 };

  // 增量快照只并入新行；base 不连续时保持原状态，由控制器触发一次全量 load。
  // reset 响应本身已回退为全量（服务端保证），按全量替换处理。
  const incremental =
    snapshot.incremental === true &&
    snapshot.reset !== true &&
    typeof snapshot.afterSeq === "number";
  const incomingMessages = incremental
    ? (mergeIncrementalSnapshot(
        state.messages,
        snapshot.messages,
        snapshot.afterSeq as number,
        snapshot.baseSeq,
      ) ?? null)
    : snapshot.messages;
  if (incomingMessages === null) {
    // 不在这里拉网络：pure reducer 只拒绝错误合并；控制器层的 guard 会
    // 用 load(true) 全量自愈（见 ThreadController.dispatch）。
    return state;
  }
  const messages = incomingMessages;
  const lastSnapshotMessage = messages[messages.length - 1];
  const streamingMessageIndex =
    runStatus === "running" && isAssistantMessage(lastSnapshotMessage)
      ? messages.length - 1
      : undefined;

  return {
    ...state,
    metadata: withMetadataActivity(snapshot.metadata, compaction, retry),
    messages,
    // 分页窗：快照只含尾窗，前面已加载的旧行捡回（见 carryOlderRows）。
    // 增量快照不是分页：olderMessages/historyHasMore 保持原值。
    olderMessages: incremental
      ? state.olderMessages
      : carryOlderRows(state.olderMessages, state.messages, snapshot.firstSeq),
    historyHasMore: incremental
      ? state.historyHasMore
      : (snapshot.hasMore ?? false),
    // Snapshot is authoritative: drop transient streaming pointers/buffers so
    // any divergence self-heals — except the in-flight tail pointer rebuilt above.
    streamingMessageIndex,
    toolExecutions: {},
    runStatus,
    compaction,
    retry,
    // A missing `queuedMessages` means an empty queue (snapshots omit the
    // field when there is nothing queued, and cold threads have no queue at
    // all) — keeping the prior queue here would let items drained while the
    // event stream was down survive a reconnect snapshot forever.
    // 改动（4a）：快照条目直映（queuedMessages 的 id/content 即队列条目）。
    // 附件随条目回放（协议形状，见 PiQueuedMessage.attachments）：刷新/重启后
    // 队列条缩略图与接力泵重发都不丢图（桌面端行为，移动端透传为空）。
    queue: {
      steering: (snapshot.metadata.queuedMessages ?? [])
        .filter((m) => m.mode === "steer")
        .map((m) => ({
          id: m.id,
          content: m.content,
          ...(m.attachments && m.attachments.length > 0
            ? { attachments: m.attachments }
            : {}),
          // 来源随快照回放：队列条按 task 渲染，重发时恢复 internal
          ...(m.source ? { source: m.source } : {}),
          ...(m.taskCount !== undefined ? { taskCount: m.taskCount } : {}),
        })),
      followUp: (snapshot.metadata.queuedMessages ?? [])
        .filter((m) => m.mode === "followUp")
        .map((m) => ({
          id: m.id,
          content: m.content,
          ...(m.attachments && m.attachments.length > 0
            ? { attachments: m.attachments }
            : {}),
          // 来源随快照回放：队列条按 task 渲染，重发时恢复 internal
          ...(m.source ? { source: m.source } : {}),
          ...(m.taskCount !== undefined ? { taskCount: m.taskCount } : {}),
        })),
      // 暂停位随快照恢复：暂停中刷新/重启，队列条保持暂停态；缺省 false
      paused: snapshot.metadata.queuePaused === true,
    },
    steerDeliveries: mergeSnapshotSteerDeliveries(state, snapshot),
    contextUsage: snapshot.metadata.contextUsage ?? state.contextUsage,
    hostUiRequests: snapshot.hostUiRequests ?? [],
    readiness: snapshot.readiness ?? state.readiness,
    lastError: snapshot.lastError,
    loadState: "loaded",
  };
};

/** 上翻一页（§6）：更早的行前置进 olderMessages（seq 升序去重），并更新 hasMore。
 *  windowFirst 取当前窗首行的 seq——页行只会落在它之前；窗口为空（空会话）时
 *  视为无边界。全部行被去重吞掉时保持引用不变（避免无谓重渲）。 */
export const prependOlderHistory = (
  state: PiThreadState,
  rows: readonly PiAgentMessage[],
  hasMore: boolean,
): PiThreadState => {
  const windowFirst = seqOf(state.messages[0]) ?? Number.POSITIVE_INFINITY;
  const merged = carryOlderRows(state.olderMessages, rows, windowFirst);
  if (merged === state.olderMessages && state.historyHasMore === hasMore) {
    return state;
  }
  return { ...state, olderMessages: merged, historyHasMore: hasMore };
};

const replaceAt = <T>(arr: readonly T[], index: number, value: T): T[] => {
  const next = arr.slice();
  next[index] = value;
  return next;
};

const upsertToolExecution = (
  state: PiThreadState,
  toolCallId: string,
  patch: Partial<PiToolExecutionState>,
): PiThreadState => ({
  ...state,
  toolExecutions: {
    ...state.toolExecutions,
    [toolCallId]: {
      // 改动：上游写法为先铺默认值再展开旧值（toolCallId/status 会被旧值覆盖，
      // TS2783 报错），此处等价改写为「无旧值时才铺默认」，语义不变
      ...(state.toolExecutions[toolCallId] ?? {
        toolCallId,
        status: "running",
      }),
      ...patch,
    },
  },
});

export const removeHostUiRequest = (
  state: PiThreadState,
  requestId: string,
): PiThreadState => {
  if (!state.hostUiRequests.some((r) => r.id === requestId)) return state;
  return {
    ...state,
    hostUiRequests: state.hostUiRequests.filter((r) => r.id !== requestId),
  };
};

/**
 * Apply a single client event. Pure: returns a new state (or the same reference
 * when nothing changed). Non-snapshot events older than `lastSeq` are ignored;
 * current snapshots apply as authoritative state.
 */
export const reducePiThreadState = (
  state: PiThreadState,
  event: PiClientEvent,
): PiThreadState => {
  // Errors bypass the dedup guard alongside snapshots: they can be emitted
  // out-of-band (e.g. a failed `subscribe` is reported at seq 0, below any
  // live seq) and re-applying one is harmless.
  if (
    event.type !== "snapshot" &&
    event.type !== "error" &&
    event.seq <= state.lastSeq
  ) {
    return state;
  }

  const stamped = (next: PiThreadState): PiThreadState =>
    next === state && event.seq <= state.lastSeq
      ? next
      : { ...next, lastSeq: Math.max(state.lastSeq, event.seq) };

  switch (event.type) {
    case "snapshot": {
      const next = applySnapshot(state, event.snapshot);
      const sequenceReset = event.seq < state.lastSeq;
      return {
        ...next,
        lastSeq: sequenceReset
          ? Math.max(event.seq, event.snapshot.seq ?? 0)
          : Math.max(state.lastSeq, event.seq, event.snapshot.seq ?? 0),
      };
    }

    case "agent_start":
      return stamped({
        ...state,
        runStatus: "running",
        lastError: undefined,
        metadata: { ...withMetadataStatus(state.metadata, "running"), activeTurnId: event.turnId },
      });

    case "agent_end": {
      const running = event.willRetry === true;
      return stamped({
        ...state,
        runStatus: running ? "running" : "idle",
        streamingMessageIndex: undefined,
        metadata: withMetadataStatus(
          state.metadata,
          running ? "running" : "idle",
        ),
      });
    }

    case "message_start": {
      const messages = [...state.messages, event.message];
      return stamped({
        ...state,
        messages,
        streamingMessageIndex: isAssistantMessage(event.message)
          ? messages.length - 1
          : state.streamingMessageIndex,
      });
    }

    case "message_update": {
      // The event carries the full current assistant message; replace the
      // streaming tail in place. If we somehow have no streaming pointer yet
      // (e.g. update before start), append it.
      if (
        state.streamingMessageIndex !== undefined &&
        state.streamingMessageIndex < state.messages.length
      ) {
        return stamped({
          ...state,
          messages: replaceAt(
            state.messages,
            state.streamingMessageIndex,
            event.message,
          ),
        });
      }
      const messages = [...state.messages, event.message];
      return stamped({
        ...state,
        messages,
        streamingMessageIndex: messages.length - 1,
      });
    }

    case "message_end": {
      if (
        state.streamingMessageIndex !== undefined &&
        state.streamingMessageIndex < state.messages.length
      ) {
        return stamped({
          ...state,
          messages: replaceAt(
            state.messages,
            state.streamingMessageIndex,
            event.message,
          ),
          streamingMessageIndex: undefined,
        });
      }
      return stamped({ ...state, streamingMessageIndex: undefined });
    }

    case "tool_execution_start":
      return stamped(
        upsertToolExecution(state, event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
          status: "running",
        }),
      );

    case "tool_execution_update":
      return stamped(
        upsertToolExecution(state, event.toolCallId, {
          ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
          partialResult: event.partialResult,
          status: "running",
        }),
      );

    case "tool_execution_end": {
      const result = event.result as
        | { usage?: PiUsage; structuredContent?: unknown }
        | null
        | undefined;
      return stamped(
        upsertToolExecution(state, event.toolCallId, {
          partialResult: event.result,
          status: event.isError ? "error" : "complete",
          ...(typeof event.durationMs === "number"
            ? { durationMs: event.durationMs }
            : {}),
          completedAt: Date.now(),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(result && result.structuredContent !== undefined
            ? { structuredContent: result.structuredContent }
            : {}),
        }),
      );
    }

    case "queue_update":
      return stamped({
        ...state,
        queue: {
          steering: event.steering,
          followUp: event.followUp,
          paused: event.paused === true,
        },
      });

    case "steer_delivery_update": {
      const byId = new Map<string, SteerDelivery>(
        state.steerDeliveries.map((delivery) => [delivery.requestId, delivery]),
      );
      for (const delivery of event.deliveries) {
        byId.set(
          delivery.requestId,
          mergeSteerDelivery(
            byId.get(delivery.requestId),
            delivery,
            state.metadata.activeTurnId,
          ),
        );
      }
      for (const settled of event.settled ?? []) {
        const previous = byId.get(settled.requestId);
        // 旧轮/旧尝试的迟到结算不能覆盖同 requestId 的新一轮并入
        if (
          previous?.turnId &&
          settled.turnId &&
          previous.turnId !== settled.turnId
        ) {
          continue;
        }
        if (settled.outcome === "cancelled" || settled.outcome === "rejected") {
          byId.delete(settled.requestId);
          continue;
        }
        // 没有本地等待行的终止结果不需要补建：气泡/回队行就是全部展示。
        if (!previous) continue;
        byId.set(settled.requestId, {
          ...previous,
          phase: settled.outcome,
          ...(settled.messageSeq !== undefined
            ? { messageSeq: settled.messageSeq }
            : {}),
          ...(settled.error ? { error: settled.error } : {}),
        });
      }
      return stamped({ ...state, steerDeliveries: [...byId.values()] });
    }

    case "compaction_start": {
      const compaction = { active: true, reason: event.reason };
      return stamped({
        ...state,
        compaction,
        metadata: withMetadataActivity(state.metadata, compaction, state.retry),
      });
    }

    case "compaction_end": {
      const compaction = { active: false };
      return stamped({
        ...state,
        compaction,
        metadata: withMetadataActivity(state.metadata, compaction, state.retry),
      });
    }

    case "auto_retry_start": {
      const retry = { active: true, attempt: event.attempt };
      return stamped({
        ...state,
        retry,
        metadata: withMetadataActivity(state.metadata, state.compaction, retry),
      });
    }

    case "auto_retry_end": {
      const retry = { active: false, attempt: 0 };
      return stamped({
        ...state,
        retry,
        metadata: withMetadataActivity(state.metadata, state.compaction, retry),
      });
    }

    case "context_usage":
      return stamped({ ...state, contextUsage: event.contextUsage });

    case "session_info_changed": {
      const metadata = { ...state.metadata };
      if (event.name !== undefined) metadata.title = event.name;
      else delete metadata.title;
      return stamped({ ...state, metadata });
    }

    case "thinking_level_changed":
      return stamped({
        ...state,
        metadata: {
          ...state.metadata,
          config: { ...state.metadata.config, thinkingLevel: event.level },
        },
      });

    case "extension_ui_request": {
      const exists = state.hostUiRequests.some(
        (r) => r.id === event.request.id,
      );
      if (exists) return stamped(state);
      return stamped({
        ...state,
        hostUiRequests: [...state.hostUiRequests, event.request],
      });
    }

    case "extension_ui_resolved":
      return stamped(removeHostUiRequest(state, event.requestId));

    case "error":
      return stamped({
        ...state,
        lastError: event.error,
        runStatus: "failed",
        metadata: withMetadataStatus(state.metadata, "failed"),
      });

    case "agent_settled":
    case "entry_appended":
      return stamped(state);

    default:
      // Forward-compatible: unknown event types are tolerated (seq bumped via
      // `stamped`), the controller decides whether to full-refresh.
      return stamped(state);
  }
};

/**
 * 投递等待行的展示交接：只有在收到确凿的接替证据后才撤条，不能因为服务端
 * active 集合里消失就当作送达。
 *
 * - 任意阶段：消息流里出现同 `steerRequestId` 的 user 行 → 气泡已接管；
 * - recorded：同样等气泡，不按时间撤；
 * - requeued：同 id 的普通队列行出现 → 队列条接管；
 * - cancelled/rejected：明确终止，直接撤。
 */
export const pruneSteerDeliveries = (
  state: PiThreadState,
): PiThreadState => {
  if (state.steerDeliveries.length === 0) return state;
  const delivered = new Set<string>();
  for (const message of state.messages) {
    const requestId = (message as { steerRequestId?: unknown }).steerRequestId;
    if (message.role === "user" && typeof requestId === "string") {
      delivered.add(requestId);
    }
  }
  const followUpIds = new Set(state.queue.followUp.map((entry) => entry.id));
  const next = state.steerDeliveries.filter((delivery) => {
    if (delivery.phase === "cancelled" || delivery.phase === "rejected") {
      return false;
    }
    if (delivered.has(delivery.requestId)) return false;
    if (delivery.phase === "requeued" && followUpIds.has(delivery.requestId)) {
      return false;
    }
    return true;
  });
  return next.length === state.steerDeliveries.length
    ? state
    : { ...state, steerDeliveries: next };
};

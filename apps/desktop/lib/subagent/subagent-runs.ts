"use client";

import { useEffect, useSyncExternalStore } from "react";
import { piRequest, type PiResponse } from "@/lib/pi/pi-bridge";
import {
  getPiChannel,
  type SubagentActivityItem,
  type SubagentRunStatus,
} from "@/lib/pi/pi-channel";
import { getPanelTabs, openPanelTab, setActivePanelTab } from "@/lib/panels/panel-tabs";
import { piSessionIdForThread } from "@/lib/pi/pi-thread-adapter";

/**
 * 子智能体运行状态 store（sidecar Task 委派的投影，面板 tab 与消息行的事实源）。
 *
 * 三条数据路（互补，任一先到都能立起条目）：
 * 1. prompt 流内 data-subagentDelegation chunk（Task 启动时发起）：
 *    toolCallId ↔ delegationId 绑定 + 元信息；刷新 attach 会回放，
 *    transport postTransform 拦截后喂 applyDelegationChunk。
 * 2. 无 id 通知行 subagent_activity（subscribeSubagentActivity，桌面通道）：
 *    delegate 的思考/正文增量、工具起止、轮次、结算终态，实时流式进 blocks。
 * 3. get_subagent_activity 快照（打开 tab 时按需拉）：刷新后补历史活动、
 *    点开已完成的委派；查无记录（sidecar 重启/被清理）置 expired。
 *
 * 历史重建（get_history）没有绑定 chunk：TaskToolUI 从结果文本解析
 * "Delegation <8位> started" 兜底，store 按 ≥4 位前缀认领条目。
 */

export type { SubagentActivityItem, SubagentRunStatus };

/** 归并后的活动块：thinking/text 增量在 store 内就地合并（数组不随 token 增长） */
export type SubagentBlock =
  | { kind: "turn"; n: number; at: number }
  /** 已发送的插入消息（SendMessage / 对话页输入；渲染成 user 气泡） */
  | { kind: "message"; text: string; at: number }
  | {
      kind: "thinking" | "text";
      id: string;
      text: string;
      done: boolean;
      startedAt: number;
      endedAt?: number;
    }
  | {
      kind: "tool";
      toolCallId: string;
      toolName: string;
      argsSummary?: string;
      /** write/edit 的结构化路径（新 sidecar 提供；老记录回退 argsSummary） */
      filePath?: string;
      resultSummary?: string;
      failed?: boolean;
      done: boolean;
      at: number;
    }
  | {
      /** provider 自动重试行（delegate 无自己的 UI 流，靠活动流上屏） */
      kind: "retry";
      attempt: number;
      maxRetries: number;
      delayMs: number;
      code: string;
      message?: string;
      at: number;
    };

export type SubagentRunState = {
  delegationId: string;
  agentName: string;
  /** 本次委派实际使用的模型（消息卡「模型名」一行；旧 sidecar 缺省） */
  modelId?: string;
  description?: string;
  status: SubagentRunStatus;
  /** 运行模式：detached = 后台任务（面板徽标 + 停止按钮；旧 sidecar 缺省 = attached） */
  mode?: "attached" | "detached";
  startedAt?: number;
  completedAt?: number;
  turns: number;
  toolCalls: number;
  /** 最终报告（status 条目 / 快照带回） */
  report?: string;
  blocks: SubagentBlock[];
  /** 快照已拉取过（成功或 expired），避免重复请求 */
  hydrated: boolean;
  /** 快照查无此委派（重启/记录被清）：面板显示过期空态 */
  expired: boolean;
  /** 终态且留有存档历史：面板输入行可 resume（running 时无关） */
  canResume: boolean;
  /** 本轮运行起点（resume 标记时间）；running 时缺省回落 startedAt */
  activeSince?: number;
};

/** 本地活动块上限（sidecar 缓冲 400；实时流再高一个量级封顶，防长任务撑爆） */
const MAX_LOCAL_BLOCKS = 1200;

const runs = new Map<string, SubagentRunState>();
/** toolCallId -> delegationId（data-subagentDelegation 绑定） */
const bindings = new Map<string, string>();
/**
 * sessionId/草稿 threadId -> 委派 id 集合（会话归属索引）。
 *
 * 输入框上方的状态胶囊要常驻显示「本会话的委派运行数」，不能靠逐 token 扫
 * 消息流（流式热路径），所以归属在 chunk 拦截口记账：data-subagentDelegation
 * 随活跃请求流发出，拦截处拿得到帧上的 sessionId。键规则与 pi-bg-tasks 同款
 * ——sidecar 对「本会话新建的线程」发的是草稿 threadId，读取侧经
 * piSessionIdForThread 归一 + 惰性搬移（会话绑定完成后草稿键搬到会话键）。
 */
const sessionRuns = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
const hydrating = new Set<string>();

/** 把委派记到会话名下（chunk 拦截口调用；键 = 帧上的原始 sessionId/草稿 id） */
function indexSession(sessionKey: string, delegationId: string): void {
  let set = sessionRuns.get(sessionKey);
  if (!set) {
    set = new Set();
    sessionRuns.set(sessionKey, set);
  }
  set.add(delegationId);
}

/**
 * 读取侧的键归一 + 惰性搬移（pi-bg-tasks snapshotFor 同款）：草稿期落在草稿键
 * 上的索引，在能换出 sessionId 后搬到会话键；不搬的话实时计数会永久 miss。
 */
function sessionSetFor(threadId: string): Set<string> | undefined {
  const key = piSessionIdForThread(threadId) ?? threadId;
  const hit = sessionRuns.get(key);
  if (hit) return hit;
  if (key !== threadId) {
    const legacy = sessionRuns.get(threadId);
    if (legacy) {
      sessionRuns.delete(threadId);
      sessionRuns.set(key, legacy);
      return legacy;
    }
  }
  return undefined;
}
/**
 * 产物卡只关心“有没有新的 write/edit 完成”，不关心思考/正文逐 token 增量。
 * 因此单独维护 artifactVersion：tool end 与结算时 +1，增量不 +1。
 * notify 每批合并一次广播，useSyncExternalStore 发现快照没变就不会重渲。
 */
let artifactVersion = 0;

/**
 * 活动流是 token 级增量：一条 wire 批次里可能几十条 delta。若逐条
 * `updateRun → notify`，React 的同步 store 泵会在同一批次里反复调度渲染，
 * 叠加成 "Maximum update depth exceeded"（2026-12-09 子智能体面板卡死）。
 * 通知合并到一个微任务：本批次的所有条目先并进 runs，再一次性广播；
 * getSnapshot 读的是活字典，合并后读到的就是最终状态。
 */
let notifyQueued = false;

function notify() {
  if (notifyQueued) return;
  notifyQueued = true;
  queueMicrotask(() => {
    notifyQueued = false;
    // 多行快照按"最近一次广播"缓存：广播后全部失效，下一次 getSnapshot 重建
    multiSnapshots.clear();
    // 必须遍历快照：订阅者在回调里同步重渲时可能挂载新组件（新 listener 加进
    // 同一个 Set），迭代活 Set 会把新加的也纳入本批，规模随数据量越大越容易
    // 触发 React「Maximum update depth exceeded」
    for (const l of [...listeners]) l();
  });
}

/** 外部（产物卡）订阅子代理活动；返回退订函数 */
export function subscribeSubagentRuns(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSubagentArtifactVersion(): number {
  return artifactVersion;
}

/** 子代理产物版本（useSyncExternalStore）；后台委派晚完成时产物卡能补上。 */
export function useSubagentArtifactVersion(): number {
  return useSyncExternalStore(
    subscribeSubagentRuns,
    getSubagentArtifactVersion,
    () => 0,
  );
}

/**
 * 一次订阅取多个绑定条目（快速查看的委派列表等多行消费方）。
 * 快照按键集缓存保证引用稳定（useSyncExternalStore 的要求）：两次广播之间
 * 返回同一 Map，广播后整体失效重建（notify 里 clear）。键序即身份，键集
 * 由调用方 memo；缓存上限兜底防长会话累积（超限全清，下次按需重建）。
 */
const multiSnapshots = new Map<string, Map<string, SubagentRunState | undefined>>();
const MULTI_SNAPSHOT_CACHE_LIMIT = 32;
const EMPTY_MULTI_SNAPSHOT: ReadonlyMap<string, SubagentRunState | undefined> =
  new Map();

export function useSubagentRunsByToolCalls(
  toolCallIds: readonly string[],
): ReadonlyMap<string, SubagentRunState | undefined> {
  const key = toolCallIds.join("\u0000");
  return useSyncExternalStore(
    subscribeSubagentRuns,
    () => {
      const hit = multiSnapshots.get(key);
      if (hit) return hit;
      const map = new Map<string, SubagentRunState | undefined>();
      for (const id of toolCallIds) map.set(id, getSubagentRunByToolCall(id));
      if (multiSnapshots.size >= MULTI_SNAPSHOT_CACHE_LIMIT) multiSnapshots.clear();
      multiSnapshots.set(key, map);
      return map;
    },
    () => EMPTY_MULTI_SNAPSHOT,
  );
}

/**
 * 子代理写出的交付路径：只取已完成的 write/edit 工具块。
 * 优先用 sidecar 的结构化 filePath（新记录）；老记录回退从 argsSummary 提取
 * （write/edit 的首个参数就是 file_path）。是否交付物、是否存在由产物派生层再校验。
 */
export function getSubagentArtifactPaths(toolCallId: string): string[] {
  const run = getSubagentRun(bindings.get(toolCallId));
  if (!run) return [];
  const paths: string[] = [];
  for (const block of run.blocks) {
    if (block.kind !== "tool") continue;
    if (!block.done || block.failed) continue;
    if (block.toolName !== "write" && block.toolName !== "edit") continue;
    const path = block.filePath?.trim() || block.argsSummary?.trim();
    if (path) paths.push(path);
  }
  return [...new Set(paths)];
}

function defaultState(delegationId: string): SubagentRunState {
  return {
    delegationId,
    agentName: "",
    status: "running",
    startedAt: Date.now(),
    turns: 0,
    toolCalls: 0,
    blocks: [],
    hydrated: false,
    expired: false,
    canResume: false,
  };
}

/** 浅拷贝更新（useSyncExternalStore 快照要求引用不可变） */
function updateRun(
  delegationId: string,
  mutate: (draft: SubagentRunState) => void,
): void {
  const cur = runs.get(delegationId) ?? defaultState(delegationId);
  const next: SubagentRunState = { ...cur, blocks: [...cur.blocks] };
  mutate(next);
  runs.set(delegationId, next);
  notify();
}

/** 把一条归一化活动条目并进 blocks（live 通知与快照回放共用同一 reducer） */
function applyItemTo(draft: SubagentRunState, item: SubagentActivityItem): void {
  // 有活动 = 记录真实存在：快照瞬时失败（sidecar 离线）后靠直播自愈
  draft.expired = false;
  switch (item.kind) {
    case "turn": {
      draft.turns = Math.max(draft.turns, item.n);
      draft.blocks.push({ kind: "turn", n: item.n, at: item.at });
      break;
    }
    case "thinking":
    case "text": {
      const blocks = draft.blocks;
      if (item.op === "start") {
        blocks.push({
          kind: item.kind,
          id: item.id,
          text: "",
          done: false,
          startedAt: item.at,
        });
      } else if (item.op === "delta") {
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i]!;
          if (b.kind === item.kind && b.id === item.id && !b.done) {
            blocks[i] = { ...b, text: b.text + (item.delta ?? "") };
            break;
          }
        }
        // 找不到开放块（start 丢了）：以 delta 直接起一块
        if (!blocks.some((b) => b.kind === item.kind && b.id === item.id)) {
          blocks.push({
            kind: item.kind,
            id: item.id,
            text: item.delta ?? "",
            done: false,
            startedAt: item.at,
          });
        }
      } else {
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i]!;
          if (b.kind === item.kind && b.id === item.id && !b.done) {
            blocks[i] = { ...b, done: true, endedAt: item.at };
            break;
          }
        }
      }
      break;
    }
    case "tool": {
      const blocks = draft.blocks;
      if (item.op === "start") {
        // 实时计数（live 行显示用）；status 终态条目与快照会以权威值覆盖
        draft.toolCalls += 1;
        blocks.push({
          kind: "tool",
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          argsSummary: item.argsSummary,
          ...(item.filePath ? { filePath: item.filePath } : {}),
          done: false,
          at: item.at,
        });
      } else {
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i]!;
          if (b.kind === "tool" && b.toolCallId === item.toolCallId) {
            blocks[i] = {
              ...b,
              resultSummary: item.resultSummary,
              failed: item.failed,
              done: true,
            };
            break;
          }
        }
        // 只有工具结束才可能新增可交付路径（write/edit 的 argsSummary）。
        artifactVersion += 1;
      }
      break;
    }
    case "status": {
      draft.status = item.status;
      draft.turns = item.turns;
      draft.toolCalls = item.toolCalls;
      if (item.status === "running") {
        // resume 开始标记：本轮计时从此刻起，上一轮的终态报告必须清掉，
        // 否则中断后 buildSubagentTranscript 会把旧报告当成这一轮的结果。
        draft.completedAt = undefined;
        draft.activeSince = item.at;
        draft.canResume = false;
        draft.report = undefined;
      } else {
        draft.completedAt = item.at;
        draft.activeSince = undefined;
        // 旧 sidecar 没有这个字段：不覆盖快照记录给出的 canResume（快照是
        // 权威值）；缺失时保持原值，避免把有历史的老记录误标成不可续聊。
        if (item.canResume !== undefined) draft.canResume = item.canResume;
        // 终态报告以本条为准（失败/中止轮没有报告，不能留上一轮的）
        draft.report = item.report;
      }
      artifactVersion += 1;
      break;
    }
    case "message": {
      // 本地发送的乐观插入由 sendSubagentMessage 的 pending 集合去重：
      // 广播先到则跳过（乐观插入已在），本地后发则插入。
      if (isPendingSentMessage(draft.delegationId, item.text)) break;
      draft.blocks.push({ kind: "message", text: item.text, at: item.at });
      break;
    }
    case "retry": {
      draft.blocks.push({
        kind: "retry",
        attempt: item.attempt,
        maxRetries: item.maxRetries,
        delayMs: item.delayMs,
        code: item.code,
        ...(typeof item.message === "string" ? { message: item.message } : {}),
        at: item.at,
      });
      break;
    }
  }
  if (draft.blocks.length > MAX_LOCAL_BLOCKS) {
    draft.blocks.splice(0, draft.blocks.length - MAX_LOCAL_BLOCKS);
  }
}

/** transport postTransform 拦截 data-subagentDelegation（旁路 chunk 不进消息流）。
 *  sessionId = 帧上的会话 id（pi-client-base 传入）：委派由此记入会话归属索引，
 *  胶囊的按会话计数依赖它；旧调用方不传 = 不归属（只影响胶囊计数，其余不变）。 */
export function applyDelegationChunk(data: unknown, sessionId?: string): void {
  const d = data as {
    toolCallId?: unknown;
    delegationId?: unknown;
    agentName?: unknown;
    modelId?: unknown;
    description?: unknown;
    mode?: unknown;
  };
  if (typeof d?.toolCallId !== "string" || typeof d?.delegationId !== "string") return;
  bindings.set(d.toolCallId, d.delegationId);
  if (sessionId) indexSession(sessionId, d.delegationId);
  const agentName = typeof d.agentName === "string" ? d.agentName : "";
  const modelId = typeof d.modelId === "string" ? d.modelId : undefined;
  const description = typeof d.description === "string" ? d.description : undefined;
  const mode = d.mode === "detached" ? ("detached" as const) : undefined;
  updateRun(d.delegationId, (draft) => {
    if (agentName) draft.agentName = agentName;
    if (modelId) draft.modelId = modelId;
    if (description) draft.description = description;
    // detached 随绑定落地（不用先打开面板水合）：Stop 后的「还有 N 个后台任务」提示依赖它
    if (mode) draft.mode = mode;
  });
}

/** 当前仍在运行的后台（detached）委派数：停止当前轮后的提示用。
 *  只认已绑定/已水合的条目——它们来自本会话的 Task 启动或面板快照。 */
export function countRunningDetachedRuns(): number {
  let count = 0;
  for (const run of runs.values()) {
    if (run.status === "running" && !run.expired && run.mode === "detached") {
      count += 1;
    }
  }
  return count;
}

/* --------------------- 按会话汇总（输入框上方胶囊） --------------------- */

/** 单个会话的委派汇总（胶囊常驻计数的快照原语） */
export type SubagentSessionSummary = {
  /** 归属本会话的委派总数（含终态） */
  total: number;
  /** 运行中（未过期）数 */
  running: number;
  /** 运行中且 detached（后台子任务）数：Stop 提示的计数口径 */
  detachedRunning: number;
};

const EMPTY_SUMMARY: SubagentSessionSummary = {
  total: 0,
  running: 0,
  detachedRunning: 0,
};

/**
 * 汇总缓存：notify 是 token 级批量，getSnapshot 每拍都会来读。数值没变就
 * 返回同一引用（useSyncExternalStore 靠引用判变化），胶囊才不会随流式重渲。
 * 与 multiSnapshots 不同：不随 notify 清空，靠数值对比自愈（条目集只增不减）。
 * 容量上限 + 命中触达：打开过的会话再多也不会无限累积；当前订阅的会话
 * 因 getSnapshot 频繁触达始终在最近端，不会被驱逐出缓存导致快照引用抖动。
 */
const SUMMARY_CACHE_LIMIT = 64;
const summaryCache = new Map<string, SubagentSessionSummary>();

/** 写入/触达缓存项并压到 limit 内（Map 插入序 = LRU 顺序） */
function touchCache<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function computeSummary(threadId: string): SubagentSessionSummary {
  const set = sessionSetFor(threadId);
  if (!set || set.size === 0) return EMPTY_SUMMARY;
  let total = 0;
  let running = 0;
  let detachedRunning = 0;
  for (const id of set) {
    const run = runs.get(id);
    if (!run) continue;
    total += 1;
    if (run.status === "running" && !run.expired) {
      running += 1;
      if (run.mode === "detached") detachedRunning += 1;
    }
  }
  const key = piSessionIdForThread(threadId) ?? threadId;
  const cached = summaryCache.get(key);
  if (
    cached &&
    cached.total === total &&
    cached.running === running &&
    cached.detachedRunning === detachedRunning
  ) {
    touchCache(summaryCache, key, cached, SUMMARY_CACHE_LIMIT);
    return cached;
  }
  const next: SubagentSessionSummary = { total, running, detachedRunning };
  touchCache(summaryCache, key, next, SUMMARY_CACHE_LIMIT);
  return next;
}

/** 本会话的委派汇总（输入框上方「后台」胶囊的常驻订阅；数值不变不重渲） */
export function useSubagentSessionSummary(
  threadId: string | undefined,
): SubagentSessionSummary {
  useEffect(() => {
    startSubagentRunsWatch();
  }, []);
  return useSyncExternalStore(
    subscribeRuns,
    () => (threadId ? computeSummary(threadId) : EMPTY_SUMMARY),
    () => EMPTY_SUMMARY,
  );
}

const EMPTY_RUNS_LIST: SubagentRunState[] = [];
/** 缓存按「全部 id + 对应 run 引用」逐位比对（含 undefined 缺条目的情况）：
 *  不能用「list 长度 === set.size」做前置判断——一旦索引里有缺 run 的 id，
 *  长度永远不等，每次 getSnapshot 都新建数组，useSyncExternalStore 会无限
 *  重渲（React「Maximum update depth exceeded」）。上限 8 个会话（每个条目
 *  持有整份 run 数组；popover 打开期间当前会话被频繁触达不会被驱逐）。 */
type RunsListCache = {
  ids: string[];
  entries: (SubagentRunState | undefined)[];
  list: SubagentRunState[];
};
const RUNS_LIST_CACHE_LIMIT = 8;
const runsListCache = new Map<string, RunsListCache>();

/** 归属本会话的委派条目快照（按启动序）：胶囊展开后的行列表。
 *  条目引用逐个对比，内容没变的批次返回同一数组（引用稳定）。 */
function sessionRunsList(threadId: string): SubagentRunState[] {
  const set = sessionSetFor(threadId);
  if (!set || set.size === 0) return EMPTY_RUNS_LIST;
  const key = piSessionIdForThread(threadId) ?? threadId;
  const cached = runsListCache.get(key);
  if (cached && cached.ids.length === set.size) {
    let same = true;
    for (let i = 0; i < cached.ids.length; i += 1) {
      const id = cached.ids[i]!;
      if (!set.has(id) || runs.get(id) !== cached.entries[i]) {
        same = false;
        break;
      }
    }
    if (same) {
      touchCache(runsListCache, key, cached, RUNS_LIST_CACHE_LIMIT);
      return cached.list;
    }
  }
  const ids = [...set];
  const entries = ids.map((id) => runs.get(id));
  const list = entries
    .filter((run): run is SubagentRunState => !!run)
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  touchCache(runsListCache, key, { ids, entries, list }, RUNS_LIST_CACHE_LIMIT);
  return list;
}

/** 本会话的委派条目列表（胶囊 popover 展开后的行；挂载期间随活动流更新） */
export function useSubagentSessionRuns(
  threadId: string | undefined,
): SubagentRunState[] {
  useEffect(() => {
    startSubagentRunsWatch();
  }, []);
  return useSyncExternalStore(
    subscribeRuns,
    () => (threadId ? sessionRunsList(threadId) : EMPTY_RUNS_LIST),
    () => EMPTY_RUNS_LIST,
  );
}

/* ------------------------- 测试缝 ------------------------- */

/** 测试钩子：绕开 React 直读会话汇总 / 条目列表（与 hook 同源计算） */
export const subagentSessionSummaryForTest = (threadId: string): SubagentSessionSummary =>
  computeSummary(threadId);
export const subagentSessionRunsForTest = (threadId: string): SubagentRunState[] =>
  sessionRunsList(threadId);

/**
 * 工具结果 → 纯文本：字符串原样，`{ error }` 剥出原因，其余 JSON。
 * Task 的启动失败原因与 delegationId 都从这份文本里读，和消息行保持同一口径。
 */
export function toolResultText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object" && "error" in result) {
    const err = (result as { error?: unknown }).error;
    if (typeof err === "string") return err;
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return "";
  }
}

/**
 * 历史重建兜底：Task 结果里的 delegationId。
 * 新结果文本是 "Delegation abc12345 started"；部分历史结果只留下结构化
 * `details.delegationId`（JSON 序列化后是完整 UUID），也一并认。
 */
export function parseDelegationIdFromResult(text: string): string | undefined {
  return (
    /Delegation ([0-9a-f]{8}) started/i.exec(text)?.[1] ??
    /"delegationId"\s*:\s*"([0-9a-f][0-9a-f-]{7,35})"/i.exec(text)?.[1]
  );
}

/** 完整 id 直查；≥4 位前缀在已知条目里找唯一匹配（与 sidecar findDelegation 同语义） */
export function resolveDelegationId(idOrPrefix: string | undefined): string | undefined {
  if (!idOrPrefix) return undefined;
  if (runs.has(idOrPrefix)) return idOrPrefix;
  if (idOrPrefix.length < 4) return undefined;
  let found: string | undefined;
  for (const id of runs.keys()) {
    if (id.startsWith(idOrPrefix)) {
      if (found) return undefined; // 歧义前缀不猜
      found = id;
    }
  }
  return found;
}

export function getSubagentRun(idOrPrefix: string | undefined): SubagentRunState | undefined {
  const id = resolveDelegationId(idOrPrefix);
  return id ? runs.get(id) : undefined;
}

export function getSubagentRunByToolCall(toolCallId: string): SubagentRunState | undefined {
  return getSubagentRun(bindings.get(toolCallId));
}

/** binding 反查：delegationId → toolCallId（面板据此在主会话消息流里定位那条 Task 工具行，
 *  取它的 args.task 作为"派活说明"）。无绑定时返回 undefined，调用方回退按结果文本匹配 */
export function toolCallIdForDelegation(idOrPrefix: string): string | undefined {
  const id = resolveDelegationId(idOrPrefix) ?? idOrPrefix;
  for (const [toolCallId, delegationId] of bindings) {
    if (delegationId === id) return toolCallId;
  }
  return undefined;
}

/**
 * 快照水合（幂等，防并发重入）：打开 tab / 只见到活动没见到绑定时调用。
 * meta 以快照为准（权威）；blocks 本地已有则不覆盖（live 尾随在前）。
 */
export async function hydrateSubagentSnapshot(idOrPrefix: string): Promise<void> {
  const id = resolveDelegationId(idOrPrefix) ?? idOrPrefix;
  if (runs.get(id)?.hydrated || hydrating.has(id)) return;
  hydrating.add(id);
  try {
    const res = await piRequest<
      Extract<PiResponse, { type: "subagent_activity_snapshot" }>
    >({ type: "get_subagent_activity", delegationId: id });
    // 规范键迁移：前缀/短 id 查询建的别名条目并回全量 id 名下——否则后续
    // 按完整 delegationId 广播的活动会另立门户，别名 tab 收不到增量尾巴
    const canonical = res.record.delegationId || id;
    if (canonical !== id) {
      const alias = runs.get(id);
      runs.delete(id);
      // 会话归属索引同步搬移：别名条目记在哪个会话名下，canonical 就记到哪
      for (const set of sessionRuns.values()) {
        if (set.delete(id)) set.add(canonical);
      }
      if (alias) {
        const cur = runs.get(canonical);
        runs.set(canonical, {
          ...cur,
          delegationId: canonical,
          agentName: cur?.agentName || alias.agentName,
          modelId: cur?.modelId ?? alias.modelId,
          description: cur?.description ?? alias.description,
          blocks: cur?.blocks.length ? cur.blocks : alias.blocks,
          startedAt: cur?.startedAt ?? alias.startedAt,
          status: cur && cur.status !== "running" ? cur.status : alias.status,
          completedAt: cur?.completedAt ?? alias.completedAt,
          turns: Math.max(cur?.turns ?? 0, alias.turns),
          toolCalls: Math.max(cur?.toolCalls ?? 0, alias.toolCalls),
          report: cur?.report ?? alias.report,
          hydrated: false, // 快照载荷随即写入正式条目
          expired: false,
          canResume: cur?.canResume ?? alias.canResume,
          activeSince: cur?.activeSince ?? alias.activeSince,
        });
      }
    }
    updateRun(canonical, (draft) => {
      draft.agentName = res.record.agentName || draft.agentName;
      draft.modelId = res.record.modelId ?? draft.modelId;
      draft.description = res.record.description ?? draft.description;
      draft.status = res.record.status as SubagentRunStatus;
      draft.mode = res.record.mode;
      draft.startedAt = res.record.startedAt;
      draft.completedAt = res.record.completedAt;
      draft.turns = res.record.turns;
      draft.toolCalls = res.record.toolCalls;
      // 快照记录是权威：报告缺失（中断/失败）时必须清掉内存里的旧报告
      draft.report = res.record.report;
      draft.canResume =
        res.record.status !== "running" && res.record.canResume === true;
      draft.activeSince =
        res.record.status === "running" ? res.record.activeSince : undefined;
      if (draft.blocks.length === 0) {
        for (const item of res.items as SubagentActivityItem[]) {
          applyItemTo(draft, item);
        }
      }
      draft.hydrated = true;
    });
  } catch {
    // 查无记录（sidecar 重启/被清理）或旧 sidecar 无此命令：标记过期，不再重试
    updateRun(id, (draft) => {
      draft.hydrated = true;
      draft.expired = true;
    });
  } finally {
    hydrating.delete(id);
  }
}

let watchStarted = false;

/** 幂等启动活动通知订阅（首个 Task 行/面板 tab 挂载时触发；WS 通道无能力则空转） */
export function startSubagentRunsWatch(): void {
  if (watchStarted) return;
  const channel = getPiChannel();
  if (!channel.subscribeSubagentActivity) return;
  watchStarted = true;
  void (async () => {
    const teardown = await channel.subscribeSubagentActivity!((delegationId, item) => {
      if (!runs.has(delegationId)) {
        // 没赶上绑定 chunk（别的窗口启动的委派）：立条目并拉快照补 meta
        runs.set(delegationId, defaultState(delegationId));
        void hydrateSubagentSnapshot(delegationId);
      }
      updateRun(delegationId, (draft) => applyItemTo(draft, item));
    });
    void teardown; // 与页面同生命周期，不退订
  })();
}

/** 打开（或激活）该委派的「子智能体」面板 tab：一个委派一个 tab，支持并行多开 */
export function openSubagentTab(idOrPrefix: string, title?: string): void {
  const id = resolveDelegationId(idOrPrefix) ?? idOrPrefix;
  const { tabs } = getPanelTabs();
  const existing = tabs.find((t) => t.type === "subagent" && t.delegationId === id);
  if (existing) {
    setActivePanelTab(existing.id);
  } else {
    openPanelTab("subagent", { delegationId: id, title });
  }
  // 面板收起时唤起（同 tool-panel 的入口行为）
  window.dispatchEvent(new Event("agent-panel:open"));
}

/**
 * 对话页给委派发消息：running=插话（下个模型边界消费）、finished=resume 续聊。
 * 发送前先乐观插 message 块（保证时间线顺序）；sidecar 的 activity 广播到达时
 * 跳过同一条。去重窗口必须覆盖到广播晚于响应的情形：应答先到不能立刻清占位，
 * 否则随后到达的广播会再插一条（重复气泡）。占位由广播消费或 TTL 清理。
 */
type PendingSent = { text: string };
const PENDING_SENT_TTL_MS = 15_000;
const pendingSent = new Map<string, PendingSent[]>();

function addPendingSent(id: string, text: string): PendingSent {
  const entry: PendingSent = { text };
  const queue = pendingSent.get(id) ?? [];
  queue.push(entry);
  pendingSent.set(id, queue);
  const timer = setTimeout(() => removePendingSent(id, entry), PENDING_SENT_TTL_MS);
  (timer as { unref?: () => void }).unref?.();
  return entry;
}

function removePendingSent(id: string, entry: PendingSent): void {
  const queue = pendingSent.get(id);
  if (!queue) return;
  const index = queue.indexOf(entry);
  if (index >= 0) queue.splice(index, 1);
  if (queue.length === 0) pendingSent.delete(id);
}

export async function sendSubagentMessage(
  idOrPrefix: string,
  text: string,
): Promise<{ ok: boolean; resumed: boolean }> {
  const id = resolveDelegationId(idOrPrefix) ?? idOrPrefix;
  const body = text.trim();
  if (!body) return { ok: false, resumed: false };
  // 气泡在发请求前就插入：广播先到时不能被"跳过"到响应之后才上屏，
  // 否则它会被排进子智能体已经开始的输出后面（时间线倒序）。
  const at = Date.now();
  updateRun(id, (draft) => {
    draft.blocks.push({ kind: "message", text: body, at });
  });
  const entry = addPendingSent(id, body);
  try {
    const res = await piRequest<
      Extract<PiResponse, { type: "subagent_message_sent" }>
    >({ type: "send_subagent_message", delegationId: id, text: body });
    const target = res.delegationId || id;
    if (res.resumed) {
      updateRun(target, (draft) => {
        draft.status = "running";
        // 上一轮的终态不能带进新一轮：header 计时/输入行都按 running 走
        draft.completedAt = undefined;
        draft.canResume = false;
        draft.activeSince = at;
        draft.report = undefined;
      });
    }
    return { ok: res.ok, resumed: res.resumed };
  } catch (err) {
    // 请求失败：撤回乐观气泡与占位，错误交给输入行展示
    removePendingSent(id, entry);
    updateRun(id, (draft) => {
      for (let i = draft.blocks.length - 1; i >= 0; i--) {
        const block = draft.blocks[i]!;
        if (block.kind === "message" && block.text === body && block.at === at) {
          draft.blocks.splice(i, 1);
          break;
        }
      }
    });
    throw err;
  }
}

/**
 * 广播到的 message 条目是否是本地刚发的（乐观期去重）。
 * 队列语义：命中即消费一条——同文本连发两次时两条广播各认领各的占位。
 */
export function isPendingSentMessage(delegationId: string, text: string): boolean {
  const queue = pendingSent.get(delegationId);
  if (!queue?.length) return false;
  const index = queue.findIndex((entry) => entry.text === text);
  if (index < 0) return false;
  queue.splice(index, 1);
  if (queue.length === 0) pendingSent.delete(delegationId);
  return true;
}

/**
 * 面板/Inbox 急停一条委派（stop_subagent 协议命令）。detached 后台任务的
 * 唯一常规停止入口——用户 Stop 只停当前轮，杀不到 detached。结算帧
 * （activity status=stopped）随后经广播到达；这里复位 hydrated 强制补拉一次
 * 快照兜底（幂等门会挡住常规补拉）。
 */
export async function stopSubagent(idOrPrefix: string): Promise<void> {
  const id = resolveDelegationId(idOrPrefix) ?? idOrPrefix;
  await piRequest<Extract<PiResponse, { type: "subagent_stop_result" }>>({
    type: "stop_subagent",
    delegationId: id,
  });
  updateRun(id, (draft) => {
    draft.hydrated = false;
  });
  void hydrateSubagentSnapshot(id);
}

/** 运行秒数（running 取当下，结算取 completedAt）；无 startedAt 返回 0 */
export function subagentElapsedSeconds(
  run: SubagentRunState | undefined,
  now: number = Date.now(),
): number {
  if (!run?.startedAt) return 0;
  // resume 轮从本轮标记起算；终态仍用原始 startedAt 算总时长
  const start = run.status === "running" ? (run.activeSince ?? run.startedAt) : run.startedAt;
  const end = run.status === "running" ? now : (run.completedAt ?? now);
  return Math.max(0, Math.round((end - start) / 1000));
}

function subscribeRuns(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 消息行 hook：toolCallId → 绑定的委派条目 */
export function useSubagentRunByToolCall(toolCallId: string): SubagentRunState | undefined {
  useEffect(() => {
    startSubagentRunsWatch();
  }, []);
  return useSyncExternalStore(
    subscribeRuns,
    () => getSubagentRunByToolCall(toolCallId),
    () => undefined,
  );
}

/**
 * 消息卡的历史兜底：刷新后没有 toolCallId 绑定，但结果文本里有 8 位短 id。
 * 只订阅已有条目（不主动拉快照）——打开面板后 store 水合进来时卡片能自动补齐
 * 状态/模型，未打开前不会为每条历史 Task 都发一次 IPC。
 */
export function useSubagentRunById(
  idOrPrefix: string | undefined,
): SubagentRunState | undefined {
  return useSyncExternalStore(
    subscribeRuns,
    () => getSubagentRun(idOrPrefix),
    () => undefined,
  );
}

/** 面板 tab hook：按 id/前缀取条目；条目未立起或没赶上活动流时拉快照补水合 */
export function useSubagentRun(idOrPrefix: string | undefined): SubagentRunState | undefined {
  useEffect(() => {
    startSubagentRunsWatch();
    if (idOrPrefix) void hydrateSubagentSnapshot(idOrPrefix);
  }, [idOrPrefix]);
  return useSyncExternalStore(
    subscribeRuns,
    () => getSubagentRun(idOrPrefix),
    () => undefined,
  );
}

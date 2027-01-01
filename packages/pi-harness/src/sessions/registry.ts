/**
 * 会话注册表：threadId -> Agent 实例的内存映射、sessionId 反查索引、
 * 活跃 turn 追踪与驻留治理（LRU 驱逐）。会话解析与装配见 resolve.ts。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { logErr } from "../log";
import { send, isPromptActive } from "../protocol/stream";
import { seedEventSeq, withEventSeq } from "../protocol/event-seq";
import type { SessionPhase } from "pi-protocol";
import { isTurnBusy, queueSnapshot } from "./prompt-queue";
import { bgTasksSnapshot } from "../tools/bg-tasks";
import {
  hasPendingInteractions,
  rememberThreadSession,
} from "./pending-interactions";
import { clearTodoState } from "../todo/todo-store";
import { clearGoal } from "../goal/goal";
import { clearLoadedSkills } from "../secrets/secrets";
import { forgetSessionMcpApprovals } from "../mcp/session-approvals";
import { getCapabilityRegistry } from "../agent/assembly";
import { buildHookPayload, fireHookEvent, hookRunOptions } from "../agent/hooks";
import type { Running } from "../types";
import { releaseTransientMemoryIfBloated } from "../transient-memory";
import {
  acquireWorkspaceLease,
  hasConcurrentWorkspaceLease,
  releaseWorkspaceLease,
  workspacePathsOverlap,
} from "./workspace-lease";

/**
 * 派生相位广播（设计文档 §2）：session_state 自发帧带 eventSeq（§3 水印），
 * 前端缺口回拉 list_running 重水合。turn_changed 旧帧并行保留一个版本周期。
 * phase 是投影不是引擎：只由驻留表 + activeTurns 现算，不新增真相源。
 */
function sendSessionState(sessionId: string, phase: SessionPhase): void {
  send(withEventSeq(sessionId, { type: "session_state", sessionId, phase }));
}

/** threadId -> 活动会话（每个前端线程一个 Agent 实例） */
export const running = new Map<string, Running>();

/**
 * sessionId -> threadId 反查索引。
 * run 的驻留键是"发起 prompt 时的前端 thread id"：新草稿首条消息发出后，
 * 刷新使草稿 id 重随机、列表行以 sessionId 为 id——此时 tool_confirm /
 * abort 等后续请求带的都是新 id，只按 threadId 查 running 必然 miss。
 * 没有这个索引，resolveSession 会把同一会话从磁盘再物化出**第二个** Agent
 * （审批结算落到空表抛 no pending tool approval，原 run 的审批 Promise
 * 永久悬挂；双实例还会共写同一份转录）。
 */
const runningBySession = new Map<string, string>();

/**
 * 登记/覆盖会话的反查键（resolveSession 物化 run 后调用）。
 * seedFromTranscriptSeq：转录最大 seq，播种本会话事件水印（§3，幂等）；
 * 同时广播派生相位：有在跑轮次 = running，否则 idle（新物化/重绑都过这里）。
 */
export function trackSessionRun(
  sessionId: string,
  threadId: string,
  seedFromTranscriptSeq?: number,
): void {
  runningBySession.set(sessionId, threadId);
  if (seedFromTranscriptSeq !== undefined) seedEventSeq(sessionId, seedFromTranscriptSeq);
  // 交互台账的线程→会话解析（§4）：物化与改绑都经此，发起点只握 threadId
  rememberThreadSession(threadId, sessionId);
  sendSessionState(sessionId, activeTurns.has(threadId) ? "running" : "idle");
}

/** 按 sessionId 找驻留 run；索引指向已消失的键时自愈清除 */
export function findRunBySession(
  sessionId: string,
): { threadId: string; run: Running } | undefined {
  const tid = runningBySession.get(sessionId);
  if (!tid) return undefined;
  const run = running.get(tid);
  if (!run) {
    runningBySession.delete(sessionId);
    return undefined;
  }
  return { threadId: tid, run };
}

/** 从驻留表移除线程，并同步清掉指向它的反查索引 */
export function dropRun(
  threadId: string,
  opts: { skipSessionEndHook?: boolean } = {},
): void {
  const run = running.get(threadId);
  running.delete(threadId);
  if (run && runningBySession.get(run.sessionId) === threadId) {
    runningBySession.delete(run.sessionId);
  }
  // 会话级能力开关随 run 一起消失：下次 resolve 按全局设置重新物化。
  if (run) {
    // Codex SessionEnd：run 被移除（正常关会话或驻留驱逐）。通知式，不阻塞。
    // 单任务重启（reload）不是结束：跳过 SessionEnd，避免外部命令被误触。
    if (!opts.skipSessionEndHook) {
      void fireHookEvent(
        "SessionEnd",
        buildHookPayload({
          event: "SessionEnd",
          sessionId: run.sessionId,
          threadId: run.threadId,
        }),
        hookRunOptions(run),
      );
    }
    getCapabilityRegistry().disposeSession(run.sessionId);
  }
  // 缓存保活随会话驱逐终止：被驱逐会话的前缀由下次 resolve 重建，旧条目无意义
  run?.cacheWarmer?.cancel();
}

/* ----------------------- 会话驻留治理（迭代2 / P2） -----------------------
 * running 不再是"只进不出"：超过上限驱逐最久未访问的会话，被驱逐会话在
 * 前端重新打开时走本文件 resolveSession 的既有恢复路径（JSONL 是事实源，
 * 行为与重启续聊完全一致）。context_info 对未加载会话改走只读投影，
 * 不再为了看一眼面板而物化 Agent。
 */

/** 常驻 Agent 实例上限（个）。软上限：活跃/有跨轮用户意图的会话不可驱逐，
 *  全被跳过时宁可暂超也不踢掉干活中的会话。 */
export const MAX_RESIDENT_SESSIONS = 8;

/** 正在跑 prompt turn 的线程 -> { 会话 id, 本轮 requestId }（sessionId 可为
 *  undefined：发起方未带 sessionId 且会话尚未 resolve；此类轮次不广播、不出现在
 *  list_running，本地前端不受影响——transport 每条 prompt 都携带 sessionId）。
 *  protocol.ts dispatchPrompt 起止处通报；跑着 prompt 的会话永不驱逐
 *  （线程串行链，多线程可并行多个）。
 *  起止同时广播 turn_changed 通知行（无 id，宿主原样转发给所有前端）：
 *  侧边栏"会话运行中"指示的实时信号；页面刷新后的水合走 list_running。
 *  requestId 供 list_running 的 turns 字段回给前端：webview 存储被清时前端
 *  按运行态真相重建在飞流登记（刷新续流不依赖 sessionStorage 存活）。 */
interface ActiveTurn {
  sessionId?: string;
  requestId?: string;
  /** run 尚未 resolve 时由调用方带的 cwd；并发判定兜底用 */
  cwd?: string;
}
const activeTurns = new Map<string, ActiveTurn>();

/**
 * 同工作区并发轮次台账（检查点 shared 语义）：turnKey -> 最近置位时间。
 *
 * 影子仓库是**按工作目录**共享的（appData/checkpoints/<cwd hash>），整仓
 * diff 会把同 cwd 其它会话的改动混进来。参考实现的做法是在 begin_turn 时
 * 扫描同仓库其它活跃轮次，有重叠即把双方标记 shared——卡片只展示本会话
 * 结构化编辑上报的文件，整轮撤销永久不可用。
 *
 * kova 没有 begin/finish 双端回合键，但轮次起止都过 noteActiveTurn：新轮
 * 开始时若发现同 cwd 已有活跃轮，双方当场置位即可覆盖"后开始的一方在对方
 * 结束前介入"的全部重叠形态。turn 结束后标记保留（settle 可能晚于
 * noteActiveTurn(false)），按 TTL/容量裁剪。
 */
const sharedTurns = new Map<string, number>();
const SHARED_TURN_TTL_MS = 24 * 60 * 60 * 1000;
const SHARED_TURN_LIMIT = 512;

const sharedTurnKey = (sessionId: string, requestId: string): string =>
  `${sessionId}\u0000${requestId}`;

function markTurnShared(sessionId: string, requestId: string): void {
  sharedTurns.set(sharedTurnKey(sessionId, requestId), Date.now());
  if (sharedTurns.size <= SHARED_TURN_LIMIT) return;
  const now = Date.now();
  for (const [key, at] of sharedTurns) {
    if (now - at > SHARED_TURN_TTL_MS || sharedTurns.size > SHARED_TURN_LIMIT) {
      sharedTurns.delete(key);
    }
    if (sharedTurns.size <= SHARED_TURN_LIMIT) break;
  }
}

/** 本轮是否与同工作区其它会话并发过（检查点卡片按 shared 降级为只显示本会话编辑） */
export function isTurnShared(sessionId: string, requestId: string): boolean {
  return sharedTurns.has(sharedTurnKey(sessionId, requestId));
}

/**
 * 查询时刻是否有同工作区的其它活跃轮次（检查点结算的边界兜底）：
 * settle 可能晚于本轮的 noteActiveTurn(false)，此时另一个会话刚启动、双方
 * 都没被历史标记覆盖，但它的改动可能已经落进本轮的全仓 diff。结算查询
 * 时再看一眼活跃表 + 跨进程租约，命中即按 shared 处理（宁可少显示，也不串会话）。
 */
export function hasConcurrentTurn(
  sessionId: string,
  cwd: string,
  externalDirs: readonly string[] = [],
  /** settle 尾检起点：把「settle 期间结束」的租约也算并发 */
  sinceMs?: number,
): boolean {
  if (!cwd) return false;
  for (const [threadId, turn] of activeTurns) {
    if (turn.sessionId === sessionId) continue;
    const run = running.get(threadId);
    const otherPaths = run
      ? [run.cwd, ...(run.externalDirs ?? []).map((d) => d.path)]
      : turn.cwd
        ? [turn.cwd]
        : [];
    if (workspacePathsOverlap([cwd, ...externalDirs], otherPaths)) {
      return true;
    }
  }
  // 跨进程/跨实例（dev + 打包版、ACP、standalone、桌面 settle 窗口）：
  // 内存 activeTurns 看不到，只能读用户级租约目录。
  return hasConcurrentWorkspaceLease(sessionId, cwd, externalDirs, sinceMs);
}

/** whenThreadIdle 的等待者：threadId -> 唤醒回调（noteActiveTurn(false) 时结算） */
const idleWaiters = new Map<string, Array<() => void>>();

export function noteActiveTurn(
  threadId: string,
  active: boolean,
  sessionId?: string,
  requestId?: string,
  /** run 尚未 resolve 时（新会话首轮）由调用方带上的 cwd；租约/并发判定用 */
  cwdOverride?: string,
): void {
  if (active) {
    const run = running.get(threadId);
    const previous = activeTurns.get(threadId);
    const sid = sessionId ?? run?.sessionId;
    // steer/续段可能不带新 id：保留当前轮已有的 requestId，不要被 undefined 覆盖
    const rid = requestId ?? previous?.requestId;
    const cwd = run?.cwd ?? cwdOverride;
    const externalDirs = (run?.externalDirs ?? []).map((d) => d.path);
    activeTurns.set(threadId, { sessionId: sid, requestId: rid, cwd });
    if (sid && rid && cwd) {
      acquireWorkspaceLease(threadId, {
        pid: process.pid,
        sessionId: sid,
        requestId: rid,
        cwd,
        externalDirs,
      });
    }
    // 同进程并发轮次：双方都标 shared（检查点共享快照降级，见 sharedTurns 注释）。
    // 工作区身份用「主 cwd + 附加根 + 父子目录重叠」，不再只比精确字符串。
    if (sid && rid && cwd) {
      for (const [otherThreadId, other] of activeTurns) {
        if (otherThreadId === threadId) continue;
        const otherRun = running.get(otherThreadId);
        const otherPaths = otherRun
          ? [
              otherRun.cwd,
              ...(otherRun.externalDirs ?? []).map((d) => d.path),
            ]
          : other.cwd
            ? [other.cwd]
            : [];
        if (!workspacePathsOverlap([cwd, ...externalDirs], otherPaths)) {
          continue;
        }
        markTurnShared(sid, rid);
        // 对方可能是 steer 注入（requestId 暂时为空），能标则标
        if (other.sessionId && other.requestId) {
          markTurnShared(other.sessionId, other.requestId);
        }
      }
      // 跨进程租约：已经有一个别的实例在同工作区跑/结算，本轮回合同样不可归因。
      // 这里不传 sinceMs：上一轮刚结束的 ended 租约不应让新轮次误判并发。
      if (hasConcurrentWorkspaceLease(sid, cwd, externalDirs)) {
        markTurnShared(sid, rid);
      }
    }
    if (sid) {
      send({ type: "turn_changed", sessionId: sid, active: true });
      sendSessionState(sid, "running");
    }
  } else {
    releaseWorkspaceLease(threadId);
    const sid = activeTurns.get(threadId)?.sessionId;
    activeTurns.delete(threadId);
    if (sid) {
      send({ type: "turn_changed", sessionId: sid, active: false });
      sendSessionState(sid, "idle");
    }
    const waiters = idleWaiters.get(threadId);
    if (waiters) {
      idleWaiters.delete(threadId);
      for (const wake of waiters) wake();
    }
  }
}

/** 当前活跃轮归属（编辑检查点用）：write/edit 工具跑起来时向它取
 *  sessionId + turnId（= prompt 的 reqId，见 checkpoint/store.ts）。
 *  轮外调用返回空对象——调用方据此降级为不记，绝不猜测。 */
export function currentTurnOf(
  threadId: string,
): { sessionId?: string; requestId?: string } {
  return activeTurns.get(threadId) ?? {};
}

/** 该线程当前轮次彻底收尾（dispatchPrompt finally 走过 noteActiveTurn(false)）
 *  时 resolve；已空闲立即 resolve。刷新改绑要等旧键轮次跑完才动 run.threadId，
 *  见 protocol.runPromptTurn。busyThreads 一并判：markTurnStart 早于
 *  noteActiveTurn(true) 的间隙里 activeTurns 还没有条目，只看它会放改绑插进
 *  两节链之间把执行顺序倒过去；唤醒只挂在 noteActiveTurn(false) 上，而
 *  dispatchPrompt 的 finally 保证 markTurnStart 之后必然走到它（早退的链节
 *  也会 noteActiveTurn(false) 空转一次），等待者不会睡死。 */
export function whenThreadIdle(threadId: string): Promise<void> {
  if (!activeTurns.has(threadId) && !isTurnBusy(threadId)) return Promise.resolve();
  return new Promise((resolve) => {
    const list = idleWaiters.get(threadId);
    if (list) list.push(resolve);
    else idleWaiters.set(threadId, [resolve]);
  });
}

/** 当前正在跑 turn 的会话 id 清单（list_running 应答） */
export function listActiveTurnSessions(): string[] {
  return [...activeTurns.values()]
    .map((t) => t.sessionId)
    .filter((s): s is string => !!s);
}

/** 会话与请求 id 齐备的在跑轮次明细（list_running 应答 turns 字段） */
export function listActiveTurnDetails(): { sessionId: string; requestId: string }[] {
  return [...activeTurns.values()].flatMap((t) =>
    t.sessionId && t.requestId ? [{ sessionId: t.sessionId, requestId: t.requestId }] : [],
  );
}

/** 可驱逐判定：进行中的工作与跨轮的审批意图都要跳过。
 *  挂起交互改台账行支撑判定（§2/§4，取代 run.pendingToolApprovals 内存 size）：
 *  覆盖逐工具/MCP/Question 三类来源，且重启物化重放（restoreUnsettled）后仍成立。
 *  planning 仍是内存态、恢复路径不带回（resolveSession 恒以初始态重建），
 *  驻留期间被驱逐等于静默丢失，照旧拦截。 */
function isEvictable(threadId: string, run: Running): boolean {
  if (!threadQuiescent(threadId)) return false;
  // 手动/阈值压缩在跑：compactionPromise 还持有 run/agent 引用，驱逐会打断结算
  if (run.compactionPromise || run.compactionActive === true) return false;
  // 有排队中的用户输入：等队列跑完再决定，不能把刚排队的会话驱走
  if (queueSnapshot(threadId).length > 0) return false;
  // 运行中的后台 bash 任务 belong 线程：驱逐会丢掉与任务的会话绑定
  if (bgTasksSnapshot(threadId).some((task) => task.running)) return false;
  // 重载进行中：生命周期归 reloadSession 管，不参与驻留回收
  if (reloadingKeys.has(threadId) || reloadingKeys.has(run.sessionId)) return false;
  for (const d of run.delegations.values()) if (d.status === "running") return false;
  if (hasPendingInteractions(run.sessionId)) return false;
  if (run.planning !== "inactive") return false;
  return true;
}

/* --------------------------- 单任务重载协调 --------------------------- */
/**
 * reload_session 进行中的单飞台账（threadId / sessionId 双键指向同一 Promise）。
 * 其他 resolveSession / dispatchPrompt 在进入前 await 等待，避免重载窗口里
 * 再次物化第二个 Agent；reloadSession 自己的 resolveSession 通过 AsyncLocalStorage
 * 旁路等待闸门。
 */
export type SessionReloadResult = { threadId: string; sessionId: string };
const reloadingKeys = new Map<string, Promise<SessionReloadResult>>();
const reloadBypassStorage = new AsyncLocalStorage<boolean>();

export function withSessionReloadBypass<T>(fn: () => Promise<T>): Promise<T> {
  return reloadBypassStorage.run(true, fn);
}

export function isSessionReloadBypassActive(): boolean {
  return reloadBypassStorage.getStore() === true;
}

export function lookupSessionReload(
  keys: readonly (string | undefined)[],
): Promise<SessionReloadResult> | undefined {
  for (const key of keys) {
    if (!key) continue;
    const promise = reloadingKeys.get(key);
    if (promise) return promise;
  }
  return undefined;
}

export function trackSessionReload(
  keys: readonly (string | undefined)[],
  promise: Promise<SessionReloadResult>,
): void {
  for (const key of keys) {
    if (key) reloadingKeys.set(key, promise);
  }
}

export function untrackSessionReload(
  keys: readonly (string | undefined)[],
  promise: Promise<SessionReloadResult>,
): void {
  for (const key of keys) {
    if (key && reloadingKeys.get(key) === promise) reloadingKeys.delete(key);
  }
}

/** 等待指定线程/会话上的重载完成（失败不阻塞调用方；随后 resolveSession 会重新校验） */
export async function waitForSessionReload(
  threadId?: string,
  sessionId?: string,
): Promise<void> {
  const pending: Promise<unknown>[] = [];
  for (const key of [threadId, sessionId]) {
    if (!key) continue;
    const promise = reloadingKeys.get(key);
    if (promise && !pending.includes(promise)) pending.push(promise);
  }
  if (pending.length === 0) return;
  await Promise.all(pending.map((promise) => promise.catch(() => undefined)));
}

/* --------------------------- 空闲驻留回收（idle TTL） ---------------------------
 * 上限 LRU 之外的第二道回收：单个空闲会话超过 TTL 也没有新会话挤它，常驻
 * 内存不会释放。周期扫描只回收 isEvictable（无活跃轮/排队/挂起交互/运行中
 * 委派/planning/后台任务/重载）且 lastSeenAt 超过 TTL 的 run。
 */
const DEFAULT_IDLE_RESIDENT_TTL_MS = 10 * 60_000;
function resolveIdleTtlMs(): number {
  const raw = Number(process.env.PI_SESSION_IDLE_TTL_MS);
  return Number.isFinite(raw) && raw > 0
    ? Math.max(Math.trunc(raw), 1_000)
    : DEFAULT_IDLE_RESIDENT_TTL_MS;
}
export const IDLE_RESIDENT_TTL_MS = resolveIdleTtlMs();
export const IDLE_SWEEP_INTERVAL_MS = 60_000;
let idleSweepTimer: ReturnType<typeof setInterval> | undefined;

/** 扫描并驱逐超 TTL 的空闲会话；返回驱逐数量（测试可传 now） */
export function sweepIdleSessions(now = Date.now()): number {
  const ttlMs = resolveIdleTtlMs();
  let evicted = 0;
  for (const [tid, run] of [...running.entries()]) {
    if (now - run.lastSeenAt < ttlMs) continue;
    if (!isEvictable(tid, run)) continue;
    dropRun(tid);
    forgetThreadStates(tid);
    sendSessionState(run.sessionId, "evicted");
    logErr("session-idle-evict:", `${tid} -> ${run.sessionId}`);
    evicted += 1;
  }
  return evicted;
}

/** 启动后台空闲回收定时器（幂等；unref，不阻止进程退出） */
export function startIdleSessionSweeper(): void {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => {
    try {
      sweepIdleSessions();
    } catch (err) {
      logErr(
        "session-idle-sweep failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
    // 兜底回收：某些未覆盖的重扫描路径留下的大块垃圾会让 RSS 长期虚高
    releaseTransientMemoryIfBloated();
  }, IDLE_SWEEP_INTERVAL_MS);
  idleSweepTimer.unref?.();
}

/** 测试/嵌入清理定时器 */
export function stopIdleSessionSweeper(): void {
  if (!idleSweepTimer) return;
  clearInterval(idleSweepTimer);
  idleSweepTimer = undefined;
}

/** 访问即续龄（resolveSession 命中与 context_info live 路径共用） */
export function touchSession(threadId: string): void {
  const run = running.get(threadId);
  if (run) run.lastSeenAt = Date.now();
}

/** 驱逐/删除的旁路状态清理：todo 可由转录事件溯源回放重建（下次 resolve
 *  时 replayTodoFromMessages），目标同款（restoreGoal 读 goal_state 行）；
 *  驻留期清掉防止 per-thread Map 泄漏；
 *  approval 挂在 run 上、question 挂在轮内——两者所在会话不可驱逐，无残留。 */
export function forgetThreadStates(threadId: string): void {
  clearTodoState(threadId);
  clearGoal(threadId);
  // 已加载技能台账同理：密钥注入的判定条件按线程累积，线程走了就清
  clearLoadedSkills(threadId);
  // 会话级 MCP 免审批清单：线程走了授权随之失效
  forgetSessionMcpApprovals(threadId);
}

/** 超上限即从最久未访问处驱逐（justLoaded 线程豁免：它代表用户当前意图）。
 *  在 resolveSession 末尾调用，Agent 实例随 run 引用消失由 GC 回收。 */
export function enforceResidency(justLoaded: string): void {
  let excess = running.size - MAX_RESIDENT_SESSIONS;
  if (excess <= 0) return;
  const doomed = [...running.entries()]
    .filter(([tid, run]) => tid !== justLoaded && isEvictable(tid, run))
    .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
  for (const [tid, run] of doomed) {
    if (excess <= 0) break;
    dropRun(tid);
    forgetThreadStates(tid);
    sendSessionState(run.sessionId, "evicted");
    logErr("session-evict:", `${tid} -> ${run.sessionId}`);
    excess -= 1;
  }
}

/**
 * 轮收尾后立即按驻留上限回收超额空闲会话（不等下一次 resolve / 10min TTL）。
 * 50 个团队会话同时跑完后仍会驻留 50 份 Agent 状态，这里只保留最近活跃的
 * `MAX_RESIDENT_SESSIONS` 份；活跃/排队/审批/后台任务/委派中的会话由
 * isEvictable 豁免。exemptThreadId（刚结束的线程）不驱逐，避免立刻重载。
 */
export function evictIdleOverCap(exemptThreadId?: string): number {
  let excess = running.size - MAX_RESIDENT_SESSIONS;
  if (excess <= 0) return 0;
  let evicted = 0;
  const doomed = [...running.entries()]
    .filter(([tid, run]) => tid !== exemptThreadId && isEvictable(tid, run))
    .sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
  for (const [tid, run] of doomed) {
    if (excess <= 0) break;
    dropRun(tid);
    forgetThreadStates(tid);
    sendSessionState(run.sessionId, "evicted");
    logErr("session-evict:", `${tid} -> ${run.sessionId}`);
    excess -= 1;
    evicted += 1;
  }
  return evicted;
}

/** 线程静默判定：无在跑轮次（activeTurns/busyThreads）且无活跃请求路由
 *  （activeReqByThread）——三个 busy 窗口都覆盖才算静默，可安全改绑键。 */
export function threadQuiescent(threadId: string): boolean {
  return !activeTurns.has(threadId) && !isTurnBusy(threadId) && !isPromptActive(threadId);
}

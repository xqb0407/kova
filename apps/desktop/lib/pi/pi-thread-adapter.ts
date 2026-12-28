"use client";

import { useSyncExternalStore } from "react";
import { piRequest, type PiSessionSummary } from "@/lib/pi/pi-bridge";
import { isLocalDraftThreadId } from "@/lib/pi/pi-thread-identity";
import { syncUnreadFromSummaries } from "@/lib/pi/pi-unread-sessions";

/**
 * 会话镜像（react-pi 新链路共用）：list_sessions 快照的前端内存落点。
 * 旧 AI SDK 链路的线程适配器（createPiThreadListAdapter / withFormat 历史
 * 装载 / piEnsureThreadSession）已随迁移阶段 5 删除——线程身份 = pi
 * sessionId，piSessionRegistry 由 pi-runtime 的 usePiRuntime 维护。
 */

/** local thread id -> pi sessionId（remoteId）。新链路 usePiRuntime 维护 */
export const piSessionRegistry = new Map<string, string>();

/** sessionId 反查本地草稿线程 id（同一线程的两种 id 形态：新会话 UI 用
 *  `__LOCALID_`，首条消息的 controller 按 sessionId 建）。查不到返回 undefined。
 *  供会话级记忆 store 在「按 sessionId 取不到」时回退草稿键，避免回落全局默认。 */
export function localThreadIdForSession(sessionId: string): string | undefined {
  for (const [threadId, bound] of piSessionRegistry) {
    if (bound === sessionId) return threadId;
  }
  return undefined;
}

/** remoteId(pi session 文件路径) -> cwd。会话列表按 workspace 分组用 */
export const piSessionCwdMap = new Map<string, string>();

/** remoteId -> 所属虚拟项目主目录（cwd 是项目附加根时由 sidecar 回主目录）。
 *  侧栏分组优先读它：多个代码工程因此合并到同一张项目卡下。 */
export const piSessionProjectMap = new Map<string, string>();

/** remoteId -> 所属项目实体 id（新模型显式绑定）。旧会话/远程会话为空 */
export const piSessionProjectIdMap = new Map<string, string>();
export const piSessionWorktreeMap = new Map<string, import("pi-protocol").SessionWorktree>();
export const piSessionWorktreeIdMap = new Map<string, string>();

/** remoteId -> 会话来源（"im" = IM 通道创建）。侧栏分组用它放行「cwd 不是
 *  注册项目」的 IM 会话：这些会话没有 projectId，按旧规则会被隐藏。 */
export const piSessionOriginMap = new Map<string, "im">();

/** remoteId -> 派发来源 sessionId（跨会话调度创建的子会话）。
 *  侧栏行首徽标据此显示「由其他会话派发」；普通会话为空。 */
export const piSessionSpawnedByMap = new Map<string, string>();

/** sessionId -> 最近一次列表快照（含会话级偏好 mode/approvalLevel/model）。
 *  mode/model picker 切回会话时据此水合，不依赖 sidecar 内存里的 Running 实例存活 */
export const piSessionPrefsMap = new Map<string, PiSessionSummary>();

/** 把 list_sessions 的快照落进内存映射（cwd 分组 + 偏好水合共用） */
export function applySessionSummaries(sessions: PiSessionSummary[]): void {
  for (const s of sessions) {
    // 空 cwd（set_session_cwd 解绑）必须删旧镜像条目：只 set 不 delete 的话，
    // WorkspaceThreadSync 会拿着镜像里的旧目录在切回会话时写回胶囊（幽灵写回）
    if (s.cwd) piSessionCwdMap.set(s.sessionId, s.cwd);
    else piSessionCwdMap.delete(s.sessionId);
    if (s.projectCwd) piSessionProjectMap.set(s.sessionId, s.projectCwd);
    else piSessionProjectMap.delete(s.sessionId);
    if (s.projectId) piSessionProjectIdMap.set(s.sessionId, s.projectId);
    else piSessionProjectIdMap.delete(s.sessionId);
    if (s.worktreeId) piSessionWorktreeIdMap.set(s.sessionId, s.worktreeId);
    else piSessionWorktreeIdMap.delete(s.sessionId);
    if (s.worktree) piSessionWorktreeMap.set(s.sessionId, s.worktree);
    else piSessionWorktreeMap.delete(s.sessionId);
    if (s.origin === "im") piSessionOriginMap.set(s.sessionId, "im");
    else piSessionOriginMap.delete(s.sessionId);
    if (s.spawnedBySessionId) piSessionSpawnedByMap.set(s.sessionId, s.spawnedBySessionId);
    else piSessionSpawnedByMap.delete(s.sessionId);
    piSessionPrefsMap.set(s.sessionId, s);
  }
  // 未读真值在 sidecar sessions.unread（摘要带 hasUnread 字段时自动切换后端模式）
  syncUnreadFromSummaries(sessions);
  bumpSessionPrefsVersion();
}

/**
 * 偏好镜像的响应式信号。piSessionPrefsMap 是普通 Map——原地 set 不会触发任何
 * 渲染，而「一次要画很多行」的消费点（侧栏行首的会话档位图标）不能靠切线程
 * 时的水合驱动。版本号每次快照落库自增，组件订阅它后在渲染期直读镜像。
 */
let prefsVersion = 0;
const prefsListeners = new Set<() => void>();

function bumpSessionPrefsVersion() {
  prefsVersion += 1;
  for (const l of prefsListeners) l();
}

function subscribeSessionPrefs(listener: () => void) {
  prefsListeners.add(listener);
  return () => {
    prefsListeners.delete(listener);
  };
}

/** 订阅偏好镜像更新。返回值本身不用，只为在快照落库时重渲染 */
export function useSessionPrefsVersion(): number {
  return useSyncExternalStore(
    subscribeSessionPrefs,
    () => prefsVersion,
    () => 0,
  );
}

/** 该会话的标题（来自 list_sessions 摘要镜像）。传 undefined 时快照恒为
 *  undefined——多标签栏里非辅助会话的 tab 不会因别的会话摘要变化而重渲。 */
export function useSessionName(sessionId: string | undefined): string | undefined {
  return useSyncExternalStore(
    subscribeSessionPrefs,
    () => (sessionId ? piSessionPrefsMap.get(sessionId)?.name : undefined),
    () => undefined,
  );
}

/** 该会话的消息数（来自 list_sessions / session_summary 摘要镜像）。传 undefined
 *  时快照恒为 undefined。注意镜像只在列表/摘要重拉时更新，不是实时读数。 */
export function useSessionMessageCount(
  sessionId: string | undefined,
): number | undefined {
  return useSyncExternalStore(
    subscribeSessionPrefs,
    () => (sessionId ? piSessionPrefsMap.get(sessionId)?.messageCount : undefined),
    () => undefined,
  );
}

/** 该会话的派发来源（无则 undefined）。订阅偏好镜像版本，快照落库即重渲。 */
export function useSessionSpawnedBy(sessionId: string | undefined): string | undefined {
  // hook 必须无条件调用：先订阅版本，再读普通 Map。
  useSessionPrefsVersion();
  return sessionId ? piSessionSpawnedByMap.get(sessionId) : undefined;
}

/** 重新拉一份会话列表快照（轻量单条 SQL）：set_model / set_mode 后校准偏好镜像 */
export async function refreshSessionPrefs(): Promise<void> {
  try {
    // includeSide：辅助会话不在主列表里，但它的模型/思考档位镜像（切档后
    // hydrateThreadModel/Thinking 的读数来源）必须跟着刷新，否则副屏切完模型
    // 界面会回落到全局默认
    const res = await piRequest<{ type: "sessions"; sessions: PiSessionSummary[] }>({
      type: "list_sessions",
      includeSide: true,
    });
    applySessionSummaries(res.sessions);
  } catch {
    // sidecar 不可用：保留现状
  }
}

/**
 * 重拉单条会话摘要并落镜像（sidecar 一条 SQL）：只要校准某个会话的读数
 * （messageCount 等）、不想整表重拉时用。失败静默——镜像保留旧值。
 */
export async function refreshSessionSummary(sessionId: string): Promise<void> {
  try {
    const res = await piRequest<{ type: "session_summary"; summary?: PiSessionSummary }>(
      { type: "session_summary", sessionId },
      15_000,
    );
    if (res.summary) applySessionSummaries([res.summary]);
  } catch {
    // sidecar 不可用：保留现状
  }
}

/** threadId 对应的偏好查找键：registry 命中用映射值；否则 threadId 本身
 *  可能就是 sessionId（刷新后恢复的线程行 id=sessionId） */
export function prefsSessionIdFor(threadId: string): string | undefined {
  return piSessionRegistry.get(threadId) ?? (piSessionPrefsMap.has(threadId) ? threadId : undefined);
}

/**
 * 请求应携带的 sidecar sessionId。registry 命中优先（本会话内创建的
 * 线程都靠它）；未命中时分两种：
 * - 框架本地草稿（__LOCALID_ 前缀）且未发送 → 尚无会话，返回 undefined。
 *   调用方必须跳过请求：threadId-only 地发给 resolveSession 会懒建空白会话，
 *   污染 running 键——真实会话的键一旦被空白 run 占住，后续 prompt 全落空会话
 *   （转录在盘但对话失忆，2026-10-01 迁移核对确认的危险链）；
 * - 其余 id 本身就是 sessionId（react-pi 新链路刷新后的行 id = pi sessionId），
 *   直接返回。
 */
export function piSessionIdForThread(threadId: string): string | undefined {
  return piSessionRegistry.get(threadId) ?? (isLocalDraftThreadId(threadId) ? undefined : threadId);
}

/**
 * per-thread 快照 store（pi-todo / pi-session-mode / pi-ask-needs-work 等）的键归一。
 *
 * 这些 store 的事实源是 prompt 流的 data-* chunk，而 chunk 行只带 sessionId
 * （pi-client-base 按 `parsed.sessionId` 写入）；渲染侧的 mainThreadId 对本会话
 * 新建的线程却恒为 `__LOCALID_` 草稿 id（只有刷新恢复的线程才两者同值）。不归一
 * 就会双键分裂：chunk 写会话键、UI 读草稿键，新建会话里这些状态永远不更新。
 *
 * 归一规则：能换出 sessionId 就用它；未发送草稿回落草稿 id——草稿期只有本地态
 * （set_mode 草稿分支、todo 水合早退），此时 sessionId 尚不存在，草稿 id 就是唯一
 * 可用的键；绑定后由 store 各自把草稿键上的本地快照搬到会话键（惰性 rekey）。
 */
export function piStoreKeyForThread(threadId: string): string {
  return piSessionIdForThread(threadId) ?? threadId;
}

/**
 * 分支对话：sidecar 把源会话转录复制成一个全新 pi 会话（新 sessionId、
 * 标题加「（分支）」后缀），返回新 remoteId；调用方随后
 * threads.reload() + switchToThread(newRemoteId) 打开分支。
 * cwd 映射本地先登记，让列表刷新前分组归属就已正确。
 * opts.upToSeq：位置分叉（消息气泡「分叉会话」入口）——只复制该转录 seq
 * 及之前的行（同回合收尾行由 sidecar 延展带上），下方的轮次不进新会话；
 * 缺省复制整个会话（会话列表的「分支对话」）。
 */
export async function forkPiSession(
  remoteId: string,
  opts?: { upToSeq?: number },
): Promise<string> {
  const res = await piRequest<{ type: "forked"; sessionId: string }>({
    type: "fork_session",
    sessionId: remoteId,
    ...(opts?.upToSeq !== undefined ? { upToSeq: opts.upToSeq } : {}),
  });
  const cwd = piSessionCwdMap.get(remoteId);
  if (cwd) piSessionCwdMap.set(res.sessionId, cwd);
  return res.sessionId;
}

/**
 * 交接至新对话：sidecar 把源会话整理成结构化交接摘要，创建一个只带摘要、
 * 不复制历史消息的新会话。notes = 交接对话框里的补充说明；archiveSource =
 * 交接成功后归档源会话。摘要生成可能跑 2-3 分钟，超时放宽（服务端 280s
 * 先于客户端放弃，避免客户端已超时、服务端还在建会话）。
 */
export async function handoffPiSession(
  remoteId: string,
  opts?: { notes?: string; archiveSource?: boolean },
): Promise<string> {
  const res = await piRequest<{
    type: "handoff_created";
    sessionId: string;
    archived?: boolean;
  }>(
    {
      type: "handoff_session",
      sessionId: remoteId,
      ...(opts?.notes ? { notes: opts.notes } : {}),
      ...(opts?.archiveSource ? { archiveSource: true } : {}),
    },
    300_000,
  );
  // cwd 映射先登记：列表刷新前新会话的分组归属就已正确
  const cwd = piSessionCwdMap.get(remoteId);
  if (cwd) piSessionCwdMap.set(res.sessionId, cwd);
  return res.sessionId;
}

/**
 * 划词辅助会话：复制父会话已落盘转录为 model-only 上下文，建一个隐藏子会话
 * （kind=side_chat，不进主列表）。调用方随后在右侧面板打开 side-chat tab，
 * 把选区作为引用预填到副屏 composer。
 */
export async function createSideChatSession(
  parentSessionId: string,
): Promise<string> {
  const res = await piRequest<{ type: "side_session_created"; sessionId: string }>(
    {
      type: "create_side_session",
      sessionId: parentSessionId,
    },
    30_000,
  );
  const cwd = piSessionCwdMap.get(parentSessionId);
  if (cwd) piSessionCwdMap.set(res.sessionId, cwd);
  return res.sessionId;
}

/**
 * 移动会话到另一个工作目录：sessionId 与历史都不变，走 sidecar 的
 * set_session_cwd（驻留 run 重建工具/提示词，非驻留只落 DB + header）。
 * cwd 镜像先更新，列表 reload 之前分组归属就已正确。
 */
export async function movePiSession(
  remoteId: string,
  cwd: string,
): Promise<void> {
  await piRequest<{ type: "session_cwd_set"; sessionId: string; cwd: string }>(
    { type: "set_session_cwd", sessionId: remoteId, cwd },
    30_000,
  );
  if (cwd) piSessionCwdMap.set(remoteId, cwd);
  else piSessionCwdMap.delete(remoteId);
}

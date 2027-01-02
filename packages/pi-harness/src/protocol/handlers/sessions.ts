/**
 * 会话命令：压缩、todo 水合、上下文读数、清单、新建/分支/删除/改名/归档、历史。
 * 会话注册表本体在 sessions/sessions.ts，转录与索引见 sessions/transcript.ts。
 */
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import {
  send,
  sendHistoryFrame,
  sendProjectsChanged,
  sendSessionsChanged,
  sendThreadSnapshotFrame,
} from "../stream";
import { beginOp, endOp } from "../exit";
import { classifyAgentError, toWireError } from "../../agent/agent-errors";
import { logAt, logErr } from "../../log";
import { isPromptActive } from "../stream";
import { abortRun } from "../prompt-pipeline";
import { checkpointForget } from "../../checkpoint/store";
import {
  bgTasksSnapshot,
  reconcileBgTasksWithHost,
  stopBgTaskManually,
  stopBgTasksForSession,
} from "../../tools/bg-tasks";
import { removeSessionArtifacts } from "../../sessions/artifact-store";
import { removeSessionTurnShots } from "../../sessions/turn-shots";
import {
  copyTranscriptForBranch,
  SIDE_CHAT_BOUNDARY_TEXT,
  writeCopiedTranscript,
} from "../../sessions/transcript-copy";
import { runHandoff } from "../../sessions/handoff";
import { forkSessionCopy } from "../../sessions/fork-session";
import {
  archiveSessionAdmin,
  renameSessionAdmin,
} from "../../sessions/session-admin";
import { runCompaction, contextInfo, makeAutoContinueMessage } from "../../agent/context";
import { invalidateGitSnapshots } from "../../agent/git-prompt";
import { projectContextInfo } from "../../sessions/sessions";
import { reloadSession } from "../../sessions/lifecycle";
import {
  clearTranscriptHeaderSideChatKind,
  compactionStrategyOf,
  handoffFromOf,
  readRunTail,
  readTranscriptHeaderMeta,
  raiseTranscriptSeqFloor,
  scanTranscript,
  withTranscriptFileIdle,
  appendRunState,
  historyToUiMessages,
  isTruncationStoppedRow,
  isInjectedUserMessage,
  setSessionName,
  windowTranscriptMessages,
} from "../../sessions/transcript";
import {
  isApprovalLevel,
  isHiddenInjectedUserMessage,
  isTaskReportMessage,
  stripImGroupPrompt,
  RUN_RESTART_LIMIT,
  type RecoverableSessionInfo,
  type RunResumeResult,
} from "pi-protocol";
import { classifyRecovery, pendingRunFor, messageHasToolCalls } from "../../durability/run-state";
import { DURABILITY_BOOT_AT } from "../../durability/boot";
import { getCrashRecoveryMode } from "../../durability/settings";
import {
  dropSessionInteractions,
  hasPendingInteractions,
} from "../../sessions/pending-interactions";
import { clearSessionToolActivity } from "../../sessions/session-activity";
import { setInboxItemsArchivedForSession } from "../../inbox/store";
import { getQueueStateForThread, isTurnBusy, queuePauseReason, queueSnapshot, resumeQueue, cancelAllEntriesForSession } from "../../sessions/prompt-queue";
import { steerDeliveriesFor, clearSteerDeliveries } from "../../sessions/steer-delivery";
import { scheduleTransientMemoryRelease } from "../../transient-memory";
import { enqueueMgmt } from "../mgmt-queue";
import { sessionPath, tracePath, traceLivePath } from "../../storage/storage";
import { normalizeProviderId } from "../../model/provider-id";
import { modelRequestGateSnapshotForSession } from "../../model/concurrency-gate";
import {
  commitWorktreeSession,
  failWorktreeSession,
  prepareWorktreeSession,
  sessionDelete,
  sessionGet,
  sessionInsert,
  sessionList,
  sessionMetaSet,
  sessionPrefsSet,
  sessionSetArchived,
  sessionSetProject,
  sessionSetUnread,
  sessionTouch,
  type SessionRow,
} from "../../storage/hostdb";
import {
  dropRun,
  findRunBySession,
  forgetThreadStates,
  listActiveTurnDetails,
  listActiveTurnSessions,
  removeTaskSessionDir,
  resolveSession,
  running,
  sanitizeRemoteTargetInput,
  setSessionCwd,
  taskSessionDirSharedWithOtherSessions,
} from "../../sessions/sessions";
import {
  getTodoState,
  hasTodoState,
  hydrateTodoState,
} from "../../todo/todo-store";
import {
  recentArtifacts,
  refreshArtifactsIndex,
  searchSessions,
} from "../../knowledge/indexer";
import { searchProjectDir, searchProjectDirRemote } from "../../search/project-search";
import type { RemoteTarget } from "../../types";
import { searchHistoryAdd, searchHistoryClear, searchHistoryList } from "../../storage/hostdb";
import {
  getGoal,
  goalStatePayload,
  prepareGoalForContinuation,
  restoreGoal,
  resume,
  setGoalMaxDuration,
  setGoalMaxTurns,
  setGoalCriteria,
  commitGoal,
  confirmGoalCriteria,
  rejectGoalCriteria,
  setGoalObjective,
  skipGoalCriteria,
} from "../../goal/goal";
import { goalContinueText, goalNegotiationText } from "../../goal/goal-continuation";
import { isNegotiating, limitsFor, transitionGoal } from "../../goal/goal-state";
import { ensureGoalMode, persistModePrefs } from "../../agent/modes";
import { dispatchPrompt, kickQueueDrain } from "../prompt-pipeline";
import {
  findDelegationRecord,
  getDelegationSnapshot,
  pushActivity,
  resumeDelegation,
  stopDelegationsForSession,
  stopDelegationById,
} from "../../subagent/subagent";
import {
  applyProjectBindingToRun,
  recomputeRunsForProject,
  unbindRunsOutsideProject,
} from "../../sessions/external-dirs";
import {
  addProjectDir as legacyAddProjectDir,
  projectRootsFor as legacyProjectRootsFor,
  removeProjectDir as legacyRemoveProjectDir,
} from "../../agent/project-dirs";
import { externalDirExists, resolveExternalPath } from "../../agent/external-dirs";
import {
  allProjectDirs,
  canonicalProjectCwd,
  deleteProject as deleteProjectRecord,
  purgeProject as purgeProjectRecord,
  restoreProject as restoreProjectRecord,
  effectiveProjectDirs,
  isProjectRegistryAvailable,
  listProjects,
  primaryFolder,
  projectById,
  projectFolderDirs,
  projectHasFolder,
  projectHasExecutionFolder,
  projectRootsForCwd,
  projectsContaining,
  saveProject as saveProjectRecord,
  uniqueProjectForCwd,
} from "../../agent/projects";
import { dropEventSeq, peekEventSeq } from "../event-seq";
import { isPartialAlreadyPersisted, peekPartial } from "../thread-events";
import type { Running, SessionSummary } from "../../types";
import type { CommandHandler } from "../command";
import type { CompactionRow, ModelChangeRow } from "../../sessions/transcript";
import { getModels } from "../../model/model-catalog";

/** 检查点行 → 快照 compactionSummary 消息：generation/summarized 从 details
 *  推出，口径与 get_history 的 data-compaction part 载荷一致（transcript.ts
 *  compactionDividerPart），前端两条路径渲染的分隔线细节相同 */
function compactionSnapMessage(c: CompactionRow) {
  const details = c.details;
  const strategy = compactionStrategyOf(details);
  const handoffFrom = handoffFromOf(details);
  return {
    role: "compactionSummary",
    summary: c.summary,
    tokensBefore: c.tokensBefore,
    generation:
      typeof (details as { generation?: unknown } | undefined)?.generation ===
      "number"
        ? (details as { generation: number }).generation
        : undefined,
    summarized: strategy !== "fresh_window",
    // 交接连接点：前端把同一条数据 part 渲染成交接卡而不是压缩分隔线。
    // 普通压缩不新增字段（fresh_window 由 summarized 表达），保持旧载荷不变
    ...(strategy === "handoff"
      ? { strategy, ...(handoffFrom ? { handoffFrom } : {}) }
      : {}),
    timestamp: Date.parse(c.createdAt) || 0,
    // 转录行 seq 随消息透传：前端投影用它生成稳定消息 id（下标会因新行落盘漂移）
    __seq: c.seq,
  };
}

/** 目标完成验收行 → 快照 goalVerification 消息（消息流内分隔线，占 seq） */
function goalVerificationSnapMessage(v: {
  seq: number;
  goalId: string;
  iteration: number;
  status: string;
  passed: boolean;
  reason: string;
  nextAction?: string;
  verifierModel?: string;
  tokensUsed?: number;
  at: number;
}) {
  return {
    role: "goalVerification",
    goalId: v.goalId,
    iteration: v.iteration,
    status: v.status,
    passed: v.passed,
    reason: v.reason,
    ...(v.nextAction ? { nextAction: v.nextAction } : {}),
    ...(v.verifierModel ? { verifierModel: v.verifierModel } : {}),
    ...(v.tokensUsed !== undefined ? { tokensUsed: v.tokensUsed } : {}),
    timestamp: v.at,
    __seq: v.seq,
  };
}

/** 模型切换行 → 快照 modelChange 消息（消息流内分隔线）。
 *  ordinal 是 scanTranscript 输出中可见切换事件的序号（连续同模型、切完未发
 *  消息的尾部切换、同一消息边界前的多次切换都已收敛），跨快照稳定；
 *  模型名取当前目录，模型已删/停用时退回裸 provider/modelId。 */
function modelChangeSnapMessage(c: ModelChangeRow, ordinal: number) {
  const name = (() => {
    try {
      return getModels().getModel(c.provider, c.modelId)?.name;
    } catch {
      return undefined;
    }
  })();
  return {
    role: "modelChange",
    provider: c.provider,
    modelId: c.modelId,
    ...(name ? { name } : {}),
    timestamp: c.timestamp,
    // 设定行不占 seq：用文件序序号生成稳定消息 id（见 messageProjection.messageId）
    __stableId: `pi-model-change:${ordinal}`,
  };
}

/**
 * 索引行自愈：辅助会话的 kind/parentSession 由宿主写入——旧宿主期间创建的
 * 子会话行缺这两列，主列表过滤认不出它，发了首条消息后会泄漏进侧边栏。
 * 转录 header 是创建时的事实源；thread_snapshot / session_summary 顺带修复
 * （scanTranscript 本就整文件读，零额外 IO；修复只写一次，之后行已正确）。
 */
async function repairSideSessionMeta(
  row: SessionRow,
  header: { kind?: string; parentSession?: string },
): Promise<SessionRow> {
  if (row.kind === "side_chat" || !header.kind) return row;
  if (row.kind === header.kind && row.parentSession === (header.parentSession ?? "")) {
    return row;
  }
  try {
    await sessionMetaSet(row.id, {
      kind: header.kind,
      parentSession: header.parentSession ?? "",
    });
  } catch (error) {
    // 自愈失败不阻断恢复/快照：行保持旧值，下次物化再试
    logErr("side session meta repair failed:", error);
    return row;
  }
  return { ...row, kind: header.kind, parentSession: header.parentSession ?? "" };
}

/** 删除单个会话（中止在跑轮次/清队列/删行/删转录/清轨迹/清检查点/产物/
 *  搜索索引/任务目录）。delete_session 与辅助会话级联共用；不发送应答帧，
 *  由调用方负责。 */
async function deleteOneSession(sessionId: string): Promise<void> {
  const owners = [...running].filter(([, run]) => run.sessionId === sessionId);
  for (const [tid, run] of owners) {
    // 先中止在跑轮次再摘注册表：run 的工具子进程（bash cwd、预览
    // webview）正握着产物目录的句柄，不先 abort 它们不会退——Windows
    // 上紧接着的 removeTaskSessionDir 必然 EBUSY
    abortRun(run, tid, "session_delete");
    dropRun(tid);
    forgetThreadStates(tid); // 迭代2：删会话同样清 per-thread 旁路态（todo）
  }
  // 后台任务按设计跨回合存活，但会话行删除后没人再能看见/停止它们：一并
  // 停掉并清台账，避免留下看不见的常驻进程（还握着旧工作目录的句柄）。
  await stopBgTasksForSession(sessionId).catch((err) =>
    logErr("delete_session: bg task cleanup failed:", err),
  );
  // detached 委派（Task runInBackground）同理：用户 Stop 杀不到它们，会话行
  // 一删就是无人认领的模型调用。先登记墓碑再中止——墓碑让随后的迟到 settle
  // 跳过投递与 Inbox（行里的 sessionId 已无人能打开）。
  stopDelegationsForSession(sessionId);
  // 排队 prompt 同清：会话已删，残留队列项没有合法去处——接力泵弹出后前端
  // 重发的 prompt 只会以 session not found 失败（显式 sessionId 的
  // resolveSession 不懒建），白白制造错误气泡；无 sessionId 的恢复项更会
  // 另建一个新会话。删除即连队列一起取消。
  cancelAllEntriesForSession(sessionId);
  // 并入投递台账同清：会话已删，没有可交接的气泡/队列行，等待行必须结束。
  clearSteerDeliveries(sessionId);
  if (owners.length > 0) {
    // 等中止的轮次结算完再删行/删文件（waitForIdle 在 agent_end 监听器
    // settle 之后才 resolve，即结算持久化已完成——同 shutdown 的机制）：
    // 1) abort 的 partial 消息先落进转录，不会在 unlink 之后 appendFileSync
    //    重建孤儿 JSONL；2) 工具子进程有时间退出，Windows 句柄释放，
    //    removeTaskSessionDir 首发即可成功。
    // 1.5s 封顶（同 shutdown 思路）：这里在 mgmt 串行队列上，异常轮次
    // 不能久拖；超时就落到 removeTaskSessionDir 的延迟清扫兜底。
    // 单条 reject 就地吞掉：等待只是提高首发成功率，绝不能反过来让删除
    // 整个失败（agent 状态异常时 waitForIdle 可能抛）。
    await Promise.race([
      Promise.all(
        owners.map(([, run]) =>
          run.agent.waitForIdle().catch(() => undefined),
        ),
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
  // Agent Teams：此会话作为队长/成员时，先把名下团队成员中止并标记 abandoned，
  // 否则删掉会话后成员轮次仍在跑、团队资产还挂着一个不存在的队长。
  await import("../../teams/control")
    .then((m) => m.abandonTeamsForSession(sessionId))
    .catch((err) => logErr("delete_session: team cleanup failed:", err));
  clearSessionToolActivity(sessionId);
  await sessionDelete(sessionId);
  dropEventSeq(sessionId); // 水印计数器随会话删除（防 per-session Map 泄漏）
  dropSessionInteractions(sessionId); // 挂起交互台账同清（§4，行随文件消失）
  // 内容搜索索引随会话走（块行 + mtime 水位）：失败静默，残留由
  // refreshSearchIndex 的对账分支兜底清理
  void import("../../search/search-index")
    .then((m) =>
      m
        .dropSessionSearchIndex(sessionId)
        .catch(() => m.refreshSearchIndex().catch(() => {})),
    )
    .catch(() => {});
  const file = sessionPath(sessionId);
  // 先等该会话的异步追加队列排空再删文件：否则在飞 append 可能在 unlink 之后
  // 重新创建无 header 的孤儿 JSONL；队列卡死（磁盘占用）时兜底仍执行删除。
  try {
    await withTranscriptFileIdle(sessionId, () => {
      if (existsSync(file)) unlinkSync(file);
    });
  } catch {
    if (existsSync(file)) unlinkSync(file);
  }
  // Agent 调用轨迹随会话走（主文件 + 在飞 live 文件）：轨迹没有按会话的
  // 对账兜底（搜索索引有 refreshSearchIndex 对账、usage 行有惰性清扫），
  // 这里不清就一直残留。tracePath 在存储未初始化时会抛，一并收进 try——
  // 轨迹是旁路数据，清理失败只记日志，绝不能反过来让删除失败。
  try {
    for (const trace of [tracePath(sessionId), traceLivePath(sessionId)]) {
      if (existsSync(trace)) unlinkSync(trace);
    }
  } catch (err) {
    logErr("delete_session: trace cleanup failed:", err);
  }
  // 无目录会话的产物随会话走（<任务工作区>/<sessionId> 递归删；
  // 从未落过盘/项目会话是空操作），否则「我的文件」里只剩无名孤儿目录。
  // 例外：产物目录已被其它会话选作项目工作目录（persistableCwd 放行产物根
  // 下的目录后出现的新归属）——目录改由项目会话持有，这里跳过清理
  if (await taskSessionDirSharedWithOtherSessions(sessionId)) {
    logErr("delete_session: task dir now backs another session's project cwd, kept:", sessionId);
  } else {
    removeTaskSessionDir(sessionId);
  }
  // 外置的工具输出随会话删除；失败只记日志（目录残留有保留策略兜底）
  await removeSessionArtifacts(sessionId).catch((err) =>
    logErr("delete_session: artifact cleanup failed:", err),
  );
  // 轮尾截图随会话删除（turn-shots.ts 的 LRU 只限单会话体积，跨会话靠这里）
  await removeSessionTurnShots(sessionId).catch((err) =>
    logErr("delete_session: turn-shot cleanup failed:", err),
  );
  checkpointForget(sessionId); // 编辑检查点随会话走（影子仓库归 Electron 侧 LRU）
  // provider 会话资源随会话走（Anthropic message threads 续传状态、Codex
  // websocket 等）：删掉的会话不会再发请求，留着只会占内存/连接。
  // 清理钩子可能抛（AggregateError），删除本身已落地，不能反过来让命令失败
  try {
    cleanupSessionResources(sessionId);
  } catch (err) {
    logErr("delete_session: session resource cleanup failed:", err);
  }
  sendSessionsChanged("deleted", sessionId);
}

/** 团队 spawn 失败清理：删除一个刚创建、尚未真正跑起来的会话（含转录/产物）。 */
export async function deleteSessionCompletely(sessionId: string): Promise<void> {
  await deleteOneSession(sessionId);
}

/** 索引行 → 会话摘要（list_sessions / session_summary 共用单源）。
 *  偏好的宽松规整在这里统一：列里只认合法字面量，脏值按「从未变更」处理，
 *  前端据此回落全局默认，不会显示出一个非法档位。 */
function sessionSummaryOf(r: SessionRow): SessionSummary {
  const project = r.projectId ? projectById(r.projectId) : null;
  // 归属校验：项目已归档或 cwd 已不在 folders 内时不把项目身份下发给前端，
  // 回退 cwd 分组——归档上下文里恢复单条会话不会重新冒出项目卡。
  const boundProject =
    project && !project.archived && (!r.cwd || projectHasExecutionFolder(project, r.cwd, r.worktree))
      ? project
      : null;
  // 新模型：项目主文件夹；旧会话/项目缺失时回退 cwd 唯一归属
  const projectCwd = boundProject
    ? primaryFolder(boundProject) || undefined
    : r.cwd
      ? canonicalProjectCwd(r.cwd)
      : undefined;
  // 群聊发言人哨兵只给模型看：存量会话的 title/first_message 可能还带着
  // 旧版 `[群聊 · 发言人]` 前缀，下发摘要时统一按用户原文展示。
  const title = r.title ? stripImGroupPrompt(r.title) : "";
  return {
    sessionId: r.id,
    name: title || undefined,
    firstMessage: stripImGroupPrompt(r.first_message),
    messageCount: r.message_count,
    modified: r.updated_at,
    cwd: r.cwd,
    ...(boundProject ? { projectId: boundProject.id } : {}),
    ...(r.worktreeId ? { worktreeId: r.worktreeId } : {}),
    ...(r.worktree ? { worktree: r.worktree } : {}),
    ...(projectCwd ? { projectCwd } : {}),
    archived: r.archived === 1,
    // 旧宿主（尚无 unread 列时 r.unread 为 undefined）不下发 hasUnread，防混版误判
    ...(typeof r.unread === "number" ? { hasUnread: r.unread === 1 } : {}),
    // 归档时刻（旧数据为 null 不下发）：检查点卡 GC 的「归档满 N 天」判据
    ...(r.archivedAt ? { archivedAt: String(r.archivedAt) } : {}),
    // 会话级偏好（undefined = 从未变更过）：切回会话时前端据此恢复 mode/model
    mode: r.mode === "agent" || r.mode === "plan" || r.mode === "ask" ? r.mode : undefined,
    // 会话级偏好（undefined = 从未变更过；切回会话时前端据此恢复选择用）。
    // 档位单源收口在 pi-protocol 的 isApprovalLevel：以前这里抄一份四档白名单，
    // 加档时漏改就是「偏好不落索引表、刷新回默认档」
    approvalLevel: isApprovalLevel(r.approvalLevel) ? r.approvalLevel : undefined,
    modelProvider: r.modelProvider
      ? normalizeProviderId(r.modelProvider)
      : undefined,
    modelId: r.modelId ?? undefined,
    thinkingLevel: r.thinkingLevel ?? undefined,
    // 会话级工作模式（宽松规整，同上）
    appMode:
      r.appMode === "work" || r.appMode === "code" || r.appMode === "design"
        ? r.appMode
        : undefined,
    // 目标偏好：轮次/验收模式/时长。轮次原先漏投影，桌面端会话记忆读不到；
    // 这次与新增字段一起补齐（宽松规整，脏值按从未定过处理）
    ...(typeof r.goalMaxTurns === "string" ? { goalMaxTurns: r.goalMaxTurns } : {}),
    ...(r.goalAcceptanceMode === "auto" ||
    r.goalAcceptanceMode === "manual" ||
    r.goalAcceptanceMode === "skip"
      ? { goalAcceptanceMode: r.goalAcceptanceMode }
      : {}),
    ...(typeof r.goalMaxDuration === "string"
      ? { goalMaxDuration: r.goalMaxDuration }
      : {}),
    // 会话类型（加性）：副屏 runtime 靠它把自己的会话从主列表语义里区分出来
    ...(r.kind === "side_chat" ? { kind: "side_chat" as const } : {}),
    ...(r.kind === "side_chat" && r.parentSession
      ? { parentSessionId: r.parentSession }
      : {}),
    // 会话来源：IM 通道创建的会话在侧栏按 cwd 兜底分组（cwd 不是注册项目
    // 时也不隐藏——否则 IM 聊天记录在侧栏完全看不到）
    ...(r.kind === "im" ? { origin: "im" as const } : {}),
    // 跨会话调度的派发标识：kind=delegated 时 parent_session 是发起方会话 id。
    // 侧栏据此显示「由另一会话派发」徽标；普通 fork 用 parent_session 记溯源
    // 但 kind 不是 delegated，不会误标。
    ...(r.kind === "delegated" && r.parentSession
      ? { spawnedBySessionId: r.parentSession }
      : {}),
  };
}

/**
 * 项目虚拟目录应答：main/roots 供管理弹层，dirs 是「请求 cwd 的生效附加目录」
 * （cwd 若是某个附加根，会排除它自己）。未配置的项目也返回主目录 + 空根。
 *
 * 共享目录必须按 projectId 取数：同一 cwd 可能同时属于多个项目，只按 cwd
 * 反查会命中“最近更新的那个”，在 A 项目卡片里改到 B 项目的目录。
 */
function projectDirsPayloadFor(
  project: NonNullable<ReturnType<typeof projectById>>,
  requestedCwd: string,
) {
  const main = primaryFolder(project);
  const roots = projectFolderDirs(project);
  const cwd =
    requestedCwd && projectHasFolder(project, requestedCwd) ? requestedCwd : main;
  const isMissing = (path: string): boolean => {
    try {
      return !externalDirExists(path);
    } catch {
      // 权限不足等异常按「不可用」处理：宁可提示缺失，也不要让整个弹层报错
      return true;
    }
  };
  const missing = roots
    .filter((root) => isMissing(root.path))
    .map((root) => root.path);
  return {
    type: "project_dirs" as const,
    cwd: main,
    main,
    roots,
    dirs: roots.filter((root) => !sameFolder(root.path, cwd)),
    ...(missing.length ? { missing } : {}),
  };
}

/** 项目已被归档（最后一个目录移除）：返回空清单，旧客户端也不会报错 */
function emptyProjectDirsPayload() {
  return {
    type: "project_dirs" as const,
    cwd: "",
    main: "",
    roots: [],
    dirs: [],
  };
}

function projectDirsPayload(cwd: string, projectId?: string) {
  if (projectId) {
    const project = projectById(projectId);
    if (!project) throw new Error(`project not found: ${projectId}`);
    return projectDirsPayloadFor(project, cwd);
  }
  const roots = projectRootsForCwd(cwd);
  if (!roots) {
    // 任务会话的 cwd 在应用数据 task-workspace 下，不属于任何项目：文件树
    // 只需要以该 cwd 为根。返回空项目目录，不要把一次只读查询升级成错误
    // （否则每个任务会话打开文件树都会刷 handleLine failed）。
    return {
      type: "project_dirs" as const,
      cwd,
      main: cwd,
      roots: [],
      dirs: [],
    };
  }
  const isMissing = (path: string): boolean => {
    try {
      return !externalDirExists(path);
    } catch {
      // 权限不足等异常按「不可用」处理：宁可提示缺失，也不要让整个弹层报错
      return true;
    }
  };
  const missing = roots.roots.filter((root) => isMissing(root.path)).map((root) => root.path);
  return {
    type: "project_dirs" as const,
    cwd: roots.main,
    main: roots.main,
    roots: roots.roots,
    dirs: effectiveProjectDirs(cwd),
    ...(missing.length ? { missing } : {}),
  };
}

export const handlers: Record<string, CommandHandler> = {
  compact: async (reqId, msg) => {
    // 手动压缩上下文：只在空闲回合边界做（prompt 在跑时拒绝），落 checkpoint 行。
    // 该命令在 handleLine 里不进管理队列——provider 摘要请求可能跑几十秒，
    // 占着队列会把会话列表/设置页请求全部拖到 20s 超时。用 compactionPromise
    // 让同一会话的新 prompt 等到压缩收尾；再加硬超时，防止 provider 悬挂。
    const threadId = String(msg.threadId ?? "default");
    if (isPromptActive(threadId)) {
      throw new Error("session is busy: wait for the current response to finish");
    }
    // 会话准备段仍走管理队列：建会话/读凭据与 delete_session、set_model 等
    // 写命令需要串行；provider 摘要本体在 resolve 后跑在队列外。
    const run = await enqueueMgmt(() =>
      resolveSession(
        threadId,
        typeof msg.sessionId === "string" ? msg.sessionId : undefined,
        // 带上 cwd：会话还没建时（比如先点了面板）也能绑上当前工作目录，
        // 不至于落到 homedir（见 sessions.ts rebindRunCwd）
        typeof msg.cwd === "string" ? msg.cwd : undefined,
      ),
    );
    if (isPromptActive(threadId)) {
      throw new Error("session is busy: wait for the current response to finish");
    }
    if (run.compactionPromise) {
      throw new Error("session is busy: compaction already running");
    }
    // 硬超时在 runCompaction 内部统一兜底（300s，覆盖自动/手动）。
    const gate = runCompaction(run, "manual");
    run.compactionPromise = gate.then(
      () => undefined,
      () => undefined,
    );
    try {
      const outcome = await gate;
      if (!outcome.ok) throw new Error(outcome.message);
      send({
        id: reqId,
        type: "compacted",
        generation: outcome.generation,
        tokensBefore: outcome.tokensBefore,
        summarized: outcome.summarized,
        summary: outcome.summary,
      });
    } finally {
      run.compactionPromise = undefined;
    }
  },

  get_todo_state: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    if (!running.has(threadId)) {
      const sessionId =
        typeof msg.sessionId === "string" ? msg.sessionId : "";
      if (!sessionId) throw new Error(`session not found: ${threadId}`);
      // 辅助会话（副屏）的转录含继承的父历史：水合会把父会话的计划复活到
      // 副屏——先排掉（与 resolve.ts 的恢复路径同口径）。
      // 索引行读不到时按普通会话处理（fail open）：读不到只是不知道，
      // 不能让面板的水合直接失败。
      let sideChat = false;
      try {
        sideChat = (await sessionGet(sessionId))?.kind === "side_chat";
      } catch {
        sideChat = false;
      }
      if (!sideChat && !hasTodoState(threadId)) {
        // 内存没有该线程：从转录的 todos 行水合（老会话顺带做 legacy 迁移）。
        // 内存已有快照时不水合：水合是无条件覆写，回灌一份可能更旧的转录
        // 快照会把活清单回滚（转录没 todos 行时更会直接清空）。
        hydrateTodoState(sessionId, threadId);
      }
    }
    const state = getTodoState(threadId);
    send({
      id: reqId,
      type: "todo_state",
      tasks: state.tasks,
      nextId: state.nextId,
    });
  },

  // 后台任务台账水合（header 徽标/快速查看「后台任务」区块）：两段式——
  // 先回内存快照（管理队列不等宿主 RPC），再与宿主任务表对账，对账有变化
  // 时以 thread_event 增量补推。sidecar 重启后台账为空，宿主里仍在跑的任务
  // 靠对账那一段补回 UI。
  get_bg_tasks: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    send({
      id: reqId,
      type: "bg_tasks",
      tasks: bgTasksSnapshot(threadId),
    });
    void reconcileBgTasksWithHost(threadId, sessionId || undefined).catch(() => {});
  },

  // 快速查看「停止」按钮：停单个后台任务。走宿主 task_stop 链路（owner 归属
  // 校验），结算由本侧台账统一处理（本地立即结算 + bg_task_exit 推送幂等），
  // UI 经 thread_event bg_tasks 拿到终态。抛错由管理 catch 转错误应答，渲染端
  // toast 显示真实原因（归属拒绝/任务不存在）。
  stop_bg_task: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const taskId = Number(msg.taskId);
    await stopBgTaskManually(threadId, taskId);
    send({ id: reqId, type: "bg_task_stop_result", ok: true });
  },

  get_goal_state: async (reqId, msg) => {
    // 目标快照：composer 常驻条的水合入口（刷新 / 切线程 / 切档后）。
    // 与 get_todo_state 同款两段式：内存没有该线程就先只读回放转录里的
    // goal_state 行重建槽位（不建 Agent、不写 running），再回快照。
    // 拿不到 sessionId 时回「无目标」而不是抛——常驻条在还没建会话的新线程上
    // 也会问一次，那不是错误状态
    const threadId = String(msg.threadId ?? "default");
    if (!running.has(threadId)) {
      const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
      if (sessionId) restoreGoal(threadId, sessionId);
    }
    send({ id: reqId, type: "goal_state", ...goalStatePayload(threadId) });
  },

  goal_resume: async (reqId, msg) => {
    // 常驻条「继续」：paused/blocked → active 并清零安全 epoch（轮次与停滞计数）。
    // 必须经 resolveSession 拿到 run：commitGoal 要按 run.threadId 落盘并发事件，
    // 而请求带的 threadId 在改绑后可能不是真键
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    const goal = resume(run);
    if (!goal) throw new Error(`no goal to resume: ${threadId}`);
    // 先点着循环再回快照：kick → prepare 可能因时长预算当场把目标暂停，快照必须
    // 反映 kick 之后的真实盘面，否则 UI 拿着 active 快照却没有循环在跑，连
    // 「继续」按钮都不会出现（active 时按钮被隐藏）。
    kickGoalLoop(run);
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  goal_clear: async (reqId, msg) => {
    // 常驻条「清除」：连落一行 goal_state（null）而不是删内存键——「已完成」
    // 和「被用户清掉」在重启回放上必须区分得开，否则重启后条会以为目标还在
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    const before = getGoal(run.threadId);
    commitGoal(run, undefined);
    // 正在跑的目标被「清除」= 用户要停掉它：只清状态不打断在飞的 run，模型手里的
    // 工具调用还会继续跑完当前这一轮甚至更长，用户看到的是「点了清除它还在干活」。
    // commitGoal 已清掉续跑队列并刷新提示词，这里再把当前轮 abort 掉。
    if (before?.status === "active" && isTurnBusy(run.threadId)) {
      abortRun(run, run.threadId, "user_stop");
    }
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  // 改这条目标的轮次上限（常驻条上点分母改的就是它）。上限挂在目标上而不是全局
  // 设置里：该跑多少轮取决于任务本身，随目标落盘、随目标回放
  goal_set_limit: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    // 两个字段可单独出现：轮次（maxAutoTurns）与时长（maxDurationMinutes，0=不限）。
    // 都改时各提交一次；目标状态最终以最后一条 goal_state 快照为准
    let goal = getGoal(run.threadId);
    if (!goal) throw new Error(`no goal to set limit on: ${threadId}`);
    if (msg.maxAutoTurns !== undefined) {
      goal = setGoalMaxTurns(run, msg.maxAutoTurns) ?? goal;
    }
    if (msg.maxDurationMinutes !== undefined) {
      goal = setGoalMaxDuration(run, msg.maxDurationMinutes) ?? goal;
    }
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  // 改目标原文（常驻条上点目标文字改的就是它）。存在的理由是「协商阶段那条补充
  // 需求的消息」判不出用户是在加要求还是换目标——猜意图不如给个显式动作：
  // 改原文走这条命令，契约按规则作废重谈（见 goal-state 的 setObjective）
  goal_set_objective: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    const before = getGoal(run.threadId);
    const goal = setGoalObjective(run, typeof msg.objective === "string" ? msg.objective : "");
    if (!goal) throw new Error(`no goal to set the objective on: ${threadId}`);
    // 换了目标就要按新目标跑：空闲时补起一轮（协商或执行，按契约阶段选文本）。
    // 正忙时什么也不做——那一轮的 turn_end 自然会按新盘面续。
    // 一字未改是空操作：不 kick，否则一次「保存」会白烧一整轮。
    if (goal !== before) kickGoalLoop(run);
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  // 验收标准契约的三个决定（常驻条待确认卡片上的三个按钮）。三者都只改契约、
  // 然后经 kickGoalLoop 起下一轮——确认要开始干活，驳回/跳过要让模型重新协商或
  // 直接动手，总之都需要一轮。空闲时先回快照再起轮，UI 立刻看到新状态
  goal_confirm_criteria: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    // 先确认契约状态再改权限档：失败（重复点击/过期卡片）不能留下「确认没成功
    // 但审批档被悄悄改成完全访问」的半截副作用
    const current = getGoal(run.threadId);
    if (!current || current.acceptance?.status !== "proposed") {
      throw new Error(`no proposed criteria to confirm: ${threadId}`);
    }
    // 权限档与确认是同一件事的两半：默认 ask 档下每条 write/bash 都要弹审批卡，
    // 而目标要跑几十上百轮。用户在确认契约时就该一并决定这条目标跑在哪个档。
    // 合法性单源在 isApprovalLevel（前端 goal-strip 目前只递四档，多出来的档
    // 从这里进不来也不需要另改——收口一致，两边不会各判一套）
    if (isApprovalLevel(msg.approvalLevel)) {
      run.approvalLevel = msg.approvalLevel;
      persistModePrefs(run);
    }
    const goal = confirmGoalCriteria(run);
    if (!goal) throw new Error(`no proposed criteria to confirm: ${threadId}`);
    // 先 kick 再回快照：prepare 可能因时长预算立即暂停，快照必须反映 kick 后的盘面。
    kickGoalLoop(run);
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  goal_reject_criteria: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    const feedback = typeof msg.feedback === "string" ? msg.feedback : undefined;
    const goal = rejectGoalCriteria(run, feedback);
    if (!goal) throw new Error(`no proposed criteria to reject: ${threadId}`);
    // 驳回后立刻起新一轮协商：用户在卡片上写了意见，等的就是模型据此重提，
    // 还要再点一次「继续」才算数的话，这个按钮就白点了
    kickGoalLoop(run);
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  goal_skip_criteria: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    const goal = skipGoalCriteria(run);
    if (!goal) throw new Error(`no criteria to skip: ${threadId}`);
    kickGoalLoop(run);
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  // 用户编辑已确认的标准（自动确认后的「调整标准」）：替换清单并以 user 身份
  // 直接确认，不走「驳回 → 重谈」一轮。老目标在这里升级为 refs 证据策略。
  goal_edit_criteria: async (reqId, msg) => {
    const threadId = String(msg.threadId ?? "default");
    const run = await resolveSession(
      threadId,
      typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    );
    const criteria = Array.isArray(msg.criteria)
      ? msg.criteria
      : Array.isArray(msg.items)
        ? msg.items
        : [];
    const goal = setGoalCriteria(run, criteria);
    if (!goal) throw new Error(`no criteria to edit: ${threadId}`);
    kickGoalLoop(run);
    send({ id: reqId, type: "goal_state", ...goalStatePayload(run.threadId) });
  },

  context_info: async (reqId, msg) => {
    // 上下文面板读数：运行中也可查询（只读不阻塞）。
    // 迭代2（P2）：未驻留的会话走只读投影（不建 Agent、不写 running）；
    // 已驻留的现算——顺带保留旧语义（含"请求带 cwd 时补绑"）。
    // 无 sessionId（新线程首开面板）：维持原 resolveSession 落会话的行为。
    const threadId = String(msg.threadId ?? "default");
    const sessionId =
      typeof msg.sessionId === "string" ? msg.sessionId : undefined;
    const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
    if (sessionId && !running.has(threadId)) {
      send({
        id: reqId,
        type: "context_info",
        ...(await projectContextInfo(threadId, sessionId)),
      });
    } else {
      const run = await resolveSession(threadId, sessionId, cwd);
      send({ id: reqId, type: "context_info", ...contextInfo(run) });
    }
  },

  list_sessions: async (reqId, msg) => {
    // 迭代 4（P4）：消息计数改读索引表 message_count 列（session_touch
    // 增量维护 + Rust 启动一次性回填），不再逐会话读 JSONL。
    // 回调必须显式标注返回类型：链式 .filter 会截断外部 SessionSummary[] 的
    // 上下文推断，map 返回对象里的字面量类型（"agent"|"plan"）会被放宽成 string
    // 辅助会话（kind=side_chat）默认不出现在主列表；includeSide=true 时
    // 返回全部（含 messageCount=0 的空副屏）——消费方是前端偏好镜像刷新与
    // 找回列表，空壳由找回列表自行过滤。
    const includeSide = msg?.includeSide === true;
    // 泄漏的自愈不在 list 里做：旧宿主期间创建的子会话行 kind/parent_session
    // 两列全空，与普通会话行无法廉价区分——header 读取只在物化路径
    // （thread_snapshot / session_summary / resolveSession）顺带修复。
    const all: SessionSummary[] = (await sessionList())
      .filter((r) => includeSide || r.kind !== "side_chat")
      .map(sessionSummaryOf)
      .filter(
        (s) => s.messageCount > 0 || Boolean(s.worktreeId) || (includeSide && s.kind === "side_chat"),
      );
    // 移动端首页作用域：undefined = 全部；null = 无项目目录；字符串 = 该项目。
    // 必须在分页前过滤——客户端只筛已加载页会出现「项目会话第一次显示不全、
    // 下滑后又混进其他项目」。cwd 末尾斜杠归一后再比，避免同一目录两种写法。
    const scopeRaw = msg?.workspacePath;
    const normCwd = (p: string) => p.replace(/[\\/]+$/, "");
    const hasScope = scopeRaw === null || typeof scopeRaw === "string";
    const scoped = !hasScope
      ? all
      : scopeRaw === null
        ? all.filter((s) => !s.cwd)
        : all.filter(
            (s) =>
              (!!s.cwd && normCwd(s.cwd) === normCwd(scopeRaw)) ||
              (!!s.projectCwd && normCwd(s.projectCwd) === normCwd(scopeRaw)),
          );
    // 未读过滤（hasUnread 布尔才生效）：在作用域之后、时间窗与分页之前执行。
    const unreadFiltered =
      typeof msg?.hasUnread === "boolean"
        ? scoped.filter((s) => Boolean(s.hasUnread) === msg.hasUnread)
        : scoped;
    // 移动端时间筛选：与作用域同一条服务端过滤链。updatedAfter = ms epoch；
    // includeSessionIds 是置顶会话（时间筛的例外，旧会话也要回）。必须在
    // 分页前过滤，否则首屏没有命中项时客户端无法继续翻页。
    // includeSessionIds 只豁免 updatedAfter，不豁免 hasUnread。
    const updatedAfter =
      typeof msg?.updatedAfter === "number" && Number.isFinite(msg.updatedAfter)
        ? msg.updatedAfter
        : undefined;
    const keepIds = new Set<string>(
      Array.isArray(msg?.includeSessionIds)
        ? msg.includeSessionIds.filter(
            (id: unknown): id is string => typeof id === "string",
          )
        : [],
    );
    const filtered =
      updatedAfter === undefined
        ? unreadFiltered
        : unreadFiltered.filter(
            (s) =>
              keepIds.has(s.sessionId) ||
              Date.parse(s.modified) >= updatedAfter,
          );
    // §6 分页（移动端会话列表）：limit/offset 缺省 = 全量（旧端不破）；
    // nextOffset 存在即表示还有下一页，客户端把它当 cursor 回传
    const limit = Number.isInteger(msg?.limit) && (msg!.limit as number) > 0
      ? (msg!.limit as number)
      : undefined;
    const offset = Number.isInteger(msg?.offset) && (msg!.offset as number) >= 0
      ? (msg!.offset as number)
      : 0;
    const sessions = limit === undefined ? filtered : filtered.slice(offset, offset + limit);
    const nextOffset =
      limit !== undefined && offset + sessions.length < filtered.length
        ? offset + sessions.length
        : undefined;
    send({
      id: reqId,
      type: "sessions",
      sessions,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
    });
  },

  // 单条会话摘要（§6）：列表分页后镜像只含已加载页，切到深页会话时前端
  // 按需补这一条（mode/model/appMode/cwd 水合不能依赖该会话在已加载页里）
  session_summary: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    const row = sessionId
      ? (await sessionList()).find((r) => r.id === sessionId)
      : undefined;
    // 辅助会话索引行自愈（单条 header 读）：修完再投影，副屏预检拿到的是正确行
    const repaired = row ? await repairSideSessionMeta(row, readTranscriptHeaderMeta(sessionId)) : undefined;
    send({
      id: reqId,
      type: "session_summary",
      ...(repaired ? { summary: sessionSummaryOf(repaired) } : {}),
    });
  },

  // 全局会话搜索：标题/首条 + 内容 + 产物/资料库文件 + 项目（§search）。
  // 先增量对账两个域的水位，再走宿主有界 LIKE/instr 扫描；归档会话照常返回
  //（archived=true 由前端标徽标）。带 projectCwd 时并行跑项目域（git grep
  // 优先）。查询写入搜索历史（去重保最新）。
  // **派活不占 mgmt 串行队列**（范式同 test_mcp_server）：首次查询带全量回填
  //（秒级），排在队列里会把切会话/改名/归档一起卡住——"哪里都点不了"的成因。
  // handler 只校验与派活就返回，结果用**同一个 reqId** 晚点发回，前端按长超时
  // 等；beginOp/endOp 另开一对在飞计数，防止 handler 返回后 shutdown 丢结果。
  search: async (reqId, msg) => {
    const query = String(msg.query ?? "");
    const limit = Number.isInteger(msg?.limit) && (msg!.limit as number) > 0
      ? Math.min(msg!.limit as number, 500)
      : 200;
    const projectCwd = typeof msg.projectCwd === "string" ? msg.projectCwd : "";
    // 远程项目判定：按 cwd 反查驻留 run 的远程绑定（远程项目搜索走 SSH，
    // 本地 spawnSync 对不存在的目录只会返回空结果）
    let remoteTarget: RemoteTarget | null = null;
    if (projectCwd) {
      for (const run of running.values()) {
        if (run.cwd === projectCwd && run.remoteTarget) {
          remoteTarget = run.remoteTarget;
          break;
        }
      }
    }
    beginOp();
    void (async () => {
      try {
        const [result, project] = await Promise.all([
          searchSessions(query, limit),
          projectCwd
            ? remoteTarget
              ? searchProjectDirRemote(remoteTarget, projectCwd, query).catch(() => ({
                  files: [], contents: [], truncated: false,
                }))
              : // 项目域异步 git grep：不占事件循环，与 searchSessions 并行
              searchProjectDir(projectCwd, query).catch(() => ({
                  files: [], contents: [], truncated: false,
                }))
            : Promise.resolve({ files: [], contents: [], truncated: false }),
        ]);
        send({ id: reqId, type: "search_result", ...result, project });
      } catch (err) {
        // 派活段自身的意外错误：必须回一帧，否则前端干等长超时才收场
        const errorText = err instanceof Error ? err.message : String(err);
        send({
          id: reqId,
          type: "error",
          errorText,
          error: toWireError(classifyAgentError(errorText, { opaqueFallback: "runtime" })),
        });
      } finally {
        endOp();
      }
    })();
  },

  // 搜索默认页数据（空查询即有内容可点）：最近会话（索引表
  // updated_at 序）+ 最近产物文件（artifact_blocks，有索引就走索引，无索引
  // 返回空数组不阻塞）+ 搜索历史。全部有界，一次往返。
  search_default: async (reqId, msg) => {
    const limit = Number.isInteger(msg?.limit) && (msg!.limit as number) > 0
      ? Math.min(msg!.limit as number, 50)
      : 10;
    const [recent, history] = await Promise.all([
      sessionList().then((rows) =>
        rows
          .filter((r) => (r.message_count ?? 0) > 0)
          .slice(0, limit)
          .map((r) => ({
            sessionId: r.id,
            title: stripImGroupPrompt(r.title ?? ""),
            firstMessage: stripImGroupPrompt(r.first_message),
            cwd: r.cwd,
            archived: r.archived === 1,
            updatedAt: r.updated_at,
          })),
      ),
      searchHistoryList(limit).catch(() => []),
    ]);
    // 最近产物只读已建好的索引（不阻塞默认页：全量回填是秒级目录扫描）。
    // 索引为空/过期时后台预热一次，下次打开即有数据——不 await。
    const artifacts = await recentArtifacts(limit).catch(() => []);
    void refreshArtifactsIndex().catch(() => {});
    send({
      id: reqId,
      type: "search_default",
      sessions: recent,
      artifacts,
      history,
    });
  },

  search_history_clear: async (reqId) => {
    await searchHistoryClear();
    send({ id: reqId, type: "search_history_cleared" });
  },

  // 记录一次真实检索（渲染层在"打开某条结果"时调用）——防抖查询不记，
  // 否则逐字符前缀（跑/跑起/跑起来）会污染历史
  search_history_add: async (reqId, msg) => {
    const query = String(msg.query ?? "").trim();
    if (query) await searchHistoryAdd(query.slice(0, 200)).catch(() => {});
    send({ id: reqId, type: "search_history_added" });
  },

  list_running: async (reqId) => {
    // 纯内存快照且同步发出（不 await mgmtQueue）：响应行必然写在其后
    // 发生的 turn_changed 之前，前端"先订阅后种子"的合并无空窗
    send({
      id: reqId,
      type: "running",
      sessionIds: listActiveTurnSessions(),
      turns: listActiveTurnDetails(),
    });
  },

  list_recoverable_sessions: async (reqId) => {
    // 侧栏「可继续」徽标的种子：只读每个会话文件尾（run_state + 末条消息），
    // 不物化会话、不全文扫描。分类与 thread_snapshot.metadata.pendingRun 同源
    // （pendingRunFor）；正在跑的轮、有排队输入的会话都不算「中断可恢复」。
    // 挂起审批/提问同 thread_snapshot 口径：有卡等人时不提示「可继续」
    // （侧栏另有审批/提问徽标），避免同一条会话同时亮两个动作提示。
    const mode = getCrashRecoveryMode();
    const active = new Set(listActiveTurnSessions());
    const items: RecoverableSessionInfo[] = [];
    /** 线程键可能漂移（草稿 id / 刷新后 sessionId）：队列与 thread_snapshot 同款两键都查 */
    const hasQueuedInput = (sessionId: string): boolean => {
      const ownerThreadId = findRunBySession(sessionId)?.threadId ?? sessionId;
      const keys = ownerThreadId === sessionId ? [ownerThreadId] : [ownerThreadId, sessionId];
      return keys.some((key) => queueSnapshot(key).length > 0);
    };
    // 徽标只对近期中断有意义：更老的中断打开会话时仍会看到恢复提示/继续按钮，
    // 不必让一次侧栏种子去扫几个月前的文件。
    const HINT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    let scanned = 0;
    for (const row of await sessionList()) {
      if (row.kind === "side_chat" || row.archived === 1 || row.message_count <= 0) continue;
      if (active.has(row.id)) continue;
      const updatedAt = Date.parse(row.updated_at);
      if (!Number.isFinite(updatedAt) || updatedAt < now - HINT_MAX_AGE_MS) continue;
      if (hasQueuedInput(row.id)) continue;
      const tail = readRunTail(row.id);
      if (tail.pendingInteraction) continue;
      // 尾读窗口可能只截到大参数审批行的尾部（write/plan_exit 的 input 可含大段
      // 文件/计划正文），JSON 解析失败 → pendingInteraction 假阴性。phase 停在
      // tool_exec 时精确回扫一次，避免把「等人点卡」误亮成「可继续」。
      if (tail.runState?.phase === "tool_exec" && scanTranscript(row.id).pending.length > 0) {
        continue;
      }
      const info = pendingRunFor(tail.runState, tail.tailRole, mode, tail.tailHasToolCalls);
      if (info) items.push({ sessionId: row.id, ...info });
      // 不让一次种子把 sidecar 事件循环钉住：每扫 25 个会话让出一拍
      scanned += 1;
      if (scanned % 25 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    send({ id: reqId, type: "recoverable", items });
  },

  get_subagent_activity: async (reqId, msg) => {
    // 子代理运行活动快照（面板 tab 补水合：刷新后/点开已完成的委派）。
    // delegationId 接受完整 uuid 或 ≥4 位前缀；查不到（sidecar 重启/记录被清）报错。
    const delegationId = String(msg.delegationId ?? "");
    const snapshot = getDelegationSnapshot(delegationId);
    if (!snapshot) throw new Error(`delegation not found: ${delegationId}`);
    send({ id: reqId, type: "subagent_activity_snapshot", ...snapshot });
  },

  send_subagent_message: async (reqId, msg) => {
    // 面板对话页给委派发消息：running=插话（下个模型边界消费）、
    // finished+存档=resume 续聊。与父代理的 SendMessage 工具同一条链。
    const delegationId = String(msg.delegationId ?? "");
    const text = String(msg.text ?? "").trim();
    if (!text) throw new Error("send_subagent_message: text is required");
    const record = findDelegationRecord(delegationId);
    if (!record) throw new Error(`delegation not found: ${delegationId}`);
    if (record.status === "running") {
      const accepted = record.sendMessage?.(text) ?? false;
      if (!accepted) {
        // steer 失败：settle 已把状态翻成终态 → 落到下面的 resume；
        // 状态仍是 running（run 刚 return、settle 尚未执行）→ 让用户重试一次，
        // 避免在这里抢跑拉起第二个 SubagentRun。
        if (record.status === "running") {
          throw new Error("delegation just finished; retry to send the message");
        }
      } else {
        pushActivity(record, { kind: "message", text, at: Date.now() });
        send({
          id: reqId,
          type: "subagent_message_sent",
          delegationId: record.delegationId,
          ok: true,
          resumed: false,
        });
        return;
      }
    }
    const error = await resumeDelegation(record, text);
    if (error) throw new Error(error);
    send({
      id: reqId,
      type: "subagent_message_sent",
      delegationId: record.delegationId,
      ok: true,
      resumed: true,
    });
  },

  stop_subagent: async (reqId, msg) => {
    // 面板/Inbox 急停一条委派（detached 后台任务的唯一常规停止入口；路由端把
    // 本命令放急停区不进管理队列，理由同 stop_bg_task）。已终态幂等 ok。
    const delegationId = String(msg.delegationId ?? "");
    if (!delegationId) throw new Error("stop_subagent: delegationId is required");
    // owner run 可能已不在驻留表（任务结算中/会话未物化）：undefined 时只
    // abort——那种情况下也没有挂起的审批可清
    const record = findDelegationRecord(delegationId);
    const ownerRun = record?.ownerSession
      ? findRunBySession(record.ownerSession.sessionId)?.run
      : undefined;
    const error = stopDelegationById(delegationId, ownerRun);
    if (error) throw new Error(error);
    send({
      id: reqId,
      type: "subagent_stop_result",
      delegationId: findDelegationRecord(delegationId)?.delegationId ?? delegationId,
      ok: true,
    });
  },

  new_session: async (reqId, msg) => {
    // 新会话开局重采 git 快照：快照段文案承诺 "at the start of this conversation"，
    // 缓存表不清就会沿用上一会话建会话时的旧分支/旧提交（见 agent/git-prompt.ts）
    invalidateGitSnapshots();
    const threadId = String(msg.threadId ?? `thread-${Date.now()}`);
    const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
    // 远程项目绑定：随请求携带（前端按 workspace 反查远程项目拼装，无秘密字段），
    // 写进转录 header；工具执行据此分流到 SSH（见 sessions/resolve.ts 与 tools/remote/）
    const remote = sanitizeRemoteTargetInput((msg as { remote?: unknown }).remote);
    const projectId =
      typeof msg.projectId === "string" && msg.projectId
        ? msg.projectId
        : undefined;
    // 界面当前显示/选择的模型（可选，前端建会话时随请求携带）：校验可用后作为
    // 会话初始模型钉进偏好列，首轮应答与用户发送前所见一致。形状不符/缺失时
    // 按旧链（lastUsed → 默认）解析，老前端不受影响
    const rawModel = (msg as { model?: unknown }).model;
    const requestedModel =
      rawModel && typeof rawModel === "object"
        ? (() => {
            const provider = (rawModel as { provider?: unknown }).provider;
            const modelId = (rawModel as { modelId?: unknown }).modelId;
            if (
              typeof provider !== "string" ||
              !provider ||
              typeof modelId !== "string" ||
              !modelId
            ) {
              return null;
            }
            return { provider, modelId };
          })()
        : null;
    const worktreeRequest = msg.worktree && typeof msg.worktree === "object"
      ? msg.worktree as import("pi-protocol").WorktreeSessionRequest : undefined;
    if (worktreeRequest && remote) throw new Error("远程项目暂不支持受管 Worktree");
    const prepared = worktreeRequest ? await prepareWorktreeSession(worktreeRequest, projectId) : undefined;
    const run = await resolveSession(
      threadId,
      prepared?.existing ? prepared.sessionId : undefined,
      prepared?.worktree.path ?? cwd,
      remote,
      prepared?.projectId ?? projectId,
      requestedModel,
      typeof msg.systemPrompt === "string" && msg.systemPrompt.trim()
        ? msg.systemPrompt
        : null,
      prepared,
    ).catch(async (error) => {
      if (prepared) await failWorktreeSession(prepared.sessionId).catch(() => undefined);
      throw error;
    });
    if (run.worktreeId) await commitWorktreeSession(run.sessionId);
    send({ id: reqId, type: "session", sessionId: run.sessionId, threadId,
      cwd: run.persistedCwd, projectId: run.projectId,
      ...(run.worktree ? { worktreeId: run.worktreeId, worktree: run.worktree } : {}),
      ...(prepared?.warnings.length ? { warnings: prepared.warnings } : {}),
    });
  },

  fork_session: async (reqId, msg) => {
    const sourceId = String(msg.sessionId ?? "");
    // 位置分叉（可选 upToSeq，消息气泡「分支会话」入口）：锚点行及之前照常复制，
    // 之后只延展同一回合的收尾行（见 copyTranscriptForBranch）。
    const upToSeq =
      typeof msg.upToSeq === "number" && Number.isFinite(msg.upToSeq)
        ? msg.upToSeq
        : undefined;
    const result = await forkSessionCopy({
      sourceSessionId: sourceId,
      ...(upToSeq !== undefined ? { upToSeq } : {}),
    });
    send({ id: reqId, type: "forked", sessionId: result.sessionId });
  },

  /**
   * 交接至新对话：把源会话整理成结构化交接摘要，创建一个只带摘要、不复制
   * 历史消息的新会话（原会话保留/可选归档）。生成摘要要走一次模型请求，
   * 期间占用管理队列；忙检查与超时在 sessions/handoff.ts 内收口。
   */
  handoff_session: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId required");
    // 备注只是给摘要模型的补充说明，截断防止把整篇文档塞进指令
    const notes =
      typeof msg.notes === "string" ? msg.notes.trim().slice(0, 4_000) : "";
    const result = await runHandoff({
      sessionId,
      ...(notes ? { notes } : {}),
      archiveSource: msg.archiveSource === true,
    });
    // 新会话必须出现在清单里，前端 requestOpenSession 才能 reload + 切过去
    sendSessionsChanged("created", result.sessionId);
    if (result.archived) sendSessionsChanged("updated", sessionId);
    send({
      id: reqId,
      type: "handoff_created",
      sessionId: result.sessionId,
      archived: result.archived,
    });
  },

  /**
   * 划词辅助会话：复制父会话已落盘转录为 hidden 的 model-only 上下文，
   * 建一个 kind=side_chat 的隐藏子会话。正文不随复制进入 UI（投影过滤 hidden），
   * goal/todo/queue/pending 均不继承；末尾追加一条 agent 可见、UI 隐藏的边界提醒。
   */
  create_side_session: async (reqId, msg) => {
    const parentId = String(msg.sessionId ?? "");
    const src = (await sessionList()).find((r) => r.id === parentId);
    if (!src) throw new Error(`session not found: ${parentId}`);
    if (src.kind === "side_chat") {
      throw new Error("side chat session cannot nest");
    }
    const copied = await copyTranscriptForBranch({
      sourceSessionId: parentId,
      hidden: true,
    });
    // 边界提醒：继承历史只作参考，不要自动接着父任务干活。模型可见、UI 隐藏。
    const boundarySeq = (copied.maxSeq ?? -1) + 1;
    const boundaryLine = JSON.stringify({
      type: "message",
      seq: boundarySeq,
      hidden: true,
      ui: null,
      agent: {
        role: "user",
        content: [{ type: "text", text: SIDE_CHAT_BOUNDARY_TEXT }],
        timestamp: Date.now(),
      },
    });
    await writeCopiedTranscript(
      copied.newId,
      {
        type: "header",
        schema: 1,
        id: copied.newId,
        cwd: src.cwd,
        created_at: new Date().toISOString(),
        parentSession: parentId,
        kind: "side_chat",
        ...(copied.remote ? { remote: copied.remote } : {}),
      },
      [...copied.lines, boundaryLine],
    );
    await sessionInsert(copied.newId, src.cwd, {
      kind: "side_chat",
      parentSession: parentId,
      projectId: src.projectId ?? null,
      ...(src.worktreeId ? { worktreeId: src.worktreeId } : {}),
    });
    // 标题不预填：首条副屏消息落盘后由 persist 写兜底串，轮末再走智能标题；
    // 在此之前列表/标签回落成「辅助会话」（标签另有 ordinal）。预填「辅助会话」
    // 会让 session_touch 的“标题为空才写”永远不再更新。
    await sessionTouch(copied.newId, "", "", 0);
    // 继承父会话的模型/思考/审批/工作模式偏好；mode 强制 agent（副屏不承载
    // goal/plan），goal 预算偏好也不继承。
    const parentPrefs = await sessionGet(parentId);
    if (parentPrefs) {
      await sessionPrefsSet(copied.newId, {
        mode: "agent",
        ...(parentPrefs.modelProvider
          ? { modelProvider: parentPrefs.modelProvider }
          : {}),
        ...(parentPrefs.modelId ? { modelId: parentPrefs.modelId } : {}),
        ...(parentPrefs.thinkingLevel
          ? { thinkingLevel: parentPrefs.thinkingLevel }
          : {}),
        ...(isApprovalLevel(parentPrefs.approvalLevel)
          ? { approvalLevel: parentPrefs.approvalLevel }
          : {}),
        ...(parentPrefs.appMode ? { appMode: parentPrefs.appMode } : {}),
        // 设计主题原样继承（"" = 父会话显式无主题，也要保留这个显式选择）
        ...(parentPrefs.designTheme !== null &&
        parentPrefs.designTheme !== undefined
          ? { designTheme: parentPrefs.designTheme }
          : {}),
      });
    }
    // 不发 sessions_changed：副屏由调用方直接打开，主列表也不该出现它
    send({ id: reqId, type: "side_session_created", sessionId: copied.newId });
  },

  /**
   * 辅助会话提升为普通会话（「置顶到侧边栏」）：同一个 sessionId、同一份历史，
   * 只摘掉辅助会话身份——此后进主列表、可切 plan/goal、不再随父会话级联删除。
   * 继承的 hidden 父历史原样留在转录里：模型上下文不变，UI 投影照旧过滤。
   * 空会话拒绝：主列表不收 0 条消息的会话，提升后它既不进侧栏、也不再是可找回
   * 的辅助会话——用户只会看到标签关掉、会话凭空消失。
   */
  promote_side_session: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId required");
    const row = (await sessionList()).find((r) => r.id === sessionId);
    if (!row) throw new Error(`session not found: ${sessionId}`);
    // DB 行可能缺 kind（空串），header 是创建时的事实源；两边都不是才拒绝
    if (row.kind !== "side_chat" && readTranscriptHeaderMeta(sessionId).kind !== "side_chat") {
      throw new Error("session is not a side chat session");
    }
    if (row.message_count <= 0) {
      throw new Error("side chat session is empty: send a message before pinning it");
    }
    // 只在模型真在干活时拒绝。等待用户拍板（审批/提问挂起）不算忙：卡可以等
    // 很久，用户恰恰是想把它搬到主视图再处理——挂起行随转录走，主视图照常
    // 重建。header 改写是一整段同步 IO，与 persist 的追加写不会交错
    const owner = findRunBySession(sessionId);
    if (
      owner &&
      isPromptActive(owner.run.threadId) &&
      !hasPendingInteractions(sessionId)
    ) {
      throw new Error("session is busy: wait for the current response to finish");
    }
    // 先改 header（可能失败：损坏/只读）再清索引行：反过来做、header 改写
    // 失败的话，下次快照会按 header 把索引行自愈回 side_chat，会话又从侧栏消失
    await withTranscriptFileIdle(sessionId, () => clearTranscriptHeaderSideChatKind(sessionId));
    await sessionMetaSet(sessionId, { kind: "", parentSession: "" });
    // 驻留 run 的 sessionKind 在物化时取自索引行：set_mode 的 plan/goal 限制
    // 读它，不同步的话提升后到重启前仍被当成辅助会话拒绝
    if (owner) owner.run.sessionKind = "";
    // 新身份要进侧栏：按「新建」广播，其它端整表 reload 后才认得这条会话
    sendSessionsChanged("created", sessionId);
    send({ id: reqId, type: "side_session_promoted", sessionId });
  },

  truncate_session: async (reqId, msg) => {
    // 编辑/重新生成的服务端截断：丢掉 seq >= beforeSeq 的全部转录行，
    // 前端随后重发替换消息（prompt 走恢复路径重建 Agent，行为与重启续聊一致）。
    // 只在空闲回合边界做（compact 同款守卫）；非 prompt 命令由 handleLine
    // 入 mgmt 串行队列，与在写 prompt 天然互斥。
    const sessionId = String(msg.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId required");
    const beforeSeq = Number(msg.beforeSeq);
    if (!Number.isInteger(beforeSeq) || beforeSeq < 0)
      throw new Error("beforeSeq must be a non-negative integer");
    const file = sessionPath(sessionId);
    if (!existsSync(file)) throw new Error(`transcript not found: ${sessionId}`);
    if (isPromptActive(String(msg.threadId ?? sessionId)))
      throw new Error("session is busy: wait for the current response to finish");
    // 顺序截止：文件按 append 时序单调，命中第一条 seq >= beforeSeq 的行即
    // 截断点，其后整体丢弃（无 seq 的轮工时等行随之消失，重跑重新记录）。
    // 例外：model_change / thinking_level_change 是「会话当前设置」而非消息
    // 历史——编辑重发/重新生成的截断点在历史中间，用户中途切的模型/档位行
    // 写在转录末尾，随之丢弃会让重物化（dropRun 后重建）按 last-wins 回退到
    // 截断前的旧模型（2026-11-13「编辑重发用了旧模型」根因）。这两类行搬到
    // 保留区尾部：last-wins 扫描下等价于「设置不随消息回退」。其余设定行
    // （session_info/goal_state）维持回退语义：改名/目标有独立真值面（索引
    // title 列、readGoalState 逐行扫描），未报问题不顺手扩面。
    // 截断点前的行原样保留，坏行/撕裂尾行不解析不改写。
    const truncatedMeta = await withTranscriptFileIdle(sessionId, () => {
      const lines = readFileSync(file, "utf8").split("\n");
      const kept: string[] = [];
      const keptSettingRows: string[] = [];
      let removedMessages = 0;
      let cut = false;
      // 截断前文件里的最高 seq：被删号段不能交给下一个 run 复用——前端轮次键
      // = 轮首消息 id = pi-msg:<seq>，复用会让重试和上一轮同键，时长台账把
      // 「已工作」接着累加（实测 bug：重试后计时从上次继续）
      let highestSeq = -1;
      for (const line of lines) {
        if (!line.trim()) continue;
        if (!cut) {
          let parsed: { type?: unknown; seq?: unknown };
          try {
            parsed = JSON.parse(line) as { type?: unknown; seq?: unknown };
          } catch {
            kept.push(line); // 坏行随保留段原样带走
            continue;
          }
          // 运行账本行不进保留段：截断即清空旧执行相位，避免旧 model_stream/
          // tool_exec 在下次物化时被误判成可恢复的崩溃轮。
          if (parsed.type === "run_state") continue;
          const seq = parsed.seq;
          if (typeof seq === "number") highestSeq = Math.max(highestSeq, seq);
          if (typeof seq === "number" && seq >= beforeSeq) cut = true;
        }
        if (cut) {
          let isSettingRow = false;
          try {
            const row = JSON.parse(line) as {
              type?: string;
              agent?: unknown;
              seq?: unknown;
            };
            if (typeof row?.seq === "number") {
              highestSeq = Math.max(highestSeq, row.seq);
            }
            if (row?.type === "message" && row.agent) removedMessages += 1;
            // 设定行搬到保留区（见上），不随消息历史回退
            isSettingRow =
              row?.type === "model_change" || row?.type === "thinking_level_change";
          } catch {
            // 计不到就不计：removedMessages 只用于索引计数修正
          }
          if (isSettingRow) keptSettingRows.push(line);
          continue;
        }
        kept.push(line);
      }
      if (!cut) return null;
      writeFileSync(
        file,
        kept.length
          ? kept.join("\n") + "\n" + (keptSettingRows.length ? keptSettingRows.join("\n") + "\n" : "")
          : keptSettingRows.length
            ? keptSettingRows.join("\n") + "\n"
            : "",
      );
      return { removedMessages, highestSeq };
    });
    if (!truncatedMeta) {
      send({ id: reqId, type: "truncated", sessionId, removed: 0 });
      return;
    }
    const { removedMessages, highestSeq } = truncatedMeta;
    // 运行账本随截断一起清空（保留段里的旧 run_state 行已在上面过滤掉）：
    // 截断是用户主动改稿/重发，旧轮的执行相位不再代表当前会话状态，留着会
    // 让下次物化把更早的 model_stream/tool_exec 误判成可恢复的崩溃轮。
    // 号段下限抬到历史最高 + 1：重发的新 user 行拿到全新 seq，轮次键不复用
    if (highestSeq >= 0) raiseTranscriptSeqFloor(sessionId, highestSeq + 1);
    // 索引计数按被删消息行做负增量（title/first_message 传 "" 不改原值）
    if (removedMessages > 0) {
      await sessionTouch(sessionId, "", "", -removedMessages);
      // 计数回落到 0 会让会话退出清单可见集合；变化即广播
      sendSessionsChanged("updated", sessionId);
    }
    // 挂起交互台账随行消失（截断窗口内的发起/结算行已不在转录里）
    dropSessionInteractions(sessionId);
    // 内容搜索索引对账：文件 mtime 已变，下一次查询的水位刷新会整扫重灌
    void import("../../search/search-index")
      .then((m) => m.refreshSearchIndex())
      .catch(() => {});
    // 驻留 run 的内存上下文与磁盘脱节：驱逐，下一 prompt 走截断后转录重建
    for (const [tid, run] of running) {
      if (run.sessionId === sessionId) {
        dropRun(tid);
        forgetThreadStates(tid);
      }
    }
    send({ id: reqId, type: "truncated", sessionId, removed: removedMessages });
  },

  /**
   * 检查点 begin/settle 的轻量元数据：只回 cwd + 转录 seq/末条可见 user，
   * 不序列化消息正文。桌面原先为了拿这几个数各拉一次整份 thread_snapshot，
   * 4 会话并发时把 wire/parse/投影成本放大了数倍。
   */
  thread_checkpoint_meta: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId required");
    const row = await sessionGet(sessionId);
    if (!row) throw new Error(`session not found: ${sessionId}`);
    const scan = scanTranscript(sessionId);
    const visible = scan.messages.filter((m) => m.hidden !== true);
    let maxSeq: number | null = null;
    const bump = (seq: number | undefined) => {
      if (typeof seq === "number" && (maxSeq === null || seq > maxSeq)) maxSeq = seq;
    };
    for (const m of scan.messages) bump(m.seq);
    for (const c of scan.compactions) bump(c.seq);
    // 验收行也占 seq（增量水位必须覆盖整个号段，否则基线比实际转录水位低）
    for (const v of scan.goalVerifications) bump(v.seq);
    let lastVisibleUserSeq: number | null = null;
    let lastVisibleRole: string | null = null;
    // 与 UI 投影同口径：自动续跑/目标续跑/能力提醒/子任务报告/后台任务报告
    // 这些内部 user 行虽然落盘占 seq，但不是渲染轮锚点；忽略它们，否则
    // goal/auto-continue 续段的检查点会锚到隐藏行上，同轮累计基线被误重置。
    const isInternalVisibleUser = (agent: unknown): boolean => {
      const a = agent as { role?: string } & Record<string, unknown>;
      if (a?.role !== "user") return false;
      return (
        isInjectedUserMessage(a) ||
        isTaskReportMessage(a)
      );
    };
    for (let i = visible.length - 1; i >= 0; i -= 1) {
      const agent = visible[i]?.agent;
      if (!agent || isInternalVisibleUser(agent)) continue;
      const role = (agent as { role?: unknown }).role;
      if (typeof role === "string") {
        lastVisibleRole = role;
        break;
      }
    }
    for (let i = visible.length - 1; i >= 0; i -= 1) {
      const agent = visible[i]?.agent;
      if (agent && isInternalVisibleUser(agent)) continue;
      if ((agent as { role?: string } | undefined)?.role === "user") {
        lastVisibleUserSeq = visible[i]!.seq;
        break;
      }
    }
    send({
      id: reqId,
      type: "thread_checkpoint_meta",
      sessionId,
      cwd: row.cwd,
      maxSeq,
      lastVisibleUserSeq,
      lastVisibleRole,
    });
  },

  thread_snapshot: async (reqId, msg) => {
    // PiClient 契约的快照命令（react-pi 迁移阶段 2）：JSONL 转录 → PiThreadSnapshot。
    // 慢快照会占住管理队列并造成会话页 20s 超时；超过 2s 落一条体积/耗时日志，
    // 便于区分「transcript 太大」还是「host 查询/锁等待」。
    const startedAt = Date.now();
    // 消息 = pi-ai 原生 agent 行直出（前端投影层消费），压缩检查点行按 seq 位置
    // 重建成 compactionSummary 消息；metadata.status 以 activeTurns 为准；
    // seq = per-session 事件水位现读（未盖章过不带 = 冷读）。
    const sessionId = String(msg.sessionId ?? "");
    if (!sessionId) throw new Error("sessionId required");
    // 索引行先查：已删/从未存在的会话在扫盘之前快速失败。绝不能返回空快照
    // ——成功应答会被 RemoteThreadList 收编成列表项，启动回切的残留指针
    // （已删会话）每重启一次就造出一行幽灵「新对话」（2026-10-22 用户报：
    // 运行中删对话，重启后侧边栏多一行）。索引行是清单事实源：缺行即
    // not found，让上层 switchToThread 抛错、回切逻辑跳过（前端同时清掉
    // 坏指针自愈）。resolveSession 对显式 sessionId 缺行同样抛错，口径一致。
    // 按 id 查索引行（session_get）：50 个团队会话并发时，全表 sessionList + find
    // 会让每次快照都把整张 sessions 表读进主进程再序列化回 sidecar。
    const prefs = await sessionGet(sessionId);
    if (!prefs) throw new Error(`session not found: ${sessionId}`);
    const row: SessionRow = {
      id: sessionId,
      title: prefs.title,
      first_message: "",
      cwd: prefs.cwd,
      archived: prefs.archived === 1 ? 1 : 0,
      updated_at: prefs.updatedAt ?? "",
      message_count: prefs.messageCount ?? 0,
      kind: prefs.kind,
      parentSession: prefs.parentSession,
      mode: prefs.mode,
      approvalLevel: prefs.approvalLevel,
      modelProvider: prefs.modelProvider,
      modelId: prefs.modelId,
      thinkingLevel: prefs.thinkingLevel,
      designTheme: prefs.designTheme,
      appMode: prefs.appMode,
      goalMaxTurns: prefs.goalMaxTurns,
      goalAcceptanceMode: prefs.goalAcceptanceMode,
      goalMaxDuration: prefs.goalMaxDuration,
      projectId: prefs.projectId,
      ...(prefs.worktreeId ? { worktreeId: prefs.worktreeId } : {}),
      ...(prefs.worktree ? { worktree: prefs.worktree } : {}),
    };
    const scan = scanTranscript(sessionId);
    // 辅助会话索引行自愈（见 repairSideSessionMeta）：先修行再投影，避免
    // 自愈前的旧行被快照元数据带去前端
    const repairedRow = await repairSideSessionMeta(row, scan.header);
    // 改名避免遮蔽模块级 running map（本 handler 内还要读它取压缩标志）
    const isRunning = listActiveTurnSessions().includes(sessionId);
    // 压缩进行中标志：快照权威值，前端 running 态下事件丢失（切走/换代）时
    // 据此收掉压缩横幅，不再粘住。registry 按线程键控，desktop 新链路
    // threadId === sessionId；老链路兜底按 sessionId 线性扫（早退循环，
    // 快照调用频繁，不在这里做数组分配）。
    let activeRun = running.get(sessionId);
    if (!activeRun) {
      for (const r of running.values()) {
        if (r.sessionId === sessionId) {
          activeRun = r;
          break;
        }
      }
    }
    // §6 分页窗（移动端无限上翻）：tail/beforeSeq 缺省 = 全量（旧端不破）；
    // 游标 = 消息行 seq，与 get_history 同语义。窗口只从头部裁，
    // 末行之后的行仍在 scan.messages 里（截断判定要它）。
    const beforeSeq = typeof msg.beforeSeq === "number" ? msg.beforeSeq : undefined;
    // 辅助会话继承的父历史行（hidden）只喂养模型：快照/分页/截断判定都只看可见行
    const visibleMessages = scan.messages.filter((m) => m.hidden !== true);
    // 崩溃恢复建议：只对「当前没有活跃轮」的会话下发。物化时（resolve.ts）也会
    // 算一次；这里直接读转录，保证未驻留会话打开时同样能拿到。
    const lastVisibleRole = visibleMessages[visibleMessages.length - 1]?.agent?.role;
    const lastVisibleMessage = visibleMessages[visibleMessages.length - 1]?.agent;
    // 排队中的用户输入会接管会话；此时不展示恢复提示，避免「已自动继续」
    // 却永远被 run_resume 的队列守卫拒绝。
    const pendingQueueThreadId = findRunBySession(sessionId)?.threadId ?? sessionId;
    // 线程键可能漂移（草稿 id / 刷新后 sessionId）：和 run_resume 的队列守卫
    // 一样两个键都查，避免快照给出 auto 建议、handler 却因另一个键有排队而拒绝。
    const queueKeys =
      pendingQueueThreadId === sessionId
        ? [pendingQueueThreadId]
        : [pendingQueueThreadId, sessionId];
    const hasQueuedInput = queueKeys.some((key) => queueSnapshot(key).length > 0);
    const pendingRecovery =
      isRunning ||
      repairedRow?.kind === "side_chat" ||
      scan.header.kind === "side_chat" ||
      scan.pending.length > 0 ||
      hasQueuedInput
        ? undefined
        : pendingRunFor(
            scan.runState,
            lastVisibleRole === "user" ||
              lastVisibleRole === "assistant" ||
              lastVisibleRole === "toolResult" ||
              lastVisibleRole === "system"
              ? lastVisibleRole
              : null,
            undefined,
            messageHasToolCalls(lastVisibleMessage),
          );
    // 归档会话不自动恢复（归档通常意味着「先收起来」），只保留手动继续入口。
    const snapshotPendingRun =
      pendingRecovery && repairedRow?.archived === 1
        ? { ...pendingRecovery, recovery: "manual" as const }
        : pendingRecovery;
    const visibleCompactions = scan.compactions.filter((c) => c.hidden !== true);
    const visibleGoalVerifications = scan.goalVerifications;
    // 增量快照（桌面稳态对账）：请求带 afterSeq 时只回 seq > afterSeq 的行。
    // base 必须能在当前转录里找到（消息或压缩行）；找不到/被截断则回退全量并
    // 置 reset，客户端按全量处理。tail/beforeSeq 是分页语义，与 delta 互斥，
    // 同时出现时 delta 优先。
    const requestedAfterSeq =
      typeof msg.afterSeq === "number" &&
      Number.isInteger(msg.afterSeq) &&
      msg.afterSeq >= 0
        ? msg.afterSeq
        : undefined;
    const maxTranscriptSeq = Math.max(
      visibleMessages[visibleMessages.length - 1]?.seq ?? 0,
      visibleCompactions[visibleCompactions.length - 1]?.seq ?? 0,
      visibleGoalVerifications[visibleGoalVerifications.length - 1]?.seq ?? 0,
    );
    const afterSeqFound =
      requestedAfterSeq === 0 ||
      (requestedAfterSeq !== undefined &&
        (visibleMessages.some((m) => m.seq === requestedAfterSeq) ||
          visibleCompactions.some((c) => c.seq === requestedAfterSeq) ||
          visibleGoalVerifications.some((v) => v.seq === requestedAfterSeq)));
    const resetIncremental =
      requestedAfterSeq !== undefined &&
      (!afterSeqFound || requestedAfterSeq > maxTranscriptSeq);
    const isDelta = requestedAfterSeq !== undefined && !resetIncremental;
    const windowTargets = isDelta
      ? visibleMessages.filter((m) => m.seq > requestedAfterSeq!)
      : visibleMessages;
    const { window: msgWindow, meta } =
      isDelta
        ? {
            window: windowTargets,
            meta: {
              firstSeq: windowTargets[0]?.seq ?? null,
              lastSeq: windowTargets[windowTargets.length - 1]?.seq ?? null,
              hasMore: false,
            },
          }
        : windowTranscriptMessages(visibleMessages, {
            tail: typeof msg.tail === "number" ? msg.tail : undefined,
            beforeSeq,
            // 桌面冷开分页：窗口起点对齐轮首（user 行），不把一轮切成两半
            ...(msg.alignTurnStart === true
              ? {
                  isTurnStart: (m: (typeof visibleMessages)[number]) => {
                    const agent = m.agent as { role?: string };
                    return agent?.role === "user" && !isInjectedUserMessage(agent);
                  },
                }
              : {}),
          });
    const winStart = isDelta
      ? 0
      : msgWindow.length
        ? visibleMessages.indexOf(msgWindow[0])
        : 0;
    const winEnd = isDelta ? windowTargets.length - 1 : winStart + msgWindow.length - 1;
    const loopMessages = isDelta ? windowTargets : visibleMessages;
    // 模型切换分隔线：只取落在本窗（或本 delta）内的事件（afterSeq = 切换发生时
    // 已存在的最大 seq；null = 初始选择，任何消息之前，不渲染）。ordinal 保留
    // 转录文件序，供前端生成跨快照稳定的消息 id。
    const firstWindowSeq = isDelta
      ? (requestedAfterSeq ?? null)
      : (msgWindow[0]?.seq ?? null);
    const modelChanges = scan.modelChanges
      .map((c, ordinal) => ({ ...c, ordinal }))
      .filter(
        (c) =>
          c.afterSeq !== null &&
          (firstWindowSeq === null || c.afterSeq >= firstWindowSeq) &&
          (isDelta || beforeSeq === undefined || c.afterSeq < beforeSeq),
      );
    // delta 只处理 afterSeq 之后的压缩行；全量保留既有语义；分页窗只取落在
    // 本窗范围内的压缩行——否则尾窗会带出窗口之前的几十条旧压缩分隔线，
    // 且首条变成带小 seq 的压缩行，客户端的 beforeSeq 游标会直接跳错页。
    const paginatedWindow =
      !isDelta && (typeof msg.tail === "number" || beforeSeq !== undefined);
    const windowFirstMsgSeq = msgWindow[0]?.seq;
    const compactionSource = isDelta
      ? visibleCompactions.filter((c) => c.seq > requestedAfterSeq!)
      : !paginatedWindow
        ? visibleCompactions
        : msgWindow.length === 0 || windowFirstMsgSeq === undefined
          ? []
          : visibleCompactions.filter(
              (c) =>
                c.seq >= windowFirstMsgSeq &&
                (beforeSeq === undefined || c.seq < beforeSeq),
            );
    const verificationSource = isDelta
      ? visibleGoalVerifications.filter((v) => v.seq > requestedAfterSeq!)
      : !paginatedWindow
        ? visibleGoalVerifications
        : msgWindow.length === 0 || windowFirstMsgSeq === undefined
          ? []
          : visibleGoalVerifications.filter(
              (v) =>
                v.seq >= windowFirstMsgSeq &&
                (beforeSeq === undefined || v.seq < beforeSeq),
            );
    // 消息、压缩检查点、验收分隔线、模型切换按 seq 归并（共用号段，单遍归并）。
    // 切换行不占 seq：锚点 seq 相同的事件排在锚点消息/检查点之后；锚点行被
    // 哨兵过滤掉时，在下一条可见消息之前补出（仍在语义正确的位置）。
    type SnapMessage = Record<string, unknown> & { role?: string };
    const messages: SnapMessage[] = [];
    type TimelineEvent = { seq: number; message: SnapMessage };
    const timelineEvents: TimelineEvent[] = [
      ...compactionSource.map((c) => ({ seq: c.seq, message: compactionSnapMessage(c) as SnapMessage })),
      ...verificationSource.map((v) => ({
        seq: v.seq,
        message: goalVerificationSnapMessage(v) as SnapMessage,
      })),
    ].sort((a, b) => a.seq - b.seq);
    let ci = 0;
    let mci = 0;
    const pushModelChangesThrough = (seq: number) => {
      while (mci < modelChanges.length && modelChanges[mci].afterSeq! <= seq) {
        const change = modelChanges[mci++];
        messages.push(modelChangeSnapMessage(change, change.ordinal));
      }
    };
    for (let mi = winStart; mi <= winEnd; mi++) {
      const m = loopMessages[mi];
      // 锚点落在被隐藏行上的事件：在下一条可见消息前补出
      pushModelChangesThrough(m.seq - 1);
      while (ci < timelineEvents.length && timelineEvents[ci]!.seq < m.seq) {
        const ev = timelineEvents[ci++]!;
        messages.push(ev.message);
        pushModelChangesThrough(ev.seq);
      }
      // seq = per-session 转录行水位（落盘后单调不变）；透传给前端做稳定消息 id。
      // 在飞 partial（peekPartial）没有 seq——未落盘，行号还不确定，前端按下标回退。
      // 最终中止标注要在哨兵跳过前算：判定依赖「截断行的下一行是不是哨兵续跑」。
      // 哨兵 user 行必须与 toUiMessage 同口径按前缀隐藏——快照直出原生行，
      // 此前不滤曾把裸前缀当用户提问上屏（桌面气泡泄漏）。
      const truncationStopped = isTruncationStoppedRow(m, loopMessages[mi + 1]);
      if (isTaskReportMessage(m.agent)) {
        // 后台任务报告是父轮结束后的新一轮：不能整行丢掉——丢掉后 AUI 按
        // user 行分轮时两轮并成一轮，父轮正文会被收进「本轮过程」。这里下落
        // 一条无正文的边界消息（data part），前端投影渲染成「后台任务已结束」
        // 分隔线，同时保住轮次分组；哨兵文本不进快照。
        const original = m.agent as { timestamp?: unknown };
        messages.push({
          role: "user",
          content: [{ type: "data", name: "taskReport", data: {} }],
          ...(typeof original.timestamp === "number"
            ? { timestamp: original.timestamp }
            : {}),
          __seq: m.seq,
          __taskReport: true,
        } as SnapMessage);
        pushModelChangesThrough(m.seq);
        continue;
      }
      // 系统注入的 user 行（续跑/目标续跑/提醒/子代理报告）不进快照——判定
      // 走契约层统一门禁；task-report 上面已投影成轮边界，不在此列
      if (isHiddenInjectedUserMessage(m.agent)) continue;
      messages.push({
        ...(m.agent as unknown as SnapMessage),
        __seq: m.seq,
        ...(truncationStopped ? { __truncationStopped: true } : {}),
      });
      pushModelChangesThrough(m.seq);
    }
    while (ci < timelineEvents.length) {
      // 翻旧页（beforeSeq）时游标之后的行不属于这一页：分隔线随页走，避免旧页
      // 被前置后把「未来」的压缩/验收分隔线插到页尾
      if (beforeSeq !== undefined && timelineEvents[ci]!.seq >= beforeSeq) break;
      const ev = timelineEvents[ci++]!;
      messages.push(ev.message);
      pushModelChangesThrough(ev.seq);
    }
    // 切换后尚无新消息：事件锚在窗口末条之后，统一补到尾部
    pushModelChangesThrough(Number.POSITIVE_INFINITY);
    // 流式中的 partial 并入（react-pi 迁移阶段 3c）：转录只在 message_end 落盘，
    // 运行中刷新靠快照自愈——把事件桥台账里的在飞 assistant 消息接到尾部
    //（仅 running 会话有；空闲时台账已清）。在飞 partial 恒属于会话尾部，
    // 翻旧页不带（否则旧页会顶出一条进行中的消息）；增量快照也不带——客户端
    // 的直播 accumulator 已持有同一条 partial，再附带一次会重复气泡。
    const partial =
      !isDelta && beforeSeq === undefined ? peekPartial(sessionId) : undefined;
    // 落盘后、message_end 台账清理前的窗口里，转录末行与在飞副本是同一条消息
    //（persist 的异步写库让快照可以插进来）——去重后再接，否则快照同一条
    // 消息出现两份，前端渲染成两条气泡（慢存储时几乎必中）
    if (partial && !isPartialAlreadyPersisted(messages, partial)) {
      messages.push(partial as unknown as SnapMessage);
    }
    // 最后一条带 errorMessage 的 assistant 消息 = 会话级 lastError（兜底展示用）；
    // 同理只在整窗/尾窗上算——旧页的 lastError 不是会话级事实。增量快照的
    // messages 只含 delta，错误可能在 base 之前，必须看全量 visibleMessages。
    let lastError: string | undefined;
    if (isDelta || beforeSeq === undefined) {
      const errorRows: SnapMessage[] = isDelta
        ? visibleMessages.map((m) => m.agent as unknown as SnapMessage)
        : messages;
      for (let i = errorRows.length - 1; i >= 0; i--) {
        const m = errorRows[i];
        if (m.role === "assistant" && typeof m.errorMessage === "string" && m.errorMessage) {
          lastError = m.errorMessage;
          break;
        }
      }
    }
    // 挂起交互行 → hostUiRequests：阶段 2 只映射逐工具审批（permission），
    // 投影层按 toolCallId 挂到工具卡上渲染审批；question 类卡片 UI 在阶段 4 接线。
    // 挂起交互属于尾部状态，同 partial 只在整窗/尾窗上带
    const peek = beforeSeq === undefined ? peekEventSeq(sessionId) : undefined;
    // 队列 → metadata.queuedMessages（4a）：快照权威携带排队条目（id=reqId，
    // mode 恒 followUp——引擎无 steering 常驻），刷新后 state.queue 由快照重建；
    // 内存为空时顺带从 session 回放采纳（sidecar 重启恢复路径）。新链路线程
    // 身份 = sessionId；但驻留 run 可能挂在旧草稿键下，先用反查索引拿真实
    // threadId，查不到再回落 sessionId（回放路径）。
    const queueThreadId = findRunBySession(sessionId)?.threadId ?? sessionId;
    const queueSnapshotState = getQueueStateForThread(queueThreadId, sessionId);
    // 并入投递：已受理、尚未形成气泡的并入项。与 FIFO 队列独立，切回/刷新
    // 由前端据此恢复「等待并入」行；sidecar 重启不持久化。
    const steerDeliveries = steerDeliveriesFor(sessionId);
    // 队列是线程级状态，与转录分页窗口无关：partial 窗口也带，避免翻旧页
    // 时前端按「缺省 = 空队列」清掉排队条/暂停位。
    const queuedMessages = (queueSnapshotState?.items ?? []).map((item) => ({
      id: item.reqId,
      mode: "followUp" as const,
      content: item.text,
      // 图片附件随快照回放（与 queue_update/queue_pop 同一形状）：刷新/重启后
      // 前端重建条目与接力泵重发都不丢图
      ...(item.attachments && item.attachments.length > 0
        ? { attachments: item.attachments }
        : {}),
      // 来源随快照回放：刷新后队列条仍按「后台任务已完成」渲染，不显示哨兵正文
      ...(item.source ? { source: item.source } : {}),
      ...(item.taskCount !== undefined ? { taskCount: item.taskCount } : {}),
    }));
    const hostUiRequests = (beforeSeq === undefined ? scan.pending : []).flatMap((it): unknown[] => {
      if (it.kind !== "permission") return [];
      const p = it.payload as { approvalId?: string; toolCallId?: string; toolName?: string };
      if (!p.approvalId) return [];
      return [{
        id: p.approvalId,
        kind: "confirm" as const,
        title: p.toolName ?? "工具审批",
        message: p.toolName ? `允许执行 ${p.toolName}？` : "工具等待审批",
        ...(p.toolCallId ? { toolCallId: p.toolCallId } : {}),
      }];
    });
    // 轮权威工时：按窗口过滤（分页窗外的轮不带），空时省略字段保持旧端兼容。
    // 前端用它覆盖"消息 id + 时间戳"的本地推导；缺行时自动回落到旧逻辑。
    // 轮权威工时：增量快照仍带全表（metadata 是客户端整份覆盖的，只带 delta
    // 窗口会把旧轮工时从 state.metadata 抹掉）；全量/分页按窗口过滤。
    const turnTimings = isDelta
      ? scan.turnTimings
      : scan.turnTimings.filter(
          (t) =>
            (meta.firstSeq === null || t.anchorSeq >= meta.firstSeq) &&
            (meta.lastSeq === null || t.anchorSeq <= meta.lastSeq),
        );
    const elapsedMs = Date.now() - startedAt;
    // 基线观测：KOVA_LOG_LEVEL=debug 时每次快照留一行窗口/体积，用于对比
    // 长会话快照的传输量与扫描耗时；默认级别不产生额外 stat。
    if ((process.env.KOVA_LOG_LEVEL ?? "").toLowerCase() === "debug") {
      let bytes = 0;
      try {
        bytes = statSync(sessionPath(sessionId)).size;
      } catch {
        /* 文件刚被删除/替换：体积未知 */
      }
      // 响应体大小（debug 才计算）：delta 优化后文件体积仍是整份的，日志要看
      // payload 才是真正走 stdout/IPC 的字节数。
      let payloadBytes = 0;
      try {
        payloadBytes = messages.reduce(
          (sum, message) => sum + JSON.stringify(message).length,
          0,
        );
      } catch {
        /* 不可序列化的诊断字段：只影响日志 */
      }
      logAt(
        "event",
        `[snapshot] ${sessionId} ${elapsedMs}ms messages=${visibleMessages.length} window=${msgWindow.length} rows=${messages.length} bytes=${bytes} payload=${payloadBytes} hasMore=${meta.hasMore} mode=${isDelta ? `delta afterSeq=${requestedAfterSeq}` : resetIncremental ? "full reset" : "full"}`,
      );
    }
    if (elapsedMs >= 2_000) {
      let bytes = 0;
      try {
        bytes = statSync(sessionPath(sessionId)).size;
      } catch {
        /* 文件刚被删除/替换：体积未知不影响快照 */
      }
      logErr(
        `[slow] thread_snapshot ${sessionId}: ${elapsedMs}ms messages=${visibleMessages.length} bytes=${bytes} window=${msgWindow.length}`,
      );
    }
    await sendThreadSnapshotFrame(
      reqId,
      {
        metadata: {
          id: sessionId,
          title: scan.name || repairedRow?.title || undefined,
          workspacePath: repairedRow?.cwd || undefined,
          projectId: repairedRow?.projectId ?? undefined,
          worktreeId: repairedRow?.worktreeId,
          worktree: repairedRow?.worktree,
          archived: repairedRow?.archived === 1,
          status: isRunning ? ("running" as const) : ("idle" as const),
          activeTurnId: isRunning ? activeRun?.turnId : undefined,
          ...(snapshotPendingRun ? { pendingRun: snapshotPendingRun } : {}),
          // 压缩进行中权威值：必须无条件携带——running 且未压缩时若省略 false，
          // 前端会回落到粘住的 state.compaction.active，恰好漏掉要修的主场景
          compactionActive: activeRun?.compactionActive === true,
          // 全局模型槽位排队（跨会话并发闸门）：只在确实排队时携带，前端
          // 显示「等待模型槽位（第 N 位）」，放行由 data-modelGate 事件清掉。
          ...(() => {
            const gate = modelRequestGateSnapshotForSession(sessionId);
            return gate.queued
              ? {
                  modelQueue: {
                    queued: true,
                    position: gate.position,
                    active: gate.active,
                    queuedTotal: gate.queuedTotal,
                    limit: gate.limit,
                  },
                }
              : {};
          })(),
          config: {
            provider: scan.model?.provider ?? repairedRow?.modelProvider ?? undefined,
            modelId: scan.model?.modelId ?? repairedRow?.modelId ?? undefined,
            ...(scan.thinkingLevel ? { thinkingLevel: scan.thinkingLevel } : {}),
          },
          messageCount: repairedRow?.message_count,
          updatedAt: repairedRow?.updated_at,
          sessionFile: sessionPath(sessionId),
          // 派发来源（跨会话调度创建）：详情条据此显示「由会话 X 派发」并跳回；
          // 与 fork 的 parentSession 不同，只有 kind=delegated 才带。
          ...(repairedRow?.kind === "delegated" && repairedRow.parentSession
            ? { spawnedBySessionId: repairedRow.parentSession }
            : {}),
          ...(queuedMessages.length ? { queuedMessages } : {}),
          // 新 sidecar 恒带该字段：显式 [] 表示「当前没有等待并入」；旧端没有
          // 该字段（undefined）时前端保留本地状态，不能把缺省误读成已结算。
          steerDeliveries,
          // 暂停位随快照权威携带（v3.1）：前端重建 state.queue.paused，
          // 暂停中刷新/重启/翻页后队列条保持暂停态。队列与分页窗口无关，
          // partial 窗口同样携带。
          ...(queueSnapshotState?.paused ? { queuePaused: true } : {}),
          ...(turnTimings.length ? { turnTimings } : {}),
        },
        ...(hostUiRequests.length ? { hostUiRequests } : {}),
        ...(peek !== undefined ? { seq: peek } : {}),
        ...(lastError ? { lastError } : {}),
        // 分页元数据（§6）：缺省请求（无 tail/beforeSeq）时 firstSeq/lastSeq 为全窗首末，
        // hasMore 恒 false——旧端读不到这些字段不受影响
        ...(meta.firstSeq !== null ? { firstSeq: meta.firstSeq } : {}),
        ...(meta.lastSeq !== null ? { lastSeq: meta.lastSeq } : {}),
        hasMore: meta.hasMore,
        ...(isDelta
          ? {
              incremental: true,
              afterSeq: requestedAfterSeq,
              baseSeq: requestedAfterSeq,
            }
          : {}),
        // 无法在连续 base 上增量：messages 已回退为全量，客户端按全量处理
        ...(resetIncremental ? { reset: true } : {}),
      },
      messages,
    );
    // 整份快照的解析/序列化大对象已经交出：请求返回后主动收一次，防 Bun/JSC
    // 延迟回收把连续切会话的 RSS 堆到 GB 级（见 transient-memory.ts）
    if ((process.env.KOVA_LOG_LEVEL ?? "").toLowerCase() === "debug") {
      // 与上面的 [snapshot] 对照：差值 = 在 stdout 单管道上实际占用多久
      //（含背压等待；这段时间所有会话的逐 token 帧都在排队）
      logAt(
        "event",
        `[snapshot-send] ${sessionId} ${Date.now() - startedAt}ms total vs ${elapsedMs}ms build messages=${visibleMessages.length}`,
      );
    }
    scheduleTransientMemoryRelease();
  },

  run_resume: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    const runId = String(msg.runId ?? "");
    const reply = (result: RunResumeResult, requestId?: string) =>
      send({
        id: reqId,
        type: "run_resume",
        result,
        sessionId,
        runId,
        ...(requestId ? { requestId } : {}),
      });
    if (!sessionId || !runId) {
      reply("not_recoverable");
      return;
    }
    const row = await sessionGet(sessionId);
    if (!row) {
      reply("not_recoverable");
      return;
    }
    const mode = getCrashRecoveryMode();
    if (mode === "off") {
      reply("disabled");
      return;
    }
    // 桌面自动恢复请求带 source=auto；设置已切到 manual 时不能再被旧快照的
    // auto 建议绕过（手动按钮/旧客户端缺省按 manual 处理）。
    const source = msg.source === "auto" ? "auto" : "manual";
    if (source === "auto" && mode !== "auto") {
      reply("disabled");
      return;
    }
    // 归档会话只允许手动继续：旧快照/另一窗口的 auto 请求不能恢复它。
    // archived 只在 session_list 投影里，sessionGet 没有该列。
    if (source === "auto") {
      const listed = (await sessionList()).find((r) => r.id === sessionId);
      if (listed?.archived === 1) {
        reply("not_recoverable");
        return;
      }
    }
    const resident = findRunBySession(sessionId);
    const threadId = resident?.threadId ?? sessionId;
    if (isTurnBusy(threadId) || (resident && isTurnBusy(resident.threadId))) {
      reply("already_running");
      return;
    }
    // 有排队用户输入：让位给用户消息，不自动恢复（与 auto-continue 同口径）。
    // 线程键可能漂移（草稿 id / 刷新后 sessionId），两个键都查，避免漏掉队列。
    const queueKeys = threadId === sessionId ? [threadId] : [threadId, sessionId];
    if (queueKeys.some((key) => queueSnapshot(key).length > 0)) {
      reply("not_recoverable");
      return;
    }
    const scan = scanTranscript(sessionId);
    // 有未结算的审批/提问：先让用户处理卡片，自动续跑会把未答的 toolCall
    // 直接带进模型请求（provider 常拒绝这种序列），也挡住陈旧卡片的结算。
    if (scan.pending.length > 0) {
      reply("not_recoverable");
      return;
    }
    // 划词辅助会话（side_chat）不自动/手动恢复：它的上下文是父会话的临时投影。
    // DB 行可能缺 kind（空串），header 是创建时的事实源。
    if ((row.kind || scan.header.kind) === "side_chat") {
      reply("not_recoverable");
      return;
    }
    const last = scan.runState;
    if (!last || last.runId !== runId) {
      reply("settled");
      return;
    }
    // 同进程内 resuming 说明恢复已在途；上个进程留下的 resuming 是陈旧行，
    // 交给 classifyRecovery 降级为 manual/error，允许重新点击继续。
    if (
      last.phase === "interrupted" &&
      last.reason === "resuming" &&
      last.updatedAt >= DURABILITY_BOOT_AT
    ) {
      reply("already_running");
      return;
    }
    const tail = scan.messages[scan.messages.length - 1]?.agent;
    const decision = classifyRecovery(
      last,
      tail?.role === "user" ||
        tail?.role === "assistant" ||
        tail?.role === "toolResult" ||
        tail?.role === "system"
        ? tail.role
        : null,
      mode,
      messageHasToolCalls(tail),
    );
    if (decision.kind === "none") {
      reply("settled");
      return;
    }
    if (decision.kind === "restart_limit") {
      reply("restart_limit");
      return;
    }
    // 自动恢复只允许「分类器也认为是 auto」的场景；tool_exec / app_quit /
    // 归档/陈旧 resuming 等都只能由用户点击继续（source=manual）。
    if (source === "auto" && decision.kind !== "auto") {
      reply("not_recoverable");
      return;
    }
    const restarts = last.restarts + 1;
    if (restarts > RUN_RESTART_LIMIT) {
      reply("restart_limit");
      return;
    }
    // 防重入：先落 resuming（保留原 runId/restarts），再异步派发。桌面重复
    // 快照/重复点击时会看到 resuming 而不再触发第二条恢复轮。写盘失败就不
    // 派发——否则多窗口可能同时起两条恢复轮，重启后也看不到防重入标记。
    if (
      !appendRunState(sessionId, {
        ...last,
        phase: "interrupted",
        reason: "resuming",
        updatedAt: Date.now(),
      })
    ) {
      reply("not_recoverable");
      return;
    }
    const resumeReqId = `resume-${randomUUID()}`;
    const continueMessage = makeAutoContinueMessage(1, "restart");
    const content = continueMessage.content;
    const first = Array.isArray(content) ? content[0] : undefined;
    const text = first && first.type === "text" ? first.text : "";
    void dispatchPrompt(resumeReqId, {
      threadId,
      sessionId,
      text,
      internal: true,
      autoContinue: true,
      // 同一 UI 轮的续跑：收尾工时继承首段起点，不另起一轮
      continuePriorTurn: true,
      resumeOf: runId,
      resumeRestarts: restarts,
    }).catch((err) => {
      logErr("run_resume dispatch failed:", err);
      // 派发失败（队列满/会话已删等）：把 resuming 改回可手动重试的终端行，
      // 否则 pendingRun 会永久停在 resuming，桌面既不会自动也不会显示继续。
      if (!existsSync(sessionPath(sessionId))) return;
      appendRunState(sessionId, {
        ...last,
        phase: "interrupted",
        reason: "error",
        updatedAt: Date.now(),
      });
    });
    reply("started", resumeReqId);
  },

  get_history: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    // 从 agent 消息重建：text/reasoning 之外还带 tool part（input/output 对齐 live 流）；
    // 压缩检查点行重建为 data-compaction 分隔线 part，刷新后分隔线不丢。
    // 迭代 4：单遍 scanTranscript 同时取消息行与检查点行（此前读两遍文件）
    const scan = scanTranscript(sessionId);
    // 辅助会话继承的父历史行（hidden）只喂养模型：历史重建只看可见行
    const visibleMessages = scan.messages.filter((m) => m.hidden !== true);
    const visibleCompactions = scan.compactions.filter((c) => c.hidden !== true);
    // §6 分页窗：tail/beforeSeq 缺省 = 全量（旧端不破）；游标 = 消息行 seq，
    // compaction 行不分页（分隔线锚定靠 throughSeq，且量小）
    const beforeSeq =
      typeof msg.beforeSeq === "number" ? msg.beforeSeq : undefined;
    const { window, meta } = windowTranscriptMessages(visibleMessages, {
      tail: typeof msg.tail === "number" ? msg.tail : undefined,
      beforeSeq,
      // 全局搜索定位：命中 seq 居中窗（与 tail 同用；beforeSeq 优先级更高，
      // 两者同传时 around 被忽略——现无调用方这么传）
      aroundSeq: typeof msg.aroundSeq === "number" ? msg.aroundSeq : undefined,
    });
    // 窗口是否触及会话末行：截断中止标记的「下一行非续跑」判定在窗口末行处
    // 只能由这个前提背书（防分页窗恰好切在截断行与哨兵续跑行之间造成误标）
    const lastMsgSeq = visibleMessages.length
      ? visibleMessages[visibleMessages.length - 1].seq
      : undefined;
    // 目标完成验收分隔线（占 seq）：与分页窗同界并入 rows，historyToUiMessages
    // 用 __seq 生成稳定消息 id；全量/尾窗/居中窗都不丢当前目标历史。
    const paginatedHistory =
      typeof msg.tail === "number" ||
      typeof msg.beforeSeq === "number" ||
      typeof msg.aroundSeq === "number";
    const windowFirstSeq = window[0]?.seq;
    const windowEndExclusive = (() => {
      if (window.length === 0) return undefined;
      if (beforeSeq !== undefined) return beforeSeq;
      const lastWindow = window[window.length - 1];
      const nextRow = visibleMessages.find((m) => m.seq > lastWindow.seq);
      return nextRow?.seq ?? Number.POSITIVE_INFINITY;
    })();
    const visibleVerifications =
      !paginatedHistory
        ? scan.goalVerifications
        : windowFirstSeq === undefined || windowEndExclusive === undefined
          ? []
          : scan.goalVerifications.filter(
              (v) =>
                v.seq >= windowFirstSeq &&
                v.seq < windowEndExclusive &&
                (beforeSeq === undefined || v.seq < beforeSeq),
            );
    const historyRows = [
      ...window,
      ...visibleVerifications.map((v) => ({
        agent: { role: "goalVerification", ...v } as unknown as Message,
        seq: v.seq,
      })),
    ].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const messages = historyToUiMessages(historyRows, visibleCompactions, {
      reachesSessionEnd:
        lastMsgSeq === undefined ||
        meta.lastSeq == null ||
        meta.lastSeq >= lastMsgSeq,
    });
    // §4：未结算挂起交互随行回放（前端据此重建挂起卡）；firstSeq/lastSeq/hasMore 分页元数据
    await sendHistoryFrame(reqId, messages, {
      pending: scan.pending,
      firstSeq: meta.firstSeq,
      lastSeq: meta.lastSeq,
      hasMore: meta.hasMore,
    });
    scheduleTransientMemoryRelease();
  },

  delete_session: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    await deleteOneSession(sessionId);
    // 辅助会话级联：父会话删除时一并清掉派生的隐藏子会话（行/转录/索引/
    // 搜索块），否则留下永不可见的孤儿（全局搜索/存储都残留）。
    const children = (await sessionList()).filter(
      (r) => r.kind === "side_chat" && r.parentSession === sessionId,
    );
    for (const child of children) await deleteOneSession(child.id);
    send({ id: reqId, type: "deleted" });
  },

  rename_session: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    const name = String(msg.name ?? "");
    await renameSessionAdmin(sessionId, name);
    send({ id: reqId, type: "renamed" });
  },

  archive_session: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    const archived = msg.archived !== false;
    await archiveSessionAdmin(sessionId, archived);
    send({ id: reqId, type: "archived" });
  },

  mark_session_read: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId is required");
    // 不存在的会话（如草稿 id / 已删除会话）幂等成功但不广播，避免无意义全端 reload
    const exists = (await sessionGet(sessionId)) != null;
    if (exists) {
      await sessionSetUnread(sessionId, false);
      sendSessionsChanged("updated", sessionId);
    }
    send({ id: reqId, type: "session_read_state", sessionId, hasUnread: false });
  },

  mark_session_unread: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId is required");
    const exists = (await sessionGet(sessionId)) != null;
    if (exists) {
      await sessionSetUnread(sessionId, true);
      sendSessionsChanged("updated", sessionId);
    }
    send({ id: reqId, type: "session_read_state", sessionId, hasUnread: true });
  },

  // 单任务重启：释放驻留实例并从持久转录重建（保留 sessionId/历史/配置/
  // goal/todo/草稿；进行中的轮先按 Stop 语义中止；不重发上一条指令）
  reload_session: async (reqId, msg) => {
    const result = await reloadSession({
      threadId: typeof msg.threadId === "string" ? msg.threadId : undefined,
      sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    });
    send({
      id: reqId,
      type: "session_reloaded",
      threadId: result.threadId,
      sessionId: result.sessionId,
    });
  },

  set_session_cwd: async (reqId, msg) => {
    // 中途换/清会话工作目录（前端胶囊）：cwd=""=解绑。非 prompt 命令已由
    // handleLine 整体入 mgmt 串行队列，与 prompt 的会话准备段互斥；
    // "本轮在跑"的拒绝判断在 setSessionCwd 内按驻留 run 的线程键做
    const sessionId = String(msg.sessionId ?? "");
    const cwd = typeof msg.cwd === "string" ? msg.cwd : "";
    await setSessionCwd(sessionId, cwd);
    // 换目录 = 侧边栏项目分组归属变化，其它端需重取清单。跨端同步帧发在
    // 响应之前，响应恒为最后一行
    sendSessionsChanged("updated", sessionId);
    logErr("session-cwd:", sessionId, "->", cwd || "(unbound)");
    send({ id: reqId, type: "session_cwd_set", sessionId, cwd });
  },

  list_projects: async (reqId, msg) => {
    send({
      id: reqId,
      type: "projects",
      projects: listProjects(msg.includeArchived === true),
    });
  },

  save_project: async (reqId, msg) => {
    const raw = msg.project;
    if (!raw || typeof raw !== "object") throw new Error("project required");
    const input = raw as {
      id?: unknown;
      name?: unknown;
      nameIsCustom?: unknown;
      appearanceJson?: unknown;
      folders?: unknown;
      primaryPath?: unknown;
      archived?: unknown;
      showWhenEmpty?: unknown;
      hiddenFromSidebar?: unknown;
    };
    const folders = Array.isArray(input.folders)
      ? input.folders.filter(
          (path): path is string => typeof path === "string" && path.length > 0,
        )
      : [];
    const beforeProject =
      typeof input.id === "string" ? projectById(input.id) : null;
    const beforeFolders = beforeProject
      ? beforeProject.folders.map((folder) => folder.path)
      : [];
    const project = await saveProjectRecord({
      id: typeof input.id === "string" ? input.id : undefined,
      name:
        input.name === null || typeof input.name === "string"
          ? input.name
          : undefined,
      nameIsCustom:
        typeof input.nameIsCustom === "boolean" ? input.nameIsCustom : undefined,
      appearanceJson:
        input.appearanceJson === null || typeof input.appearanceJson === "string"
          ? input.appearanceJson
          : undefined,
      folders,
      primaryPath:
        typeof input.primaryPath === "string" ? input.primaryPath : undefined,
      archived:
        typeof input.archived === "boolean" ? input.archived : undefined,
      showWhenEmpty:
        typeof input.showWhenEmpty === "boolean"
          ? input.showWhenEmpty
          : undefined,
      hiddenFromSidebar:
        typeof input.hiddenFromSidebar === "boolean"
          ? input.hiddenFromSidebar
          : undefined,
    });
    const afterFolders = project.folders.map((folder) => folder.path);
    // 目录被移出项目：cwd 已不在 folders 的会话解除归属（提示词/检索/权限
    // 不再继续吃这个项目的附加目录），并记录 removed 供广播覆盖它们。
    const removed = beforeFolders.filter(
      (path) => !afterFolders.some((next) => sameFolder(next, path)),
    );
    const added = afterFolders.filter(
      (path) => !beforeFolders.some((previous) => sameFolder(previous, path)),
    );
    const foldersChanged = removed.length > 0 || added.length > 0;
    const primaryBefore = beforeProject ? primaryFolder(beforeProject) : "";
    const primaryAfter = primaryFolder(project);
    // 只改 primary（路径集合不变）也要广播：projectCwd 是侧栏分组键
    const primaryChanged =
      Boolean(primaryBefore) && !sameFolder(primaryBefore, primaryAfter);
    if (removed.length > 0) {
      unbindRunsOutsideProject(project.id, afterFolders);
      await unbindSessionsOutsideProject(project.id, afterFolders);
    }
    // 只有文件夹集合或主目录真的变了才重算提示词。改名、换图标、换颜色
    // 不该触发全项目驻留 run 的技能重扫与提示词重排（拖色板会高频保存）。
    // 主目录换了（即使集合不变）也要重算：配置根（memory/MCP/skills 作用域）
    // 跟着主目录走，附加目录清单也变了。
    if (foldersChanged || primaryChanged) {
      try {
        await recomputeRunsForProject(primaryAfter, removed);
      } catch (err) {
        logErr("projects: recompute after save failed:", err);
      }
    }
    if (foldersChanged || primaryChanged) {
      try {
        await broadcastProjectMembership(primaryAfter, removed, project.id);
      } catch (err) {
        logErr("projects: broadcast after save failed:", err);
      }
    }
    send({ id: reqId, type: "project", project });
    sendProjectsChanged("saved", project.id);
  },

  delete_project: async (reqId, msg) => {
    const projectId = String(msg.projectId ?? "");
    if (!projectId) throw new Error("projectId required");
    const permanent = msg.permanent === true;
    /** 勾选“同时删除数据”：项目名下会话（转录/产物/检查点/索引）一并删除 */
    const withData = msg.deleteData === true;
    const project = projectById(projectId);
    const folders = project?.folders.map((folder) => folder.path) ?? [];

    // 仅从侧栏/选择器移除：保留项目实体与归属（可在设置页恢复），
    // 勾选“同时删除数据”时才删项目名下会话。
    if (msg.hide === true && !permanent) {
      if (!project) throw new Error(`project not found: ${projectId}`);
      // 先落隐藏再删数据：隐藏本身是轻量写；若删数据中途失败，项目至少已经
      // 从侧栏移除（可恢复），不会出现“数据删了但项目还显示着”的不可逆状态。
      const hidden = await saveProjectRecord({
        id: projectId,
        hiddenFromSidebar: true,
      });
      sendProjectsChanged("saved", projectId);
      if (withData) {
        for (const row of await sessionList()) {
          if (row.projectId !== projectId) continue;
          await deleteOneSession(row.id);
        }
      }
      send({ id: reqId, type: "project", project: hidden });
      return;
    }

    if (permanent) {
      // 彻底删除：项目实体/folders 删除；会话按勾选决定“解绑保留”或“连数据删除”
      const members = (await sessionList()).filter(
        (row) => row.projectId === projectId,
      );
      await purgeProjectRecord(projectId);
      unbindRunsOutsideProject(projectId, []);
      if (withData) {
        for (const row of members) {
          // 逐会话走 deleteOneSession：中止在跑轮次、删索引行/转录/任务
          // 工作区/搜索索引/产物——与 delete_session 完全同一条链路
          await deleteOneSession(row.id);
          sendSessionsChanged("deleted", row.id);
        }
      } else {
        const unbound = await unbindSessionsOutsideProject(projectId, []);
        try {
          await recomputeRunsForProject(
            project ? primaryFolder(project) : "",
            folders,
          );
        } catch (err) {
          logErr("projects: recompute after purge failed:", err);
        }
        for (const sessionId of unbound) {
          sendSessionsChanged("updated", sessionId);
        }
      }
      send({ id: reqId, type: "project_deleted", projectId, permanent: true });
      sendProjectsChanged("deleted", projectId);
      return;
    }

    // 归档：项目 + 项目内会话一起归档，但保留 project_id，恢复时可原样回来
    await deleteProjectRecord(projectId);
    for (const row of await sessionList()) {
      if (row.projectId !== projectId) continue;
      if (row.archived !== 1) {
        await sessionSetArchived(row.id, true);
      }
      // 收件箱条目跟着会话一起收起（同 archive_session 语义）
      setInboxItemsArchivedForSession(row.id, true);
      sendSessionsChanged("updated", row.id);
    }
    send({ id: reqId, type: "project_deleted", projectId });
    sendProjectsChanged("deleted", projectId);
  },

  restore_project: async (reqId, msg) => {
    const projectId = String(msg.projectId ?? "");
    if (!projectId) throw new Error("projectId required");
    const project = await restoreProjectRecord(projectId);
    // 恢复项目时一并恢复它归档的会话（保留原 project_id）
    const restored: string[] = [];
    for (const row of await sessionList()) {
      if (row.projectId !== projectId) continue;
      if (row.archived === 1) {
        await sessionSetArchived(row.id, false);
        restored.push(row.id);
      }
      // 会话恢复 → 因归档而收起的收件箱条目一并回到历史/待关注
      setInboxItemsArchivedForSession(row.id, false);
      sendSessionsChanged("updated", row.id);
    }
    try {
      await broadcastProjectMembership(primaryFolder(project), [], projectId);
    } catch (err) {
      logErr("projects: broadcast after restore failed:", err);
    }
    send({ id: reqId, type: "project", project, restoredSessions: restored });
    sendProjectsChanged("saved", project.id);
  },

  set_session_project: async (reqId, msg) => {
    const sessionId = String(msg.sessionId ?? "");
    const projectId =
      typeof msg.projectId === "string" && msg.projectId
        ? msg.projectId
        : null;
    if (!sessionId) throw new Error("sessionId required");
    const row = await sessionGet(sessionId);
    if (!row) throw new Error(`session not found: ${sessionId}`);
    if (projectId) {
      const project = projectById(projectId);
      if (!project) throw new Error(`project not found: ${projectId}`);
      // 会话 cwd 必须属于目标项目，避免“移动没生效但归属已改”的半状态
      if (row.cwd && !projectHasExecutionFolder(project, row.cwd, row.worktree)) {
        throw new Error("Session cwd is not one of the project folders.");
      }
    }
    await sessionSetProject(sessionId, projectId);
    // 驻留 run 与 DB 同步：否则摘要显示在新项目、运行态仍是旧目录/null
    try {
      await applyProjectBindingToRun(sessionId, projectId);
    } catch (err) {
      logErr("session-project: apply to run failed:", err);
    }
    sendSessionsChanged("updated", sessionId);
    send({ id: reqId, type: "session_project_set", sessionId, projectId });
  },

  get_project_dirs: async (reqId, msg) => {
    const cwd = typeof msg.cwd === "string" ? msg.cwd : "";
    const projectId =
      typeof msg.projectId === "string" && msg.projectId ? msg.projectId : undefined;
    if (!cwd.trim()) {
      send({
        id: reqId,
        type: "project_dirs",
        cwd: "",
        main: "",
        roots: [],
        dirs: [],
        projects: allProjectDirs(),
      });
      return;
    }
    send({ id: reqId, ...projectDirsPayload(cwd, projectId) });
  },

  add_project_dir: async (reqId, msg) => {
    const cwd = String(msg.cwd ?? "");
    const path = typeof msg.path === "string" ? msg.path : "";
    const projectId =
      typeof msg.projectId === "string" && msg.projectId ? msg.projectId : undefined;
    if (!cwd.trim()) {
      throw new Error("cwd required: project directories belong to a project");
    }
    let main: string;
    let before: string[];
    /** 项目实体模型下的最新项目快照：应答按 id 取数（共享目录不能按 cwd 猜） */
    let updated: ReturnType<typeof projectById> = null;
    if (isProjectRegistryAvailable()) {
      // 显式 projectId 优先（共享目录可能命中多个项目）；旧调用方按 cwd
      // 唯一归属回退，再退到最近更新的命中项目
      const project = projectId
        ? projectById(projectId)
        : (uniqueProjectForCwd(cwd) ?? projectsContaining(cwd)[0] ?? null);
      if (projectId && !project) {
        throw new Error(`project not found: ${projectId}`);
      }
      if (project) {
        main = primaryFolder(project);
        before = project.folders.map((folder) => folder.path);
        if (projectHasFolder(project, path)) {
          send({ id: reqId, ...projectDirsPayloadFor(project, cwd) });
          return;
        }
        updated = await saveProjectRecord({
          id: project.id,
          folders: [...before, path],
          primaryPath: main,
        });
      } else {
        main = cwd;
        before = [cwd];
        updated = await saveProjectRecord({
          folders: [cwd, path],
          primaryPath: cwd,
          showWhenEmpty: false,
        });
      }
    } else {
      main = legacyProjectRootsFor(cwd)?.main ?? cwd;
      before = legacyProjectRootsFor(cwd)?.roots.map((root) => root.path) ?? [];
      await legacyAddProjectDir(cwd, path);
    }
    // 配置已经落盘：后续热更新/广播失败只记日志，不能让命令回 error
    // （否则前端以为没加成功，重试还会命中 "already added"）。
    try {
      await recomputeRunsForProject(main, before);
    } catch (err) {
      logErr("project-dirs: recompute after add failed:", err);
    }
    try {
      await broadcastProjectMembership(main, before, updated?.id);
    } catch (err) {
      logErr("project-dirs: broadcast after add failed:", err);
    }
    send({
      id: reqId,
      ...(updated ? projectDirsPayloadFor(updated, cwd) : projectDirsPayload(cwd)),
    });
    if (updated) sendProjectsChanged("saved", updated.id);
  },

  remove_project_dir: async (reqId, msg) => {
    const cwd = String(msg.cwd ?? "");
    const path = typeof msg.path === "string" ? msg.path : "";
    const projectId =
      typeof msg.projectId === "string" && msg.projectId ? msg.projectId : undefined;
    if (!cwd.trim()) {
      throw new Error("cwd required: project directories belong to a project");
    }
    let main: string;
    let before: string[];
    /** 项目实体模型下的最新项目快照；null = 项目已归档/未启用注册表 */
    let updated: ReturnType<typeof projectById> = null;
    let archivedProjectId: string | undefined;
    if (isProjectRegistryAvailable()) {
      const project = projectId
        ? projectById(projectId)
        : (uniqueProjectForCwd(cwd) ?? projectsContaining(cwd)[0] ?? null);
      if (!project) {
        throw new Error(`project directory not found: ${cwd}`);
      }
      main = primaryFolder(project);
      before = project.folders.map((folder) => folder.path);
      if (!projectHasFolder(project, path)) {
        // 幂等：目录本来就不在项目里，直接回当前清单
        send({ id: reqId, ...projectDirsPayloadFor(project, cwd) });
        return;
      }
      const remaining = before.filter((folder) => !sameFolder(folder, path));
      if (remaining.length === 0) {
        // 旧语义：移除最后一个根 = 项目不再存在。归档项目并解除会话绑定。
        await deleteProjectRecord(project.id);
        archivedProjectId = project.id;
        unbindRunsOutsideProject(project.id, []);
        await unbindSessionsOutsideProject(project.id, []);
      } else {
        updated = await saveProjectRecord({
          id: project.id,
          folders: remaining,
          primaryPath: main,
        });
        // 被移除目录里的会话/驻留 run 离开项目上下文（保留 cwd，不再吃
        // 这个项目的附加目录）；广播随后的 previousRoots 覆盖它们。
        unbindRunsOutsideProject(
          project.id,
          updated.folders.map((folder) => folder.path),
        );
        await unbindSessionsOutsideProject(
          project.id,
          updated.folders.map((folder) => folder.path),
        );
      }
    } else {
      main = legacyProjectRootsFor(cwd)?.main ?? cwd;
      before = legacyProjectRootsFor(cwd)?.roots.map((root) => root.path) ?? [];
      await legacyRemoveProjectDir(cwd, path);
    }
    try {
      await recomputeRunsForProject(main, before);
    } catch (err) {
      logErr("project-dirs: recompute after remove failed:", err);
    }
    try {
      await broadcastProjectMembership(main, before, archivedProjectId);
    } catch (err) {
      logErr("project-dirs: broadcast after remove failed:", err);
    }
    send({
      id: reqId,
      ...(updated
        ? projectDirsPayloadFor(updated, cwd)
        : archivedProjectId && isProjectRegistryAvailable()
          ? emptyProjectDirsPayload()
          : projectDirsPayload(cwd)),
    });
    const touchedProjectId = updated?.id ?? archivedProjectId;
    if (touchedProjectId) sendProjectsChanged("saved", touchedProjectId);
  },
};

/** 项目边界变化 = 部分会话的分组归属变了：广播 updated 让各端重取清单。
 *  previousRoots 里的会话也要带上——移除某个根后它们从项目退回独立分组；
 *  projectId 覆盖仍在项目内、但主目录可能变化（projectCwd 变了）的会话。 */
async function broadcastProjectMembership(
  main: string,
  previousRoots: readonly string[] = [],
  projectId?: string,
): Promise<void> {
  if (!main) return;
  const previous = new Set(previousRoots.map((root) => realOr(root)));
  for (const row of await sessionList()) {
    if (
      (projectId && row.projectId === projectId) ||
      canonicalProjectCwd(row.cwd) === main ||
      previous.has(realOr(row.cwd))
    ) {
      sendSessionsChanged("updated", row.id);
    }
  }
}

/** cwd 已不在项目 folders 内的会话解除 project_id（归档项目时传空数组） */
async function unbindSessionsOutsideProject(
  projectId: string,
  folders: readonly string[],
): Promise<string[]> {
  const keys = new Set(folders.map((folder) => realOr(folder)));
  const unbound: string[] = [];
  for (const row of await sessionList()) {
    if (row.projectId !== projectId) continue;
    if (row.cwd && keys.has(realOr(row.cwd))) continue;
    if (folders.length && projectHasExecutionFolder(projectById(projectId), row.cwd, row.worktree)) continue;
    await sessionSetProject(row.id, null);
    unbound.push(row.id);
  }
  return unbound;
}

function realOr(path: string): string {
  try {
    return resolveExternalPath(path, path);
  } catch {
    return path;
  }
}

function sameFolder(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return resolveExternalPath(a, a) === resolveExternalPath(b, b);
  } catch {
    return false;
  }
}

/**
 * 「点继续」之后真正把循环点着。
 *
 * 背景：目标状态是 active ≠ 循环在跑。循环的唯一驱动源是「有 run 在飞 +
 * turn_end 调 continueGoalTurn」——而 paused 意味着那个 run 早就结束了，
 * 光把状态搬回 active 不会让任何东西跑起来（条上显示「进行中」+ 呼吸绿点，
 * 实际什么都没有，这是修复前「继续按钮点了没用」的根因）。
 *
 * 所以空闲时补起一轮。两点讲究：
 * - 用 GOAL_CONTINUE_PREFIX 开头的续跑文本：它会被 syncGoalOnUserPrompt 认出
 *   是系统注入而不是用户接管，否则刚 resume 就被自己暂停；
 * - 合成的 reqId：发起的这一轮流式事件按 sessionId 分流（桌面 pi-client-base），
 *   所以用户照常看到输出，不需要给这次内部起轮接一条前端请求。
 *
 * 线程正忙时什么都不做：状态已是 active，那一轮的 turn_end 自然会续。
 */
export function kickGoalLoop(run: Running): void {
  const current = getGoal(run.threadId);
  if (!current || current.status !== "active") return;
  // 目标只在 goal 档跑：任何「继续 / 确认 / 编辑」入口都可能从别档发起（例如
  // agent 档里点目标胶囊的「继续」，或 Inbox 恢复），也可能刚好撞上别档的在飞轮次。
  // 必须先把档位扶正（applyMode 轮中热换提示词与工具）：否则 run.mode !== "goal"
  // 的 turn_end 不会走 continueGoalTurn，目标会停在 active 却没有任何东西驱动它——
  // 正是这条特性最难查的「呼吸绿点但实际没跑」。
  // 不对端补一条会话变更帧的话，前端胶囊会停在旧档位，看起来像"档位自己变了"
  if (ensureGoalMode(run) && run.sessionId) sendSessionsChanged("updated", run.sessionId);
  if (isTurnBusy(run.threadId)) return;
  // 等用户确认契约时没有活可干：起一轮只会让模型读着「等用户决定」的系统提示词
  // 收到一条「继续推进目标」的注入，两边打架（而且这个阶段它手里一个目标工具
  // 都没有，收到 execution 指令只会去调不存在的 goal_complete）
  if (current.acceptance?.status === "proposed") return;
  // 队列里还有用户消息：让用户插话优先。否则这次 kick 会排到用户消息后面
  // （dispatchPrompt 见队列非空就入队），等用户那条轮把目标暂停后，再白跑一轮。
  // Stop 会把队列一起冻结（pauseReason=stopped），这里必须顺手恢复队列并补
  // 派发槽，否则用户点「继续目标」只会再次暂停目标，排队消息永远不动——
  // 表现就是「点了继续没反应，发的消息也消失了」。
  // 只恢复 stopped：用户手动暂停队列是显式意图，不能替用户解除。
  if (queueSnapshot(run.threadId).length > 0) {
    if (queuePauseReason(run.threadId) === "stopped") {
      resumeQueue(run.threadId);
      void kickQueueDrain(run.threadId);
    }
    pauseGoalAfterLostLoop(run, "user message queued while the goal was running");
    return;
  }
  // 确认/编辑/跳过之后：如果时钟停在 proposed 阶段，重新开表；已经超时长预算
  // 则在这里暂停，不再起新一轮。
  const goal = prepareGoalForContinuation(run);
  if (!goal || goal.status !== "active") return;
  const reqId = `goal-${run.sessionId}-${Date.now()}`;
  const kickGoalId = goal.id;
  void dispatchPrompt(reqId, {
    threadId: run.threadId,
    sessionId: run.sessionId,
    // 内部续跑：不是用户提交，UserPromptSubmit 钩子据此跳过
    internal: true,
    // 同一 UI 轮的续跑段：没有自己的可见 user 行，工时继承首段起点（整轮跨度）
    continuePriorTurn: true,
    // 必须是用户选的目录（persistedCwd），**不能**传 run.cwd：后者对无目录会话是
    // 运行时兜底的 <task-workspace>/<sessionId>，而 dispatchPrompt 会把请求里的 cwd
    // 当成「用户后来选了目录」持久化进会话行（resolveSession 的补绑分支）——一次
    // 「继续」就把任务会话变成「项目」会话，侧边栏按 UUID 目录名分组
    cwd: run.persistedCwd,
    // 协商阶段与执行阶段的注入文本不是一回事：前者要模型「别动手，先提标准」，
    // 后者才是「接着干」。用错文本的后果是模型按执行纪律去改文件，
    // 而写类工具正被协商只读门控拦着——它只会一遍遍撞门
    text: isNegotiating(goal.acceptance)
      ? goalNegotiationText(goal)
      : goalContinueText(goal, limitsFor(goal)),
  })
    .then(() => {
      // 整条 goal run 已收尾。目标仍 active 且线程空闲 = 这一轮没有把循环续起来
      //（模型不可用 / dispatch 被吞 / vendor 没消费 followUp）。不收口的话条上
      // 会永远显示「进行中 + 呼吸点」，而实际没有任何东西在跑。
      if (isTurnBusy(run.threadId)) return;
      pauseGoalAfterLostLoop(run, "goal loop ended without a running turn", kickGoalId);
    })
    .catch((err) => {
      logErr("goal resume: failed to start the continuation turn:", err);
      pauseGoalAfterLostLoop(run, "goal continuation failed to start", kickGoalId);
    });
}

/**
 * 循环没跑起来 / 跑完却没人续时把目标收口成 paused。
 *
 * 「active ≠ 循环在跑」是这条特性最难查的一类谎报：没有异常、没有报错，只有一条
 * 永远不动的呼吸绿点。所有起轮失败路径都必须经过这里，宁可多一次「继续」点击，
 * 也不要留一个假进行中。
 */
function pauseGoalAfterLostLoop(run: Running, reason: string, expectedGoalId?: string): void {
  const current = getGoal(run.threadId);
  if (!current || current.status !== "active") return;
  if (expectedGoalId !== undefined && current.id !== expectedGoalId) return;
  const paused = transitionGoal(current, "paused", {
    expectedGoalId: current.id,
    reason,
  });
  if (paused) commitGoal(run, paused);
}

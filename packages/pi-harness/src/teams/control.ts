/**
 * Agent Teams 控制面：delegate / spawn / status / wait / message / stop /
 * accept / merge / summary / done。
 *
 * 设计纪律：
 * - 会话生命周期全部委托给 session-control（spawnTeammate/sendToSession/
 *   waitForOperations），团队层不另造队列与终态判定；
 * - worktree 只经宿主注册表创建（bridge.createTeammateSession）；
 * - 验收与合并是显式动作，冲突绝不自动解决；
 * - 所有写团队资产的操作都广播 team_changed，并刷新队长下一轮的团队盘面。
 */
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type {
  Team,
  TeamDiffSummary,
  TeamMember,
  TeamMemberStatus,
  TeamMergeState,
  TeamNote,
  TeamTask,
} from "pi-protocol";
import type { Running } from "../types";
import { logErr } from "../log";
import { sessionGet } from "../storage/hostdb";
import { findRunBySession } from "../sessions/registry";
import { hasPendingInteractions } from "../sessions/pending-interactions";
import { scanTranscript } from "../sessions/transcript";
import { summarizeToolArgs } from "../subagent/delegation";
import { sessionToolActivity, noteSessionToolActivity } from "../sessions/session-activity";
import {
  getSessionControlBridge,
  type SessionPromptOutcome,
} from "../sessions/session-control-bridge";
import {
  sendToSession,
  sessionLastAssistantText,
  sessionOperationSnapshot,
  sessionRuntimeStatus,
  spawnTeammate,
  waitForOperations,
} from "../sessions/session-control";
import {
  addMember,
  addTask,
  addTeamNote,
  createTeam,
  deleteTeam,
  findActiveTeamForSession,
  findTeamByMemberSession,
  listAllTeams,
  listTeamsForSession,
  patchMember,
  patchTask,
  readTeam,
  sanitizeReport,
  sanitizeTeamSlug,
  teamDirPath,
  teamDisplayName,
  updateTeam,
} from "./store";
import { broadcastTeamChanged } from "./events";
import {
  buildTeammateBrief,
  neutralizeTeamMarkers,
  setTeamPromptState,
} from "./prompt";
import {
  commitWorktreeChanges,
  createPullRequest,
  currentBranch,
  diffSummary,
  dirtyPaths,
  mergeBranches,
  preflightMerge,
  resolveRepoRoot,
  type TeamGitRunner,
} from "./git";
import {
  applyCopySnapshot,
  copyDiffSummary,
  prepareCopyWorkspace,
  removeCopySnapshot,
} from "./copy-isolation";

const MAX_ACTIVE_MEMBERS = 4;
const MAX_TOTAL_MEMBERS = 6;
const MAX_DELEGATE_TASKS = 4;
const MAX_WAIT_MS = 300_000;
const DEFAULT_WAIT_MS = 120_000;
const REPORT_EXCERPT_CHARS = 1_600;
const SUMMARY_REPORT_CHARS = 1_200;

const ACTIVE_MEMBER_STATUSES: ReadonlySet<TeamMemberStatus> = new Set([
  "starting",
  "running",
  "needs_attention",
]);

const SETTLED_MEMBER_STATUSES: ReadonlySet<TeamMemberStatus> = new Set([
  "completed",
  "failed",
  "stopped",
  "interrupted",
  "needs_attention",
]);

/** 可被 resume/retry 拉起来继续干活的状态（终态 completed 不在此列）。 */
const RESUMABLE_MEMBER_STATUSES: ReadonlySet<TeamMemberStatus> = new Set([
  "paused",
  "stopped",
  "interrupted",
  "failed",
]);

/** 中止/停止不是失败：这些内部文案要落成 stopped，而不是 failed。 */
const STOPPED_ERROR_RE =
  /run aborted by stop request|aborted by stop request|aborted by user|stopped by user|stopped by the team leader/i;

export class TeamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamError";
  }
}

/**
 * 团队工具是否可挂到该 run：队长档（agent / team）+ 桌面宿主 worktree 桥。
 *
 * 项目归属**不是**下发条件：非项目会话（kv workspace 里的 git 目录、临时目录）
 * 也给工具，delegate 时再校验 Git/信任面并返回可读原因——"工具缺席 + 模型瞎猜"
 * 的体验比"工具在、报错讲人话"差得多。Git 仓库是硬前提（resolveTeamRepo 把关）。
 */
export function isTeamEligible(run: Running): boolean {
  if (!run.sessionId) return false;
  if (run.mode !== "agent" && run.mode !== "team") return false;
  if ((run.controlDepth ?? 0) > 0) return false;
  if (run.remoteTarget) return false;
  if (run.harnessSystemPrompt) return false;
  if (run.worktreeId) return false;
  // delegated 会话（跨会话派发/teammate）重启后 controlDepth 丢失时也不能建团队。
  if (run.sessionKind === "delegated") return false;
  return typeof getSessionControlBridge()?.createTeammateSession === "function";
}

function requireEligible(run: Running): void {
  if (!isTeamEligible(run)) {
    throw new TeamError(
      "Agent teams need an agent-mode project conversation running in the desktop host.",
    );
  }
}

export function activeTeam(run: Running): Team | null {
  return findActiveTeamForSession(run.sessionId);
}

export function getTeam(run: Running, teamId?: string): Team {
  if (teamId) {
    const team = readTeam(teamId);
    if (!team) throw new TeamError(`team not found: ${teamId}`);
    if (team.leadSessionId !== run.sessionId) {
      throw new TeamError("That team belongs to another conversation.");
    }
    return team;
  }
  const team = activeTeam(run);
  if (!team) throw new TeamError("No active agent team in this conversation. Use team delegate first.");
  return team;
}

function memberOrThrow(team: Team, name: string): TeamMember {
  const member = team.members.find((item) => item.name === name);
  if (!member) {
    throw new TeamError(
      `Unknown teammate "${name}". Known: ${team.members.map((m) => m.name).join(", ") || "(none)"}`,
    );
  }
  return member;
}

function taskOrThrow(team: Team, taskId: string): TeamTask {
  const task = team.tasks.find((item) => item.id === taskId);
  if (!task) throw new TeamError(`Unknown task #${taskId}`);
  return task;
}

function excerpt(text: string | undefined, max: number): string | undefined {
  const trimmed = neutralizeTeamMarkers(String(text ?? "")).trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/**
 * 运行中成员收到的 urgent 消息可能「steer 并入当前轮」，也可能 steer 失败回落
 * 普通队列（两个 outcome 都异步）。这里记录待确认的 urgent 请求：
 * - 收到 steered 信号 → 清掉，旧活跃轮照常结算；
 * - 旧活跃轮 outcome 先到且仍有待确认 urgent → 不结算，把成员 requestId 指向
 *   urgent 操作，等它真正跑完；
 * - urgent 操作 outcome 到达 → 清掉并结算。
 * 进程内内存态即可（操作台账本身也是内存态）。
 */
const pendingUrgentByMember = new Map<
  string,
  { teamId: string; memberName: string; requestId: string }
>();

function pendingUrgentFor(
  teamId: string,
  member: Pick<TeamMember, "name" | "sessionId">,
): { teamId: string; memberName: string; requestId: string } | undefined {
  const pending = pendingUrgentByMember.get(member.sessionId);
  if (!pending || pending.teamId !== teamId || pending.memberName !== member.name) {
    return undefined;
  }
  return pending;
}

function clearPendingUrgent(sessionId: string | undefined): void {
  if (sessionId) pendingUrgentByMember.delete(sessionId);
}

/** 会话是否还有未结算交互：内存台账优先，重启/驱逐后回落到转录 pending 行。 */
function hasUnsettledInteractionRecord(sessionId: string): boolean {
  if (!sessionId) return false;
  if (hasPendingInteractions(sessionId)) return true;
  try {
    return scanTranscript(sessionId).pending.length > 0;
  } catch {
    return false;
  }
}

/** copy 模式的成员目录必须位于本团队 members/ 下，防止 team.json 被改后
 *  验收/合并/清理读写（尤其是 rmSync）任意目录。 */
function copyMemberDir(team: Team, member: TeamMember): string {
  const root = path.resolve(teamDirPath(team.teamId), "members");
  const dir = path.resolve(member.worktreePath ?? "");
  if (!member.worktreePath || !dir.startsWith(`${root}${path.sep}`)) {
    throw new TeamError(
      `Teammate "${member.name}" has an invalid copy isolation directory.`,
    );
  }
  return dir;
}

/** 反查宿主会话索引，验证 team.json 里的成员工作区绑定没被篡改：
 *  - session 行 cwd 必须等于成员 worktreePath；
 *  - git 模式 worktreeId 必须与宿主登记的 worktree 一致（宿主返回 worktree 时
 *    再校验 path/branch）。
 *  copy 模式没有宿主 worktree 记录，只校验目录归属 + 会话 cwd。 */
async function assertMemberWorkspace(team: Team, member: TeamMember): Promise<void> {
  if (team.isolation === "copy") {
    copyMemberDir(team, member);
  } else if (!member.worktreeId || !member.worktreePath) {
    throw new TeamError(`Teammate "${member.name}" has no managed worktree binding.`);
  }
  const row = await sessionGet(member.sessionId);
  if (!row) {
    throw new TeamError(`Teammate "${member.name}" session no longer exists.`);
  }
  const rowCwd = path.resolve(String(row.cwd ?? ""));
  const memberPath = path.resolve(member.worktreePath ?? "");
  if (rowCwd !== memberPath) {
    throw new TeamError(
      `Teammate "${member.name}" workspace mismatch with its session binding.`,
    );
  }
  if (team.isolation === "copy") return;
  if (row.worktreeId !== member.worktreeId) {
    throw new TeamError(
      `Teammate "${member.name}" worktree mismatch with its session binding.`,
    );
  }
  const hostWorktree = (
    row as { worktree?: { id?: string; path?: string; branch?: string } }
  ).worktree;
  if (
    hostWorktree?.id &&
    hostWorktree.id !== member.worktreeId
  ) {
    throw new TeamError(`Teammate "${member.name}" worktree id mismatch.`);
  }
  if (hostWorktree?.path && path.resolve(hostWorktree.path) !== memberPath) {
    throw new TeamError(`Teammate "${member.name}" worktree path mismatch.`);
  }
  if (
    hostWorktree?.branch &&
    member.branch &&
    hostWorktree.branch !== member.branch
  ) {
    throw new TeamError(`Teammate "${member.name}" branch mismatch.`);
  }
}

function statusFromOperation(
  snapshot: ReturnType<typeof sessionOperationSnapshot>,
): TeamMemberStatus | null {
  if (!snapshot) return null;
  switch (snapshot.status) {
    case "running":
    case "queued":
    case "accepted":
      return "running";
    case "needs_attention":
      return "needs_attention";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "unknown":
      return null;
    default:
      return null;
  }
}

/**
 * 把持久化成员状态与实时会话态对账。只在状态变化时写盘/广播，面板轮询不会
 * 每 2.5s 造一次写。
 */
export async function refreshTeamState(run: Running, team: Team): Promise<Team> {
  let current = team;
  let changed = false;
  // 已结束/已放弃的团队不再推进任务：历史资产可能停在 in_progress（旧版本
  // done 只停 active/paused 成员）。快照对账时统一收回 pending，面板刷新即修复。
  if (
    (current.status === "completed" || current.status === "abandoned") &&
    current.tasks.some(
      (task) => task.status === "in_progress" || Boolean(task.owner),
    )
  ) {
    current = await resetUnfinishedTasks(
      current.teamId,
      current.status === "completed"
        ? "Team ended before this task completed."
        : "Team abandoned before this task completed.",
      true,
    );
    changed = true;
  }
  // 旧数据自愈：中止被误记成 failed（error 是 run aborted by stop request）
  // 时改回 stopped；任务对账随后会把它收回 pending。
  for (const member of [...current.members]) {
    if (member.status !== "failed" || !STOPPED_ERROR_RE.test(member.error ?? "")) continue;
    await patchMember(current.teamId, member.name, { status: "stopped", error: undefined });
    current = readTeam(current.teamId) ?? current;
    changed = true;
  }

  for (const member of [...current.members]) {
    if (
      member.status === "completed" ||
      member.status === "failed" ||
      member.status === "stopped" ||
      member.status === "paused"
    ) {
      continue;
    }
    // urgent 消息可能已排队等待回落执行：旧轮完成/空闲期间保持 running 态，
    // 等 urgent 操作自己的 outcome 来结算，避免提前标 completed/interrupted。
    if (pendingUrgentFor(current.teamId, member)) continue;
    let next: TeamMemberStatus | null = null;
    if (member.requestId) {
      next = statusFromOperation(
        sessionOperationSnapshot(run.sessionId, member.sessionId, member.requestId),
      );
    }
    if (!next) {
      const runtime = await sessionRuntimeStatus(member.sessionId);
      if (runtime === "running") next = "running";
      else if (runtime === "needs_attention") next = "needs_attention";
      else if (runtime === "idle" || runtime === "unknown") {
        // running + 空闲 + 找不到操作登记 = sidecar 重启后的残留（本轮已经
        // 不在了），按 interrupted 显示；正常轮次运行中 runtime 会是 running，
        // 不走到这里。needs_attention/重启后先查转录里的未结算交互：内存台账
        // 重启后是空的，但转录 pending_interaction 行还在，不能误降级为中断。
        const stillWaiting = hasUnsettledInteractionRecord(member.sessionId);
        if (stillWaiting) {
          next = "needs_attention";
        } else if (
          member.status === "starting" ||
          member.status === "running" ||
          member.status === "needs_attention"
        ) {
          next = "interrupted";
        }
      }
    }
    if (!next || next === member.status) continue;
    const report =
      next === "completed" || next === "failed" || next === "interrupted"
        ? sanitizeReport(sessionLastAssistantText(member.sessionId))
        : undefined;
    await patchMember(current.teamId, member.name, {
      status: next,
      ...(next === "completed" || next === "failed" || next === "interrupted"
        ? { completedAt: new Date().toISOString() }
        : {}),
      ...(report ? { report } : {}),
      // 终态清活动（running 才有"当前在干什么"）
      ...(next === "running" ? {} : { activity: undefined }),
    });
    // patchMember 返回成员；团队资产要以磁盘最新状态为准（其它成员可能并发变化）
    current = readTeam(current.teamId) ?? current;
    changed = true;
  }
  // 任务与成员状态对账：成员完成/中断/失败/停止后，任务不能继续停在
  // in_progress。completed 自动收口；interrupted/failed/stopped 回到 pending，
  // 清 owner 并写明原因。只处理仍挂在成员名下的未完成任务，避免轮询重复写盘。
  for (const member of current.members) {
    if (!member.taskId) continue;
    const task = current.tasks.find((item) => item.id === member.taskId);
    if (!task || task.status === "completed") continue;
    if (member.status === "completed") {
      const report = sanitizeReport(member.report ?? sessionLastAssistantText(member.sessionId));
      await patchTask(current.teamId, task.id, {
        status: "completed",
        ...(report ? { result: report } : {}),
      }).catch((error) => logErr("teams: reconcile completed task failed", error));
      current = readTeam(current.teamId) ?? current;
      changed = true;
    } else if (
      (member.status === "interrupted" ||
        member.status === "failed" ||
        member.status === "stopped") &&
      (task.status === "in_progress" || task.owner === member.name)
    ) {
      const reason =
        member.error ??
        (member.status === "failed"
          ? "Teammate failed; reassign or resume the teammate."
          : member.status === "interrupted"
            ? "Teammate interrupted; reassign or resume the teammate."
            : "Teammate stopped; reassign or resume the teammate.");
      await patchTask(current.teamId, task.id, {
        status: "pending",
        owner: "",
        result: sanitizeReport(reason),
      }).catch((error) => logErr("teams: reconcile interrupted task failed", error));
      current = readTeam(current.teamId) ?? current;
      changed = true;
    }
  }

  // running 成员的"当前在干什么"：读会话工具活动登记（O(1)），变化才写盘。
  // 与状态对账分开：活动每几秒就变，不能每次都触发写盘 + 广播。
  for (const member of current.members) {
    if (member.status !== "running") continue;
    const activity = sessionToolActivity(member.sessionId);
    const prev = member.activity;
    if (!activity) continue;
    if (prev?.toolName === activity.toolName && prev.summary === activity.summary && Math.abs(prev.at - activity.at) < 1_000) {
      continue;
    }
    await patchMember(current.teamId, member.name, { activity });
    current = readTeam(current.teamId) ?? current;
    changed = true;
  }
  if (changed) {
    broadcastTeamChanged(current, "member");
    setTeamPromptState(run, current);
  }
  return current;
}

function activeMemberCount(team: Team): number {
  return team.members.filter((member) => ACTIVE_MEMBER_STATUSES.has(member.status)).length;
}

function allocateMemberName(team: Team, requested?: string): string {
  const base = requested ? sanitizeTeamSlug(requested) : "";
  if (requested && !base) {
    throw new TeamError(
      `Invalid teammate name "${requested}": use letters, digits, "-" or "_" (e.g. api, tests, docs).`,
    );
  }
  const taken = new Set(team.members.map((member) => member.name));
  if (base) {
    if (taken.has(base)) throw new TeamError(`Teammate "${base}" already exists in this team.`);
    return base;
  }
  for (let i = 1; i <= MAX_TOTAL_MEMBERS + 1; i += 1) {
    const candidate = `agent${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new TeamError("No free teammate name left in this team.");
}

function assertTeamCapacity(team: Team, adding = 1): void {
  if (team.members.length + adding > MAX_TOTAL_MEMBERS) {
    throw new TeamError(
      `This team already has ${team.members.length} members (max ${MAX_TOTAL_MEMBERS}).`,
    );
  }
  if (activeMemberCount(team) + adding > MAX_ACTIVE_MEMBERS) {
    throw new TeamError(
      `Too many teammates running at once (${activeMemberCount(team)} active, max ${MAX_ACTIVE_MEMBERS}). Wait for one to finish first.`,
    );
  }
}

/** 找仓库根 + 生成团队创建告警（主工作区不干净时只提示，不阻断）。
 *  不是 Git 仓库时退回目录快照伪隔离（isolation=copy）。 */
async function resolveTeamRepo(
  run: Running,
  options: { base?: string; includeUncommitted?: boolean; git?: TeamGitRunner },
): Promise<{ repoRoot: string; isolation: "worktree" | "copy"; warnings: string[] }> {
  const git = options.git;
  const repoRoot = await resolveRepoRoot(run.cwd, git);
  if (!repoRoot) {
    const source = run.cwd || run.persistedCwd;
    if (!source || !existsSync(source) || !statSync(source).isDirectory()) {
      throw new TeamError(
        "Agent teams require an existing workspace directory (or a Git repository for worktree isolation). Fix: open or register the project folder first.",
      );
    }
    return {
      repoRoot: source,
      isolation: "copy",
      warnings: [
        "非 Git 工作区：使用目录快照伪隔离（没有分支/提交；验收按文件差异同步回主工作区，冲突同样停止不覆盖）。",
      ],
    };
  }
  const warnings: string[] = [];
  if (options.includeUncommitted !== true) {
    try {
      const dirty = await dirtyPaths(repoRoot, git);
      if (dirty.length) {
        warnings.push(
          "主工作区有未提交改动：teammate worktree 从 HEAD 创建，不包含这些改动。需要带上时显式 includeUncommitted=true。",
        );
      }
    } catch {
      /* 状态探测失败不阻断建团队 */
    }
  }
  return { repoRoot, isolation: "worktree", warnings };
}

export type DelegateTaskInput = {
  subject: string;
  description?: string;
  name?: string;
};

export type DelegateInput = {
  goal: string;
  tasks: DelegateTaskInput[];
  base?: string;
  includeUncommitted?: boolean;
  /** 成员完成后自动认领下一个可认领的 pending 任务（依赖已满足/无 owner） */
  autoClaim?: boolean;
  /** 可注入 git runner（测试；生产用 defaultTeamGitRunner） */
  git?: TeamGitRunner;
  /** 可注入 spawn 参数（测试；生产由 run.agent.state.model 决定） */
  spawnModel?: { provider: string; modelId: string } | null;
};

export type DelegateResult = {
  teamId: string;
  goal: string;
  members: { name: string; taskId: string; sessionId: string; branch?: string; status: TeamMemberStatus }[];
  warnings?: string[];
};

/** 一键拆活：建团队 + 任务 + 并行 spawn 成员。 */
export async function delegate(run: Running, input: DelegateInput): Promise<DelegateResult> {
  requireEligible(run);
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  if (tasks.length === 0) throw new TeamError("delegate requires at least one task.");
  if (tasks.length > MAX_DELEGATE_TASKS) {
    throw new TeamError(`A single delegate call can start at most ${MAX_DELEGATE_TASKS} teammates.`);
  }
  for (const task of tasks) {
    if (!String(task.subject ?? "").trim()) throw new TeamError("Every task needs a subject.");
  }
  if (activeTeam(run)) {
    throw new TeamError(
      "This conversation already has a team (active or paused). Use team status to inspect it; team resume to continue a paused team, or team done before delegating a new one.",
    );
  }
  // 项目归属是宿主信任面的硬前提：受管 worktree 只在受信项目根（或 kv workspace）
  // 里创建，任务会话的兜底目录（task-workspace/<sessionId>）不在其列。
  // 必须**在建任何团队资产之前**拦住——否则宿主 spawn 失败会留下「1 个任务、
  // 0 个成员」的幽灵团队面板（真机 2026-12-20 反馈）。
  if (!run.projectId) {
    throw new TeamError(
      "Agent teams need a project conversation: managed worktrees are only created inside trusted project workspaces. This session's workspace is a temporary task directory. Fix: add this folder as a project (projects → add folder), open a conversation in it, and delegate again. If the folder is not a git repository yet, run `git init` + an initial commit first.",
    );
  }
  const repo = await resolveTeamRepo(run, {
    ...(input.base ? { base: input.base } : {}),
    ...(input.includeUncommitted !== undefined ? { includeUncommitted: input.includeUncommitted } : {}),
    ...(input.git ? { git: input.git } : {}),
  });
  const warnings = [...repo.warnings];
  if (tasks.length < 2) {
    warnings.push(
      "只拆了一个任务：团队没有并行收益，Task 子代理或直接修改通常更省。",
    );
  }
  let team = createTeam({
    goal: input.goal,
    leadSessionId: run.sessionId,
    projectId: run.projectId,
    repoRoot: repo.repoRoot,
    isolation: repo.isolation,
    autoClaim: input.autoClaim === true,
    base: repo.isolation === "worktree" ? input.base?.trim() || "HEAD" : "snapshot",
    warnings,
  });
  if (repo.isolation === "copy") {
    // 快照基线落在团队目录里（随 team.json 一起被删除/管理）。
    try {
      prepareCopyWorkspace(repo.repoRoot, path.join(teamDirPath(team.teamId), "base"));
    } catch (error) {
      await deleteTeam(team.teamId).catch(() => undefined);
      throw new TeamError(
        `Could not snapshot the workspace for copy isolation: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  setTeamPromptState(run, team);
  broadcastTeamChanged(team, "created");
  const created: DelegateResult["members"] = [];
  try {
    for (const taskInput of tasks) {
      const name = allocateMemberName(team, taskInput.name);
      const task = await addTask(team.teamId, {
        subject: taskInput.subject,
        ...(taskInput.description ? { description: taskInput.description } : {}),
        owner: name,
      });
      team = readTeam(team.teamId)!;
      let member: TeamMember;
      try {
        member = await spawnMember(run, team, {
          name,
          task,
          base: input.base,
          includeUncommitted: input.includeUncommitted,
          spawnModel: input.spawnModel,
        });
      } catch (error) {
        // 部分成功时保留团队；失败的那条任务必须回到待开始/无人认领，
        // 不能留下 owner 指向一个不存在的成员。
        await patchTask(team.teamId, task.id, {
          status: "pending",
          owner: "",
          result: `Could not start teammate: ${
            error instanceof Error ? error.message : String(error)
          }`,
        }).catch(() => undefined);
        throw error;
      }
      team = readTeam(team.teamId)!;
      created.push({
        name: member.name,
        taskId: task.id,
        sessionId: member.sessionId,
        ...(member.branch ? { branch: member.branch } : {}),
        status: member.status,
      });
    }
  } catch (error) {
    // 已经启动的成员保留在团队里：部分成功比整体回滚更有用，队长能看到谁在跑。
    // 一个成员都没起来 = 什么都没发生（典型：宿主拒绝 worktree）：删掉团队目录，
    // 否则面板会留下「N 个任务、0 成员」的幽灵团队（真机反馈）。
    const latest = readTeam(team.teamId);
    if (!latest || latest.members.length === 0) {
      await deleteTeam(team.teamId).catch((err) => logErr("teams: rollback failed", err));
      setTeamPromptState(run, null);
      broadcastTeamChanged({ teamId: team.teamId, leadSessionId: run.sessionId }, "done");
    } else {
      setTeamPromptState(run, latest);
    }
    throw error;
  }
  team = readTeam(team.teamId)!;
  setTeamPromptState(run, team);
  broadcastTeamChanged(team, "updated");
  return {
    teamId: team.teamId,
    goal: team.goal,
    members: created,
    ...(team.warnings?.length ? { warnings: team.warnings } : {}),
  };
}

export type SpawnMemberInput = {
  name: string;
  /** 已有任务 id；与 subject 二选一 */
  taskId?: string;
  subject?: string;
  description?: string;
  base?: string;
  includeUncommitted?: boolean;
  /** 测试注入：null = 不带模型（继承）；undefined = 按 run 当前模型 */
  spawnModel?: { provider: string; modelId: string } | null;
};

async function spawnMember(
  run: Running,
  team: Team,
  input: SpawnMemberInput & { task: TeamTask },
): Promise<TeamMember> {
  assertTeamCapacity(team);
  const { task } = input;
  const worktreeName = `team-${team.teamId.replace(/^team-/, "").slice(0, 28)}-${input.name}`;
  const worktreeRequestId = `team-${team.teamId}-${input.name}-${task.id}`.slice(0, 150);
  const isCopy = team.isolation === "copy";
  const copyFrom = isCopy ? path.join(teamDirPath(team.teamId), "base") : undefined;
  const copyTo = isCopy ? path.join(teamDirPath(team.teamId), "members", input.name) : undefined;
  const worktree = {
    requestId: worktreeRequestId,
    projectId: team.projectId,
    repoRoot: team.repoRoot,
    base: isCopy ? "snapshot" : input.base?.trim() || team.base || "HEAD",
    includeUncommitted: !isCopy && input.includeUncommitted === true,
    name: worktreeName,
  };
  const result = await spawnTeammate(
    run,
    {
      requestId: worktreeRequestId,
      worktree,
      ...(isCopy ? { isolation: "copy" as const } : {}),
      ...(copyFrom && copyTo ? { copyFrom, copyTo } : {}),
      prompt: (created) =>
        buildTeammateBrief({
          team,
          memberName: input.name,
          task,
          worktreePath: created.worktree.path,
          ...(created.worktree.branch ? { branch: created.worktree.branch } : {}),
          ...(created.worktree.baseCommit ? { baseCommit: created.worktree.baseCommit } : {}),
        }),
      ...(input.spawnModel !== undefined
        ? input.spawnModel
          ? { model: input.spawnModel }
          : {}
        : run.agent.state.model
          ? {
              model: {
                provider: run.agent.state.model.provider,
                modelId: run.agent.state.model.id,
              },
            }
          : {}),
      onOutcome: (outcome) => {
        void settleMemberByOutcome(run, team.teamId, input.name, outcome, worktreeRequestId).catch(
          (error) => logErr("teams: settle member failed", error),
        );
      },
    },
    worktreeRequestId,
  );
  if (result.admission === "rejected" || !result.sessionId) {
    if (result.sessionId) {
      const bridge = getSessionControlBridge();
      if (bridge?.discardTeammateSession) {
        await bridge
          .discardTeammateSession({
            sessionId: result.sessionId,
            ...(result.threadId ? { threadId: result.threadId } : {}),
            ...(result.worktree?.id ? { worktreeId: result.worktree.id } : {}),
            ...(isCopy && result.worktree?.path ? { copyPath: result.worktree.path } : {}),
          })
          .catch((error) => logErr("teams: discard rejected teammate failed", error));
      }
    }
    throw new TeamError(
      `Teammate "${input.name}" could not start: ${result.reason ?? "target conversation rejected the prompt"}`,
    );
  }
  const member = await addMember(team.teamId, {
    name: input.name,
    sessionId: result.sessionId,
    ...(result.threadId ? { threadId: result.threadId } : {}),
    requestId: result.requestId,
    taskId: task.id,
    status: "running",
    worktreeId: result.worktree?.id ?? "",
    worktreePath: result.worktree?.path ?? copyTo ?? "",
    ...(result.worktree?.branch ? { branch: result.worktree.branch } : {}),
    ...(result.worktree?.baseCommit ? { baseCommit: result.worktree.baseCommit } : {}),
    startedAt: new Date().toISOString(),
  });
  await patchTask(team.teamId, task.id, { status: "in_progress", owner: input.name });
  const fresh = readTeam(team.teamId)!;
  broadcastTeamChanged(fresh, "member");
  setTeamPromptState(run, fresh);
  return member;
}

export async function spawnTeammateForTask(
  run: Running,
  input: SpawnMemberInput,
): Promise<{ teamId: string; member: TeamMember; task: TeamTask }> {
  requireEligible(run);
  let team = getTeam(run);
  if (team.status === "paused") {
    throw new TeamError(
      `Team ${team.teamId} is paused. Resume it (team resume) before spawning more teammates.`,
    );
  }
  assertTeamCapacity(team, 1);
  if (team.members.some((member) => member.name === input.name)) {
    throw new TeamError(`Teammate "${input.name}" already exists in this team.`);
  }
  let task: TeamTask;
  if (input.taskId) {
    task = taskOrThrow(team, input.taskId);
    if (task.owner && task.owner !== input.name) {
      throw new TeamError(`Task #${task.id} is already owned by ${task.owner}.`);
    }
    if (task.status === "completed") throw new TeamError(`Task #${task.id} is already completed.`);
    const blocked = unresolvedDependencies(team, task);
    if (blocked.length) {
      throw new TeamError(
        `Task #${task.id} is blocked by ${blocked.map((id) => `#${id}`).join(", ")}; complete dependencies first.`,
      );
    }
  } else {
    task = await addTask(team.teamId, {
      subject: input.subject ?? "",
      ...(input.description ? { description: input.description } : {}),
      owner: input.name,
    });
    team = readTeam(team.teamId)!;
  }
  let member: TeamMember;
  try {
    member = await spawnMember(run, team, { ...input, task });
  } catch (error) {
    await patchTask(team.teamId, task.id, {
      status: "pending",
      owner: "",
      result: `Could not start teammate: ${
        error instanceof Error ? error.message : String(error)
      }`,
    }).catch(() => undefined);
    throw error;
  }
  team = readTeam(team.teamId)!;
  setTeamPromptState(run, team);
  const freshTask = team.tasks.find((item) => item.id === task.id) ?? task;
  return { teamId: team.teamId, member, task: freshTask };
}

/** 成员 settle 回调：写终态/报告，任务完成时收口。用户 Stop 的终态不被覆盖。
 *  requestId 必须匹配成员当前的派发操作：旧操作（排队消息之前的一轮、Stop/Pause
 *  后的迟到 outcome）不能把已被新操作接管的成员写成终态。 */
async function settleMemberByOutcome(
  run: Running,
  teamId: string,
  name: string,
  outcome: SessionPromptOutcome,
  requestId: string,
): Promise<void> {
  const team = readTeam(teamId);
  if (!team) return;
  const member = team.members.find((item) => item.name === name);
  if (!member || outcome.steered) return;
  if (
    member.status === "stopped" ||
    member.status === "paused" ||
    member.status === "completed" ||
    member.status === "interrupted"
  ) {
    if (pendingUrgentByMember.get(member.sessionId)?.requestId === requestId) {
      pendingUrgentByMember.delete(member.sessionId);
    }
    return;
  }
  const pendingUrgent = pendingUrgentFor(teamId, member);
  if (pendingUrgent) {
    if (pendingUrgent.requestId === requestId) {
      pendingUrgentByMember.delete(member.sessionId);
    } else if (member.requestId === requestId) {
      // 旧活跃轮结束，但 urgent 消息没有并入、已回落队列排队：把成员对账到
      // 新操作上继续等，不能在这里把成员提前标 completed。
      await patchMember(teamId, name, { requestId: pendingUrgent.requestId }).catch(
        (error) => logErr("teams: switch member requestId to urgent fallback failed", error),
      );
      return;
    } else {
      return;
    }
  } else if (member.requestId !== requestId) {
    return;
  }
  const stopped = !outcome.ok && STOPPED_ERROR_RE.test(outcome.errorText ?? "");
  const status: TeamMemberStatus = outcome.ok ? "completed" : stopped ? "stopped" : "failed";
  const report = sanitizeReport(sessionLastAssistantText(member.sessionId));
  await patchMember(teamId, name, {
    status,
    completedAt: new Date().toISOString(),
    ...(report ? { report } : {}),
    ...(outcome.ok || stopped
      ? {}
      : { error: outcome.errorText ?? "teammate turn failed" }),
  });
  if (member.taskId) {
    const task = readTeam(teamId)?.tasks.find((item) => item.id === member.taskId);
    if (task && task.status !== "completed") {
      // 失败/停止的任务回到 pending：队长看得到原因，可重新指派或续聊重试
      const reason = outcome.ok
        ? undefined
        : stopped
          ? "Stopped; reassign or resume the teammate."
          : outcome.errorText ?? "teammate turn failed";
      await patchTask(teamId, task.id, outcome.ok
        ? { status: "completed", result: sanitizeReport(report) }
        : {
            status: "pending",
            owner: "",
            result: sanitizeReport(reason ?? "Stopped; reassign or resume the teammate."),
          }).catch(() => undefined);
    }
  }
  const fresh = readTeam(teamId);
  if (fresh) {
    if (outcome.ok) {
      const claimed = await tryAutoClaimForMember(run, fresh, name).catch((error) => {
        logErr("teams: auto-claim failed", error);
        return false;
      });
      if (claimed) return;
    }
    broadcastTeamChanged(fresh, "member");
    refreshLeaderPrompt(fresh, run);
  }
}

/* ------------------------------- status/wait ------------------------------- */

export type TeamStatusResult = {
  team: Team;
  members: Array<{
    name: string;
    status: TeamMemberStatus;
    taskId?: string;
    branch?: string;
    report?: string;
    error?: string;
  }>;
};

export async function teamStatus(run: Running, teamId?: string): Promise<TeamStatusResult> {
  requireEligible(run);
  let team = getTeam(run, teamId);
  team = await refreshTeamState(run, team);
  return {
    team,
    members: team.members.map((member) => ({
      name: member.name,
      status: member.status,
      ...(member.taskId ? { taskId: member.taskId } : {}),
      ...(member.branch ? { branch: member.branch } : {}),
      ...(member.report ? { report: excerpt(member.report, REPORT_EXCERPT_CHARS) } : {}),
      ...(member.error ? { error: member.error } : {}),
    })),
  };
}

export type TeamWaitResult = {
  teamId: string;
  status: "completed" | "timed_out" | "cancelled" | "unknown";
  members: Array<{
    name: string;
    status: TeamMemberStatus;
    report?: string;
    error?: string;
  }>;
};

export async function teamWait(
  run: Running,
  input: { teamId?: string; members?: string[]; mode?: "any" | "all"; timeoutMs?: number },
  signal?: AbortSignal,
): Promise<TeamWaitResult> {
  requireEligible(run);
  let team = await refreshTeamState(run, getTeam(run, input.teamId));
  const wanted = input.members?.length
    ? team.members.filter((member) => input.members!.includes(member.name))
    : team.members.filter((member) => ACTIVE_MEMBER_STATUSES.has(member.status));
  if (input.members?.length && wanted.length !== input.members.length) {
    const known = new Set(team.members.map((member) => member.name));
    const missing = input.members.filter((name) => !known.has(name));
    throw new TeamError(`Unknown teammates: ${missing.join(", ")}`);
  }
  // 没有活跃成员时不要退回“等所有成员”：paused/idle/settled 成员永远等不到
  // 操作终态，只会把 wait 拖到超时。直接返回当前盘面。
  const targets = wanted;
  if (targets.length === 0) {
    return {
      teamId: team.teamId,
      status: "completed",
      members: team.members.map((member) => ({
        name: member.name,
        status: member.status,
        ...(member.report ? { report: excerpt(member.report, REPORT_EXCERPT_CHARS) } : {}),
        ...(member.error ? { error: member.error } : {}),
      })),
    };
  }
  const timeoutMs = Math.min(
    Math.max(Number.isFinite(input.timeoutMs) ? Number(input.timeoutMs) : DEFAULT_WAIT_MS, 0),
    MAX_WAIT_MS,
  );
  const mode = input.mode === "any" ? "any" : "all";
  // 优先走 session-control 的 wait：它能消费终态报告、避免与自动回投重复。
  const operations = targets
    .map((member) => ({
      sessionId: member.sessionId,
      requestId: pendingUrgentFor(team.teamId, member)?.requestId ?? member.requestId,
    }))
    .filter((op): op is { sessionId: string; requestId: string } => Boolean(op.requestId));
  const allKnown =
    operations.length === targets.length &&
    operations.every(
      (op) => sessionOperationSnapshot(run.sessionId, op.sessionId, op.requestId) !== undefined,
    );
  if (allKnown) {
    const result = await waitForOperations(
      run,
      { operations, mode, timeoutMs },
      signal,
    );
    team = readTeam(team.teamId) ?? team;
    const bySession = new Map(result.operations.map((op) => [op.sessionId, op]));
    const targetNames = new Set(targets.map((item) => item.name));
    return {
      teamId: team.teamId,
      status: result.status,
      // 返回完整成员盘面（等待目标用操作终态，其余用当前成员状态/报告），
      // 避免队长只看得到活跃成员、拿不到已完成成员的最终正文。
      members: team.members.map((member) => {
        const op = targetNames.has(member.name) ? bySession.get(member.sessionId) : undefined;
        const status =
          op?.status === "completed"
            ? "completed"
            : op?.status === "failed"
              ? "failed"
              : op?.status === "interrupted"
                ? "interrupted"
                : op?.status === "needs_attention"
                  ? "needs_attention"
                  : member.status;
        const report = op?.finalText
          ? excerpt(op.finalText, REPORT_EXCERPT_CHARS)
          : excerpt(member.report, REPORT_EXCERPT_CHARS);
        return {
          name: member.name,
          status,
          ...(report ? { report } : {}),
          ...(op?.reason ? { error: op.reason } : member.error ? { error: member.error } : {}),
        };
      }),
    };
  }
  // 冷会话/重启后没有操作登记：轮询实时状态兜底（不消费任何东西）。
  const startedAt = Date.now();
  for (;;) {
    team = await refreshTeamState(run, readTeam(team.teamId) ?? team);
    const states = targets.map((member) => {
      const fresh = team.members.find((item) => item.name === member.name) ?? member;
      return { member: fresh, status: fresh.status };
    });
    const statusByTarget = new Map(states.map((state) => [state.member.name, state.status]));
    const memberRows = () =>
      team.members.map((member) => {
        const status = statusByTarget.get(member.name) ?? member.status;
        return {
          name: member.name,
          status,
          ...(member.report ? { report: excerpt(member.report, REPORT_EXCERPT_CHARS) } : {}),
          ...(member.error ? { error: member.error } : {}),
        };
      });
    const satisfied =
      mode === "any"
        ? states.some((state) => SETTLED_MEMBER_STATUSES.has(state.status))
        : states.every((state) => SETTLED_MEMBER_STATUSES.has(state.status));
    if (satisfied) {
      return {
        teamId: team.teamId,
        status: "completed",
        members: memberRows(),
      };
    }
    if (signal?.aborted) {
      return {
        teamId: team.teamId,
        status: "cancelled",
        members: memberRows(),
      };
    }
    if (timeoutMs === 0 || Date.now() - startedAt >= timeoutMs) {
      return {
        teamId: team.teamId,
        status: "timed_out",
        members: memberRows(),
      };
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 500);
      timer.unref?.();
    });
  }
}

/* -------------------------------- message -------------------------------- */

export async function teamMessage(
  run: Running,
  input: { teamId?: string; member: string; text: string; urgent?: boolean },
): Promise<{ teamId: string; member: string; requestId: string; delivery: string }> {
  requireEligible(run);
  let team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.status === "paused") {
    throw new TeamError(
      `Team ${team.teamId} is paused. Resume it (team resume) before sending messages, or retry a specific member.`,
    );
  }
  const target = memberOrThrow(team, input.member);
  if (target.status === "needs_attention") {
    throw new TeamError(
      `Teammate "${target.name}" is waiting for the user's approval or answer. Open its session or the Inbox; the leader cannot message past that interaction.`,
    );
  }
  await assertMemberWorkspace(team, target);
  const wasRunning = target.status === "running" || target.status === "starting";
  const text = neutralizeTeamMarkers(input.text).trim();
  if (!text) throw new TeamError("message text must not be empty");
  const prompt = `[team ${team.teamId}] ${text}`;
  const requestId = `team-msg-${randomUUID()}`;
  const urgentFallback = input.urgent === true && wasRunning;
  clearPendingUrgent(target.sessionId);
  if (urgentFallback) {
    pendingUrgentByMember.set(target.sessionId, {
      teamId: team.teamId,
      memberName: target.name,
      requestId,
    });
  }
  const clearUrgent = () => {
    if (pendingUrgentByMember.get(target.sessionId)?.requestId === requestId) {
      pendingUrgentByMember.delete(target.sessionId);
    }
  };
  let result: Awaited<ReturnType<typeof sendToSession>>;
  try {
    result = await sendToSession(
      run,
      {
        sessionId: target.sessionId,
        prompt,
        ...(input.urgent === true ? { urgent: true } : {}),
      },
      requestId,
      {
        // 团队已有自己的 4 人并发上限：普通排队消息不能再被 session-control 的
        // 4 个在飞操作上限挡住（满编 4 人运行时给成员发消息会必失败）。
        skipCapacity: true,
        track: input.urgent !== true,
        onOutcome: (outcome) => {
          if (outcome.steered) {
            clearUrgent();
            return;
          }
          void settleMemberByOutcome(run, team.teamId, target.name, outcome, requestId).catch(
            (error) => logErr("teams: settle message outcome failed", error),
          );
        },
      },
    );
  } catch (error) {
    clearUrgent();
    throw error;
  }
  if (result.admission === "rejected") {
    clearUrgent();
    // 投递失败不能把成员/任务改成 failed：上一轮状态仍然有效。把原因抛给
    // UI/模型，让它们 toast 或换方式；不要静默返回 delivery:none。
    throw new TeamError(
      `Could not deliver message to "${target.name}": ${
        result.reason ?? "target conversation rejected the prompt"
      }`,
    );
  }
  await patchMember(team.teamId, target.name, {
    status: "running",
    // 新消息就是新的一轮：清掉上一轮的错误/完成时间/旧活动，别让“运行中”
    // 还挂着上一轮的红色错误或被冻住的用时。
    error: undefined,
    completedAt: undefined,
    activity: undefined,
    // urgent 不登记可等待操作：并入活跃轮时原 requestId 仍是本轮身份（保留）；
    // 空闲时被拉起的新轮虽然没有操作登记，也记下 requestId 以便 outcome 对账
    // （wait 会自动退回轮询实时状态）。
    ...(input.urgent !== true || !wasRunning ? { requestId: result.requestId } : {}),
  });
  if (target.taskId) {
    const task = team.tasks.find((item) => item.id === target.taskId);
    if (task && (task.status !== "in_progress" || task.owner !== target.name)) {
      // 跟进消息会把已完成/待开始/失败后收回的任务重新拉回执行态
      await patchTask(team.teamId, task.id, {
        status: "in_progress",
        owner: target.name,
        ...(task.status === "completed" ? { result: "" } : {}),
      }).catch(() => undefined);
    }
  }
  team = readTeam(team.teamId)!;
  broadcastTeamChanged(team, "member");
  setTeamPromptState(run, team);
  return {
    teamId: team.teamId,
    member: target.name,
    requestId: result.requestId,
    delivery: result.delivery,
  };
}

/* ------------------------------ pause/resume ------------------------------ */

/** 暂停团队：中止仍在跑的成员轮次（历史保留），团队置 paused。
 *  与 teamStop 的差别：任务不回 pending，成员状态记 paused，resume 可续。 */
export async function teamPause(
  run: Running,
  input: { teamId?: string } = {},
): Promise<{ teamId: string; paused: string[] }> {
  requireEligible(run);
  let team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.status === "paused") {
    return { teamId: team.teamId, paused: [] };
  }
  const bridge = getSessionControlBridge();
  const paused: string[] = [];
  for (const member of team.members) {
    if (!ACTIVE_MEMBER_STATUSES.has(member.status)) continue;
    clearPendingUrgent(member.sessionId);
    if (member.threadId) bridge?.abort(member.sessionId, member.threadId);
    await patchMember(team.teamId, member.name, {
      status: "paused",
      activity: undefined,
    });
    paused.push(member.name);
  }
  team = await updateTeam(team.teamId, (draft) => {
    draft.status = "paused";
  });
  broadcastTeamChanged(team, "updated");
  setTeamPromptState(run, team);
  return { teamId: team.teamId, paused };
}

/** 给一个成员发"继续"指令（resume/retry 共用）：会话历史还在，让它从断点继续。
 *  返回 false 表示任务已完成、没有需要续跑的（成员状态不动）。 */
async function resumeMember(
  run: Running,
  team: Team,
  member: TeamMember,
): Promise<boolean> {
  clearPendingUrgent(member.sessionId);
  await assertMemberWorkspace(team, member);
  const task = member.taskId
    ? team.tasks.find((item) => item.id === member.taskId)
    : undefined;
  if (task?.status === "completed") return false;
  const previousTask = task
    ? { status: task.status, owner: task.owner, result: task.result }
    : undefined;
  const rollbackTask = async (): Promise<void> => {
    if (!task || !previousTask) return;
    await patchTask(team.teamId, task.id, {
      status: previousTask.status,
      owner: previousTask.owner ?? "",
      result: previousTask.result ?? "",
    }).catch(() => undefined);
  };
  if (task) {
    // 失败/停止时任务可能被置回 pending 并清空 owner；继续时恢复归属
    await patchTask(team.teamId, task.id, {
      status: "in_progress",
      owner: member.name,
    }).catch(() => undefined);
  }
  const requestId = `team-resume-${randomUUID()}`;
  const prompt = [
    `[team ${team.teamId}] Continue your assigned task${task ? ` #${task.id} (${task.subject})` : ""} from where you stopped.`,
    "Your worktree and conversation history are intact. Finish the remaining work, run the relevant checks, and report the result in the same format as before.",
  ].join(" ");
  let result;
  try {
    result = await sendToSession(
      run,
      { sessionId: member.sessionId, prompt },
      requestId,
      {
        // 重试/恢复的旧操作可能还在收尾（abort 异步），不能因 4 个在飞操作上限拒绝新的续跑。
        skipCapacity: true,
        onOutcome: (outcome) => {
          void settleMemberByOutcome(run, team.teamId, member.name, outcome, requestId).catch(
            (error) => logErr("teams: settle resumed member failed", error),
          );
        },
      },
    );
  } catch (error) {
    await rollbackTask();
    throw error;
  }
  if (result.admission === "rejected") {
    await rollbackTask();
    throw new TeamError(
      `Cannot resume teammate "${member.name}": ${result.reason ?? "target rejected the prompt"}`,
    );
  }
  await patchMember(team.teamId, member.name, {
    status: "running",
    requestId: result.requestId,
    error: undefined,
    completedAt: undefined,
    activity: undefined,
  });
  return true;
}

/** 继续团队：paused → active，并给所有未完成成员发延续指令。 */
export async function teamResume(
  run: Running,
  input: { teamId?: string } = {},
): Promise<{ teamId: string; resumed: string[]; failed: string[] }> {
  requireEligible(run);
  let team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  team = await updateTeam(team.teamId, (draft) => {
    draft.status = "active";
  });
  const resumed: string[] = [];
  const failed: string[] = [];
  for (const member of [...team.members]) {
    if (!RESUMABLE_MEMBER_STATUSES.has(member.status)) continue;
    try {
      if (await resumeMember(run, team, member)) resumed.push(member.name);
    } catch (error) {
      // 单个成员投递失败不能拖垮其余人的恢复：记在成员上，继续恢复其余成员。
      const message = error instanceof Error ? error.message : String(error);
      failed.push(member.name);
      await patchMember(team.teamId, member.name, { error: message }).catch(() => undefined);
    }
  }
  team = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(team, "updated");
  setTeamPromptState(run, team);
  return { teamId: team.teamId, resumed, failed };
}

/** 重试单个失败/停止/暂停的成员（不改变团队整体状态）。 */
export async function teamRetryMember(
  run: Running,
  input: { teamId?: string; member: string },
): Promise<{ teamId: string; member: string }> {
  requireEligible(run);
  const team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  const member = memberOrThrow(team, input.member);
  if (member.status === "needs_attention") {
    throw new TeamError(
      `Teammate "${member.name}" is waiting for the user's approval or answer. Open its session or the Inbox; retry would discard that interaction.`,
    );
  }
  if (!RESUMABLE_MEMBER_STATUSES.has(member.status)) {
    throw new TeamError(
      `Teammate "${member.name}" is ${member.status}; only paused/failed/stopped/interrupted members can be retried.`,
    );
  }
  const currentTask = member.taskId
    ? team.tasks.find((item) => item.id === member.taskId)
    : undefined;
  if (currentTask?.status === "completed") {
    throw new TeamError(
      `Teammate "${member.name}" has no unfinished task to retry (its task is already completed).`,
    );
  }
  if (member.threadId) getSessionControlBridge()?.abort(member.sessionId, member.threadId);
  if (!(await resumeMember(run, team, member))) {
    throw new TeamError(
      `Teammate "${member.name}" has no unfinished task to retry (its task is already completed).`,
    );
  }
  const fresh = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(fresh, "member");
  setTeamPromptState(run, fresh);
  return { teamId: team.teamId, member: member.name };
}

/* ---------------------------------- stop ---------------------------------- */

/** 团队结束/全部停止：所有未完成任务回到 pending，清 owner 并写明原因。 */
async function resetUnfinishedTasks(
  teamId: string,
  reason: string,
  overwriteResult = false,
): Promise<Team> {
  return updateTeam(teamId, (draft) => {
    for (const task of draft.tasks) {
      if (task.status === "completed") continue;
      const hadOwner = Boolean(task.owner);
      const wasRunning = task.status === "in_progress";
      task.status = "pending";
      delete task.owner;
      if (overwriteResult || wasRunning || hadOwner || !task.result) {
        task.result = sanitizeReport(reason);
      }
      task.updatedAt = new Date().toISOString();
    }
  });
}

export async function teamStop(
  run: Running,
  input: { teamId?: string; member?: string },
): Promise<{ teamId: string; stopped: string[] }> {
  requireEligible(run);
  let team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  const explicitTarget = input.member ? memberOrThrow(team, input.member) : undefined;
  if (
    explicitTarget &&
    (explicitTarget.status === "completed" ||
      explicitTarget.status === "stopped" ||
      explicitTarget.status === "failed" ||
      explicitTarget.status === "interrupted")
  ) {
    throw new TeamError(
      `Teammate "${explicitTarget.name}" is ${explicitTarget.status}; nothing to stop.`,
    );
  }
  const targets = explicitTarget
    ? [explicitTarget]
    : team.members.filter(
        (member) => ACTIVE_MEMBER_STATUSES.has(member.status) || member.status === "paused",
      );
  const bridge = getSessionControlBridge();
  const stopped: string[] = [];
  for (const member of targets) {
    clearPendingUrgent(member.sessionId);
    if (member.threadId) bridge?.abort(member.sessionId, member.threadId);
    await patchMember(team.teamId, member.name, {
      status: "stopped",
      completedAt: new Date().toISOString(),
    });
    if (member.taskId) {
      const task = team.tasks.find((item) => item.id === member.taskId);
      if (task && task.status !== "completed") {
        await patchTask(team.teamId, task.id, {
          status: "pending",
          owner: "",
          result: "Stopped by the team leader; reassign or resume the teammate.",
        }).catch(() => undefined);
      }
    }
    stopped.push(member.name);
  }
  if (!input.member) {
    await resetUnfinishedTasks(
      team.teamId,
      "Stopped by the team leader; reassign or resume the teammate.",
    );
  }
  team = readTeam(team.teamId)!;
  broadcastTeamChanged(team, "member");
  setTeamPromptState(run, team);
  return { teamId: team.teamId, stopped };
}

/* -------------------------------- accept -------------------------------- */

export type AcceptResult = {
  teamId: string;
  accepted: Array<{
    member: string;
    commit?: string;
    hadChanges: boolean;
    diff: TeamDiffSummary;
  }>;
};

export async function teamAccept(
  run: Running,
  input: { teamId?: string; member?: string; force?: boolean },
  git?: TeamGitRunner,
): Promise<AcceptResult> {
  requireEligible(run);
  let team = await refreshTeamState(run, getTeam(run, input.teamId));
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.status === "paused") {
    throw new TeamError(`Team ${team.teamId} is paused. Resume it before accepting members.`);
  }
  const targets = input.member
    ? [memberOrThrow(team, input.member)]
    : team.members.filter((member) => member.status === "completed" && !member.acceptedAt);
  if (targets.length === 0) {
    throw new TeamError(
      "No completed teammate to accept. Wait for one to finish (team wait) or pass member explicitly.",
    );
  }
  const accepted: AcceptResult["accepted"] = [];
  for (const member of targets) {
    await assertMemberWorkspace(team, member);
    if (member.mergedAt) {
      throw new TeamError(
        `Teammate "${member.name}" is already merged; changes after merge need a new team or manual commit.`,
      );
    }
    if (member.status !== "completed") {
      if (input.force !== true) {
        throw new TeamError(
          `Teammate "${member.name}" is ${member.status}, not completed. Use team wait or force=true only after inspecting it.`,
        );
      }
      if (ACTIVE_MEMBER_STATUSES.has(member.status)) {
        // force 不能对还在跑的成员提交：成员仍在写 worktree，git add -A 会把
        // 半成品提交甚至与写盘交错。必须先等它结束/停止，再验收修补。
        throw new TeamError(
          `Teammate "${member.name}" is still ${member.status}; wait for it to finish or stop it before accepting.`,
        );
      }
    }
    const task = member.taskId ? team.tasks.find((item) => item.id === member.taskId) : undefined;
    const subject = task ? `#${task.id} ${task.subject}` : member.name;
    const message = `team(${team.teamId}): ${subject}`;
    let commit: string | undefined;
    let hadChanges = false;
    let diff: TeamDiffSummary;
    if (team.isolation === "copy") {
      const baseDir = path.join(teamDirPath(team.teamId), "base");
      diff = member.worktreePath
        ? copyDiffSummary(baseDir, copyMemberDir(team, member))
        : { files: 0, added: 0, removed: 0 };
      hadChanges = diff.files > 0;
    } else {
      if (member.worktreePath) {
        try {
          const result = await commitWorktreeChanges(member.worktreePath, message, git);
          hadChanges = result.hadChanges;
          commit = result.commit;
        } catch (error) {
          throw new TeamError(
            `Failed to commit teammate "${member.name}" changes: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      diff = member.worktreePath
        ? await diffSummary(member.worktreePath, member.baseCommit, git).catch((error) => ({
            files: 0,
            added: 0,
            removed: 0,
            error: error instanceof Error ? error.message : String(error),
          }))
        : { files: 0, added: 0, removed: 0 };
    }
    await patchMember(team.teamId, member.name, {
      acceptedAt: new Date().toISOString(),
      ...(commit ? { commit } : {}),
      diff,
    });
    team = readTeam(team.teamId) ?? team;
    if (member.taskId) {
      const report = sanitizeReport(
        member.report ?? sessionLastAssistantText(member.sessionId),
      );
      await patchTask(team.teamId, member.taskId, {
        status: "completed",
        ...(report ? { result: report } : {}),
      }).catch(() => undefined);
    }
    accepted.push({ member: member.name, ...(commit ? { commit } : {}), hadChanges, diff });
  }
  team = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(team, "accepted");
  setTeamPromptState(run, team);
  return { teamId: team.teamId, accepted };
}

/* --------------------------------- merge --------------------------------- */

export type MergeResult = TeamMergeState & {
  teamId: string;
  planned: Array<{ member: string; branch: string }>;
};

export async function teamMerge(
  run: Running,
  input: {
    teamId?: string;
    members?: string[];
    dryRun?: boolean;
    conflictStrategy?: "abort" | "ours" | "theirs";
  },
  git?: TeamGitRunner,
): Promise<MergeResult> {
  requireEligible(run);
  let team = await refreshTeamState(run, getTeam(run, input.teamId));
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.status === "paused") {
    throw new TeamError(`Team ${team.teamId} is paused. Resume it before merging.`);
  }
  const explicit = input.members?.length ? new Set(input.members) : null;
  if (explicit) {
    const known = new Set(team.members.map((member) => member.name));
    const unknown = [...explicit].filter((name) => !known.has(name));
    if (unknown.length) {
      throw new TeamError(`Unknown teammates: ${unknown.join(", ")}`);
    }
    const alreadyMerged = team.members
      .filter((member) => explicit.has(member.name) && member.mergedAt)
      .map((member) => member.name);
    if (alreadyMerged.length) {
      throw new TeamError(`Already merged: ${alreadyMerged.join(", ")}. Nothing to do.`);
    }
    const notAccepted = team.members
      .filter((member) => explicit.has(member.name) && !member.acceptedAt)
      .map((member) => member.name);
    if (notAccepted.length) {
      throw new TeamError(
        `Not accepted yet: ${notAccepted.join(", ")}. Run team accept first — merge only consumes accepted member branches.`,
      );
    }
  }
  const targets = team.members.filter((member) => {
    if (explicit) return explicit.has(member.name) && !member.mergedAt;
    return Boolean(member.acceptedAt) && !member.mergedAt;
  });
  if (targets.length === 0) {
    throw new TeamError(
      "No accepted teammate to merge. Run team accept first (and check team status).",
    );
  }
  const conflictStrategy = input.conflictStrategy ?? "abort";
  for (const member of targets) {
    await assertMemberWorkspace(team, member);
  }
  const persistMerge = async (result: TeamMergeState): Promise<Team> => {
    const updated = await updateTeam(team.teamId, (draft) => {
      // 部分成功（前序分支/成员已合并、后续冲突/失败）也要回填已合并成员：
      // 否则它们在面板里仍显示未合并，重试 merge 时还会被再次当成待合并分支。
      const cumulative = new Map<string, NonNullable<TeamMergeState["merged"]>[number]>();
      for (const entry of draft.merge?.merged ?? []) cumulative.set(entry.member, entry);
      for (const entry of result.merged ?? []) cumulative.set(entry.member, entry);
      draft.merge = { ...result, merged: [...cumulative.values()] };
      const mergedNames = new Set(cumulative.keys());
      const now = new Date().toISOString();
      for (const member of draft.members) {
        if (mergedNames.has(member.name) && !member.mergedAt) member.mergedAt = now;
      }
    });
    broadcastTeamChanged(updated, "merged");
    setTeamPromptState(run, updated);
    return updated;
  };

  if (team.isolation === "copy") {
    const planned = targets.map((member) => ({ member: member.name, branch: "snapshot" }));
    if (input.dryRun === true) {
      if (!existsSync(team.repoRoot) || !statSync(team.repoRoot).isDirectory()) {
        throw new TeamError(`Target workspace directory not found: ${team.repoRoot}`);
      }
      return {
        teamId: team.teamId,
        status: "idle",
        targetBranch: "workspace",
        merged: [],
        planned,
        updatedAt: new Date().toISOString(),
      };
    }
    const baseDir = path.join(teamDirPath(team.teamId), "base");
    const merged: NonNullable<TeamMergeState["merged"]> = [];
    let conflicts: string[] = [];
    let resolvedConflicts: string[] = [];
    let error: string | undefined;
    for (const member of targets) {
      if (!member.worktreePath) continue;
      const applied = applyCopySnapshot({
        baseDir,
        memberDir: copyMemberDir(team, member),
        targetDir: team.repoRoot,
        ...(conflictStrategy !== "abort" ? { strategy: conflictStrategy } : {}),
      });
      if (applied.resolved?.length) resolvedConflicts.push(...applied.resolved);
      if (applied.status === "conflict") {
        conflicts = applied.conflicts ?? [];
        error =
          `主工作区在基线后也改动了冲突文件，未覆盖：${conflicts.join(", ") || "(unknown)"}`;
        break;
      }
      merged.push({ member: member.name });
    }
    const result: TeamMergeState = {
      status: conflicts.length || error ? "conflict" : "merged",
      targetBranch: "workspace",
      merged,
      ...(conflicts.length ? { conflicts } : {}),
      ...(resolvedConflicts.length ? { resolvedConflicts: [...new Set(resolvedConflicts)] } : {}),
      ...(error ? { error } : {}),
      ...(conflictStrategy !== "abort" ? { conflictStrategy } : {}),
      updatedAt: new Date().toISOString(),
    };
    team = await persistMerge(result);
    return { ...result, teamId: team.teamId, planned };
  }
  const branches: { member: string; branch: string; commit?: string }[] = [];
  for (const member of targets) {
    const branch =
      member.branch ??
      (member.worktreePath ? await currentBranch(member.worktreePath, git) : null);
    if (!branch) throw new TeamError(`Cannot resolve the branch for teammate "${member.name}".`);
    branches.push({ member: member.name, branch, ...(member.commit ? { commit: member.commit } : {}) });
  }
  if (input.dryRun === true) {
    // 团队资产记录的是创建时的仓库根；不要用队长当前 cwd（可能已切到子目录/
    // 另一个目录），否则会 merge 到错误的仓库。
    const pre = await preflightMerge(team.repoRoot, git);
    return {
      teamId: team.teamId,
      status: "idle",
      targetBranch: pre.targetBranch,
      merged: [],
      planned: branches,
      updatedAt: new Date().toISOString(),
    };
  }
  const result = await mergeBranches({
    targetCwd: team.repoRoot,
    branches,
    ...(conflictStrategy !== "abort" ? { strategy: conflictStrategy } : {}),
    ...(git ? { git } : {}),
  });
  team = await persistMerge(result);
  return { ...result, teamId: team.teamId, planned: branches };
}

/* -------------------------------- summary -------------------------------- */

export function formatTeamSummary(team: Team): string {
  const lines: string[] = [];
  lines.push(`Team ${team.teamId} (${team.status})`);
  lines.push(`Goal: ${team.goal}`);
  lines.push(
    `Repo: ${team.repoRoot}${team.base ? ` @ ${team.base}` : ""}${
      team.isolation === "copy" ? " · isolation=copy (非 Git 目录快照)" : ""
    }${team.autoClaim ? " · autoClaim" : ""}`,
  );
  lines.push("");
  lines.push("Members:");
  if (team.members.length === 0) lines.push("- (none)");
  for (const member of team.members) {
    const task = team.tasks.find((item) => item.id === member.taskId);
    const diff = member.diff
      ? ` · ${member.diff.files} files +${member.diff.added}/-${member.diff.removed}`
      : "";
    lines.push(
      `- ${member.name} [${member.status}]${task ? ` · #${task.id} ${task.subject}` : ""}${
        member.branch ? ` · ${member.branch}` : ""
      }${diff}${member.acceptedAt ? " · accepted" : ""}${member.mergedAt ? " · merged" : ""}${
        member.prUrl ? ` · PR ${member.prUrl}` : ""
      }`,
    );
    const report = excerpt(member.report, SUMMARY_REPORT_CHARS);
    if (report) {
      lines.push(
        ...report
          .split("\n")
          .slice(0, 24)
          .map((line) => `    ${line}`),
      );
    }
    if (member.error) lines.push(`    error: ${excerpt(member.error, 400)}`);
  }
  lines.push("");
  lines.push("Tasks:");
  if (team.tasks.length === 0) lines.push("- (none)");
  for (const task of team.tasks) {
    const deps = task.dependsOn?.length
      ? ` deps=${task.dependsOn.map((id) => `#${id}`).join(",")}`
      : "";
    lines.push(
      `- #${task.id} [${task.status}]${task.owner ? ` @${task.owner}` : ""} ${task.subject}${deps}`,
    );
  }
  if (team.merge) {
    lines.push("");
    lines.push(
      `Merge: ${team.merge.status}${
        team.merge.targetBranch ? ` -> ${team.merge.targetBranch}` : ""
      }`,
    );
    for (const entry of team.merge.merged ?? []) {
      lines.push(`- merged ${entry.member}${entry.commit ? ` @ ${entry.commit.slice(0, 8)}` : ""}`);
    }
    if (team.merge.conflicts?.length) {
      lines.push(`- conflicts: ${team.merge.conflicts.join(", ")}`);
    }
    if (team.merge.error) lines.push(`- error: ${excerpt(team.merge.error, 400)}`);
  }
  if (team.notes?.length) {
    lines.push("");
    lines.push("Blackboard:");
    for (const note of team.notes.slice(-12)) {
      const text = neutralizeTeamMarkers(note.text).replace(/\s+/g, " ");
      lines.push(
        `- [${neutralizeTeamMarkers(note.author)}] ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`,
      );
    }
  }
  lines.push("");
  lines.push(
    "Next: team done returns to Agent mode — run the project's verification checks there and report the results.",
  );
  return lines.join("\n");
}

export async function teamSummary(run: Running, teamId?: string): Promise<{ text: string; team: Team }> {
  requireEligible(run);
  const team = await refreshTeamState(run, getTeam(run, teamId));
  return { text: formatTeamSummary(team), team };
}

/* ---------------------------------- done ---------------------------------- */

export async function teamDone(
  run: Running,
  input: { teamId?: string; force?: boolean } = {},
): Promise<{ teamId: string; stopped: string[]; cleaned: string[]; summary: string }> {
  requireEligible(run);
  let team = getTeam(run, input.teamId);
  // 防止模型在成员还在跑/任务没验收时直接 done，把团队“秒结束”成 0/2。
  // 面板的用户确认结束会显式 force；模型只有在用户明确要求放弃时才该 force。
  if (!input.force) {
    const unfinished = team.tasks.filter((task) => task.status !== "completed").length;
    const active = team.members.filter((member) => ACTIVE_MEMBER_STATUSES.has(member.status)).length;
    const unaccepted = team.members.filter(
      (member) => member.status === "completed" && !member.acceptedAt,
    ).length;
    if (unfinished > 0 || active > 0 || unaccepted > 0) {
      throw new TeamError(
        `Team still has ${unfinished} unfinished task(s), ${active} active member(s), and ${unaccepted} unaccepted completed member(s). Wait/stop/accept first; if the user explicitly wants to abandon unfinished work, ask them to use 结束团队 in the team panel.`,
      );
    }
  }
  const stopped = await teamStop(run, { teamId: team.teamId });
  team = await resetUnfinishedTasks(
    team.teamId,
    "Team ended before this task completed.",
    true,
  );
  team = await updateTeam(team.teamId, (draft) => {
    draft.status = "completed";
  });
  setTeamPromptState(run, null);
  broadcastTeamChanged(team, "done");
  // 自动清理：已合并成员的 worktree / 快照目录（工作已进主分支，不再需要目录；
  // copy 模式删除快照目录，git 模式移入 trash 可恢复）。失败只记日志不阻断 done。
  let cleaned: string[] = [];
  try {
    const result = await teamCleanup(run, { teamId: team.teamId });
    cleaned = result.cleaned;
    if (result.failed.length) {
      logErr("teams: cleanup after done failed", result.failed);
    }
  } catch (error) {
    logErr("teams: cleanup after done failed:", error);
  }
  if (team.isolation === "copy") {
    // copy 模式的团队基线快照不再有用（已完成团队拒绝 accept/merge），随 done 释放。
    try {
      removeCopySnapshot(path.join(teamDirPath(team.teamId), "base"));
    } catch (error) {
      logErr("teams: cleanup copy base snapshot failed:", error);
    }
  }
  // 清理可能广播 updated 并重新挂上团队盘面，done 后需要再清一次，避免下一轮
  // Agent 模式还注入已完成团队的 board。
  setTeamPromptState(run, null);
  // 团队档收尾即退回 agent 档：队长的编排使命结束，恢复完整工具面继续对话。
  // 失败静默（非交互路径没有模式切换语义），下一次 set_mode 也能手动退。
  if (run.mode === "team") {
    try {
      const { applyMode } = await import("../agent/modes");
      applyMode(run, "agent", { persistGlobal: false });
    } catch (error) {
      logErr("teams: exit team mode after done failed:", error);
    }
  }
  return { teamId: team.teamId, stopped: stopped.stopped, cleaned, summary: formatTeamSummary(team) };
}

/** 会话被删除：中止名下仍在跑的成员并标记团队 abandoned（不删资产）。 */
export async function abandonTeamsForSession(sessionId: string): Promise<void> {
  for (const team of listTeamsForSession(sessionId)) {
    if (team.status !== "active" && team.status !== "paused") continue;
    const bridge = getSessionControlBridge();
    for (const member of team.members) {
      if (!ACTIVE_MEMBER_STATUSES.has(member.status)) continue;
      clearPendingUrgent(member.sessionId);
      if (member.threadId) bridge?.abort(member.sessionId, member.threadId);
      await patchMember(team.teamId, member.name, { status: "stopped" }).catch(() => undefined);
    }
    await resetUnfinishedTasks(
      team.teamId,
      "Lead session deleted; team abandoned.",
    ).catch(() => undefined);
    const updated = await updateTeam(team.teamId, (draft) => {
      draft.status = "abandoned";
    }).catch(() => null);
    if (updated) broadcastTeamChanged(updated, "done");
  }
  // 被删的是 teammate 会话（不是队长）：把成员标成 stopped、任务收回 pending，
  // 团队继续活着，队长可重新指派/续聊，而不是留一个指向已删会话的幽灵成员。
  for (const team of listAllTeams()) {
    if (team.status !== "active" && team.status !== "paused") continue;
    const member = team.members.find((item) => item.sessionId === sessionId);
    if (!member) continue;
    clearPendingUrgent(sessionId);
    const task = member.taskId
      ? team.tasks.find((item) => item.id === member.taskId)
      : undefined;
    await patchMember(team.teamId, member.name, {
      status: "stopped",
      error: "Teammate conversation was deleted.",
      completedAt: new Date().toISOString(),
      activity: undefined,
    }).catch(() => undefined);
    if (task && task.status !== "completed") {
      await patchTask(team.teamId, task.id, {
        status: "pending",
        owner: "",
        result: sanitizeReport(
          "Teammate conversation was deleted; reassign or resume another teammate.",
        ),
      }).catch(() => undefined);
    }
    const fresh = readTeam(team.teamId);
    if (fresh) {
      broadcastTeamChanged(fresh, "member");
      refreshLeaderPrompt(fresh);
    }
  }
}

/** 列表用：某会话的全部团队（面板空态/历史入口）。 */
export function teamsForSession(sessionId: string): Team[] {
  return listTeamsForSession(sessionId);
}

/** 任务板快捷操作。 */
function normalizeDependencies(ids: string[] | undefined): string[] {
  return [...new Set((ids ?? []).map((id) => String(id).trim()).filter(Boolean))];
}

function nextTaskIdFor(team: Team): string {
  let max = 0;
  for (const task of team.tasks) {
    const n = Number.parseInt(task.id, 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1);
}

function unresolvedDependencies(team: Team, task: TeamTask): string[] {
  const done = new Set(team.tasks.filter((item) => item.status === "completed").map((item) => item.id));
  return (task.dependsOn ?? []).filter((id) => !done.has(id));
}

function assertDependenciesExist(team: Team, dependsOn: string[], selfId?: string): void {
  const known = new Set(team.tasks.map((task) => task.id));
  for (const id of dependsOn) {
    if (selfId && id === selfId) throw new TeamError("A task cannot depend on itself.");
    if (!known.has(id)) throw new TeamError(`Unknown dependency task: #${id}`);
  }
}

function assertNoDependencyCycle(team: Team, taskId: string, dependsOn: string[]): void {
  const graph = new Map<string, string[]>();
  for (const task of team.tasks) graph.set(task.id, task.dependsOn ?? []);
  graph.set(taskId, dependsOn);
  const reaches = (from: string, seen: Set<string>): boolean => {
    if (from === taskId) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (graph.get(from) ?? []).some((next) => reaches(next, seen));
  };
  for (const dep of dependsOn) {
    if (reaches(dep, new Set())) {
      throw new TeamError(`Dependency cycle: #${taskId} cannot depend on #${dep}.`);
    }
  }
}

export async function teamTaskAdd(
  run: Running,
  input: { teamId?: string; subject: string; description?: string; owner?: string; dependsOn?: string[] },
): Promise<{ teamId: string; task: TeamTask }> {
  requireEligible(run);
  const team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}; tasks cannot be added.`);
  }
  const dependsOn = normalizeDependencies(input.dependsOn);
  assertDependenciesExist(team, dependsOn, nextTaskIdFor(team));
  const task = await addTask(team.teamId, {
    ...input,
    ...(dependsOn.length ? { dependsOn } : {}),
  });
  const fresh = readTeam(team.teamId)!;
  broadcastTeamChanged(fresh, "task");
  setTeamPromptState(run, fresh);
  return { teamId: team.teamId, task };
}

export async function teamTaskUpdate(
  run: Running,
  input: {
    teamId?: string;
    taskId: string;
    owner?: string | null;
    status?: TeamTask["status"];
    result?: string;
    dependsOn?: string[];
  },
): Promise<{ teamId: string; task: TeamTask }> {
  requireEligible(run);
  const team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}; tasks cannot be updated.`);
  }
  const existing = team.tasks.find((item) => item.id === input.taskId);
  if (!existing) throw new TeamError(`task not found: ${input.taskId}`);
  const dependsOn =
    input.dependsOn !== undefined ? normalizeDependencies(input.dependsOn) : existing.dependsOn ?? [];
  if (input.dependsOn !== undefined) {
    assertDependenciesExist(team, dependsOn, input.taskId);
    assertNoDependencyCycle(team, input.taskId, dependsOn);
  }
  const effectiveStatus = input.status ?? existing.status;
  if (effectiveStatus === "in_progress") {
    const blocked = dependsOn.filter(
      (id) => team.tasks.find((task) => task.id === id)?.status !== "completed",
    );
    if (blocked.length) {
      throw new TeamError(
        `Task #${input.taskId} is blocked by ${blocked.map((id) => `#${id}`).join(", ")}; complete dependencies first.`,
      );
    }
  }
  if (input.dependsOn !== undefined && existing.status === "in_progress") {
    const blocked = dependsOn.filter(
      (id) => team.tasks.find((task) => task.id === id)?.status !== "completed",
    );
    if (blocked.length) {
      throw new TeamError(
        `Task #${input.taskId} is already in progress; cannot add unmet dependencies ${blocked
          .map((id) => `#${id}`)
          .join(", ")}.`,
      );
    }
  }
  const task = await patchTask(team.teamId, input.taskId, {
    ...(input.owner !== undefined ? { owner: input.owner ?? "" } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.result !== undefined ? { result: input.result } : {}),
    ...(input.dependsOn !== undefined
      ? { dependsOn: dependsOn.length ? dependsOn : [] }
      : {}),
  });
  const fresh = readTeam(team.teamId)!;
  broadcastTeamChanged(fresh, "task");
  setTeamPromptState(run, fresh);
  return { teamId: team.teamId, task };
}

/* ------------------------- 共享黑板 / 协作 / 认领 ------------------------- */

/** 队长会话不在调用方手里时（成员侧动作触发）也把盘面挂到队长的下一轮。 */
function refreshLeaderPrompt(team: Team, fallbackRun?: Running): void {
  if (fallbackRun && fallbackRun.sessionId === team.leadSessionId) {
    setTeamPromptState(fallbackRun, team);
    return;
  }
  const leader = findRunBySession(team.leadSessionId)?.run;
  if (leader) setTeamPromptState(leader, team);
}

/** 构造发往团队会话的合成 run：父会话归属固定为队长（操作台账/回投都归队长），
 *  作用域按目标会话的 cwd/projectId 对齐。 */
function teamSendRun(team: Team, target?: TeamMember): Running {
  const cwd = target?.worktreePath || team.repoRoot;
  return {
    sessionId: team.leadSessionId,
    mode: "agent",
    controlDepth: 0,
    cwd,
    persistedCwd: cwd,
    ...(team.projectId && !target?.worktreePath ? { projectId: team.projectId } : {}),
  } as unknown as Running;
}

function requireTeammate(run: Running): { team: Team; member: TeamMember } {
  if (!run.sessionId) throw new TeamError("Missing session id.");
  const team = findTeamByMemberSession(run.sessionId);
  if (!team) {
    throw new TeamError("This conversation is not a teammate in a Kova agent team.");
  }
  const member = team.members.find((item) => item.sessionId === run.sessionId);
  if (!member) throw new TeamError("Teammate membership not found in the team asset.");
  return { team, member };
}

/** 供 buildTeamMemberTools 判断是否给会话挂成员协作工具。
 *  新 teammate 在 resolveSession 装配工具表时还没写进 team.json（addMember 在
 *  spawnTeammate 返回后才发生），由创建路径显式传 teamMember=true；恢复出来的
 *  delegated 会话没有这个内存标记，再按 sessionId 反查 team.json；session_create
 *  派发的子会话 teamMember=false / 查不到成员，不会拿到成员工具。 */
export function isTeammateSession(run: Running): boolean {
  if (!run.sessionId) return false;
  if (run.teamMember === true) return true;
  if (run.teamMember === false) return false;
  try {
    return Boolean(findTeamByMemberSession(run.sessionId));
  } catch {
    // storage 未初始化（测试/独立挂载的工具表构建）时按非成员处理，不能因为
    // 反查团队失败把工具表构建整个打崩。
    return false;
  }
}

export async function teamNoteAdd(
  run: Running,
  input: { teamId?: string; text: string },
): Promise<{ teamId: string; note: TeamNote }> {
  requireEligible(run);
  const team = getTeam(run, input.teamId);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  const text = neutralizeTeamMarkers(input.text).trim();
  if (!text) throw new TeamError("note_add requires non-empty text");
  const note = await addTeamNote(team.teamId, "lead", text);
  const fresh = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(fresh, "updated");
  setTeamPromptState(run, fresh);
  return { teamId: team.teamId, note };
}

export function teamNoteList(
  run: Running,
  teamId?: string,
): { teamId: string; notes: TeamNote[] } {
  requireEligible(run);
  const team = getTeam(run, teamId);
  return { teamId: team.teamId, notes: team.notes ?? [] };
}

export function teammateBoardRead(run: Running): {
  teamId: string;
  member: string;
  notes: TeamNote[];
  tasks: Array<Pick<TeamTask, "id" | "subject" | "description" | "owner" | "status" | "dependsOn">>;
  members: Array<{ name: string; status: TeamMemberStatus }>;
} {
  const { team, member } = requireTeammate(run);
  return {
    teamId: team.teamId,
    member: member.name,
    notes: team.notes ?? [],
    tasks: team.tasks.map((task) => ({
      id: task.id,
      subject: task.subject,
      ...(task.description ? { description: task.description } : {}),
      ...(task.owner ? { owner: task.owner } : {}),
      status: task.status,
      ...(task.dependsOn?.length ? { dependsOn: task.dependsOn } : {}),
    })),
    members: team.members.map((item) => ({ name: item.name, status: item.status })),
  };
}

export async function teammateBoardWrite(
  run: Running,
  text: string,
): Promise<{ teamId: string; note: TeamNote }> {
  const { team, member } = requireTeammate(run);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  const body = neutralizeTeamMarkers(text).trim();
  if (!body) throw new TeamError("team_board write requires non-empty text");
  const note = await addTeamNote(team.teamId, member.name, body);
  const fresh = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(fresh, "updated");
  refreshLeaderPrompt(fresh, run);
  return { teamId: team.teamId, note };
}

/** 队友 → 队友私聊：经队长操作台账排队/派发（回投与团队状态仍归队长）。 */
export async function teammatePeerMessage(
  run: Running,
  input: { to: string; text: string; urgent?: boolean },
): Promise<{ teamId: string; from: string; to: string; requestId: string; delivery: string }> {
  const { team, member: sender } = requireTeammate(run);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.status === "paused") {
    throw new TeamError(`Team ${team.teamId} is paused. Resume it before messaging teammates.`);
  }
  const target = memberOrThrow(team, input.to);
  if (target.name === sender.name) {
    throw new TeamError("Cannot send a peer message to yourself.");
  }
  if (target.status === "needs_attention") {
    throw new TeamError(
      `Teammate "${target.name}" is waiting for the user's approval or answer. Open its session instead; peers cannot message past that interaction.`,
    );
  }
  await assertMemberWorkspace(team, target);
  const text = neutralizeTeamMarkers(input.text).trim();
  if (!text) throw new TeamError("Peer message text must not be empty.");
  const requestId = `team-peer-${randomUUID()}`;
  const prompt = `[team ${team.teamId}] message from teammate ${sender.name}: ${text}`;
  const wasRunning = target.status === "running" || target.status === "starting";
  const urgentFallback = input.urgent === true && wasRunning;
  clearPendingUrgent(target.sessionId);
  if (urgentFallback) {
    pendingUrgentByMember.set(target.sessionId, {
      teamId: team.teamId,
      memberName: target.name,
      requestId,
    });
  }
  const clearUrgent = () => {
    if (pendingUrgentByMember.get(target.sessionId)?.requestId === requestId) {
      pendingUrgentByMember.delete(target.sessionId);
    }
  };
  let result: Awaited<ReturnType<typeof sendToSession>>;
  try {
    result = await sendToSession(
      teamSendRun(team, target),
      {
        sessionId: target.sessionId,
        prompt,
        ...(input.urgent === true ? { urgent: true } : {}),
      },
      requestId,
      {
        skipCapacity: true,
        track: input.urgent !== true,
        onOutcome: (outcome) => {
          if (outcome.steered) {
            clearUrgent();
            return;
          }
          void settleMemberByOutcome(run, team.teamId, target.name, outcome, requestId).catch(
            (error) => logErr("teams: settle peer message outcome failed", error),
          );
        },
      },
    );
  } catch (error) {
    clearUrgent();
    throw error;
  }
  if (result.admission === "rejected") {
    clearUrgent();
    throw new TeamError(
      `Could not deliver peer message to "${target.name}": ${
        result.reason ?? "target conversation rejected the prompt"
      }`,
    );
  }
  await patchMember(team.teamId, target.name, {
    status: "running",
    error: undefined,
    completedAt: undefined,
    activity: undefined,
    ...(input.urgent !== true || !wasRunning ? { requestId: result.requestId } : {}),
  });
  if (target.taskId) {
    const task = team.tasks.find((item) => item.id === target.taskId);
    if (task && (task.status !== "in_progress" || task.owner !== target.name)) {
      await patchTask(team.teamId, task.id, {
        status: "in_progress",
        owner: target.name,
        ...(task.status === "completed" ? { result: "" } : {}),
      }).catch(() => undefined);
    }
  }
  const fresh = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(fresh, "member");
  refreshLeaderPrompt(fresh, run);
  return {
    teamId: team.teamId,
    from: sender.name,
    to: target.name,
    requestId: result.requestId,
    delivery: result.delivery,
  };
}

export function teammateTaskList(run: Running): {
  teamId: string;
  tasks: Array<Pick<TeamTask, "id" | "subject" | "owner" | "status" | "dependsOn">>;
} {
  const { team } = requireTeammate(run);
  return {
    teamId: team.teamId,
    tasks: team.tasks.map((task) => ({
      id: task.id,
      subject: task.subject,
      ...(task.owner ? { owner: task.owner } : {}),
      status: task.status,
      ...(task.dependsOn?.length ? { dependsOn: task.dependsOn } : {}),
    })),
  };
}

/** 原子认领：校验依赖/owner 后在团队锁内把任务派给自己。无 taskId 时取第一个
 *  依赖已满足且无 owner 的 pending 任务。 */
async function claimTaskForMember(
  teamId: string,
  memberName: string,
  taskId?: string,
  options: { activateMember?: boolean } = {},
): Promise<{ team: Team; task: TeamTask } | null> {
  let claimed: TeamTask | undefined;
  const team = await updateTeam(teamId, (draft) => {
    const member = draft.members.find((item) => item.name === memberName);
    if (!member) throw new TeamError(`Unknown teammate "${memberName}".`);
    const done = new Set(
      draft.tasks.filter((item) => item.status === "completed").map((item) => item.id),
    );
    const depsReady = (task: TeamTask): boolean =>
      (task.dependsOn ?? []).every((id) => done.has(id));
    let task: TeamTask | undefined;
    if (taskId) {
      task = draft.tasks.find((item) => item.id === taskId);
      if (!task) throw new TeamError(`Unknown task #${taskId}`);
      if (task.status === "completed") throw new TeamError(`Task #${taskId} is already completed.`);
      if (task.owner && task.owner !== memberName) {
        throw new TeamError(`Task #${taskId} is already owned by ${task.owner}.`);
      }
      if (!depsReady(task)) {
        const blocked = (task.dependsOn ?? []).filter((id) => !done.has(id));
        throw new TeamError(
          `Task #${taskId} is blocked by ${blocked.map((id) => `#${id}`).join(", ")}; complete dependencies first.`,
        );
      }
    } else {
      task = draft.tasks.find(
        (item) => item.status === "pending" && !item.owner && depsReady(item),
      );
      if (!task) return;
    }
    // 当前任务还没完成时不能改绑到新任务：否则旧任务永久停在 in_progress@自己，
    // 之后的 settle 只会收口新 taskId。自动认领发生在旧任务 completed 之后，不受影响。
    const currentTask = member.taskId
      ? draft.tasks.find((item) => item.id === member.taskId)
      : undefined;
    if (
      currentTask &&
      currentTask.id !== task.id &&
      currentTask.status !== "completed" &&
      currentTask.owner === memberName
    ) {
      throw new TeamError(
        `You still have task #${currentTask.id} in progress; finish it before claiming another task.`,
      );
    }
    if (task.status === "in_progress" && task.owner === memberName) {
      claimed = task;
      return;
    }
    const now = new Date().toISOString();
    task.status = "in_progress";
    task.owner = memberName;
    delete task.result;
    task.updatedAt = now;
    member.taskId = task.id;
    if (options.activateMember !== false) {
      member.status = "running";
      delete member.completedAt;
      delete member.error;
      delete member.activity;
      delete member.report;
    }
    claimed = task;
  });
  if (!claimed) return null;
  return { team, task: claimed };
}

export async function teammateClaimTask(
  run: Running,
  input: { taskId?: string } = {},
): Promise<{ teamId: string; task: TeamTask; member: string }> {
  const { team, member } = requireTeammate(run);
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.status === "paused") {
    throw new TeamError(`Team ${team.teamId} is paused. Resume it before claiming tasks.`);
  }
  const claimed = await claimTaskForMember(team.teamId, member.name, input.taskId, {
    activateMember: true,
  });
  if (!claimed) {
    throw new TeamError(
      "No claimable pending task (all pending tasks are owned or blocked by unfinished dependencies).",
    );
  }
  const fresh = readTeam(team.teamId) ?? claimed.team;
  broadcastTeamChanged(fresh, "member");
  refreshLeaderPrompt(fresh, run);
  return { teamId: team.teamId, task: claimed.task, member: member.name };
}

/** 成员正常完成后自动认领下一个可认领任务并续发任务书（team.autoClaim=true）。 */
async function tryAutoClaimForMember(
  run: Running,
  team: Team,
  memberName: string,
): Promise<boolean> {
  if (!team.autoClaim || team.status !== "active") return false;
  const member = team.members.find((item) => item.name === memberName);
  if (!member) return false;
  const requestId = `team-claim-${randomUUID()}`;
  const previous = {
    taskId: member.taskId,
    requestId: member.requestId,
    report: member.report,
    completedAt: member.completedAt,
  };
  const claimed = await claimTaskForMember(team.teamId, memberName, undefined, {
    activateMember: false,
  });
  if (!claimed) return false;
  await patchMember(team.teamId, memberName, {
    status: "running",
    requestId,
    taskId: claimed.task.id,
    completedAt: undefined,
    error: undefined,
    activity: undefined,
    report: undefined,
  });
  const prompt = [
    `[team ${team.teamId}] You completed your previous task and automatically claimed the next one.`,
    buildTeammateBrief({
      team: readTeam(team.teamId) ?? team,
      memberName,
      task: claimed.task,
      worktreePath: member.worktreePath,
      ...(member.branch ? { branch: member.branch } : {}),
      ...(member.baseCommit ? { baseCommit: member.baseCommit } : {}),
    }),
  ].join("\n\n");
  let result;
  try {
    result = await sendToSession(
      teamSendRun(team, member),
      { sessionId: member.sessionId, prompt },
      requestId,
      {
        skipCapacity: true,
        onOutcome: (outcome) => {
          void settleMemberByOutcome(run, team.teamId, memberName, outcome, requestId).catch(
            (error) => logErr("teams: settle auto-claimed task failed", error),
          );
        },
      },
    );
  } catch (error) {
    result = {
      requestId,
      sessionId: member.sessionId,
      threadId: member.threadId ?? "",
      admission: "rejected" as const,
      delivery: "none" as const,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (result.admission === "rejected") {
    await updateTeam(team.teamId, (draft) => {
      const task = draft.tasks.find((item) => item.id === claimed.task.id);
      if (task) {
        task.status = "pending";
        delete task.owner;
        task.result = sanitizeReport(
          `Could not start the next task: ${result.reason ?? "target rejected the prompt"}`,
        );
        task.updatedAt = new Date().toISOString();
      }
      const current = draft.members.find((item) => item.name === memberName);
      if (current) {
        current.taskId = previous.taskId;
        current.requestId = previous.requestId;
        current.status = "completed";
        if (previous.report) current.report = previous.report;
        if (previous.completedAt) current.completedAt = previous.completedAt;
      }
    }).catch((error) => logErr("teams: revert auto-claim failed", error));
    return false;
  }
  const fresh = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(fresh, "member");
  refreshLeaderPrompt(fresh, run);
  return true;
}

/* ----------------------------------- PR ----------------------------------- */

export async function teamPr(
  run: Running,
  input: { teamId?: string; member?: string; title?: string; body?: string },
  git?: TeamGitRunner,
  gh?: TeamGitRunner,
): Promise<{
  teamId: string;
  prs: Array<{ member: string; branch: string; base: string; url?: string; number?: number }>;
}> {
  requireEligible(run);
  const team = await refreshTeamState(run, getTeam(run, input.teamId));
  if (team.status === "completed" || team.status === "abandoned") {
    throw new TeamError(`Team ${team.teamId} is already ${team.status}.`);
  }
  if (team.isolation === "copy") {
    throw new TeamError(
      "Auto PR needs Git worktree isolation: a copy-isolated (non-Git) team has no branch or remote.",
    );
  }
  const targets = input.member
    ? [memberOrThrow(team, input.member)]
    : team.members.filter((member) => member.acceptedAt && !member.prUrl);
  if (targets.length === 0) {
    throw new TeamError(
      "No accepted teammate without an existing PR. Run team accept first or pass member explicitly.",
    );
  }
  const base =
    team.merge?.targetBranch ??
    (await currentBranch(team.repoRoot, git)) ??
    (team.base && team.base !== "HEAD" ? team.base : "main");
  const prs: Array<{ member: string; branch: string; base: string; url?: string; number?: number }> = [];
  for (const member of targets) {
    await assertMemberWorkspace(team, member);
    if (input.member && member.prUrl) {
      throw new TeamError(
        `Teammate "${member.name}" already has a PR: ${member.prUrl}. Refusing to create a duplicate.`,
      );
    }
    if (!member.acceptedAt) {
      throw new TeamError(
        `Teammate "${member.name}" is not accepted yet. Run team accept before opening a PR.`,
      );
    }
    const branch =
      member.branch ?? (member.worktreePath ? await currentBranch(member.worktreePath, git) : null);
    if (!branch) throw new TeamError(`Cannot resolve the branch for teammate "${member.name}".`);
    if (branch === base) {
      throw new TeamError(`Teammate "${member.name}" branch equals the base branch (${base}).`);
    }
    const task = member.taskId ? team.tasks.find((item) => item.id === member.taskId) : undefined;
    const title =
      input.title?.trim() ||
      `team(${team.teamId}): ${task ? `#${task.id} ${task.subject}` : member.name}`;
    const body =
      input.body?.trim() ||
      [
        `Team: ${team.teamId}`,
        `Goal: ${team.goal}`,
        member.report ? `Report:\n${member.report}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    const pr = await createPullRequest({
      cwd: team.repoRoot,
      branch,
      base,
      title,
      body,
      ...(git ? { git } : {}),
      ...(gh ? { gh } : {}),
    });
    await patchMember(team.teamId, member.name, {
      ...(pr.url ? { prUrl: pr.url } : {}),
      ...(pr.number !== undefined ? { prNumber: pr.number } : {}),
    });
    prs.push({ member: member.name, branch, base, ...(pr.url ? { url: pr.url } : {}), ...(pr.number !== undefined ? { number: pr.number } : {}) });
  }
  const fresh = readTeam(team.teamId) ?? team;
  broadcastTeamChanged(fresh, "updated");
  setTeamPromptState(run, fresh);
  return { teamId: team.teamId, prs };
}

/* ------------------------------ 自动清理 worktree ------------------------------ */

export async function teamCleanup(
  run: Running,
  input: { teamId?: string; members?: string[] } = {},
): Promise<{ teamId: string; cleaned: string[]; skipped: string[]; failed: Array<{ member: string; error: string }> }> {
  const team = getTeam(run, input.teamId);
  const explicit = input.members?.length ? new Set(input.members) : null;
  if (explicit) {
    const known = new Set(team.members.map((member) => member.name));
    const unknown = [...explicit].filter((name) => !known.has(name));
    if (unknown.length) throw new TeamError(`Unknown teammates: ${unknown.join(", ")}`);
  }
  const bridge = getSessionControlBridge();
  const cleaned: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ member: string; error: string }> = [];
  for (const member of team.members) {
    if (explicit && !explicit.has(member.name)) continue;
    // 只清理已合并成员的目录（未合并的工作还要留给人/后续验收）。
    if (!member.mergedAt || member.worktreeCleanedAt) continue;
    if (!member.worktreeId && !member.worktreePath) continue;
    if (!bridge?.discardTeammateWorktree) {
      skipped.push(member.name);
      continue;
    }
    try {
      await assertMemberWorkspace(team, member);
      if (team.isolation === "copy") {
        await bridge.discardTeammateWorktree({
          copyPath: copyMemberDir(team, member),
        });
      } else {
        await bridge.discardTeammateWorktree({ worktreeId: member.worktreeId });
      }
      await patchMember(team.teamId, member.name, {
        worktreeCleanedAt: new Date().toISOString(),
      });
      cleaned.push(member.name);
    } catch (error) {
      failed.push({
        member: member.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (cleaned.length > 0) {
    const fresh = readTeam(team.teamId) ?? team;
    broadcastTeamChanged(fresh, "updated");
    refreshLeaderPrompt(fresh, run);
  }
  return { teamId: team.teamId, cleaned, skipped, failed };
}

/**
 * 团队资产持久化（<sessionsDir>/teams/<teamId>/team.json）。
 *
 * 单一事实源是 `team.json`：成员与任务都在同一份文档里，一次原子写完成一次
 * 状态迁移，避免任务文件/成员文件之间出现半更新。sidecar 是单进程，写操作走
 * 模块内串行队列即可；跨进程并发不在本期语义内（单实例锁兜底）。
 *
 * 目录可用 PI_TEAMS_DIR 覆盖（测试走临时目录）；缺省跟随会话根目录，保证
 * KOVA_DATA_DIR / standalone dataDir 隔离天然生效。
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import type { Team, TeamMember, TeamNote, TeamTask } from "pi-protocol";
import { logErr } from "../log";
import { sessionsDirRoot } from "../storage/storage";

export type TeamUpdateReason = "created" | "updated" | "member" | "task" | "accepted" | "merged" | "done";

const TEAM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;
const MAX_GOAL_CHARS = 4_000;
const MAX_TASK_SUBJECT_CHARS = 240;
const MAX_TASK_DESCRIPTION_CHARS = 20_000;
const MAX_REPORT_CHARS = 8_000;
const MAX_NOTES = 100;
const MAX_NOTE_CHARS = 4_000;

/** 团队根目录：测试覆盖优先，否则跟会话根同生命周期。 */
export function teamsRootDir(): string {
  const override = process.env.PI_TEAMS_DIR?.trim();
  if (override) return path.resolve(override);
  const sessions = sessionsDirRoot();
  if (!sessions) throw new Error("storage not initialized");
  return path.join(sessions, "teams");
}

export function teamDirPath(teamId: string): string {
  if (!TEAM_ID_RE.test(teamId)) throw new Error(`invalid teamId: ${teamId}`);
  return path.join(teamsRootDir(), teamId);
}

export function teamConfigPath(teamId: string): string {
  return path.join(teamDirPath(teamId), "team.json");
}

/** ASCII slug：成员名/分支名/文件名共用；空串表示原始名没有可用字符。 */
export function sanitizeTeamSlug(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 40);
}

/** 团队名（目标摘要）只做展示，不做路径。 */
export function teamDisplayName(goal: string): string {
  const oneLine = String(goal ?? "").replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine;
}

/** 生成团队 id：可读前缀 + 随机后缀，避免工作树/分支重名。 */
export function allocateTeamId(goal: string): string {
  const slug = sanitizeTeamSlug(goal).slice(0, 24) || "task";
  return `team-${slug}-${randomBytes(3).toString("hex")}`;
}

export function sanitizeReport(text: string | undefined): string | undefined {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_REPORT_CHARS ? `${trimmed.slice(0, MAX_REPORT_CHARS)}…` : trimmed;
}

function nowIso(): string {
  return new Date().toISOString();
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** 同目录 tmp + fsync + rename：中途失败源文件保持原样。 */
function writeFileAtomic(file: string, content: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, file);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* tmp 未创建或已清理 */
    }
    throw error;
  }
}

function writeTeam(team: Team): void {
  writeFileAtomic(teamConfigPath(team.teamId), `${JSON.stringify(team, null, 2)}\n`);
}

export function readTeam(teamId: string): Team | null {
  const file = teamConfigPath(teamId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Team;
    if (parsed?.version !== 1 || parsed.teamId !== teamId) return null;
    return parsed;
  } catch (error) {
    logErr(`teams: read ${file} failed`, error);
    return null;
  }
}

/** 某会话发起过的全部团队（含已结束；按创建时间倒序）。 */
export function listTeamsForSession(sessionId: string): Team[] {
  if (!sessionId) return [];
  return listAllTeams().filter((team) => team.leadSessionId === sessionId);
}

/** 全团队目录扫描（成员侧按 sessionId 反查团队用；单进程测试/小规模足够）。 */
export function listAllTeams(): Team[] {
  const root = teamsRootDir();
  if (!existsSync(root)) return [];
  const out: Team[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !TEAM_ID_RE.test(entry.name)) continue;
    const team = readTeam(entry.name);
    if (team) out.push(team);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** teammate 会话 → 所属团队（用于成员侧 peer/黑板/认领工具的身份校验）。 */
export function findTeamByMemberSession(sessionId: string): Team | null {
  if (!sessionId) return null;
  for (const team of listAllTeams()) {
    if (team.members.some((member) => member.sessionId === sessionId)) return team;
  }
  return null;
}

/** 当前团队：active 与 paused 都算「还在这场运行里」——新 delegate 必须
 *  先结束/继续它，避免一个会话并行两套团队资产。 */
export function findActiveTeamForSession(sessionId: string): Team | null {
  return (
    listTeamsForSession(sessionId).find(
      (team) => team.status === "active" || team.status === "paused",
    ) ?? null
  );
}

export type CreateTeamInput = {
  goal: string;
  leadSessionId: string;
  /** 项目归属（可选）：绑定后成员会话/侧栏分组/信任面都更顺；未绑定时
   *  宿主按 kv workspace 信任面校验 repoRoot（见 teams/control 的 eligibility）。 */
  projectId?: string;
  repoRoot: string;
  base?: string;
  warnings?: string[];
  /** 隔离方式：缺省 worktree（Git 受管 worktree）；copy = 非 Git 工作区目录快照 */
  isolation?: Team["isolation"];
  autoClaim?: boolean;
};

export function createTeam(input: CreateTeamInput): Team {
  const existing = findActiveTeamForSession(input.leadSessionId);
  if (existing) {
    throw new Error(
      `此会话已有进行中的团队 ${existing.teamId}。先 team_done 结束它，或继续使用现有团队。`,
    );
  }
  const goal = String(input.goal ?? "").trim();
  if (!goal) throw new Error("team goal must not be empty");
  const teamId = allocateTeamId(goal);
  const now = nowIso();
  const team: Team = {
    version: 1,
    teamId,
    goal: goal.slice(0, MAX_GOAL_CHARS),
    status: "active",
    leadSessionId: input.leadSessionId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    repoRoot: input.repoRoot,
    ...(input.isolation === "copy" ? { isolation: "copy" as const } : {}),
    ...(input.autoClaim ? { autoClaim: true } : {}),
    ...(input.base ? { base: input.base } : {}),
    createdAt: now,
    updatedAt: now,
    members: [],
    tasks: [],
    ...(input.warnings?.length ? { warnings: input.warnings } : {}),
  };
  ensureDir(teamDirPath(teamId));
  writeTeam(team);
  return team;
}

/* ------------------------------ 读改写串行队列 ------------------------------ */

const locks = new Map<string, Promise<unknown>>();

function withTeamLock<T>(teamId: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = locks.get(teamId) ?? Promise.resolve();
  const next = prev.then(fn, fn) as Promise<T>;
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(teamId, tail);
  // 队列排空即从 map 移除（长驻进程不会为每个历史团队留一条链尾）。
  void tail.then(() => {
    if (locks.get(teamId) === tail) locks.delete(teamId);
  });
  return next;
}

/**
 * 读最新磁盘状态 → 变更 → 原子写。mutator 必须是同步纯变更（不要在里面 await），
 * 避免锁内重入；需要异步能力时在外层先取数据。
 */
export async function updateTeam(
  teamId: string,
  mutator: (team: Team) => void,
): Promise<Team> {
  return withTeamLock(teamId, () => {
    const current = readTeam(teamId);
    if (!current) throw new Error(`team not found: ${teamId}`);
    mutator(current);
    current.updatedAt = nowIso();
    writeTeam(current);
    return current;
  });
}

export async function mutateTeam(
  team: Team,
  mutator: (team: Team) => void,
): Promise<Team> {
  return updateTeam(team.teamId, mutator);
}

/* --------------------------------- 黑板 --------------------------------- */

export async function addTeamNote(
  teamId: string,
  author: string,
  text: string,
): Promise<TeamNote> {
  const body = String(text ?? "").trim();
  if (!body) throw new Error("note text must not be empty");
  let created: TeamNote | undefined;
  await updateTeam(teamId, (team) => {
    const note: TeamNote = {
      id: `n-${randomBytes(4).toString("hex")}`,
      author: String(author ?? "").trim() || "lead",
      text: body.slice(0, MAX_NOTE_CHARS),
      createdAt: nowIso(),
    };
    const notes = [...(team.notes ?? []), note];
    team.notes = notes.slice(-MAX_NOTES);
    created = note;
  });
  return created!;
}

export async function removeTeamNote(teamId: string, noteId: string): Promise<void> {
  await updateTeam(teamId, (team) => {
    team.notes = (team.notes ?? []).filter((note) => note.id !== noteId);
  });
}

/* --------------------------------- 任务 --------------------------------- */

function nextTaskId(team: Team): string {
  let max = 0;
  for (const task of team.tasks) {
    const n = Number.parseInt(task.id, 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1);
}

export type AddTaskInput = {
  subject: string;
  description?: string;
  owner?: string;
  status?: TeamTask["status"];
  dependsOn?: string[];
};

export async function addTask(teamId: string, input: AddTaskInput): Promise<TeamTask> {
  const subject = String(input.subject ?? "").trim();
  if (!subject) throw new Error("task subject must not be empty");
  let created: TeamTask | undefined;
  await updateTeam(teamId, (team) => {
    const now = nowIso();
    const task: TeamTask = {
      id: nextTaskId(team),
      subject: subject.slice(0, MAX_TASK_SUBJECT_CHARS),
      description: String(input.description ?? "").trim().slice(0, MAX_TASK_DESCRIPTION_CHARS),
      status: input.status ?? "pending",
      ...(input.owner ? { owner: input.owner } : {}),
      ...(input.dependsOn?.length
        ? { dependsOn: [...new Set(input.dependsOn.map((id) => String(id).trim()).filter(Boolean))] }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    team.tasks.push(task);
    created = task;
  });
  return created!;
}

export async function patchTask(
  teamId: string,
  taskId: string,
  patch: Partial<
    Pick<TeamTask, "subject" | "description" | "owner" | "status" | "result" | "dependsOn">
  >,
): Promise<TeamTask> {
  let updated: TeamTask | undefined;
  await updateTeam(teamId, (team) => {
    const task = team.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    if (patch.subject !== undefined) {
      const subject = String(patch.subject).trim();
      if (!subject) throw new Error("task subject must not be empty");
      task.subject = subject.slice(0, MAX_TASK_SUBJECT_CHARS);
    }
    if (patch.description !== undefined) {
      task.description = String(patch.description).slice(0, MAX_TASK_DESCRIPTION_CHARS);
    }
    if (patch.owner !== undefined) {
      if (patch.owner) task.owner = patch.owner;
      else delete task.owner;
    }
    if (patch.status !== undefined) task.status = patch.status;
    if (patch.dependsOn !== undefined) {
      const dependsOn = [...new Set(patch.dependsOn.map((id) => String(id).trim()).filter(Boolean))];
      if (dependsOn.length) task.dependsOn = dependsOn;
      else delete task.dependsOn;
    }
    if (patch.result !== undefined) {
      if (patch.result) task.result = sanitizeReport(patch.result);
      else delete task.result;
    }
    task.updatedAt = nowIso();
    updated = task;
  });
  return updated!;
}

/* --------------------------------- 成员 --------------------------------- */

export type AddMemberInput = Omit<
  TeamMember,
  "startedAt" | "status" | "report" | "error" | "diff" | "completedAt"
> & {
  status?: TeamMember["status"];
};

export async function addMember(teamId: string, member: TeamMember): Promise<TeamMember> {
  let created: TeamMember | undefined;
  await updateTeam(teamId, (team) => {
    if (team.members.some((item) => item.name === member.name)) {
      throw new Error(`member already exists: ${member.name}`);
    }
    team.members.push(member);
    created = member;
  });
  return created!;
}

export async function patchMember(
  teamId: string,
  name: string,
  patch: Partial<TeamMember>,
): Promise<TeamMember> {
  let updated: TeamMember | undefined;
  await updateTeam(teamId, (team) => {
    const member = team.members.find((item) => item.name === name);
    if (!member) throw new Error(`member not found: ${name}`);
    Object.assign(member, patch);
    if (patch.report !== undefined) member.report = sanitizeReport(patch.report);
    updated = member;
  });
  return updated!;
}

export async function removeMember(teamId: string, name: string): Promise<void> {
  await updateTeam(teamId, (team) => {
    team.members = team.members.filter((item) => item.name !== name);
  });
}

/** 测试缝：清空模块内锁队列（跨用例的挂起写不能串到下一个临时目录）。 */
export function resetTeamsForTest(): void {
  locks.clear();
}

/**
 * 删除团队目录（仅用于「建团队后一个成员都没起来」的回滚）。
 * 已跑过成员的团队不删——部分成功比整体回滚更有用，队长/用户还要看报告。
 */
export async function deleteTeam(teamId: string): Promise<void> {
  await withTeamLock(teamId, () => {
    rmSync(teamDirPath(teamId), { recursive: true, force: true });
  });
  locks.delete(teamId);
}

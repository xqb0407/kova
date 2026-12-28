/**
 * 受管 Git Worktree（docs/git-worktrees.md）：按任务隔离的并行工作树。
 *
 * 语义（对齐 Codex managed worktrees 的实用子集）：
 * - 创建：受信 git 仓库 + 基线（默认分支/指定分支/当前分支含未提交改动）→
 *   `git worktree add -b kova/<slug>`（创建即建任务分支并检出，目录 `kova-<slug>`）；
 *   未提交改动（tracked diff + untracked 拷贝）与 `.worktreeinclude`（ignored 拷贝）跟随进 worktree。
 * - 会话绑定：worktree 会话的 cwd 即 worktree；信任面（git/fs）以本模块
 *   注册表的精确路径放行（见 git.ts resolveWorkspace / fs-cmds resolveRoot）。
 * - 收尾：「创建分支」把任务分支重命名为用户指定名（缺省沿用创建时的 kova/<slug>）；
 *   「删除」整目录进 trash 可恢复，trash 7 天自动清理。
 *
 * 安全约束：
 * - 信任判定只认注册表里的精确 realpath（及其子树），不做父目录推断；
 * - worktree 只由本模块创建，registry 是唯一事实源（原子写 + mtime 缓存）；
 * - 仓库清单（worktree_repos）只返回既有受信根（workspace / 项目 folders）。
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { gitRun } from "./git-exec";
import { appDataDir, sessionsDir } from "./paths";
import type { PreparedWorktreeSession, SessionWorktree, WorktreeSessionRequest } from "pi-protocol";
import type { Db } from "./db";
import { projectList, projectPurge } from "./projects-db";
import { isTrustedRepoPath, trustedGitRepoRoots } from "./trusted-repos";
import { logWarn } from "./logging";

/* --------------------------------- 常量与类型 --------------------------------- */

const ROOT_KV_KEY = "worktrees.root";
const SETTINGS_KV_KEY = "worktrees.settings";
const REGISTRY_FILE = "registry.json";
const TRASH_DIR = ".trash";
const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WORKTREEINCLUDE_FILE = ".worktreeinclude";
const AUTO_INCLUDE_FILES = ["AGENTS.override.md"];
const MAX_UNTRACKED_FILES = 500;
const MAX_INCLUDE_FILE_BYTES = 64 * 1024 * 1024;
const BRANCH_PREFIX = "kova/";

/* ------------------------------ 设置（kv） ------------------------------ */

export type WorktreeSettings = {
  /** 创建前 fetch 上游（离线/无 remote 时仅告警不失败） */
  fetchBeforeCreate: boolean;
  /** 超过数量上限后自动把最旧的未绑定 worktree 移入 trash（可恢复） */
  autoCleanup: boolean;
  autoCleanupLimit: number;
};

const SETTINGS_DEFAULTS: WorktreeSettings = {
  fetchBeforeCreate: false,
  autoCleanup: true,
  autoCleanupLimit: 15,
};

function clampLimit(n: number): number {
  return Number.isFinite(n) ? Math.min(50, Math.max(1, Math.trunc(n))) : SETTINGS_DEFAULTS.autoCleanupLimit;
}

export function getWorktreeSettings(): WorktreeSettings {
  if (settingsOverride) return { ...settingsOverride };
  try {
    const raw = store()?.kvGet(SETTINGS_KV_KEY);
    if (!raw) return { ...SETTINGS_DEFAULTS };
    const doc = JSON.parse(raw) as Record<string, unknown>;
    return {
      fetchBeforeCreate: doc.fetchBeforeCreate === true,
      autoCleanup: doc.autoCleanup !== false,
      autoCleanupLimit: clampLimit(Number(doc.autoCleanupLimit)),
    };
  } catch {
    return { ...SETTINGS_DEFAULTS };
  }
}

let settingsOverride: WorktreeSettings | null = null;

export function setWorktreeSettings(patch: Partial<WorktreeSettings>): WorktreeSettings {
  const next = {
    ...getWorktreeSettings(),
    ...patch,
    ...(patch.autoCleanupLimit !== undefined ? { autoCleanupLimit: clampLimit(patch.autoCleanupLimit) } : {}),
  };
  try {
    store()?.kvSet(SETTINGS_KV_KEY, JSON.stringify(next));
  } catch (err) {
    warn(`worktree settings save failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // 无 kv（bun test）时用内存覆盖，保证 get/set 语义一致
  settingsOverride = next;
  return next;
}

export type WorktreeStatus = "active" | "trashed";

export type WorktreeRecord = {
  id: string;
  /** 主仓库 canonical 路径 */
  repoRoot: string;
  /** worktree 目录 canonical 路径 */
  path: string;
  /** 用户可读名（缺省取 id） */
  name?: string;
  base: string;
  baseCommit: string;
  branch?: string;
  includeUncommitted: boolean;
  createdAt: number;
  sessionIds: string[];
  /** 创建到绑定之间的持久保护；崩溃后可用 requestId 找回。 */
  creating?: boolean;
  creationFailed?: boolean;
  requests?: Record<string, string>;
  status: WorktreeStatus;
  trashPath?: string;
  trashedAt?: number;
};

export type WorktreeRepo = {
  path: string;
  name: string;
  isGit: boolean;
  currentBranch?: string;
};

type Registry = { version: 1; worktrees: WorktreeRecord[] };

/* --------------------------------- 根与注册表 --------------------------------- */

function tryRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

interface StoreLike {
  kvGet(key: string): string | null;
  kvSet(key: string, value: string): void;
  getDb?: () => Db;
}

function store(): StoreLike | null {
  try {
    // 惰性 require（与 task-workspace-root 同款）：bun test 下无 electron 状态。
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("./store") as StoreLike) ?? null;
  } catch {
    return null;
  }
}

/** 受管根：env（测试）→ kv `worktrees.root`（设置可改）→ appData/worktrees */
export function worktreesRoot(): string {
  const env = process.env.KOVA_WORKTREES_DIR?.trim();
  if (env) return resolve(env);
  const stored = store()?.kvGet(ROOT_KV_KEY)?.trim();
  if (stored) return resolve(stored);
  return join(appDataDir(), "worktrees");
}

let registryCache: { sig: string; data: Registry } | null = null;

function registryPath(): string {
  return join(worktreesRoot(), REGISTRY_FILE);
}

function registrySig(): string {
  const p = registryPath();
  try {
    const st = statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function emptyRegistry(): Registry {
  return { version: 1, worktrees: [] };
}

function loadRegistry(): Registry {
  const sig = registrySig();
  if (registryCache && registryCache.sig === sig) return registryCache.data;
  const p = registryPath();
  let data: Registry = emptyRegistry();
  try {
    if (existsSync(p)) {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        (parsed as { version?: unknown }).version === 1 &&
        Array.isArray((parsed as { worktrees?: unknown }).worktrees)
      ) {
        const worktrees = (parsed as { worktrees: unknown[] }).worktrees
          .map(normalizeRecord)
          .filter((record): record is WorktreeRecord => record !== null);
        data = { version: 1, worktrees };
      }
    }
  } catch {
    // 坏文件视为空表（原子写使其极难发生）；下次保存会覆盖。
    data = emptyRegistry();
  }
  registryCache = { sig, data };
  return data;
}

/** 坏条目丢弃；路径必须绝对（创建时已 canonical） */
function normalizeRecord(raw: unknown): WorktreeRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
  const repoRoot = typeof r.repoRoot === "string" && isAbsolute(r.repoRoot) ? r.repoRoot : "";
  const path = typeof r.path === "string" && isAbsolute(r.path) ? r.path : "";
  const base = typeof r.base === "string" && r.base.trim() ? r.base.trim() : "";
  const baseCommit = typeof r.baseCommit === "string" && /^[0-9a-f]{7,64}$/i.test(r.baseCommit) ? r.baseCommit : "";
  if (!id || !repoRoot || !path || !base || !baseCommit) return null;
  const status = r.status === "trashed" ? "trashed" : "active";
  return {
    id,
    repoRoot,
    path,
    ...(typeof r.name === "string" && r.name.trim() ? { name: r.name.trim().slice(0, 80) } : {}),
    base,
    baseCommit,
    ...(typeof r.branch === "string" && r.branch.trim() ? { branch: r.branch.trim() } : {}),
    includeUncommitted: r.includeUncommitted === true,
    createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
    sessionIds: Array.isArray(r.sessionIds)
      ? [...new Set(r.sessionIds.filter((v): v is string => typeof v === "string"))]
      : [],
    status,
    ...(r.creating === true ? { creating: true } : {}),
    ...(r.creationFailed === true ? { creationFailed: true } : {}),
    ...(r.requests && typeof r.requests === "object" && !Array.isArray(r.requests)
      ? { requests: Object.fromEntries(Object.entries(r.requests).filter(([key, value]) => key.length <= 160 && typeof value === "string")) as Record<string, string> }
      : {}),
    ...(typeof r.trashPath === "string" && isAbsolute(r.trashPath) ? { trashPath: r.trashPath } : {}),
    ...(typeof r.trashedAt === "number" ? { trashedAt: r.trashedAt } : {}),
  };
}

let writeQueue: Promise<void> = Promise.resolve();

function saveRegistry(update: (registry: Registry) => Registry): Promise<void> {
  const run = writeQueue.then(() => {
    const next = update(loadRegistry());
    const root = worktreesRoot();
    mkdirSync(root, { recursive: true });
    const p = registryPath();
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tmp, p);
    registryCache = { sig: registrySig(), data: next };
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

/** 注册表变更加锁走写队列；fn 同步完成（读-改-写不跨 await） */
function mutate(fn: (registry: Registry) => Registry): Promise<void> {
  return saveRegistry(fn);
}

/* --------------------------------- 小工具 --------------------------------- */

function gitIn(cwd: string, rest: string[]): string[] {
  return ["-C", cwd, "--no-optional-locks", ...rest];
}

function warn(text: string): void {
  logWarn(text);
}

function within(child: string, root: string): boolean {
  return (
    child === root ||
    child.startsWith(root + "/") ||
    (process.platform === "win32" && child.startsWith(root + "\\"))
  );
}

/**
 * 旧 workspace 迁移会把 worktree 目录误建成「空项目卡」（kova-team-… / wt-…）。
 * worktree 删除/清扫时清掉这些空项目；有会话绑定的真实项目不碰。
 */
function purgeEmptyManagedWorktreeProjects(): void {
  let db: Db | undefined;
  try {
    db = store()?.getDb?.();
  } catch {
    return;
  }
  if (!db) return;
  const root = resolve(worktreesRoot());
  let projects;
  try {
    projects = projectList(db, true);
  } catch {
    return;
  }
  for (const project of projects) {
    if (!project.folders.some((folder) => within(resolve(folder.path), root))) continue;
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM sessions WHERE project_id=?")
        .get(project.id) as { n?: number } | undefined;
      if (Number(row?.n ?? 0) > 0) continue;
      projectPurge(db, project.id);
    } catch {
      /* 清理失败不影响启动 */
    }
  }
}

function purgeEmptyWorktreeProjects(...paths: Array<string | undefined>): void {
  let db: Db | undefined;
  try {
    db = store()?.getDb?.();
  } catch {
    return;
  }
  if (!db) return;
  const roots = paths
    .filter((path): path is string => Boolean(path))
    .map((path) => resolve(path));
  if (roots.length === 0) return;
  let projects;
  try {
    projects = projectList(db, true);
  } catch {
    return;
  }
  for (const project of projects) {
    const matches = project.folders.some((folder) => {
      const folderPath = resolve(folder.path);
      return roots.some((root) => folderPath === root || within(folderPath, root));
    });
    if (!matches) continue;
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM sessions WHERE project_id=?")
        .get(project.id) as { n?: number } | undefined;
      if (Number(row?.n ?? 0) > 0) continue;
      projectPurge(db, project.id);
    } catch {
      /* 清理空项目失败不影响 worktree 删除 */
    }
  }
}

function slugify(name: string): string {
  const s = name
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    // git 分支名不允许连续点、也不允许以点/连字符结尾，组件还不能以 .lock 结尾
    .replace(/\.{2,}/g, ".")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/(?:\.lock)+$/i, "")
    .replace(/^[.-]+|[.-]+$/g, "");
  return s.length > 0 ? s : "task";
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  const o = await gitRun(gitIn(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]));
  return o.ok;
}

/** `kova/<slug>` 唯一化：与已有本地分支重名时追加 -2、-3…（keep 为自身旧名时直接复用） */
async function uniqueBranchName(repoRoot: string, slug: string, keep?: string): Promise<string> {
  for (let i = 1; i <= 100; i += 1) {
    const branch = `${BRANCH_PREFIX}${i === 1 ? slug : `${slug}-${i}`}`;
    if (branch === keep) return branch;
    if (!(await branchExists(repoRoot, branch))) return branch;
  }
  throw new Error(`worktree-branch-failed: 分支名冲突过多：${BRANCH_PREFIX}${slug}`);
}

/** 目录名唯一化：文件系统与注册表（含 trash 占位路径）都不复用 */
function uniqueWorktreePath(name: string): string {
  const root = worktreesRoot();
  const registry = loadRegistry();
  const taken = (p: string): boolean =>
    existsSync(p) || registry.worktrees.some((w) => w.path === p || w.trashPath === p);
  let path = join(root, name);
  for (let i = 2; taken(path) && i <= 100; i += 1) path = join(root, `${name}-${i}`);
  return path;
}

/** 目录关联只从宿主注册表推导，不信任渲染层自行声明的项目路径。 */
export function worktreeForSession(cwd: string, id?: string | null): WorktreeRecord | undefined {
  const path = tryRealpath(cwd) ?? resolve(cwd || ".");
  const record = loadRegistry().worktrees.find((wt) => id ? wt.id === id : wt.path === path);
  if (record && record.path !== path) throw new Error("worktree-session-mismatch: 会话目录与 Worktree 不匹配");
  return record;
}

export function sessionWorktree(record: WorktreeRecord): SessionWorktree {
  return {
    id: record.id, repoRoot: record.repoRoot, path: record.path,
    base: record.base, baseCommit: record.baseCommit,
    ...(record.branch ? { branch: record.branch } : {}),
    status: record.status === "trashed" ? "trashed"
      : !existsSync(join(record.path, ".git")) ? "missing" : "active",
  };
}

export function worktreeProjectId(db: Db, record: WorktreeRecord, requested?: string | null): string | undefined {
  const projects = projectList(db, true);
  const contains = (project: typeof projects[number]) => project.folders.some((folder) => {
    const root = tryRealpath(folder.path) ?? resolve(folder.path);
    return record.repoRoot === root || dirname(record.repoRoot) === root;
  });
  if (requested) {
    const project = projects.find((p) => p.id === requested);
    if (!project || !contains(project)) throw new Error("worktree-project-mismatch: Worktree 不属于此项目");
    return requested;
  }
  const matches = projects.filter((p) => !p.archived && contains(p));
  return matches.length === 1 ? matches[0]!.id : undefined;
}

/** 列表与恢复共用；旧会话通过精确 cwd 补关联，目录缺失也保留身份。 */
export function worktreeSessionFields(db: Db, row: { id?: unknown; cwd?: unknown; project_id?: unknown; worktree_id?: unknown }) {
  const cwd = typeof row.cwd === "string" ? row.cwd : "";
  const id = typeof row.worktree_id === "string" ? row.worktree_id : undefined;
  // 坏关联/手工搬移不能让整个会话列表失败：保留身份并按不可用展示。
  let record: WorktreeRecord | undefined;
  try {
    record = worktreeForSession(cwd, id);
  } catch (err) {
    warn(`worktree session association invalid: ${String(err)}`);
  }
  if (!record) return id ? { worktreeId: id, worktree: {
    id, path: cwd, repoRoot: "", base: "", baseCommit: "", status: "missing" as const,
  } } : {};
  let projectId: string | undefined;
  try { projectId = worktreeProjectId(db, record, typeof row.project_id === "string" ? row.project_id : undefined); }
  catch { /* 项目被移除时保留隔离目录与会话，不扩大项目范围。 */ }
  if (typeof row.id === "string") {
    if (row.worktree_id !== record.id || row.project_id !== (projectId ?? null)) {
      db.prepare("UPDATE sessions SET worktree_id=?, project_id=? WHERE id=?").run(record.id, projectId ?? null, row.id);
    }
    if (record.status === "active" && !record.sessionIds.includes(row.id)) {
      void bindSession(record.id, row.id, false).catch((err) => warn(`worktree binding recovery: ${String(err)}`));
    }
  }
  return { worktreeId: record.id, worktree: sessionWorktree(record), projectId: projectId ?? null };
}

const executionLeases = new Map<string, Set<string>>();

export function leaseWorktreeSession(db: Db, sessionId: string, leaseId: string, acquire: boolean): void {
  if (!acquire) {
    executionLeases.get(sessionId)?.delete(leaseId);
    if (!executionLeases.get(sessionId)?.size) executionLeases.delete(sessionId);
    return;
  }
  const row = db.prepare("SELECT id, cwd, worktree_id FROM sessions WHERE id=?").get(sessionId);
  if (!row?.worktree_id) return;
  const wt = worktreeForSession(String(row.cwd), String(row.worktree_id));
  if (!wt || wt.creating || sessionWorktree(wt).status !== "active") throw new Error("worktree-unavailable: 请先恢复工作目录再继续");
  const leases = executionLeases.get(sessionId) ?? new Set<string>();
  leases.add(leaseId);
  executionLeases.set(sessionId, leases);
}

export function clearWorktreeExecutionLeases(): void { executionLeases.clear(); }

export async function failWorktreeSession(sessionId: string): Promise<void> {
  await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((wt) => Object.values(wt.requests ?? {}).includes(sessionId)
    ? { ...wt, creating: false, creationFailed: true } : wt) }));
}

let prepareChain: Promise<unknown> = Promise.resolve();

export function prepareWorktreeSession(db: Db, request: WorktreeSessionRequest, projectId?: string): Promise<PreparedWorktreeSession> {
  const run = prepareChain.then(async () => {
    if (!request || typeof request.requestId !== "string" || !/^[a-zA-Z0-9._-]{1,160}$/.test(request.requestId)) throw new Error("worktree requestId required");
    let record = loadRegistry().worktrees.find((wt) => wt.requests && Object.hasOwn(wt.requests, request.requestId));
    if (!record && request.worktreeId) record = loadRegistry().worktrees.find((wt) => wt.id === request.worktreeId);
    if (request.worktreeId && (!record || record.id !== request.worktreeId)) throw new Error("worktree not found");
    let sessionId = record?.requests?.[request.requestId];
    const warnings: string[] = [];
    if (!record) {
      const repoRoot = tryRealpath(resolve(request.repoRoot ?? ""));
      const trustedRoots = [...trustedWorktreeRoots(), ...projectList(db, true).flatMap((project) => project.folders.map((folder) => tryRealpath(folder.path) ?? folder.path))];
      if (!repoRoot || !isTrustedRepoPath(repoRoot, trustedRoots) || isManagedWorktreePath(repoRoot)) {
        throw new Error("worktree-create-failed: 请选择受信项目的 Git 仓库");
      }
      if (projectId) worktreeProjectId(db, { repoRoot } as WorktreeRecord, projectId);
      sessionId = randomUUID();
      const result = await createWorktree({
        repoRoot, base: request.base ?? "HEAD", includeUncommitted: request.includeUncommitted,
        name: request.name, requestId: request.requestId, sessionId,
      });
      record = result.record;
      warnings.push(...result.warnings);
    }
    if (record.status !== "active" || !existsSync(join(record.path, ".git"))) {
      throw new Error("worktree-unavailable: 请先恢复此 Worktree 再继续");
    }
    if ((request.repoRoot && (tryRealpath(request.repoRoot) ?? resolve(request.repoRoot)) !== record.repoRoot)
      || (request.base && request.base !== record.base)
      || (request.includeUncommitted !== undefined && request.includeUncommitted !== record.includeUncommitted)) {
      throw new Error("worktree-request-mismatch: 重试请求不能更换仓库、基线或复制选项");
    }
    const owner = worktreeProjectId(db, record, projectId);
    sessionId ??= randomUUID();
    const reservedId = sessionId;
    const existing = db.prepare("SELECT id, cwd, project_id, worktree_id FROM sessions WHERE id=?").get(sessionId) as
      { id: string; cwd: string; project_id: string | null; worktree_id: string | null } | undefined;
    if (existing && (existing.cwd !== record.path || (owner && existing.project_id !== owner))) {
      throw new Error("worktree-session-mismatch: 重试请求的会话归属已变化");
    }
    await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((wt) => wt.id === record!.id
      ? { ...wt, creating: true, creationFailed: false, requests: { ...wt.requests, [request.requestId]: reservedId } } : wt) }));
    if (existing) await bindSession(record.id, sessionId, false);
    return { sessionId, existing: Boolean(existing), projectId: owner, worktree: sessionWorktree(record), warnings };
  });
  prepareChain = run.catch(() => undefined);
  return run;
}

/* --------------------------------- 信任面 --------------------------------- */

/** cwd（canonical）所在受管 worktree 的根；不在任何受管 worktree 时 null */
export function managedWorktreeRootFor(realPath: string): string | null {
  for (const wt of loadRegistry().worktrees) {
    if (wt.status !== "active") continue;
    if (within(realPath, wt.path)) return wt.path;
  }
  return null;
}

export function isManagedWorktreePath(realPath: string): boolean {
  return managedWorktreeRootFor(realPath) !== null;
}

/* --------------------------------- 仓库清单 --------------------------------- */

/** worktree 可用的受信根：kv workspace + 项目 folders（均已 realpath） */
function trustedWorktreeRoots(): string[] {
  const out = new Set<string>();
  try {
    const ws = store()?.kvGet("workspace")?.trim();
    if (ws) {
      const real = tryRealpath(ws);
      if (real) out.add(real);
    }
  } catch {
    /* 库未就绪：仅项目根 */
  }
  let projectRoots: string[] = [];
  try {
    projectRoots = trustedGitRepoRoots();
  } catch {
    /* 库未就绪：无项目根 */
  }
  for (const r of projectRoots) out.add(r);
  return [...out];
}

const MAX_NESTED_REPOS = 50;

export async function listCandidateRepos(): Promise<WorktreeRepo[]> {
  const out: WorktreeRepo[] = [];
  const seen = new Set<string>();

  const add = async (dir: string): Promise<void> => {
    const real = tryRealpath(dir);
    if (!real || seen.has(real) || !existsSync(join(real, ".git"))) return;
    seen.add(real);
    const o = await gitRun(["-C", real, "symbolic-ref", "--short", "-q", "HEAD"]);
    const current = o.ok ? o.stdout.toString("utf8").trim() : undefined;
    out.push({
      path: real,
      name: basename(real),
      isGit: true,
      ...(current ? { currentBranch: current } : {}),
    });
  };

  for (const root of trustedWorktreeRoots()) {
    const real = tryRealpath(root);
    if (!real || !existsSync(real)) continue;
    // 根本身是仓库：直接收录；否则向下扫一层——多仓库工作区（父目录含多个
    // repo）的常见形态。注：受信已放宽到两层（isTrustedRepoPath），候选清单
    // 仍只扫一层——第二层仓库不在 worktree_repos 候选里（待对齐）。
    if (existsSync(join(real, ".git"))) {
      await add(real);
      continue;
    }
    let entries: string[] = [];
    try {
      entries = readdirSync(real, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort()
        .slice(0, MAX_NESTED_REPOS);
    } catch {
      continue;
    }
    for (const name of entries) await add(join(real, name));
  }
  return out;
}

/* --------------------------------- 创建 --------------------------------- */

export type CreateWorktreeInput = {
  repoRoot: string;
  base: string;
  includeUncommitted?: boolean;
  name?: string;
  requestId?: string;
  sessionId?: string;
};

export type CreateWorktreeResult = {
  record: WorktreeRecord;
  warnings: string[];
};

async function applyUncommitted(
  repoRoot: string,
  wtPath: string,
  warnings: string[],
): Promise<void> {
  // tracked（含 staged）：binary diff → apply。失败即整体失败（调用方清理）。
  const diff = await gitRun(gitIn(repoRoot, ["diff", "HEAD", "--binary"]));
  if (!diff.ok) throw new Error(`worktree-diff-failed: ${diff.stderr}`);
  if (diff.stdout.length > 0) {
    const ap = await gitRun(gitIn(wtPath, ["apply", "--whitespace=nowarn"]), { stdin: diff.stdout });
    if (!ap.ok) throw new Error(`worktree-apply-failed: ${ap.stderr}`);
  }

  // untracked（非 ignored）：逐文件拷贝；symlink 跳过；数量上限兜底。
  const others = await gitRun(gitIn(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]));
  if (!others.ok) throw new Error(`worktree-list-untracked-failed: ${others.stderr}`);
  const files = others.stdout.toString("utf8").split("\0").filter(Boolean);
  let copied = 0;
  for (const rel of files) {
    if (copied >= MAX_UNTRACKED_FILES) {
      warnings.push(`未跟踪文件超过 ${MAX_UNTRACKED_FILES} 个，其余未拷贝`);
      break;
    }
    const src = join(repoRoot, rel);
    let st;
    try {
      st = lstatSync(src);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      warnings.push(`跳过符号链接：${rel}`);
      continue;
    }
    if (!st.isFile()) continue;
    const dst = join(wtPath, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    copied += 1;
  }
  if (copied > 0) warnings.push(`已拷贝 ${copied} 个未跟踪文件`);
}

/** `.worktreeinclude`（仓库根）：ignored 文件按行拷入；AGENTS.override.md 恒含 */
async function copyWorktreeInclude(
  repoRoot: string,
  wtPath: string,
  warnings: string[],
): Promise<void> {
  const includePath = join(repoRoot, WORKTREEINCLUDE_FILE);
  let patterns: string[] = [];
  try {
    if (existsSync(includePath)) {
      const lines = readFileSync(includePath, "utf8")
        .split("\n")
        .map((line: string) => line.trim())
        .filter((line: string) => line.length > 0 && !line.startsWith("#"));
      patterns = [...new Set(lines)];
    }
  } catch (err) {
    warnings.push(`.worktreeinclude 读取失败：${err instanceof Error ? err.message : String(err)}`);
  }
  patterns = patterns.filter((p) => !p.startsWith("-") && !p.startsWith(":"));

  const copyOne = (src: string, rel: string): boolean => {
    const dst = join(wtPath, rel);
    if (existsSync(dst)) return false; // 不覆盖已存在
    let st;
    try {
      st = lstatSync(src);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() || !st.isFile()) return false; // symlink 跳过
    if (st.size > MAX_INCLUDE_FILE_BYTES) {
      warnings.push(`跳过超大文件（>${Math.floor(MAX_INCLUDE_FILE_BYTES / 1024 / 1024)}MB）：${rel}`);
      return false;
    }
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    return true;
  };

  // 恒含文件：直接存在性拷贝（untracked 或 tracked 都带，如 AGENTS.override.md）
  for (const name of AUTO_INCLUDE_FILES) {
    const src = join(repoRoot, name);
    if (existsSync(src)) copyOne(src, name);
  }

  // include 模式：ignored 未跟踪文件按 git pathspec 列举后拷入
  for (const pattern of patterns) {
    const o = await gitRun(
      gitIn(repoRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", pattern]),
    );
    if (!o.ok) continue;
    for (const rel of o.stdout.toString("utf8").split("\0").filter(Boolean)) {
      copyOne(join(repoRoot, rel), rel);
    }
  }
}

let createChain: Promise<unknown> = Promise.resolve();

export async function createWorktree(
  input: CreateWorktreeInput,
): Promise<CreateWorktreeResult> {
  // 串行化：id/目录唯一性检查在 add 之前，两个并发 create 会竞态撞名。
  // 链条吞掉上一次的 rejection（reset 为 fulfilled），否则一次失败会让
  // 后续所有 create 都收到旧错误。
  const run = createChain.then(() => createWorktreeInner(input));
  createChain = run.catch(() => undefined);
  return run;
}

async function createWorktreeInner(
  input: CreateWorktreeInput,
): Promise<CreateWorktreeResult> {
  const warnings: string[] = [];
  const repoRoot = tryRealpath(resolve(input.repoRoot));
  if (!repoRoot) throw new Error("worktree-create-failed: repo 不存在");
  if (isManagedWorktreePath(repoRoot)) {
    throw new Error("worktree-create-failed: 不支持在受管 worktree 里再建 worktree");
  }

  const base = input.base.trim();
  if (!base) throw new Error("worktree-create-failed: base is required");

  // 设置「创建前获取上游更新」：在解析基线之前 fetch（失败仅告警——
  // 离线/无 remote/私有仓不阻断本地创建）。网络命令必须有超时，避免卡住创建。
  const settings = getWorktreeSettings();
  if (settings.fetchBeforeCreate) {
    const fetch = await gitRun(gitIn(repoRoot, ["fetch", "--all", "--prune"]), {
      timeoutMs: 60_000,
    });
    if (!fetch.ok) warnings.push(`fetch 失败（忽略，${fetch.stderr.slice(0, 160)}）`);
  }

  const head = await gitRun(gitIn(repoRoot, ["rev-parse", "--verify", `${base}^{commit}`]));
  if (!head.ok) throw new Error(`worktree-create-failed: 基线不存在：${base}（${head.stderr}）`);
  const baseCommit = head.stdout.toString("utf8").trim();

  const registry = loadRegistry();
  let id = `wt-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  while (registry.worktrees.some((w) => w.id === id)) {
    id = `wt-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  }
  // Codex 风格：创建即建 `kova/<slug>` 分支并检出，agent 的提交直接落在任务分支上；
  // 目录名与分支同名（`kova-<slug>`），重名分别追加 -2、-3…
  const slug = slugify(input.name?.trim() || `task-${id.slice(3)}`);
  const branch = await uniqueBranchName(repoRoot, slug);
  const path = uniqueWorktreePath(`kova-${branch.slice(BRANCH_PREFIX.length)}`);

  const add = await gitRun(gitIn(repoRoot, ["worktree", "add", "-b", branch, path, baseCommit]));
  if (!add.ok) {
    throw new Error(`worktree-add-failed: ${add.stderr}`);
  }

  const record: WorktreeRecord = {
    id,
    repoRoot,
    path: tryRealpath(path) ?? path,
    ...(input.name?.trim() ? { name: input.name.trim().slice(0, 80) } : {}),
    base,
    baseCommit,
    branch,
    includeUncommitted: input.includeUncommitted === true,
    createdAt: Date.now(),
    sessionIds: [],
    ...(input.requestId ? { creating: true } : {}),
    ...(input.requestId && input.sessionId ? { requests: { [input.requestId]: input.sessionId } } : {}),
    status: "active",
  };

  try {
    if (record.includeUncommitted) {
      await applyUncommitted(repoRoot, record.path, warnings);
    }
    await copyWorktreeInclude(repoRoot, record.path, warnings);
  } catch (err) {
    // 半成品清理：目录、刚建的任务分支与注册表都不留
    try {
      rmSyncForce(record.path);
      await gitRun(gitIn(repoRoot, ["worktree", "prune"]));
      await gitRun(gitIn(repoRoot, ["branch", "-D", branch]));
    } catch {
      /* 清理失败仅记录 */
    }
    throw err;
  }

  await mutate((reg) => ({ ...reg, worktrees: [...reg.worktrees, record] }));
  void sweepActiveBeyondLimit(record.id);
  return { record, warnings };
}

function rmSyncForce(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/* --------------------------------- 查询 / 收尾 --------------------------------- */

export type WorktreeListItem = WorktreeRecord & {
  exists: boolean;
  /** 是否受保护：绑定的会话中至少一个仍存在且未归档（归档/已删除会话不保护） */
  protected: boolean;
  retentionReason?: "creating" | "initialization_failed" | "session" | "busy" | "unsaved";
  canRemove?: boolean;
};

/** 测试缝：注入"仍存活（未归档未删除）的会话 id"；null = 走真实 DB */
let liveSessionsOverride: Set<string> | null = null;

export function __setLiveSessionsForTest(ids: string[] | null): void {
  liveSessionsOverride = ids === null ? null : new Set(ids);
}

/**
 * 存活会话集合：sessions 表中存在且未归档。库不可用（bun test/启动早期）
 * 时保守地把全部绑定会话视为存活——宁可少清，不可误删。
 */
function liveSessionIdsFor(ids: readonly string[]): Set<string> {
  if (liveSessionsOverride) return liveSessionsOverride;
  if (ids.length === 0) return new Set();
  try {
    const db = store()?.getDb?.();
    if (!db) return new Set(ids);
    const placeholders = ids.map((_, i) => `?${i + 1}`).join(",");
    const rows = db
      .prepare(`SELECT id FROM sessions WHERE archived = 0 AND id IN (${placeholders})`)
      .all(...ids) as { id?: unknown }[];
    return new Set(rows.map((r) => String(r.id ?? "")).filter(Boolean));
  } catch {
    return new Set(ids);
  }
}

export function listWorktrees(): WorktreeListItem[] {
  const base = loadRegistry().worktrees;
  const live = liveSessionIdsFor(
    base
      .filter((w) => w.status === "active")
      .flatMap((w) => w.sessionIds),
  );
  return base.map((wt) => ({
    ...wt,
    exists: wt.status === "active" ? existsSync(join(wt.path, ".git")) : existsSync(wt.trashPath ?? ""),
    protected: wt.status === "active" && (wt.creating === true || wt.sessionIds.some((id) => live.has(id))),
  }));
}

export async function createBranch(id: string, name?: string): Promise<WorktreeRecord> {
  const registry = loadRegistry();
  const wt = registry.worktrees.find((w) => w.id === id && w.status === "active");
  if (!wt) throw new Error(`worktree-branch-failed: not found: ${id}`);
  const slug = slugify(name?.trim() || wt.name?.trim() || `task-${id.slice(3)}`);
  const branch = await uniqueBranchName(wt.repoRoot, slug, wt.branch);
  // 已是目标名且分支仍存在：幂等返回；分支被手工删除/改名则继续走重建。
  if (branch === wt.branch && (await branchExists(wt.repoRoot, branch))) return wt;
  // 创建期已建任务分支：优先重命名（成果不变）；旧记录（detached）或旧名已失效则新建。
  const renamed = wt.branch ? await gitRun(gitIn(wt.path, ["branch", "-m", wt.branch, branch])) : null;
  const o = renamed?.ok ? renamed : await gitRun(gitIn(wt.path, ["checkout", "-q", "-b", branch]));
  if (!o.ok) throw new Error(`worktree-branch-failed: ${o.stderr}`);
  // 重命名不会移动游离的 HEAD：兜底把 HEAD 落到记录的分支上，避免记录与实际不一致。
  const head = await gitRun(gitIn(wt.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]));
  if (!head.ok || head.stdout.toString("utf8").trim() !== branch) {
    const co = await gitRun(gitIn(wt.path, ["checkout", "-q", branch]));
    if (!co.ok) throw new Error(`worktree-branch-failed: ${co.stderr}`);
  }
  wt.branch = branch;
  await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((w) => (w.id === id ? wt : w)) }));
  return wt;
}

export async function bindSession(id: string, sessionId: string, completeCreation = true): Promise<WorktreeRecord> {
  const registry = loadRegistry();
  const wt = registry.worktrees.find((w) => w.id === id && w.status === "active");
  if (!wt) throw new Error(`worktree-bind-failed: not found: ${id}`);
  if (!sessionId) throw new Error("worktree-bind-failed: sessionId required");
  await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((w) => w.id === id
    ? { ...w, creating: completeCreation ? false : w.creating, creationFailed: completeCreation ? false : w.creationFailed, sessionIds: [...new Set([...w.sessionIds, sessionId])] } : w) }));
  return loadRegistry().worktrees.find((w) => w.id === id)!;
}

async function worktreeBusy(record: WorktreeRecord): Promise<boolean> {
  const ids = new Set(record.sessionIds);
  if ([...ids].some((id) => executionLeases.has(id))) return true;
  try {
    const { piActiveTurnSessionIds } = await import("./pi-agent");
    if (piActiveTurnSessionIds().some((id) => ids.has(id))) return true;
    const { listRunningBgTasks } = await import("./tool-exec");
    if (listRunningBgTasks().some((task) => ids.has(task.owner))) return true;
    const { listPtySessions } = await import("./pty");
    if (listPtySessions().some((terminal) => terminal.cwd && within(tryRealpath(terminal.cwd) ?? resolve(terminal.cwd), record.path))) return true;
  } catch { /* 无 Electron 的测试环境不持有运行中任务。 */ }
  for (const id of ids) {
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) continue;
    const path = join(sessionsDir(), `${id}.jsonl`);
    if (!existsSync(path)) continue;
    try {
      const pending = new Set<string>();
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (row.type === "pending_interaction" && row.interaction?.interactionId) pending.add(row.interaction.interactionId);
        if (row.type === "interaction_resolved") pending.delete(row.interactionId);
      }
      if (pending.size > 0) return true;
    } catch { return true; }
  }
  return false;
}

/** 自动删除只处理无改动且 HEAD 已被其他分支引用（已合并/已推送）的目录；失败时保守保留。 */
async function hasUnsavedWork(record: WorktreeRecord, path = record.path): Promise<boolean> {
  if (!existsSync(path)) return false;
  const status = await gitRun(gitIn(path, ["status", "--porcelain", "--untracked-files=all"]));
  if (!status.ok || status.stdout.length > 0) return true;
  const head = await gitRun(gitIn(path, ["rev-parse", "HEAD"]));
  if (!head.ok) return true;
  if (head.stdout.toString("utf8").trim() === record.baseCommit) return false;
  const branches = await gitRun(gitIn(path, ["for-each-ref", "--contains=HEAD", "--format=%(refname)", "refs/heads", "refs/remotes"]));
  if (!branches.ok) return true;
  // 创建期自带的 kova/<slug> 任务分支不算"成果已保存"：目录清掉后分支容易被遗忘。
  const ownBranch = record.branch ? `refs/heads/${record.branch}` : null;
  return branches.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== ownBranch).length === 0;
}

export async function removeWorktree(id: string): Promise<WorktreeRecord> {
  const registry = loadRegistry();
  const wt = registry.worktrees.find((w) => w.id === id && w.status === "active");
  if (!wt) throw new Error(`worktree-remove-failed: not found: ${id}`);
  if (wt.creating || await worktreeBusy(wt)) throw new Error("worktree-busy: 请先结束此 Worktree 的任务、后台命令和审批");
  // 目录已被外部删除（用户手动 rm）：不再 rename，仅登记为 trashed，
  // 让设置页的「删除」对死记录也能闭环。
  const trashRoot = join(worktreesRoot(), TRASH_DIR);
  if (existsSync(wt.path)) {
    mkdirSync(trashRoot, { recursive: true });
    const trashPath = join(trashRoot, `${id}-${Date.now()}`);
    const current = loadRegistry().worktrees.find((entry) => entry.id === id);
    if (current?.creating || current?.sessionIds.some((sessionId) => executionLeases.has(sessionId))) throw new Error("worktree-busy: 任务正在使用此目录");
    renameSync(wt.path, trashPath);
    wt.trashPath = trashPath;
  }
  // 注意：这里不能 prune 主仓库的 worktree 元数据—— trash 里的目录还挂着
  // `.git` 指针，「恢复」要靠它继续可用；元数据在 purge 时才清。
  wt.status = "trashed";
  wt.trashedAt = Date.now();
  await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((w) => (w.id === id ? wt : w)) }));
  purgeEmptyWorktreeProjects(wt.path, wt.trashPath);
  void sweepTrash();
  return wt;
}

export async function restoreWorktree(id: string): Promise<WorktreeRecord> {
  const registry = loadRegistry();
  const wt = registry.worktrees.find((w) => w.id === id && w.status === "trashed");
  if (!wt || !wt.trashPath) throw new Error(`worktree-restore-failed: not found: ${id}`);
  if (!existsSync(wt.trashPath)) throw new Error(`worktree-restore-failed: trash 已被清理`);
  if (existsSync(wt.path)) throw new Error(`worktree-restore-failed: 目标已存在：${wt.path}`);
  mkdirSync(dirname(wt.path), { recursive: true });
  renameSync(wt.trashPath, wt.path);
  wt.status = "active";
  delete (wt as Partial<WorktreeRecord>).trashPath;
  delete (wt as Partial<WorktreeRecord>).trashedAt;
  await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((w) => (w.id === id ? wt : w)) }));
  return wt;
}

export async function purgeWorktree(id: string): Promise<void> {
  const registry = loadRegistry();
  const wt = registry.worktrees.find((w) => w.id === id && w.status === "trashed");
  if (!wt) throw new Error(`worktree-purge-failed: not found: ${id}`);
  if (await worktreeBusy(wt)) throw new Error("worktree-busy: 请先结束相关任务、终端和审批");
  if (wt.trashPath) rmSyncForce(wt.trashPath);
  // 彻底删除才清主仓库的 worktree 元数据（remove 阶段保留以支持恢复）
  try {
    await gitRun(gitIn(wt.repoRoot, ["worktree", "prune"]));
  } catch {
    /* 主仓库不可达：悬空登记由后续 git worktree prune 自清 */
  }
  await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.filter((w) => w.id !== id) }));
  purgeEmptyWorktreeProjects(wt.path, wt.trashPath);
}

/** trash 过期清理（启动与每次删除后调用）；retention 可注入供测试。返回清理条数 */
export async function sweepTrash(retentionMs: number = TRASH_RETENTION_MS): Promise<number> {
  const registry = loadRegistry();
  const now = Date.now();
  const expired = registry.worktrees.filter(
    (w) =>
      w.status === "trashed" &&
      typeof w.trashedAt === "number" &&
      now - w.trashedAt >= retentionMs,
  );
  let removed = 0;
  for (const wt of expired) {
    if (await worktreeBusy(wt) || await hasUnsavedWork(wt, wt.trashPath)) continue;
    if (wt.trashPath) {
      try {
        rmSyncForce(wt.trashPath);
        removed += 1;
      } catch (err) {
        warn(`worktree trash cleanup failed (${wt.id}): ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }
    await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.filter((w) => w.id !== wt.id) }));
    purgeEmptyWorktreeProjects(wt.path, wt.trashPath);
  }
  return removed;
}

/**
 * 孤儿目录清理（崩溃安全）：创建流程在 `git worktree add` 与注册表落盘之间
 * 崩溃会留下未登记的 `wt-*` / `kova-*` 目录。启动时把它们移入 trash（可恢复），
 * 避免磁盘上留下看不见的悬挂目录。
 */
async function sweepOrphanWorktrees(): Promise<number> {
  const root = worktreesRoot();
  let names: string[] = [];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (d.name.startsWith("wt-") || d.name.startsWith("kova-")))
      .map((d) => d.name);
  } catch {
    return 0;
  }
  if (names.length === 0) return 0;
  const registered = new Set(loadRegistry().worktrees.map((w) => w.path));
  let moved = 0;
  for (const name of names) {
    const dir = join(root, name);
    if (registered.has(dir) || registered.has(tryRealpath(dir) ?? dir)) continue;
    try {
      const trashRoot = join(root, TRASH_DIR);
      mkdirSync(trashRoot, { recursive: true });
      renameSync(dir, join(trashRoot, `orphan-${name}-${Date.now()}`));
      warn(`orphan worktree moved to trash: ${dir}`);
      moved += 1;
    } catch (err) {
      warn(`orphan worktree cleanup failed (${dir}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return moved;
}

/** 启动清扫（index ready 调用）：清 trash + 剔除死记录 + 孤儿目录 + 数量上限清理 */
export async function worktreesStartupSweep(): Promise<void> {
  // 旧迁移给 worktree 目录建的空项目卡：启动时统一清掉（有会话绑定的不动）。
  // 先按 worktrees 根目录扫（兼容 registry 已清、项目卡还在的旧数据）。
  purgeEmptyManagedWorktreeProjects();
  for (const wt of loadRegistry().worktrees) {
    purgeEmptyWorktreeProjects(wt.path, wt.trashPath);
  }
  // 先对账会话再清理：旧版只记 cwd、或绑定落盘中断的任务同样需要保护。
  try {
    const db = store()?.getDb?.();
    if (db) {
      const rows = db.prepare("SELECT id,cwd,project_id,worktree_id FROM sessions").all();
      for (const row of rows) {
        const fields = worktreeSessionFields(db, row);
        if (fields.worktree?.status === "active") await bindSession(fields.worktree.id, String(row.id));
      }
      // 启动时仍标记 creating = 上次在绑定完成前退出：保留目录并提示可重试，
      // 不当作可自动清理的旧任务。
      await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.map((wt) => wt.creating ? { ...wt, creating: false, creationFailed: true } : wt) }));
    }
  } catch (err) { warn(`worktree startup reconcile skipped: ${String(err)}`); }
  await sweepTrash();
  const registry = loadRegistry();
  const dead = registry.worktrees.filter((w) => w.status === "active" && !existsSync(w.path) && !w.creating && w.sessionIds.length === 0);
  for (const wt of dead) {
    warn(`worktree missing on disk, dropping record: ${wt.id} (${wt.path})`);
    await mutate((reg) => ({ ...reg, worktrees: reg.worktrees.filter((w) => w.id !== wt.id) }));
  }
  await sweepOrphanWorktrees();
  await sweepActiveBeyondLimit();
}

/**
 * 数量上限清理（设置「自动删除旧 Worktree」）：**活跃总数**超过上限时，从
 * 最旧的**可清理**（无存活会话）的 worktree 开始移入 trash（可恢复）。
 * 保护口径对齐主流：只有仍存在且未归档的会话保护 worktree；会话归档/删除后
 * 不再阻止清理（进 trash 仍有 7 天恢复窗口）。
 */
export async function sweepActiveBeyondLimit(excludeId?: string): Promise<number> {
  const settings = getWorktreeSettings();
  if (!settings.autoCleanup) return 0;
  const registry = loadRegistry();
  const activeAll = registry.worktrees
    .filter((w) => w.status === "active" && existsSync(w.path))
    .sort((a, b) => a.createdAt - b.createdAt);
  const over = activeAll.length - settings.autoCleanupLimit;
  if (over <= 0) return 0;
  const live = liveSessionIdsFor(activeAll.flatMap((w) => w.sessionIds));
  const cleanable = activeAll.filter((w) => w.id !== excludeId && !w.creating && !w.creationFailed && !w.sessionIds.some((id) => live.has(id)));
  let removed = 0;
  for (const wt of cleanable) {
    if (removed >= over) break;
    if (await hasUnsavedWork(wt) || await worktreeBusy(wt)) continue;
    try {
      await removeWorktree(wt.id);
      removed += 1;
    } catch (err) {
      warn(`worktree auto-cleanup failed (${wt.id}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return removed;
}

/** 「一键移除」：把所有**可清理**（无存活会话）的 worktree 移入 trash（可恢复） */
export async function removeAllUnbound(): Promise<number> {
  const registry = loadRegistry();
  const actives = registry.worktrees.filter((w) => w.status === "active" && existsSync(w.path));
  const live = liveSessionIdsFor(actives.flatMap((w) => w.sessionIds));
  const targets = actives.filter((w) => !w.creating && !w.creationFailed && !w.sessionIds.some((id) => live.has(id)));
  let removed = 0;
  for (const wt of targets) {
    if (await hasUnsavedWork(wt) || await worktreeBusy(wt)) continue;
    try {
      await removeWorktree(wt.id);
      removed += 1;
    } catch (err) {
      warn(`worktree bulk remove failed (${wt.id}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return removed;
}

/* --------------------------------- 命令注册 --------------------------------- */

export function setupWorktreeCommands(
  register: (name: string, fn: (args: any) => any) => void,
): void {
  const requireTrustedRepo = (repoRoot: string): string => {
    const real = tryRealpath(resolve(repoRoot));
    if (!real) throw new Error("worktree-create-failed: repo 不存在");
    if (isManagedWorktreePath(real)) {
      throw new Error("worktree-create-failed: 不支持在受管 worktree 里再建 worktree");
    }
    if (!isTrustedRepoPath(real, trustedWorktreeRoots())) {
      throw new Error(`worktree-create-failed: repo 不在受信根内：${repoRoot}`);
    }
    return real;
  };

  register("worktree_repos", async () => ({ repos: await listCandidateRepos() }));

  register("worktree_list", async () => ({ worktrees: await Promise.all(listWorktrees().map(async (wt) => {
    const busy = await worktreeBusy(wt);
    const unsaved = await hasUnsavedWork(wt, wt.status === "trashed" ? wt.trashPath : wt.path);
    const retentionReason: WorktreeListItem["retentionReason"] = wt.creating ? "creating"
      : busy ? "busy" : wt.creationFailed ? "initialization_failed"
      : unsaved ? "unsaved" : wt.protected ? "session" : undefined;
    return { ...wt, protected: Boolean(retentionReason), retentionReason, canRemove: !wt.creating && !busy };
  })) }));

  register("worktree_create", async (a: any) => {
    const repoRoot = requireTrustedRepo(String(a.repoRoot ?? ""));
    const { record, warnings } = await createWorktree({
      repoRoot,
      base: String(a.base ?? "").trim(),
      includeUncommitted: a.includeUncommitted === true,
      ...(typeof a.name === "string" && a.name.trim() ? { name: a.name.trim() } : {}),
    });
    return { worktree: record, warnings };
  });

  register("worktree_remove", async (a: any) => ({
    worktree: await removeWorktree(String(a.id ?? "")),
  }));

  register("worktree_restore", async (a: any) => ({
    worktree: await restoreWorktree(String(a.id ?? "")),
  }));

  register("worktree_purge", async (a: any) => {
    await purgeWorktree(String(a.id ?? ""));
    return { ok: true };
  });

  register("worktree_branch", async (a: any) => ({
    worktree: await createBranch(String(a.id ?? ""), typeof a.name === "string" ? a.name : undefined),
  }));

  register("worktree_bind_session", async (a: any) => ({
    worktree: await bindSession(String(a.id ?? ""), String(a.sessionId ?? "")),
  }));

  register("worktree_settings_get", async () => getWorktreeSettings());

  register("worktree_settings_set", async (a: any) => {
    const next = setWorktreeSettings({
      ...(typeof a.fetchBeforeCreate === "boolean" ? { fetchBeforeCreate: a.fetchBeforeCreate } : {}),
      ...(typeof a.autoCleanup === "boolean" ? { autoCleanup: a.autoCleanup } : {}),
      ...(a.autoCleanupLimit !== undefined ? { autoCleanupLimit: Number(a.autoCleanupLimit) } : {}),
    });
    // 调低上限/重新开启自动删除：立即生效并**等待清理完成**再应答，
    // 前端随后刷新看到的就是收敛后的清单（不等 30s/下次创建）。
    if (a.autoCleanup !== undefined || a.autoCleanupLimit !== undefined) {
      await sweepActiveBeyondLimit();
    }
    return next;
  });

  register("worktree_remove_unbound", async () => ({ removed: await removeAllUnbound() }));
}

/* --------------------------------- 测试缝 --------------------------------- */

/** 测试缝：清注册表缓存、设置覆盖与存活会话注入（文件由测试自管） */
export function resetWorktreesForTest(): void {
  registryCache = null;
  settingsOverride = null;
  liveSessionsOverride = null;
  executionLeases.clear();
}

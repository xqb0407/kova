"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  findOwningProject,
  isRegistryLoaded,
  useProjectRegistry,
  type ProjectRecord,
} from "@/lib/pi/pi-projects";
import {
  useWorkspace,
  useWorkspaceProjectId,
  whenWorkspacePersisted,
} from "@/lib/workspace/workspace-store";
import { useIsRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { gitRepos, gitRepoStats, type GitRepoRef, type GitRepoScan, type GitRepoStats } from "./git";
import { onGitChanged } from "./git-status";
import {
  aggregateMissing,
  isPathWithin,
  mergeRepoRefs,
  relatedPaths,
  repoForCwd,
  resolveActiveRepo,
  sameRepoPath,
} from "./repo-model";

/**
 * 仓库扫描 store（git_repos 的渲染层缓存）。
 *
 * - 按目录缓存；TTL 30s，in-flight 合并，全局并发 4（项目文件夹可能有 8 个）。
 * - 失效时机与 git-status 对齐：git-changed（写命令回推）、窗口聚焦、面板刷新。
 * - 结果 stale-while-revalidate：重拉期间旧仓库列表继续可见。
 * - 扫描本身只带分支/改动数/领先落后；点开某个仓库后的完整文件列表仍由
 *   git_status（useGitStatus）负责。
 */

type CachedScan = {
  repos: GitRepoRef[];
  missing: GitRepoScan["missing"];
  ok: boolean;
  at: number;
};

const SCAN_TTL_MS = 30_000;
const MAX_CONCURRENT = 4;
const FAILURE_RETRY_MS = 1_200;
const cache = new Map<string, CachedScan>();
const inflight = new Map<string, Promise<void>>();
/** 失败后每目录只自动补一次；成功/手动刷新后清掉 */
const failureRetried = new Set<string>();
const failureRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
let version = 0;

let activeRequests = 0;
const queue: Array<() => void> = [];

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function runLimited<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeRequests += 1;
      fn()
        .then(resolve, reject)
        .finally(() => {
          activeRequests -= 1;
          queue.shift()?.();
        });
    };
    if (activeRequests < MAX_CONCURRENT) start();
    else queue.push(start);
  });
}

function clearFailureRetry(dir: string): void {
  const timer = failureRetryTimers.get(dir);
  if (!timer) return;
  clearTimeout(timer);
  failureRetryTimers.delete(dir);
}

function ensureScan(dir: string, force = false): Promise<void> {
  const hit = cache.get(dir);
  if (!force && hit && Date.now() - hit.at < SCAN_TTL_MS) {
    return Promise.resolve();
  }
  const pending = inflight.get(dir);
  if (pending) return pending;

  const task = runLimited(() =>
    whenWorkspacePersisted()
      .then(() => gitRepos(dir))
      .then((scan) => {
        cache.set(dir, {
          repos: scan.repos,
          missing: scan.missing,
          ok: true,
          at: Date.now(),
        });
        failureRetried.delete(dir);
        clearFailureRetry(dir);
        notify();
      })
      .catch(() => {
        // 失败保留旧列表（SWR）：目录瞬时不可信/抢在 kv 写入前都不该把已显示
        // 的仓库抹掉；下一次聚焦/写命令回推会再试。
        const prev = cache.get(dir);
        cache.set(dir, {
          repos: prev?.repos ?? [],
          missing: prev?.missing ?? null,
          ok: false,
          at: Date.now(),
        });
        notify();
        // 与 git-status 同款：瞬时失败（典型是 workspace 切换的 kv 竞态）
        // 自动补一次，避免胶囊/面板要等到下次聚焦才恢复。
        if (!failureRetried.has(dir)) {
          failureRetried.add(dir);
          failureRetryTimers.set(
            dir,
            setTimeout(() => {
              failureRetryTimers.delete(dir);
              void ensureScan(dir, true);
            }, FAILURE_RETRY_MS),
          );
        }
      }),
  ).finally(() => {
    inflight.delete(dir);
  });

  inflight.set(dir, task);
  return task;
}

/** 目录与事件 cwd 是否相关（互为祖先）：任一方变化都可能改变仓库摘要 */
let eventsWired = false;
function wireEvents(): void {
  if (eventsWired || typeof window === "undefined") return;
  eventsWired = true;
  onGitChanged((cwd) => {
    for (const dir of [...cache.keys()]) {
      if (relatedPaths(dir, cwd)) void ensureScan(dir, true);
    }
  });
}

/* ------------------------------- 合并视图 ------------------------------- */

export type GitReposView = {
  repos: GitRepoRef[];
  loading: boolean;
  missing: "cwd" | "workspace" | null;
  /** 至少一个目录扫描失败（ok=false）：别把它当成「没有仓库」 */
  failed: boolean;
};

const EMPTY_VIEW: GitReposView = {
  repos: [],
  loading: false,
  missing: null,
  failed: false,
};

const viewMemo = new Map<string, { version: number; value: GitReposView }>();

function mergedView(dirs: readonly string[]): GitReposView {
  if (dirs.length === 0) return EMPTY_VIEW;
  const key = dirs.join("\u0000");
  const hit = viewMemo.get(key);
  if (hit && hit.version === version) return hit.value;

  const scans = dirs
    .map((dir) => cache.get(dir))
    .filter((scan): scan is CachedScan => scan !== undefined);
  const value: GitReposView = {
    repos: mergeRepoRefs(scans.map((scan) => scan.repos)),
    loading: dirs.some((dir) => !cache.has(dir) || inflight.has(dir)),
    missing: aggregateMissing(scans),
    failed: scans.some((scan) => !scan.ok),
  };
  if (viewMemo.size > 200) viewMemo.clear();
  viewMemo.set(key, { version, value });
  return value;
}

/** 订阅一组目录的仓库列表；挂载/换目录时触发首拉 */
export function useGitRepos(dirs: readonly string[]): GitReposView {
  const key = dirs.join("\u0000");
  // key 相同就复用上一份数组：父级每次渲染的新数组不该重跑 effect
  const stableDirs = useMemo(() => dirs, [key]);
  const view = useSyncExternalStore(
    subscribe,
    () => mergedView(stableDirs),
    () => EMPTY_VIEW,
  );
  useEffect(() => {
    wireEvents();
    for (const dir of stableDirs) void ensureScan(dir);
    if (
      stableDirs.length === 0 ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    ) {
      return;
    }
    // 只刷新当前挂载组件订阅的目录：历史上看过的项目会留在缓存里，但聚焦
    // 不该把所有项目的仓库 status 全部重跑一遍。
    const onFocus = () => {
      for (const dir of stableDirs) void ensureScan(dir, true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [stableDirs]);
  return view;
}

/** 手动刷新（Git 面板刷新钮）：不传 dirs 时刷新所有已缓存目录 */
export function refreshGitRepoScans(dirs?: readonly string[]): void {
  if (dirs && dirs.length > 0) {
    for (const dir of dirs) void ensureScan(dir, true);
  } else {
    for (const dir of [...cache.keys()]) void ensureScan(dir, true);
  }
  refreshRepoStats();
}

/* --------------------------- 仓库摘要（懒加载） --------------------------- */

/**
 * 分支-only 扫描之后，面板/菜单真正需要改动数/领先落后时再批量补。
 * 这样打开会话只跑 symbolic-ref（每个仓库 2 个轻量 git 进程），
 * 不会为每个仓库都跑一次 status。
 */
const STATS_TTL_MS = 30_000;
const statsCache = new Map<string, { stats: GitRepoStats; at: number }>();
const statsInflight = new Map<string, Promise<void>>();
const statsFailureRetried = new Set<string>();
const statsRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const statsListeners = new Set<() => void>();
let statsVersion = 0;

function notifyStats(): void {
  statsVersion += 1;
  for (const listener of statsListeners) listener();
}

function subscribeStats(listener: () => void): () => void {
  statsListeners.add(listener);
  return () => {
    statsListeners.delete(listener);
  };
}

function clearStatsRetry(batchKey: string): void {
  const timer = statsRetryTimers.get(batchKey);
  if (!timer) return;
  clearTimeout(timer);
  statsRetryTimers.delete(batchKey);
}

function ensureStats(
  cwds: readonly string[],
  force = false,
): Promise<void> {
  const unique = [...new Set(cwds)];
  const stale = unique.filter((cwd) => {
    if (force) return true;
    const hit = statsCache.get(cwd);
    return !hit || Date.now() - hit.at >= STATS_TTL_MS;
  });
  if (stale.length === 0) return Promise.resolve();
  const batchKey = [...stale].sort().join("\u0000");
  const pending = statsInflight.get(batchKey);
  if (pending) return pending;

  const task = gitRepoStats(stale)
    .then((rows) => {
      const now = Date.now();
      for (const row of rows) {
        statsCache.set(row.cwd, { stats: row, at: now });
      }
      statsFailureRetried.delete(batchKey);
      clearStatsRetry(batchKey);
      notifyStats();
    })
    .catch(() => {
      // 失败保留旧值；同一批只自动补一次，后续交给聚焦/事件/手动刷新
      if (!statsFailureRetried.has(batchKey)) {
        statsFailureRetried.add(batchKey);
        statsRetryTimers.set(
          batchKey,
          setTimeout(() => {
            statsRetryTimers.delete(batchKey);
            void ensureStats(stale, true);
          }, FAILURE_RETRY_MS),
        );
      }
    })
    .finally(() => {
      statsInflight.delete(batchKey);
    });

  statsInflight.set(batchKey, task);
  return task;
}

const statsMemo = new Map<
  string,
  { version: number; value: Map<string, GitRepoStats> }
>();
const EMPTY_STATS = new Map<string, GitRepoStats>();

function statsView(cwds: readonly string[]): Map<string, GitRepoStats> {
  if (cwds.length === 0) return EMPTY_STATS;
  const key = cwds.join("\u0000");
  const hit = statsMemo.get(key);
  if (hit && hit.version === statsVersion) return hit.value;
  const value = new Map<string, GitRepoStats>();
  for (const cwd of cwds) {
    const row = statsCache.get(cwd);
    if (row) value.set(cwd, row.stats);
  }
  if (statsMemo.size > 200) statsMemo.clear();
  statsMemo.set(key, { version: statsVersion, value });
  return value;
}

/**
 * 订阅一组仓库的改动数/领先落后。enabled=false 或仓库已带 stats（status
 * 兜底合成）时不发请求。挂载/聚焦/git-changed 时补齐。
 */
export function useRepoStats(
  repos: readonly GitRepoRef[],
  enabled: boolean,
): Map<string, GitRepoStats> {
  const cwds = useMemo(
    () =>
      enabled
        ? repos.filter((repo) => !repo.statsLoaded).map((repo) => repo.cwd)
        : [],
    [enabled, repos],
  );
  const key = cwds.join("\u0000");
  const stableCwds = useMemo(() => cwds, [key]);
  const view = useSyncExternalStore(
    subscribeStats,
    () => statsView(stableCwds),
    () => EMPTY_STATS,
  );
  useEffect(() => {
    if (stableCwds.length === 0) return;
    void ensureStats(stableCwds);
    const onFocus = () => void ensureStats(stableCwds, true);
    const unsub = onGitChanged((cwd) => {
      if (stableCwds.some((entry) => relatedPaths(entry, cwd))) {
        void ensureStats(stableCwds, true);
      }
    });
    window.addEventListener("focus", onFocus);
    return () => {
      unsub();
      window.removeEventListener("focus", onFocus);
    };
  }, [stableCwds]);
  return view;
}

/** 手动刷新已缓存的仓库摘要（Git 面板刷新钮 / 分支检出后） */
export function refreshRepoStats(): void {
  // statsCache 只覆盖成功拉过的 cwd；扫描结果里还有从没拿到摘要的仓库，
  // 一并刷新，避免手动刷新只补已成功的那部分。
  const cwds = new Set(statsCache.keys());
  for (const scan of cache.values()) {
    for (const repo of scan.repos) cwds.add(repo.cwd);
  }
  if (cwds.size > 0) void ensureStats([...cwds], true);
}

/* --------------------------- 当前会话的 Git 目录 --------------------------- */

export type WorkspaceGitDirs = {
  /** 项目 folders + 当前 workspace（去重）；远程/无目录时为空 */
  dirs: string[];
  /** 会话 cwd：活跃仓库默认跟随它 */
  preferredCwd: string | null;
  /** 活跃仓库的持久化键：project id 优先，普通目录用 cwd */
  projectKey: string | null;
  /** 项目注册表是否已就绪：未就绪时不能把「dirs 里暂时没仓库」判成没仓库 */
  ready: boolean;
};

/**
 * 当前会话的 Git 目录集合（纯函数，测试直引）。
 *
 * 项目实体优先用 folders（主目录 + 附加目录），这样主目录不是仓库时附加
 * 目录里的仓库仍然可见；再把会话 cwd 并进来（子目录 / worktree / 非项目目录）。
 * 远程 workspace 不做本地 git 查询。
 *
 * projectId 缺失（旧会话 / 远程会话 / 从附加目录开工的会话）时按路径反查
 * 项目：只靠会话 cwd 一个目录，多文件夹项目里其余仓库会被整片漏掉，Git
 * 标签会被判成「没有仓库」而隐藏（新建对话恢复 lastUsed 带 projectId，所以
 * 表现成「新对话有、旧对话没有」）。
 */
export function resolveWorkspaceGitDirs(input: {
  workspace: string | null;
  projectId: string | null;
  projects: readonly ProjectRecord[];
  remote: boolean;
}): Pick<WorkspaceGitDirs, "dirs" | "preferredCwd" | "projectKey"> {
  const { workspace, projectId, projects, remote } = input;
  const project =
    (projectId
      ? projects.find((candidate) => candidate.id === projectId)
      : undefined) ?? findOwningProject(projects, workspace);
  const projectKey = project
    ? `project:${project.id}`
    : workspace
      ? `cwd:${workspace}`
      : null;
  if (remote) {
    return { dirs: [], preferredCwd: workspace, projectKey };
  }

  const dirs: string[] = [];
  const folders = [...(project?.folders ?? [])].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.sortOrder - b.sortOrder;
  });
  for (const folder of folders) {
    if (!dirs.some((dir) => sameRepoPath(dir, folder.path))) {
      dirs.push(folder.path);
    }
  }
  if (workspace && !dirs.some((dir) => sameRepoPath(dir, workspace))) {
    dirs.push(workspace);
  }
  // 会话 cwd 命中的目录优先扫：并发 4 时先把当前仓库摘要拉回来，避免胶囊
  // 先显示主目录仓库、等附加目录扫描完再跳一次。
  const preferredIndex = workspace
    ? dirs.findIndex(
        (dir) => sameRepoPath(dir, workspace) || isPathWithin(workspace, dir),
      )
    : -1;
  if (preferredIndex > 0) {
    const [preferredDir] = dirs.splice(preferredIndex, 1);
    dirs.unshift(preferredDir!);
  }
  return { dirs, preferredCwd: workspace, projectKey };
}

export function useWorkspaceGitDirs(): WorkspaceGitDirs {
  const workspace = useWorkspace();
  const projectId = useWorkspaceProjectId();
  const projects = useProjectRegistry();
  const remote = useIsRemoteWorkspace(workspace);
  const registryReady = isRegistryLoaded();

  return useMemo(() => {
    // 注册表未就绪时还不知道会话有哪些 folders：旧会话没有 projectId，只能
    // 按 cwd 反查项目（见 resolveWorkspaceGitDirs）。此时若把「cwd 扫完没仓库」
    // 当定论，自动关闭会误关已恢复的 Git 标签、卡片也会先消失再跳回来。
    const ready = registryReady;
    return {
      ...resolveWorkspaceGitDirs({ workspace, projectId, projects, remote }),
      ready,
    };
  }, [projects, projectId, registryReady, remote, workspace]);
}

/* ------------------------------ 活跃仓库 ------------------------------- */

const ACTIVE_STORAGE_KEY = "git.active-repo.v1";
const activeRoots = new Map<string, string>();
let activeLoaded = false;

function loadActiveRoots(): void {
  if (activeLoaded || typeof window === "undefined") return;
  activeLoaded = true;
  try {
    const raw = window.localStorage.getItem(ACTIVE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value) activeRoots.set(key, value);
    }
  } catch {
    /* 坏数据/隐私模式：本次会话按未选择处理 */
  }
}

function persistActiveRoots(): void {
  try {
    window.localStorage.setItem(
      ACTIVE_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(activeRoots)),
    );
  } catch {
    /* 配额/隐私模式：本次会话内仍生效 */
  }
}

const activeListeners = new Set<() => void>();

function setActiveGitRoot(key: string, root: string): void {
  if (activeRoots.get(key) === root) return;
  activeRoots.set(key, root);
  persistActiveRoots();
  for (const listener of activeListeners) listener();
}

function useActiveGitRoot(key: string | null): string | null {
  return useSyncExternalStore(
    (listener) => {
      activeListeners.add(listener);
      return () => {
        activeListeners.delete(listener);
      };
    },
    () => (key ? activeRoots.get(key) ?? null : null),
    () => null,
  );
}

/**
 * 活跃仓库：面板仓库列表、Header 胶囊、composer 胶囊共用一份选择。
 *
 * 解析优先级：持久化选择 → 包含当前 cwd 的仓库 → 第一个。
 * cwd 对应的仓库发生变化（切会话/附加目录/worktree）时自动跟随并写回；
 * 手动选过之后同一会话内保持。切换只改变 Git 操作对象，不改会话 workspace。
 */
export function useActiveGitRepo(opts: {
  key: string | null;
  preferredCwd: string | null;
  repos: readonly GitRepoRef[];
}): {
  active: GitRepoRef | null;
  setActive: (root: string) => void;
} {
  loadActiveRoots();
  const { key, preferredCwd, repos } = opts;
  const stored = useActiveGitRoot(key);
  const mapped = repoForCwd(repos, preferredCwd)?.root ?? null;
  const prevMapped = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const previous = prevMapped.current;
    prevMapped.current = mapped;
    // 首次只登记基线：不要让挂载把持久化选择覆盖成"当前 cwd 的仓库"
    if (!key || !mapped || previous === undefined || mapped === previous) {
      return;
    }
    setActiveGitRoot(key, mapped);
  }, [key, mapped]);

  const setActive = useCallback(
    (root: string) => {
      if (key) setActiveGitRoot(key, root);
    },
    [key],
  );

  return {
    active: resolveActiveRepo(repos, stored, preferredCwd),
    setActive,
  };
}

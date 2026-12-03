import { isMacPlatform, isWindowsPlatform } from "@/lib/desktop-env";
import type { GitRepoRef } from "./git";

/**
 * 仓库列表的纯模型：路径归属、去重、活跃仓库解析。
 * 不依赖 React / 桌面桥，bun test 可直引。
 */

function foldCase(): boolean {
  return isMacPlatform() || isWindowsPlatform();
}

/** 统一分隔符与尾斜杠；不做 I/O，不解析 .. */
export function normalizeRepoPath(path: string): string {
  const trimmed = path.trim().replace(/\\/g, "/");
  const stripped = trimmed.replace(/\/+$/u, "");
  return stripped || trimmed;
}

export function sameRepoPath(a: string, b: string): boolean {
  const left = normalizeRepoPath(a);
  const right = normalizeRepoPath(b);
  if (left === right) return true;
  return foldCase() ? left.toLowerCase() === right.toLowerCase() : false;
}

/** child 是否等于 parent 或位于其内部（路径段级，不做前缀字符串误判） */
export function isPathWithin(child: string, parent: string): boolean {
  const c = normalizeRepoPath(child);
  const p = normalizeRepoPath(parent);
  if (!c || !p) return false;
  if (sameRepoPath(c, p)) return true;
  const hay = foldCase() ? c.toLowerCase() : c;
  const needle = foldCase() ? p.toLowerCase() : p;
  return hay.startsWith(`${needle}/`);
}

function rootKey(root: string): string {
  const normalized = normalizeRepoPath(root);
  return foldCase() ? normalized.toLowerCase() : normalized;
}

/** 多目录扫描结果去重：同一个 root 只保留第一次出现的（按项目目录顺序） */
export function mergeRepoRefs(
  groups: readonly (readonly GitRepoRef[])[],
): GitRepoRef[] {
  const seen = new Set<string>();
  const out: GitRepoRef[] = [];
  for (const group of groups) {
    for (const repo of group) {
      const key = rootKey(repo.root);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(repo);
    }
  }
  return out;
}

/** 找到包含该 cwd 的仓库；嵌套时取最深的 root */
export function repoForCwd(
  repos: readonly GitRepoRef[],
  cwd: string | null | undefined,
): GitRepoRef | null {
  if (!cwd) return null;
  let best: GitRepoRef | null = null;
  for (const repo of repos) {
    const hit =
      sameRepoPath(repo.cwd, cwd) ||
      isPathWithin(cwd, repo.root) ||
      isPathWithin(cwd, repo.cwd);
    if (!hit) continue;
    if (
      !best ||
      normalizeRepoPath(repo.root).length > normalizeRepoPath(best.root).length
    ) {
      best = repo;
    }
  }
  return best;
}

export function findRepoByRoot(
  repos: readonly GitRepoRef[],
  root: string | null | undefined,
): GitRepoRef | null {
  if (!root) return null;
  return repos.find((repo) => sameRepoPath(repo.root, root)) ?? null;
}

/** 活跃仓库解析：持久化选择 → 包含当前 cwd 的仓库 → 第一个 */
export function resolveActiveRepo(
  repos: readonly GitRepoRef[],
  storedRoot: string | null | undefined,
  preferredCwd: string | null | undefined,
): GitRepoRef | null {
  return (
    findRepoByRoot(repos, storedRoot) ??
    repoForCwd(repos, preferredCwd) ??
    repos[0] ??
    null
  );
}

/** 多目录扫描的 missing 汇总：只要有一个仓库就不算 missing */
export function aggregateMissing(
  scans: readonly { repos: readonly GitRepoRef[]; missing: "cwd" | "workspace" | null }[],
): "cwd" | "workspace" | null {
  if (scans.length === 0) return null;
  if (scans.some((scan) => scan.repos.length > 0)) return null;
  if (scans.some((scan) => scan.missing === "workspace")) return "workspace";
  if (scans.every((scan) => scan.missing === "cwd")) return "cwd";
  return null;
}

/** git checkout 失败：未提交改动会被覆盖（需要用户先提交/暂存） */
export function isCheckoutConflict(raw: string): boolean {
  const s = raw.toLowerCase();
  return (
    s.includes("would be overwritten") ||
    s.includes("local changes") ||
    s.includes("please commit") ||
    s.includes("please stash") ||
    s.includes("commit your changes")
  );
}

/** git checkout 失败：分支已被另一个 worktree 占用 */
export function isWorktreeConflict(raw: string): boolean {
  const s = raw.toLowerCase();
  return (
    s.includes("already checked out") ||
    s.includes("already used by worktree") ||
    s.includes("is already used by worktree")
  );
}

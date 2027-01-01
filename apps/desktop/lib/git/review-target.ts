import type { GitRepoRef } from "./git";
import { normalizeRepoPath, repoForCwd, sameRepoPath } from "./repo-model";

/**
 * 审查标签的目标仓库解析（纯函数，bun test 可直引）。
 *
 * 审查是「某个工作区 cwd 上的工作树改动」：多项目空间里不同 folder、不同
 * worktree 各自是一个仓库条目（root=各自检出根，branch=各自检出分支）。
 * 目标收敛优先级：
 *   1. override：审查面板内手动切换过的仓库（本次定位内有效，换来源即清）
 *   2. requestedCwd：跳转来源 cwd（Git 面板行 / worktree 快看 / 检查点）
 *   3. focusPath：工具行「编辑/写入」指向的文件（绝对路径或相对 workspace）
 *   4. workspace：当前会话工作区（worktree 会话必须落在自己的 worktree，不能被
 *      项目共享的「上次选中仓库」顶掉）
 *   5. sharedRoot：与 Git 标签共享的选中仓库（多仓库容器的默认落点）
 *   6. 第一个仓库
 */
export type ReviewTargetSource =
  | "override"
  | "requested-cwd"
  | "focus"
  | "workspace"
  | "shared"
  | "first";

export type ReviewTargetResolution = {
  repo: GitRepoRef;
  source: ReviewTargetSource;
};

export type ResolveReviewTargetArgs = {
  repos: readonly GitRepoRef[];
  overrideRoot?: string | null;
  requestedCwd?: string | null;
  focusPath?: string | null;
  workspace?: string | null;
  sharedRoot?: string | null;
};

function isAbsolutePath(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u.test(path);
}

/** 拼接并收敛 `.`/`..`（纯字符串，不摸 fs；兼容 / 与 Windows 盘符） */
export function joinReviewPath(base: string, rel: string): string {
  const raw = `${normalizeRepoPath(base)}/${rel.replace(/\\/g, "/")}`;
  const hasDrive = /^[A-Za-z]:/.test(raw);
  const prefix = hasDrive
    ? `${raw.slice(0, 2)}/`
    : raw.startsWith("/")
      ? "/"
      : "";
  const rest = hasDrive
    ? raw.slice(2)
    : raw.startsWith("/")
      ? raw.slice(1)
      : raw;
  const stack: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return prefix + stack.join("/");
}

export function resolveReviewTarget(
  args: ResolveReviewTargetArgs,
): ReviewTargetResolution | null {
  const { repos, overrideRoot, requestedCwd, focusPath, workspace, sharedRoot } =
    args;
  if (repos.length === 0) return null;
  if (overrideRoot) {
    const hit = repos.find((repo) => sameRepoPath(repo.root, overrideRoot));
    if (hit) return { repo: hit, source: "override" };
  }
  if (requestedCwd) {
    const hit = repoForCwd(repos, requestedCwd);
    if (hit) return { repo: hit, source: "requested-cwd" };
  }
  if (focusPath) {
    const absolute = isAbsolutePath(focusPath)
      ? focusPath
      : workspace
        ? joinReviewPath(workspace, focusPath)
        : null;
    if (absolute) {
      const hit = repoForCwd(repos, absolute);
      if (hit) return { repo: hit, source: "focus" };
    }
  }
  if (workspace) {
    const hit = repoForCwd(repos, workspace);
    if (hit) return { repo: hit, source: "workspace" };
  }
  if (sharedRoot) {
    const hit = repos.find((repo) => sameRepoPath(repo.root, sharedRoot));
    if (hit) return { repo: hit, source: "shared" };
  }
  return { repo: repos[0]!, source: "first" };
}

/** 仓库选择项文案：名称 + 当前检出分支（worktree 用各自分支区分） */
export function reviewRepoLabel(
  repo: Pick<GitRepoRef, "name" | "branch">,
): string {
  const branch = repo.branch.trim() || "HEAD";
  return `${repo.name} · ${branch}`;
}

/**
 * 团队验收/合并用到的 Git 操作。
 *
 * 只跑固定子命令、参数走 spawn 数组（不经 shell）；所有路径来自团队资产与受管
 * worktree 元数据，不接受模型直接传任意命令。合并策略刻意保守：
 * - 目标工作区必须干净；
 * - 逐支 `git merge --no-ff`；
 * - 一旦冲突立即 `git merge --abort` 并回传冲突文件，绝不自动解决。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import type { TeamDiffSummary, TeamMergeState } from "pi-protocol";

export type GitResult = { code: number | null; stdout: string; stderr: string };
export type TeamGitRunner = (
  cwd: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<GitResult>;

const MAX_GIT_OUTPUT = 512_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MERGE_TIMEOUT_MS = 120_000;
const MAX_DIFF_PATHS = 200;

/** 生产 runner：无 shell、输出封顶、超时杀进程。 */
export const defaultTeamGitRunner: TeamGitRunner = (cwd, args, opts = {}) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_GIT_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        code: null,
        stdout,
        stderr: error.message.includes("ENOENT") ? "未找到 git 命令" : error.message,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() });
    });
  });

function failure(result: GitResult, args: string[]): Error {
  const detail = result.stderr || result.stdout || `exit ${result.code ?? "null"}`;
  return new Error(`git ${args.join(" ")} failed: ${detail}`);
}

export async function resolveRepoRoot(
  cwd: string,
  git: TeamGitRunner = defaultTeamGitRunner,
): Promise<string | null> {
  if (!cwd) return null;
  const result = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) return null;
  return result.stdout.trim() || null;
}

/** 目标工作区的未提交改动（porcelain 行）。合并前必须为空。 */
export async function dirtyPaths(
  cwd: string,
  git: TeamGitRunner = defaultTeamGitRunner,
): Promise<string[]> {
  const result = await git(cwd, ["status", "--porcelain=v1", "-uall"]);
  if (result.code !== 0) throw failure(result, ["status"]);
  return result.stdout
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

export async function currentBranch(
  cwd: string,
  git: TeamGitRunner = defaultTeamGitRunner,
): Promise<string | null> {
  const result = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (result.code !== 0) return null;
  const branch = result.stdout.trim();
  return branch && branch !== "HEAD" ? branch : null;
}

async function hasGitIdentity(
  cwd: string,
  git: TeamGitRunner,
): Promise<boolean> {
  const result = await git(cwd, ["config", "user.email"]);
  return result.code === 0 && Boolean(result.stdout.trim());
}

/**
 * 把 worktree 里的全部改动提交到它自己的分支。没有改动时返回 hadChanges:false。
 * 分支是隔离的，提交只发生在 teammate 的 worktree，不碰主工作区。
 */
export async function commitWorktreeChanges(
  cwd: string,
  message: string,
  git: TeamGitRunner = defaultTeamGitRunner,
): Promise<{ hadChanges: boolean; commit?: string }> {
  const status = await git(cwd, ["status", "--porcelain=v1", "-uall"]);
  if (status.code !== 0) throw failure(status, ["status"]);
  if (!status.stdout.trim()) return { hadChanges: false };
  const add = await git(cwd, ["add", "-A"]);
  if (add.code !== 0) throw failure(add, ["add", "-A"]);
  const identityArgs = (await hasGitIdentity(cwd, git))
    ? []
    : ["-c", "user.name=Kova Team", "-c", "user.email=team@kova.local"];
  const commit = await git(cwd, [...identityArgs, "commit", "-m", message]);
  if (commit.code !== 0) throw failure(commit, ["commit"]);
  const head = await git(cwd, ["rev-parse", "HEAD"]);
  if (head.code !== 0) throw failure(head, ["rev-parse"]);
  return { hadChanges: true, commit: head.stdout.trim() };
}

/** 分支相对基线 commit 的改动汇总（验收时展示）。 */
export async function diffSummary(
  cwd: string,
  baseCommit: string | undefined,
  git: TeamGitRunner = defaultTeamGitRunner,
): Promise<TeamDiffSummary> {
  const args = baseCommit
    ? ["diff", "--numstat", baseCommit, "HEAD"]
    : ["diff", "--numstat", "HEAD"];
  const result = await git(cwd, args);
  if (result.code !== 0) {
    return { files: 0, added: 0, removed: 0, error: result.stderr || "git diff failed" };
  }
  let files = 0;
  let added = 0;
  let removed = 0;
  const paths: string[] = [];
  let truncated = false;
  for (const line of result.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [a, r, ...rest] = line.split("\t");
    if (rest.length === 0) continue;
    const p = rest.join("\t");
    files += 1;
    const plus = Number.parseInt(a ?? "0", 10);
    const minus = Number.parseInt(r ?? "0", 10);
    if (Number.isFinite(plus)) added += plus;
    if (Number.isFinite(minus)) removed += minus;
    if (paths.length < MAX_DIFF_PATHS) paths.push(p);
    else truncated = true;
  }
  return { files, added, removed, ...(paths.length ? { paths } : {}), ...(truncated ? { truncated } : {}) };
}

function safeBranchName(branch: string): string {
  const value = branch.trim();
  if (!value || value.startsWith("-") || value.includes("..") || /[\s~^:?*[\\]/.test(value)) {
    throw new Error(`invalid branch name: ${branch}`);
  }
  return value;
}

export type MergePreflight = {
  repoRoot: string;
  targetBranch: string;
};

/** 合并前置检查：Git 仓库、非 detached HEAD、工作区干净。 */
export async function preflightMerge(
  targetCwd: string,
  git: TeamGitRunner = defaultTeamGitRunner,
): Promise<MergePreflight> {
  const repoRoot = await resolveRepoRoot(targetCwd, git);
  if (!repoRoot) throw new Error("当前工作区不是 Git 仓库，无法合并");
  const dirty = await dirtyPaths(targetCwd, git);
  if (dirty.length) {
    throw new Error(
      `主工作区有未提交改动，先提交或清理再合并：\n${dirty.slice(0, 20).join("\n")}`,
    );
  }
  const targetBranch = await currentBranch(targetCwd, git);
  if (!targetBranch) throw new Error("当前工作区处于 detached HEAD，无法合并");
  return { repoRoot, targetBranch };
}

export type MergeInput = {
  /** 合并目标目录（队长当前工作区） */
  targetCwd: string;
  branches: { member: string; branch: string; commit?: string }[];
  git?: TeamGitRunner;
};

/**
 * 顺序合并 teammate 分支。冲突即中止并返回已合并部分 + 冲突文件。
 * 调用方负责把结果写回团队资产；本函数不抛冲突异常（只有前置条件错误会抛）。
 */
export async function mergeBranches(input: MergeInput): Promise<TeamMergeState> {
  const git = input.git ?? defaultTeamGitRunner;
  const { repoRoot, targetBranch } = await preflightMerge(input.targetCwd, git);
  const merged: { member: string; commit?: string; branch?: string }[] = [];
  for (const item of input.branches) {
    const branch = safeBranchName(item.branch);
    const exists = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (exists.code !== 0) {
      return {
        status: "failed",
        targetBranch,
        merged,
        error: `分支不存在：${branch}`,
        updatedAt: new Date().toISOString(),
      };
    }
    const merge = await git(input.targetCwd, ["merge", "--no-ff", "--no-edit", branch], {
      timeoutMs: MERGE_TIMEOUT_MS,
    });
    if (merge.code !== 0) {
      const conflictsResult = await git(input.targetCwd, ["diff", "--name-only", "--diff-filter=U"]);
      const conflicts = conflictsResult.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      // 冲突必须中止：留下 MERGE_HEAD 会让后续任何合并/提交都变得不可预测。
      await git(input.targetCwd, ["merge", "--abort"]).catch(() => undefined);
      return {
        status: "conflict",
        targetBranch,
        merged,
        ...(conflicts.length ? { conflicts } : {}),
        error: merge.stderr || "merge conflict",
        updatedAt: new Date().toISOString(),
      };
    }
    const head = await git(input.targetCwd, ["rev-parse", "HEAD"]);
    merged.push({ member: item.member, branch, ...(head.code === 0 ? { commit: head.stdout.trim() } : {}) });
  }
  return { status: "merged", targetBranch, merged, updatedAt: new Date().toISOString() };
}

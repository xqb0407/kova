/**
 * Git 仓库发现（git_repos）：把一个目录 / 项目解析成可切换的仓库列表。
 *
 * 两种形态：
 * 1. cwd 本身在某个工作树里（含项目目录位于 monorepo 子目录）→ 只回这一个仓库；
 * 2. cwd 是「多仓库容器」（workspace 根、项目主目录）→ 扫一层直接子目录，
 *    子目录自身有 .git 才算仓库。
 *
 * 与 trusted-repos 的信任口径一致：受信根的直接子仓库可执行 git；这里只
 * 负责发现与只读摘要，不做信任放行（调用方先过 resolveWorkspace）。
 *
 * 摘要故意只跑 `--untracked-files=normal` 的轻量 status：仓库列表需要
 * 分支 / 改动数 / 领先落后，但不需要逐个仓库拉完整文件清单（那由 panel
 * 当前仓库的 git_status 负责）。
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { gitRun } from "./git-exec";
import { parseStatusV2 } from "./git-status-parse";

export interface RepoSummary {
  /** 可信 cwd（项目目录或子仓库目录），后续 git 命令用它 */
  cwd: string;
  /** rev-parse --show-toplevel / 子仓库真实路径，用于去重与显示 */
  root: string;
  name: string;
  branch: string;
  detached: boolean;
  unborn: boolean;
  dirty: number;
  ahead: number;
  behind: number;
}

const MAX_CHILD_REPOS = 64;
const CHILD_CONCURRENCY = 4;
/** 只扫一层；这些目录不可能装项目仓库 */
const SKIP_CHILD_DIRS = new Set([".git", "node_modules"]);

function userGit(cwd: string, rest: string[]): string[] {
  return ["-C", cwd, "--no-optional-locks", ...rest];
}

function tryRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** 并发上限内的 map（子仓库 status 并行，避免 64 个仓库排成一队） */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        out[index] = await fn(items[index]!);
      }
    },
  );
  await Promise.all(workers);
  return out;
}

async function repoSummary(
  cwd: string,
  root: string,
): Promise<RepoSummary | null> {
  const o = await gitRun(
    userGit(cwd, [
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
      "-z",
    ]),
  );
  if (!o.ok) return null;
  const p = parseStatusV2(o.stdout);
  const detached = p.head.startsWith("(detached");
  // 未出生仓库：porcelain v2 的 branch.oid 是 "(initial)"，branch.head 仍是
  // 分支名（main）。以 oid 判定，避免把新仓库误报成已有提交。
  const unborn = p.oid.startsWith("(initial") || p.head.startsWith("(unborn");
  const branch = detached ? p.oid.slice(0, 7) : unborn ? "" : p.head;
  return {
    cwd,
    root,
    name: basename(root),
    branch,
    detached,
    unborn,
    dirty: p.files.length,
    ahead: p.ahead,
    behind: p.behind,
  };
}

export async function discoverRepos(cwd: string): Promise<RepoSummary[]> {
  // 1) cwd 在某个工作树里：只回这一个仓库。
  const top = await gitRun(userGit(cwd, ["rev-parse", "--show-toplevel"]));
  if (top.ok) {
    const raw = top.stdout.toString("utf8").trim();
    if (raw) {
      const root = tryRealpath(raw) ?? raw;
      const summary = await repoSummary(cwd, root);
      if (summary) return [summary];
    }
  }

  // 2) 多仓库容器：扫一层直接子目录；跳过隐藏目录与 node_modules。
  //    子目录 realpath 必须仍在父目录内：junction/挂载点可能指到受信根之外。
  const parentReal = tryRealpath(cwd) ?? cwd;
  let children: string[] = [];
  try {
    const entries = readdirSync(cwd, { withFileTypes: true });
    for (const entry of entries) {
      if (children.length >= MAX_CHILD_REPOS) break;
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (SKIP_CHILD_DIRS.has(entry.name)) continue;
      const child = join(cwd, entry.name);
      if (!existsSync(join(child, ".git"))) continue;
      const real = tryRealpath(child);
      if (!real) continue;
      const rel = relative(parentReal, real);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
      children.push(real);
    }
  } catch {
    return [];
  }
  children.sort((a, b) => basename(a).localeCompare(basename(b)));
  const summaries = await mapLimit(children, CHILD_CONCURRENCY, (child) =>
    repoSummary(child, child),
  );
  return summaries.filter((repo): repo is RepoSummary => repo !== null);
}

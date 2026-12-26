/**
 * Git 仓库发现（git_repos）/ 懒加载摘要（git_repo_stats）/ 变更路径聚合
 * （git_changed_paths）。
 *
 * 1. discoverRepos：只读「有哪些仓库 + 当前分支」，不跑 status——打开会话/
 *    文件树时扫全部 folders + 直接子仓库，成本必须低。改动数/领先落后由
 *    repoStats 在面板/菜单真正需要时批量补。
 * 2. repoStats：给一组可信 cwd 跑轻量 status（--untracked-files=normal），
 *    返回改动数/领先落后；不返回文件清单。
 * 3. changedPathsForRepos：文件树「只显示变更」用；给根目录下的仓库跑完整
 *    status（--untracked-files=all），把路径换算成根相对路径后取并集。
 *
 * 与 trusted-repos 的信任口径一致：受信根下一/两层内的子仓库可执行 git；
 * 这里只负责发现与只读摘要，不做信任放行（调用方先过 resolveWorkspace）。
 */
import {
  existsSync,
  readdirSync,
  realpathSync,
  type Dirent,
} from "node:fs";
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
  /** false = 只扫了分支，dirty/ahead/behind 还没拉（repoStats 补） */
  statsLoaded: boolean;
  dirty: number;
  ahead: number;
  behind: number;
}

export interface RepoStats {
  cwd: string;
  dirty: number;
  ahead: number;
  behind: number;
}

export interface ChangedPathsResult {
  paths: string[];
  repoCount: number;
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

/** 并发上限内的 map（子仓库 status 并行，避免一组仓库排成一队） */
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

/**
 * 分支-only 摘要：symbolic-ref + 一次 verify。
 * 不跑 status——这是 discoverRepos 保持低成本的关键。
 */
async function repoBranchSummary(
  cwd: string,
  root: string,
): Promise<RepoSummary | null> {
  const sym = await gitRun(
    userGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]),
  );
  let branch = "";
  let detached = false;
  let unborn = false;
  if (sym.ok) {
    branch = sym.stdout.toString("utf8").trim();
    const head = await gitRun(
      userGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]),
    );
    // 未出生仓库：symbolic-ref 有分支名，但 HEAD 还不存在
    unborn = !head.ok;
  } else {
    const hash = await gitRun(userGit(cwd, ["rev-parse", "--short", "HEAD"]));
    if (hash.ok) {
      branch = hash.stdout.toString("utf8").trim();
      detached = true;
    } else {
      unborn = true;
    }
  }
  return {
    cwd,
    root,
    name: basename(root),
    branch,
    detached,
    unborn,
    statsLoaded: false,
    dirty: 0,
    ahead: 0,
    behind: 0,
  };
}

export async function discoverRepos(cwd: string): Promise<RepoSummary[]> {
  // 1) cwd 在某个工作树里：只回这一个仓库。
  const top = await gitRun(userGit(cwd, ["rev-parse", "--show-toplevel"]));
  if (top.ok) {
    const raw = top.stdout.toString("utf8").trim();
    if (raw) {
      const root = tryRealpath(raw) ?? raw;
      const summary = await repoBranchSummary(cwd, root);
      if (summary) return [summary];
    }
  }

  // 2) 多仓库容器：扫两层。仓库两种常见形态：直接子目录（zkdigimax-bridge），
  //    或非仓库聚合目录下再一层（zkdigimax-retail/retail-screendirect）。
  //    不往下钻已发现的仓库内部。跳过隐藏目录与 node_modules；子目录
  //    realpath 必须仍在父目录内：junction/挂载点可能指到受信根之外。
  const parentReal = tryRealpath(cwd) ?? cwd;
  const children: string[] = [];
  const seen = new Set<string>();
  const consider = (dir: string, depth: number): void => {
    if (children.length >= MAX_CHILD_REPOS) return;
    if (existsSync(join(dir, ".git"))) {
      const real = tryRealpath(dir);
      if (!real || seen.has(real)) return;
      const rel = relative(parentReal, real);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
      seen.add(real);
      children.push(real);
      return; // 已发现仓库内部不往下钻
    }
    if (depth >= 2) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // 不可读目录跳过
    }
    for (const entry of entries) {
      if (children.length >= MAX_CHILD_REPOS) return;
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (SKIP_CHILD_DIRS.has(entry.name)) continue;
      consider(join(dir, entry.name), depth + 1);
    }
  };
  try {
    const entries = readdirSync(cwd, { withFileTypes: true });
    for (const entry of entries) {
      if (children.length >= MAX_CHILD_REPOS) break;
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (SKIP_CHILD_DIRS.has(entry.name)) continue;
      consider(join(cwd, entry.name), 1);
    }
  } catch {
    return [];
  }
  children.sort((a, b) => basename(a).localeCompare(basename(b)));
  const summaries = await mapLimit(children, CHILD_CONCURRENCY, (child) =>
    repoBranchSummary(child, child),
  );
  return summaries.filter((repo): repo is RepoSummary => repo !== null);
}

/**
 * 批量轻量摘要（面板仓库列表/胶囊仓库段的改动数/领先落后）。
 * cwd 由调用方先过 resolveWorkspace；这里只做只读 status。
 */
export async function repoStats(
  cwds: readonly string[],
): Promise<RepoStats[]> {
  const unique = [...new Set(cwds)];
  const rows = await mapLimit(unique, CHILD_CONCURRENCY, async (cwd) => {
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
    return {
      cwd,
      dirty: p.files.length,
      ahead: p.ahead,
      behind: p.behind,
    };
  });
  return rows.filter((row): row is RepoStats => row !== null);
}

/**
 * 单个仓库未提交改动的行级统计（悬停时才调，避免为每个仓库都跑一次 diff）。
 * `diff HEAD` 同时覆盖暂存与未暂存；unborn 仓库命令失败按 0 处理，
 * 二进制文件的 "-" 不计入。
 */
export async function repoDiffLines(
  cwd: string,
): Promise<{ additions: number; deletions: number }> {
  const o = await gitRun(userGit(cwd, ["diff", "--numstat", "HEAD"]));
  if (!o.ok) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of o.stdout.toString("utf8").split("\n")) {
    if (!line) continue;
    const [add, del] = line.split("\t");
    if (add === "-" || del === "-") continue;
    additions += Number(add) || 0;
    deletions += Number(del) || 0;
  }
  return { additions, deletions };
}

/**
 * 文件树「只显示变更」：root 下所有仓库的完整 status，路径换算成 root 相对。
 * - root 自身在仓库里：discoverRepos 回一个 cwd=root 的仓库，路径原样返回
 *   （`../` 的上级改动剔除）。
 * - root 是多仓库容器：每个直接子仓库的路径加 `<子目录>/` 前缀。
 */
export async function changedPathsForRepos(
  root: string,
  repos: readonly RepoSummary[],
): Promise<ChangedPathsResult> {
  const rootReal = tryRealpath(root) ?? root;
  const perRepo = await mapLimit(repos, CHILD_CONCURRENCY, async (repo) => {
    const repoReal = tryRealpath(repo.cwd) ?? repo.cwd;
    const prefix = relative(rootReal, repoReal).replace(/\\/g, "/");
    if (prefix.startsWith("..") || isAbsolute(prefix)) return [];
    const o = await gitRun(
      userGit(repo.cwd, [
        "status",
        "--porcelain=v2",
        "--untracked-files=all",
        "-z",
      ]),
    );
    if (!o.ok) return [];
    const p = parseStatusV2(o.stdout);
    const paths: string[] = [];
    for (const file of p.files) {
      const rel = file.path.replace(/\\/g, "/").replace(/^\.\/+/, "");
      if (!rel || rel.startsWith("../") || rel.startsWith("/")) continue;
      paths.push(prefix ? `${prefix}/${rel}` : rel);
    }
    return paths;
  });
  return { paths: [...new Set(perRepo.flat())], repoCount: repos.length };
}

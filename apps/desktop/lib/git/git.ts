"use client";

import { invoke } from "@/desktop-bridge/core";
import { isDesktop } from "@/lib/desktop-env";

/**
 * Rust 侧 git 命令（原 Rust 宿主的 git.rs）的 invoke 封装 + 桌面壳门控。
 * 网页端（远程 WS）没有本地 FS：读类接口整体返回 null（等同"git 不可用"），
 * 写类接口直接 reject；UI 据此静默降级，不弹错。
 *
 * 错误约定（Rust 侧字符串前缀）：
 *   no-git / not-repo / cwd-not-allowed / no-checkpoint / apply-conflict / …
 * 用 gitErrorCode() 分类；除 not-repo（读类归一为 null）外均向上抛。
 */

export type GitProbe = { available: boolean; version: string | null };

export type GitFileStatus = "A" | "M" | "D" | "R" | "C" | "?" | "U";

export type GitFileEntry = {
  path: string;
  oldPath: string | null;
  status: GitFileStatus;
  /** 索引侧（X 位）有变更 = 已暂存 */
  staged: boolean;
};

export type GitLastCommit = {
  hash: string;
  short: string;
  time: number;
  subject: string;
};

export type GitStatusInfo = {
  branch: string;
  detached: boolean;
  unborn: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileEntry[];
  dirty: number;
  lastCommit: GitLastCommit | null;
  /** 目录不可用时由主进程返回的空状态：cwd = 会话目录不存在，workspace = 当前
   *  workspace 目录不存在。UI 据此区分"不是 git 仓库"与"目录没了"。 */
  missing?: "cwd" | "workspace";
};

export type GitDiffFile = GitFileEntry & {
  added: number;
  removed: number;
  binary: boolean;
  patch: string;
};

export type GitDiffResult = {
  files: GitDiffFile[];
  truncated: boolean;
  /** 主进程解析的 git 仓库根（canonical）；多仓库/子目录场景下与 cwd 不同 */
  repoRoot?: string;
};

export type GitLogEntry = {
  hash: string;
  short: string;
  time: number;
  author: string;
  subject: string;
};

/** 提交图谱的 ref 标签（Rust 侧解析 --decorate=full 得到） */
export type GitGraphRef = {
  name: string;
  kind: "head" | "branch" | "remote" | "tag";
};

export type GitGraphEntry = {
  hash: string;
  parents: string[];
  refs: GitGraphRef[];
  author: string;
  time: number;
  subject: string;
};

export type GitBranches = {
  current: string | null;
  detached: boolean;
  branches: { name: string; current: boolean; upstream: string | null }[];
};

/** 一个可切换的 Git 仓库（git_repos 的轻量摘要） */
export type GitRepoRef = {
  /** 可信 cwd（项目目录或子仓库目录），所有 git 命令用它 */
  cwd: string;
  /** rev-parse --show-toplevel 的真实仓库根，用于去重与显示 */
  root: string;
  name: string;
  branch: string;
  detached: boolean;
  unborn: boolean;
  /** false = 只扫了分支，dirty/ahead/behind 还没拉（git_repo_stats 补） */
  statsLoaded: boolean;
  dirty: number;
  ahead: number;
  behind: number;
};

export type GitRepoScan = {
  repos: GitRepoRef[];
  missing: "cwd" | "workspace" | null;
};

/** 面板/菜单打开时批量补的仓库摘要 */
export type GitRepoStats = {
  cwd: string;
  dirty: number;
  ahead: number;
  behind: number;
};

/** 单个仓库未提交改动的行级统计（+N −N，悬停时才请求） */
export type GitRepoDiffLines = { additions: number; deletions: number };

export async function gitRepoDiffLines(
  cwd: string | null,
): Promise<GitRepoDiffLines> {
  if (!isDesktop() || !cwd) return { additions: 0, deletions: 0 };
  try {
    const res = await invoke<Partial<GitRepoDiffLines>>("git_repo_diff_lines", {
      cwd,
    });
    return {
      additions: Number(res?.additions) || 0,
      deletions: Number(res?.deletions) || 0,
    };
  } catch {
    return { additions: 0, deletions: 0 };
  }
}

/** 文件树「只显示变更」：root 下所有仓库的路径并集（root 相对） */
export type GitChangedPaths = {
  paths: string[];
  repoCount: number;
  missing: "cwd" | "workspace" | null;
};

export type GitErrorCode =
  | "no-git"
  | "not-repo"
  | "cwd-not-allowed"
  | "cwd-missing"
  | "workspace-missing"
  | "no-checkpoint"
  | "apply-conflict"
  | "web";

export function gitErrorCode(err: unknown): GitErrorCode | null {
  const msg =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : String(err);
  for (const code of [
    "no-git",
    "not-repo",
    "cwd-not-allowed",
    "cwd-missing",
    "workspace-missing",
    "no-checkpoint",
    "apply-conflict",
  ] as const) {
    if (msg.startsWith(code)) return code;
  }
  return null;
}

/** not-repo 归一为 null（UI 的"非仓库"态）；其余错误继续抛 */
function swallowNotRepo(err: unknown): null {
  const code = gitErrorCode(err);
  if (
    code === "not-repo" ||
    code === "no-git" ||
    code === "cwd-missing" ||
    code === "workspace-missing"
  ) {
    return null;
  }
  throw err;
}

const NOT_ON_WEB = "web: git is desktop-only";

export async function gitProbe(): Promise<GitProbe> {
  if (!isDesktop()) return { available: false, version: null };
  try {
    return await invoke<GitProbe>("git_probe");
  } catch {
    return { available: false, version: null };
  }
}

/** null = 非 git 仓库 / git 不可用 / 网页端 */
export async function gitStatus(cwd: string): Promise<GitStatusInfo | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke<GitStatusInfo>("git_status", { cwd });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

/** opts.checkpoint：对比检查点（本次 agent 运行），否则对比 HEAD。
 *  opts.paths：检查点模式的归属文件清单（主根 rel）；空数组 = 无文件。
 *  opts.snapshot：结算刻存档撤销 patch（后续展开/审查不得覆盖）。 */
export async function gitDiff(
  cwd: string,
  opts?: {
    checkpoint?: string;
    paths?: readonly string[];
    snapshot?: boolean;
    /** 检查点模式的目标端：与 checkpoint 组成 base→after 两端静态 diff。
     *  缺省 = 对比当前工作区（v1 兼容）。 */
    toHash?: string;
  },
): Promise<GitDiffResult | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke<GitDiffResult>("git_diff", {
      cwd,
      checkpoint: opts?.checkpoint ?? null,
      ...(opts?.paths ? { paths: [...opts.paths] } : {}),
      ...(opts?.snapshot ? { snapshot: true } : {}),
      ...(opts?.toHash ? { toHash: opts.toHash } : {}),
    });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

export async function gitShow(
  cwd: string,
  reference: string,
  path: string,
): Promise<{ content: string; truncated: boolean; binary: boolean } | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke("git_show", { cwd, reference, path });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

/** 读工作区（未提交）文件内容；diff 分隔条展开补水用。非仓库/读不到返回 null */
export async function gitWorktreeRead(
  cwd: string,
  path: string,
): Promise<{ content: string; truncated: boolean; binary: boolean } | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke("git_worktree_read", { cwd, path });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

/** 检查点快照里的文件内容（审查整文件水合）：影子仓库 commit 不在用户仓库，
 *  必须走专用 IPC。非仓库/快照被清理返回 null。 */
export async function gitCheckpointShow(
  cwd: string,
  hash: string,
  path: string,
): Promise<{ content: string; truncated: boolean; binary: boolean } | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke("git_checkpoint_show", { cwd, hash, path });
  } catch (err) {
    const code = gitErrorCode(err);
    if (
      code === "not-repo" ||
      code === "no-git" ||
      code === "no-checkpoint" ||
      code === "cwd-missing" ||
      code === "workspace-missing" ||
      code === "cwd-not-allowed"
    ) {
      return null;
    }
    throw err;
  }
}

export async function gitLog(
  cwd: string,
  limit = 50,
): Promise<GitLogEntry[] | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke<GitLogEntry[]>("git_log", { cwd, limit });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

/** 拓扑序提交图谱（含本地/远端分支）；非仓库返回 null */
export async function gitLogGraph(
  cwd: string,
  limit = 200,
): Promise<GitGraphEntry[] | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke<GitGraphEntry[]>("git_log_graph", { cwd, limit });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

/** 运行前快照；非仓库/无 git 时返回 null（静默跳过检查点功能） */
export async function gitCheckpointCreate(
  cwd: string,
  tag: string,
): Promise<string | null> {
  if (!isDesktop()) return null;
  try {
    const r = await invoke<{ hash: string }>("git_checkpoint_create", {
      cwd,
      tag,
    });
    return r.hash;
  } catch (err) {
    const code = gitErrorCode(err);
    if (
      code === "not-repo" ||
      code === "no-git" ||
      code === "cwd-not-allowed" ||
      code === "cwd-missing" ||
      code === "workspace-missing"
    ) {
      // 归一成 null 前留痕：非仓库是常态，但「目录明明是仓库却没出检查点卡」
      // （cwd-not-allowed 等）只能靠这条对账
      console.debug("[checkpoint] snapshot unavailable:", code, cwd);
      return null;
    }
    throw err;
  }
}

export async function gitCheckpointDiff(
  cwd: string,
  hash: string,
  opts?: {
    paths?: readonly string[];
    snapshot?: boolean;
    /** v2：结算刻 after 快照；有值时读取 base→after，不再对比当前工作区。 */
    toHash?: string;
  },
): Promise<GitDiffResult | null> {
  return gitDiff(cwd, { checkpoint: hash, ...opts });
}

/** 检查点改动文件清单（不含 patch）：产物发现用，避免一次读多个大 diff */
export type GitCheckpointFile = {
  path: string;
  oldPath: string | null;
  status: GitFileStatus;
};

export async function gitCheckpointFiles(
  cwd: string,
  hash: string,
  paths?: readonly string[],
  toHash?: string,
): Promise<GitCheckpointFile[] | null> {
  if (!isDesktop()) return null;
  if (paths && paths.length === 0) return [];
  try {
    const result = await invoke<{ files?: GitCheckpointFile[] }>(
      "git_checkpoint_files",
      {
        cwd,
        hash,
        ...(paths ? { paths: [...paths] } : {}),
        ...(toHash ? { toHash } : {}),
      },
    );
    return Array.isArray(result?.files) ? result.files : null;
  } catch (err) {
    // not-repo/no-checkpoint 是常态（无 git / 检查点被清理）；
    // cwd-not-allowed 不在列表里，但同样不该把产物卡打崩。
    const code = gitErrorCode(err);
    if (
      code === "not-repo" ||
      code === "no-git" ||
      code === "no-checkpoint" ||
      code === "cwd-missing" ||
      code === "workspace-missing" ||
      code === "cwd-not-allowed"
    ) {
      return null;
    }
    throw err;
  }
}

/** 撤销回快照；冲突（用户手改导致 patch 对不上）reject，前缀 apply-conflict。
 *  paths 给定时只回滚这些仓库相对路径（检查点卡逐文件「回滚」的兜底通道）。
 *  toHash 给定时回放 base→after 的结算刻 patch；缺省 = v1 老条目当前工作区语义。 */
export async function gitCheckpointRestore(
  cwd: string,
  hash: string,
  paths?: readonly string[],
  toHash?: string,
): Promise<boolean> {
  if (!isDesktop()) throw NOT_ON_WEB;
  await invoke("git_checkpoint_restore", {
    cwd,
    hash,
    ...(paths && paths.length > 0 ? { paths: [...paths] } : {}),
    ...(toHash ? { toHash } : {}),
  });
  return true;
}

/** on=true 暂存 / false 取消暂存；paths 为空 = 全部 */
export async function gitStage(
  cwd: string,
  paths: string[],
  on: boolean,
): Promise<void> {
  if (!isDesktop()) throw NOT_ON_WEB;
  await invoke("git_stage", { cwd, paths, on });
}

export async function gitCommit(
  cwd: string,
  message: string,
): Promise<string> {
  if (!isDesktop()) throw NOT_ON_WEB;
  const r = await invoke<{ hash: string }>("git_commit", { cwd, message });
  return r.hash;
}

export async function gitBranches(cwd: string): Promise<GitBranches | null> {
  if (!isDesktop()) return null;
  try {
    return await invoke<GitBranches>("git_branches", { cwd });
  } catch (err) {
    return swallowNotRepo(err);
  }
}

/**
 * 仓库发现：cwd 自身是仓库时回一个；是多仓库容器时回一层直接子仓库。
 * 只读轻量摘要（分支/改动数/领先落后），完整文件列表仍走 git_status。
 *
 * 读类已知状态（目录/workspace 缺失、非仓库、无 git、不可信路径）归一为
 * 空列表/missing；其它错误（IPC 断链、旧主进程没有 git_repos）继续抛，
 * 让 git-repos store 的失败重试逻辑生效，而不是把一次瞬时失败缓存成
 * 「没有仓库」30 秒。
 */
export async function gitRepos(cwd: string): Promise<GitRepoScan> {
  if (!isDesktop()) return { repos: [], missing: null };
  try {
    return await invoke<GitRepoScan>("git_repos", { cwd });
  } catch (err) {
    const code = gitErrorCode(err);
    if (code === "cwd-missing") return { repos: [], missing: "cwd" };
    if (code === "workspace-missing") {
      return { repos: [], missing: "workspace" };
    }
    if (
      code === "not-repo" ||
      code === "no-git" ||
      code === "cwd-not-allowed"
    ) {
      return { repos: [], missing: null };
    }
    throw err;
  }
}

/** 批量补仓库改动数/领先落后；未知错误抛给 store 重试 */
export async function gitRepoStats(
  cwds: readonly string[],
): Promise<GitRepoStats[]> {
  if (!isDesktop() || cwds.length === 0) return [];
  try {
    const res = await invoke<{ stats?: GitRepoStats[] }>("git_repo_stats", {
      cwds: [...cwds],
    });
    return Array.isArray(res?.stats) ? res.stats : [];
  } catch (err) {
    const code = gitErrorCode(err);
    if (
      code === "not-repo" ||
      code === "no-git" ||
      code === "cwd-not-allowed" ||
      code === "cwd-missing" ||
      code === "workspace-missing"
    ) {
      return [];
    }
    throw err;
  }
}

/** 文件树「只显示变更」的路径集合；known 读态归一为空，其它抛给 hook 重试 */
export async function gitChangedPaths(cwd: string): Promise<GitChangedPaths> {
  if (!isDesktop()) return { paths: [], repoCount: 0, missing: null };
  try {
    return await invoke<GitChangedPaths>("git_changed_paths", { cwd });
  } catch (err) {
    const code = gitErrorCode(err);
    if (code === "cwd-missing") {
      return { paths: [], repoCount: 0, missing: "cwd" };
    }
    if (code === "workspace-missing") {
      return { paths: [], repoCount: 0, missing: "workspace" };
    }
    if (
      code === "not-repo" ||
      code === "no-git" ||
      code === "cwd-not-allowed"
    ) {
      return { paths: [], repoCount: 0, missing: null };
    }
    throw err;
  }
}

export async function gitCheckout(
  cwd: string,
  name: string,
  create: boolean,
): Promise<void> {
  if (!isDesktop()) throw NOT_ON_WEB;
  await invoke("git_checkout", { cwd, name, create });
}

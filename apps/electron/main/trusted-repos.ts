/**
 * 受信 git 仓库根收集（git.ts / worktrees.ts 共用）：kv workspace + 项目
 * folders 表（旧库回退 kv "pi.projectDirs"）。只收集，不做存在性保证——
 * 调用方按需 realpath / 过滤。
 *
 * store 惰性 require（store → data → electron 顶层导入会在 bun test 炸），
 * 与 task-workspace-root / worktrees.ts 的惰性纪律一致。
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { trustedProjectRoots, trustedProjectRootsFromPaths } from "./project-roots";

interface StoreLike {
  kvGet(key: string): string | null;
  getDb(): {
    prepare(sql: string): { all(...args: unknown[]): unknown };
  };
}

function store(): StoreLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return (require("./store") as StoreLike) ?? null;
  } catch {
    // bun test / 无 electron 状态：store 载入失败 → 无受信根
    return null;
  }
}

export function trustedGitRepoRoots(): string[] {
  const s = store();
  if (!s) return [];
  try {
    const rows = s
      .getDb()
      .prepare("SELECT path FROM project_folders")
      .all() as { path: unknown }[];
    if (rows.length > 0) {
      return trustedProjectRootsFromPaths(rows.map((row) => row.path));
    }
  } catch {
    /* 旧库/迁移前：回退 kv */
  }
  try {
    return trustedProjectRoots(s.kvGet("pi.projectDirs"));
  } catch {
    /* 库不可用：无受信根 */
    return [];
  }
}

/** 该目录是否是 git 工作树根（`.git` 目录或 linked-worktree 的 `.git` 文件） */
export function hasGitDir(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

/**
 * git 命令/受管 worktree 的可信仓库路径：
 * 1) 受信根本身；
 * 2) 受信根下 ≤2 层且自身是 git 仓库——多仓库工作区两种常见形态：仓库直接
 *    放一层（`ws/bridge`），或聚合目录下再一层（`ws/zkdigimax-retail/
 *    retail-screendirect`）。信任面从一层放宽到两层；越出受信根由
 *    relative 判定拒绝（`..` 开头 / 绝对路径）。
 */
export function isTrustedRepoPath(
  realPath: string,
  roots: readonly string[],
): boolean {
  if (roots.includes(realPath)) return true;
  if (!hasGitDir(realPath)) return false;
  return roots.some((root) => {
    const rel = relative(root, realPath);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
    return rel.split(/[\\/]+/).filter(Boolean).length <= 2;
  });
}

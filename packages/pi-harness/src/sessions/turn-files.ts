/**
 * 非 git 工作区的轮文件增量：轮起点扫一份目录索引基线、轮终点再扫一次做差集，
 * 得到「本轮新增/修改且终态仍存在」的工作区相对路径。产物卡用它兜底
 * 脚本/插件写盘的交付物（PDF/图片等）——这类文件不经 write/edit 所有权层、
 * 也没有 git 影子快照，不能依赖模型在正文里自报。
 *
 * 为什么只在非 git 工作区做：git 仓库已有影子快照 whole-turn diff（检查点
 * settle 的 unattributedPaths 已经带交付物），不必在大仓库上全量 walk。
 * 终态差集天然排除「本轮生成又删掉的中间文件」；跳过依赖/缓存/隐藏技术目录，
 * 并设深度/文件数上限防异常大目录拖慢轮次收尾。
 */
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

export type WorkspaceFileEntry = { size: number; mtimeMs: number };
export type WorkspaceIndex = Map<string, WorkspaceFileEntry>;

/** 扫描跳过目录：依赖/缓存/版本库/虚拟环境等噪音，不是交付物来源 */
const SKIP_DIRS = new Set([
  ".git",
  // Kova 工作区内部状态/配置目录（.kova/plan/runtime.json、plans、memory…），
  // 不是用户交付物；不扫也不上报
  ".kova",
  "node_modules",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  "target",
]);

const MAX_DEPTH = 12;
const MAX_FILES = 4000;
/** 单轮 diff 上报上限（防极端写入洪泛把帧/台账撑大） */
export const MAX_TURN_FILE_PATHS = 200;

/** 目录是否位于 git 仓库内（含 worktree：.git 文件也算） */
export async function isGitWorkspace(cwd: string): Promise<boolean> {
  let dir = resolve(cwd);
  for (let depth = 0; depth < 40; depth += 1) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/**
 * 扫一份工作区目录索引（相对路径 → size + mtimeMs）。失败/不存在返回 null。
 * 文件数超上限后停止继续深入（尽量保留已扫部分）。
 */
export async function scanWorkspaceIndex(cwd: string): Promise<WorkspaceIndex | null> {
  const root = resolve(cwd);
  const index: WorkspaceIndex = new Map();
  let count = 0;
  let stopped = false;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (stopped) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 权限/竞态缺失：跳过该目录
    }
    for (const entry of entries) {
      if (stopped) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (depth >= MAX_DEPTH) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (count >= MAX_FILES) {
        stopped = true;
        return;
      }
      try {
        const info = await stat(full);
        if (!info.isFile()) continue;
        const rel = full.slice(root.length + 1).split(sep).join("/");
        if (!rel || rel.startsWith("..")) continue;
        index.set(rel, { size: info.size, mtimeMs: info.mtimeMs });
        count += 1;
      } catch {
        /* 扫描窗口内消失：忽略 */
      }
    }
  };

  try {
    const info = await stat(root);
    if (!info.isDirectory()) return null;
  } catch (error) {
    // 目录还没落盘（任务工作区懒创建）：视为空基线——本轮才创建的目录里
    // 出现的文件都应算「新增」；其他错误（权限等）按不可用放弃
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" ? index : null;
  }
  await walk(root, 0);
  return index;
}

/**
 * 两次索引的差集：新增 / size 或 mtime 变化的文件；删除的文件自动不在 current
 * 里。baseline 中已带「>= scanStartedAt」mtime 的条目也采纳——基线扫描与
 * 首轮写入并发时，写入可能恰好落在基线快照里（否则会漏掉）。
 */
export function diffWorkspaceIndex(
  baseline: WorkspaceIndex,
  current: WorkspaceIndex,
  scanStartedAt: number,
): string[] {
  const changed: string[] = [];
  for (const [rel, entry] of current) {
    const before = baseline.get(rel);
    if (
      !before ||
      before.size !== entry.size ||
      before.mtimeMs !== entry.mtimeMs ||
      (before.mtimeMs >= scanStartedAt && entry.mtimeMs >= scanStartedAt)
    ) {
      changed.push(rel);
    }
  }
  changed.sort();
  return changed.slice(0, MAX_TURN_FILE_PATHS);
}

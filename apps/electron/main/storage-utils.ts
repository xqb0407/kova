/**
 * 存储清理的纯 fs 工具：不 import electron，bun test 可直接跑。
 *
 * 扫描一律用 lstat 且不跟随符号链接：插件市场/检查点目录里可能有指向仓库外
 * 的链接，跟出去会把外部目录算进本应用占用，最坏还会撞上环路。清理也只处理
 * 链接本身或跳过，绝不跨出数据根。
 */
import { lstat, readdir, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

/** 扫描预算：与主进程原有的资源扫描同口径，避免超大目录按住事件循环 */
const DEFAULT_FILE_BUDGET = 200_000;
const YIELD_EVERY = 200;

export interface WalkStats {
  bytes: number;
  files: number;
  /** 目录内任一文件/子目录的最新 mtime；空目录取目录自身 mtime */
  newestMtimeMs: number;
  /** 触到文件数预算：bytes 偏小 */
  truncated: boolean;
}

export interface PruneResult {
  removed: number;
  freedBytes: number;
  failed: string[];
}

/**
 * 递归统计目录：异步分批，每 200 个条目让出事件循环。Windows 上逐文件
 * stat 很慢，同步扫几万文件会把所有窗口一起冻住（资源管理器卡死即此）。
 */
export async function walkStats(dir: string, budget = DEFAULT_FILE_BUDGET): Promise<WalkStats> {
  let bytes = 0;
  let files = 0;
  let newestMtimeMs = 0;
  const stack: string[] = [dir];
  let sinceYield = 0;
  while (stack.length > 0 && files < budget) {
    const current = stack.pop()!;
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (files >= budget) break;
      const p = join(current, name);
      let st;
      try {
        st = await lstat(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue; // 不跟随：链接不计入占用，也不影响保留期
      newestMtimeMs = Math.max(newestMtimeMs, st.mtimeMs);
      if (st.isDirectory()) {
        stack.push(p);
      } else {
        bytes += st.size;
        files += 1;
      }
      sinceYield += 1;
      if (sinceYield >= YIELD_EVERY) {
        sinceYield = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
  return { bytes, files, newestMtimeMs, truncated: files >= budget };
}

/** 单路径占用：散文件直接取 size，目录递归统计；链接按 0 计 */
export async function pathBytes(p: string): Promise<{ bytes: number; truncated: boolean }> {
  try {
    const st = await lstat(p);
    if (st.isSymbolicLink()) return { bytes: 0, truncated: false };
    if (!st.isDirectory()) return { bytes: st.size, truncated: false };
    const r = await walkStats(p);
    return { bytes: r.bytes, truncated: r.truncated };
  } catch {
    return { bytes: 0, truncated: false };
  }
}

/** 目标是否早于截止线（cutoff=null 表示"全部"），并保留最近 skipRecentMs 内动过的条目 */
function expired(mtimeMs: number, cutoffMs: number | null, nowMs: number, skipRecentMs: number): boolean {
  if (mtimeMs <= 0) return cutoffMs === null; // 取不到 mtime：只在"全部"时尝试
  if (mtimeMs > nowMs - skipRecentMs) return false; // 正在写/刚用过：不动
  return cutoffMs === null ? true : mtimeMs < cutoffMs;
}

/**
 * 按文件 mtime 清理目录内的散文件（调用方保证该目录只放清理对象，如
 * sessions/traces、sessions/subagents）。
 *
 * cutoffMs=null 表示"全部"，此时仍会跳过最近 skipRecentMs 内修改的文件，
 * 防止把正在写入的 .live.jsonl 删掉。
 */
export async function pruneFilesByMtime(
  root: string,
  cutoffMs: number | null,
  opts: { nowMs?: number; skipRecentMs?: number } = {},
): Promise<PruneResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const skipRecentMs = opts.skipRecentMs ?? 60 * 60 * 1000;
  let removed = 0;
  let freedBytes = 0;
  const failed: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return { removed, freedBytes, failed };
  }
  for (const name of names) {
    const p = join(root, name);
    let st;
    try {
      st = await lstat(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (!expired(st.mtimeMs, cutoffMs, nowMs, skipRecentMs)) continue;
    const size = st.size;
    try {
      await unlink(p);
      removed += 1;
      freedBytes += size;
    } catch (e: any) {
      failed.push(`${p}: ${e?.message ?? e}`);
    }
  }
  return { removed, freedBytes, failed };
}

/**
 * 按"目录内最新 mtime"清理整个目录（检查点影子仓库：refs/objects 会持续
 * 更新，单看目录自身 mtime 不可靠）。
 */
export async function pruneDirsByNewestMtime(
  root: string,
  cutoffMs: number | null,
  opts: {
    nowMs?: number;
    skipRecentMs?: number;
    /** 返回 true 的目录永远保留（如共享检查点里仍存在于会话表的 sessionId） */
    keepDir?: (name: string) => boolean;
  } = {},
): Promise<PruneResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const skipRecentMs = opts.skipRecentMs ?? 60 * 60 * 1000;
  let removed = 0;
  let freedBytes = 0;
  const failed: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return { removed, freedBytes, failed };
  }
  for (const name of names) {
    if (opts.keepDir?.(name)) continue;
    const p = join(root, name);
    let st;
    try {
      st = await lstat(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const walk = await walkStats(p);
    // 影子仓库的 refs 目录是"最近有没有用过"的最可靠信号：objects 可能先被
    // 预算截断，而 update-ref 一定会改 refs。单独补一次 refs 统计（很小）。
    const refs = await walkStats(join(p, "refs"));
    const newest = Math.max(walk.newestMtimeMs, st.mtimeMs, refs.newestMtimeMs);
    if (!expired(newest, cutoffMs, nowMs, skipRecentMs)) continue;
    try {
      await rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
      freedBytes += walk.bytes;
    } catch (e: any) {
      failed.push(`${p}: ${e?.message ?? e}`);
    }
  }
  return { removed, freedBytes, failed };
}

/**
 * 插件 git source 缓存：对齐 sidecar 的 30 天规则（安装/预览会 touch 命中
 * 的条目），中断 clone 留下的 `.tmp-` 目录满一小时即可清。
 */
export async function prunePluginSourceEntries(
  root: string,
  opts: { maxAgeMs?: number; tmpMaxAgeMs?: number; nowMs?: number } = {},
): Promise<PruneResult> {
  const maxAgeMs = opts.maxAgeMs ?? 30 * 24 * 60 * 60 * 1000;
  const tmpMaxAgeMs = opts.tmpMaxAgeMs ?? 60 * 60 * 1000;
  const nowMs = opts.nowMs ?? Date.now();
  let removed = 0;
  let freedBytes = 0;
  const failed: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return { removed, freedBytes, failed };
  }
  for (const name of names) {
    const p = join(root, name);
    let st;
    try {
      st = await lstat(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    const maxAge = name.includes(".tmp-") ? tmpMaxAgeMs : maxAgeMs;
    if (nowMs - st.mtimeMs <= maxAge) continue;
    const walk = st.isDirectory() ? await walkStats(p) : { bytes: st.size };
    try {
      await rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
      freedBytes += walk.bytes;
    } catch (e: any) {
      failed.push(`${p}: ${e?.message ?? e}`);
    }
  }
  return { removed, freedBytes, failed };
}

/** 数据库旧备份：state.db.bak-* / state.db.pre-*；绝不匹配 state.db 本体 */
export function isDbBackupEntry(name: string): boolean {
  return /^state\.db\.(?:bak|pre)(?:[-.]|$)/.test(name);
}

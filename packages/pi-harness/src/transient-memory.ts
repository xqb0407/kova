/**
 * 大转录等重分配请求后的显式 GC 辅助。
 *
 * 为什么需要：sidecar 每次 thread_snapshot / resolveSession 都要读整份 JSONL、
 * 逐行 JSON.parse 并序列化几十 MB 响应。Bun/JSC 的 GC 在这种大块分配后并不
 * 及时回收（实测连续打开长会话时 worker 的 heapUsed / RSS 持续攀升，显式
 * Bun.gc(true) 后回落）。
 *
 * 注意：已扩张的 JSC 堆在部分平台不会立刻把物理页还给 OS（macOS 实测 ps RSS
 * 仍高），所以主要手段仍是少分配（jsonl-lines 低分配遍历、快照逐条流式写出、
 * scanCache 复用同一文件扫描）；这里的 GC 是重请求后的兜底回收。
 *
 * 只作用于 Bun 运行时（sidecar 的生产形态）；Node/单测里没有 Bun.gc 时是 no-op。
 * 合并调度避免同一轮多个请求各扫一遍；延迟到宏任务，确保请求 handler 已经
 * 返回、局部大对象不再被栈引用。全量 GC 是同步停顿，不能每次大扫描都无条件
 * 触发：只在 heapUsed 超过阈值时才执行，避免把 GC 停顿带进活跃流式。
 */
type BunRuntime = {
  Bun?: { gc?: (force?: boolean) => void };
};

/** 调度延迟：合并同一轮多个扫描请求，也让当前响应先写完 */
const GC_DELAY_MS = 25;
/** 只有堆占用超过该阈值才做全量 GC（正常会话远低于此，不触发停顿） */
const DEFAULT_GC_HEAP_THRESHOLD_BYTES = 256 * 1024 * 1024;
/** 两次强制全量 GC 的最小间隔：避免常驻堆本来就超阈值时每次大扫描都停顿 */
const MIN_GC_INTERVAL_MS = 30_000;

let scheduled = false;
let lastGcAt = 0;

function bunGc(): ((force?: boolean) => void) | null {
  const gc = (globalThis as BunRuntime).Bun?.gc;
  return typeof gc === "function" ? gc : null;
}

function heapUsedBytes(): number | null {
  try {
    const used = process.memoryUsage().heapUsed;
    return typeof used === "number" ? used : null;
  } catch {
    return null;
  }
}

/** 请求返回后合并触发一次 full GC（非 Bun 运行时直接跳过；堆未超阈值跳过） */
export function scheduleTransientMemoryRelease(
  thresholdBytes = DEFAULT_GC_HEAP_THRESHOLD_BYTES,
): void {
  if (scheduled || !bunGc()) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    try {
      const now = Date.now();
      if (now - lastGcAt < MIN_GC_INTERVAL_MS) return;
      const used = heapUsedBytes();
      if (used !== null && used < thresholdBytes) return;
      lastGcAt = now;
      bunGc()?.(true);
    } catch {
      // GC 失败不能影响正常请求处理
    }
  }, GC_DELAY_MS);
}

/** 长驻进程的兜底回收：RSS 超过阈值时主动收一次（空闲扫描定时器里调用） */
export function releaseTransientMemoryIfBloated(
  rssThresholdBytes = 512 * 1024 * 1024,
): void {
  if (!bunGc()) return;
  try {
    const now = Date.now();
    if (now - lastGcAt < MIN_GC_INTERVAL_MS) return;
    if (process.memoryUsage().rss < rssThresholdBytes) return;
    lastGcAt = now;
    bunGc()?.(true);
  } catch {
    // 同上：诊断/优化路径绝不向调用方抛错
  }
}

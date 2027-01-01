/**
 * 从 trace 的 LLM 调用 span 派生平均输出速度。
 *
 * 口径（与主流客户端一致）：Σ outputTokens / Σ 生成耗时。生成耗时 = 首 token
 * 到回复结束的纯解码窗口 = span 时长 − 首 token 等待（attrs.ttftMs），不含
 * 网络排队与首 token 延迟。只要存在带 ttftMs 的调用就只用它们，旧记录（没有
 * ttftMs）不混进同一口径；全都没有时退化为端到端时长，读数会偏低。
 *
 * 子代理 run 挂在父会话的 trace 文件里，但上下文弹层看的是主代理，排除它们；
 * 会话中途切模型后也只取最近一次调用所用模型的 span，避免把不同模型的生成
 * 速度混进同一条读数。
 */
import type { PiTraceRun, PiTraceSpan } from "@/lib/pi/pi-bridge";

export type OutputSpeed = {
  /** token / 秒（扣除首 token 等待后的生成速度） */
  tokensPerSecond: number;
  /** 参与计算的 llm_call 次数 */
  calls: number;
  outputTokens: number;
  /** 生成耗时（已扣除有 TTFT 记录的调用；旧记录仍含首 token 等待） */
  durationMs: number;
  /** 带有效 TTFT 记录的平均首 token 等待；为 null 时读数退化为端到端口径 */
  avgTtftMs: number | null;
};

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** 取最近 maxCalls 次完成的 LLM 调用，算 token 加权平均输出速度 */
export function outputSpeedFromTrace(
  runs: readonly PiTraceRun[],
  maxCalls = 20,
): OutputSpeed | null {
  if (maxCalls <= 0) return null;

  const calls: {
    startMs: number;
    outputTokens: number;
    /** 计入速度的耗时：有 TTFT 时是解码窗口，否则退化为端到端时长 */
    decodeMs: number;
    /** 有效的首 token 等待；无/异常时缺省 */
    ttftMs?: number;
    model?: string;
  }[] = [];

  const visit = (span: PiTraceSpan): void => {
    if (span.kind === "llm_call") {
      const outputTokens = num(span.attrs?.outputTokens);
      const durationMs = span.endMs > 0 ? span.endMs - span.startMs : 0;
      // TTFT 必须落在 (0, durationMs) 内才可信：时钟跳变/旧口径下的异常值
      // 宁可整段按端到端算，也不减出负的或近乎为零的解码窗口
      const ttft = num(span.attrs?.ttftMs);
      const validTtft = ttft !== undefined && ttft > 0 && ttft < durationMs ? ttft : undefined;
      if (
        span.status === "ok" &&
        outputTokens !== undefined &&
        outputTokens > 0 &&
        durationMs > 0
      ) {
        const model = typeof span.attrs?.model === "string" ? span.attrs.model : undefined;
        calls.push({
          startMs: span.startMs,
          outputTokens,
          decodeMs: validTtft !== undefined ? durationMs - validTtft : durationMs,
          ...(validTtft !== undefined ? { ttftMs: validTtft } : {}),
          ...(model ? { model } : {}),
        });
      }
    }
    for (const child of span.children ?? []) visit(child);
  };

  for (const run of runs) {
    if (run.source === "subagent") continue;
    for (const span of run.spans) visit(span);
  }

  if (calls.length === 0) return null;

  // 按调用开始时刻取最近的一批；trace_query 本身按文件序返回，这里仍显式
  // 排序，避免旧记录/子代理合并后顺序不稳定
  calls.sort((a, b) => a.startMs - b.startMs);
  // 切模型后旧模型的调用不该掺进来：读数只代表最近一次调用所用的模型。
  // 最近一次没带 model（旧记录/异常 span）时不做过滤
  const latestModel = calls[calls.length - 1]!.model;
  const scoped = latestModel ? calls.filter((c) => c.model === latestModel) : calls;
  // 口径必须一致：只要存在带 TTFT 的调用，就只用它们算解码速度——旧记录
  // 只有端到端时长，掺进来会把读数重新拖低。全都没有 TTFT 时才整体退化。
  const timed = scoped.filter((c) => c.ttftMs !== undefined);
  const pool = timed.length > 0 ? timed : scoped;
  const recent = pool.slice(-maxCalls);
  const outputTokens = recent.reduce((sum, c) => sum + c.outputTokens, 0);
  const durationMs = recent.reduce((sum, c) => sum + c.decodeMs, 0);
  if (durationMs <= 0) return null;
  const ttfts = recent.flatMap((c) => (c.ttftMs !== undefined ? [c.ttftMs] : []));
  const avgTtftMs = ttfts.length > 0 ? ttfts.reduce((sum, v) => sum + v, 0) / ttfts.length : null;

  return {
    tokensPerSecond: outputTokens / (durationMs / 1000),
    calls: recent.length,
    outputTokens,
    durationMs,
    avgTtftMs,
  };
}

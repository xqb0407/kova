/**
 * 从 trace 的 LLM 调用 span 派生平均输出速度。
 *
 * 口径：Σ outputTokens / Σ(span.endMs − span.startMs)，只统计已收口、
 * status=ok 且输出非零的 llm_call。startMs 是请求创建时刻（早于首 token），
 * 所以这是端到端平均速度，包含网络等待与首 token 延迟；不是纯 decode 速度。
 *
 * 子代理 run 挂在父会话的 trace 文件里，但上下文弹层看的是主代理，排除它们，
 * 避免把不同模型/任务的生成速度混进同一条读数。
 */
import type { PiTraceRun, PiTraceSpan } from "@/lib/pi/pi-bridge";

export type OutputSpeed = {
  /** token / 秒 */
  tokensPerSecond: number;
  /** 参与计算的 llm_call 次数 */
  calls: number;
  outputTokens: number;
  durationMs: number;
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
    durationMs: number;
  }[] = [];

  const visit = (span: PiTraceSpan): void => {
    if (span.kind === "llm_call") {
      const outputTokens = num(span.attrs?.outputTokens);
      const durationMs = span.endMs > 0 ? span.endMs - span.startMs : 0;
      if (
        span.status === "ok" &&
        outputTokens !== undefined &&
        outputTokens > 0 &&
        durationMs > 0
      ) {
        calls.push({ startMs: span.startMs, outputTokens, durationMs });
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
  const recent = calls.slice(-maxCalls);
  const outputTokens = recent.reduce((sum, c) => sum + c.outputTokens, 0);
  const durationMs = recent.reduce((sum, c) => sum + c.durationMs, 0);
  if (durationMs <= 0) return null;

  return {
    tokensPerSecond: outputTokens / (durationMs / 1000),
    calls: recent.length,
    outputTokens,
    durationMs,
  };
}

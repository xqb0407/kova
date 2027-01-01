import { describe, expect, test } from "bun:test";
import type { PiTraceRun, PiTraceSpan, PiTraceStatus } from "@/lib/pi/pi-bridge";
import { outputSpeedFromTrace } from "./output-speed";

function llmCall(
  startMs: number,
  endMs: number,
  outputTokens: number,
  status: PiTraceStatus = "ok",
  attrs: Record<string, string | number | boolean> = {},
): PiTraceSpan {
  return {
    kind: "llm_call",
    startMs,
    endMs,
    status,
    attrs: { outputTokens, ...attrs },
  };
}

function run(
  source: PiTraceRun["source"],
  children: PiTraceSpan[],
): PiTraceRun {
  return {
    runId: `run-${source}`,
    sessionId: "s1",
    source,
    startMs: 0,
    endMs: 10_000,
    status: "ok",
    spans: [
      {
        kind: "turn",
        startMs: 0,
        endMs: 10_000,
        status: "ok",
        children,
      },
    ],
  };
}

describe("outputSpeedFromTrace", () => {
  test("token 加权平均：总量 / 总耗时，不是各次速度的算术平均", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [llmCall(0, 1_000, 100), llmCall(1_000, 5_000, 200)]),
    ]);
    expect(speed).toEqual({
      tokensPerSecond: 60,
      calls: 2,
      outputTokens: 300,
      durationMs: 5_000,
      avgTtftMs: null,
    });
  });

  test("扣除首 token 等待：分母只算解码窗口", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [llmCall(0, 10_000, 500, "ok", { ttftMs: 8_000 })]),
    ]);
    expect(speed).toEqual({
      tokensPerSecond: 250,
      calls: 1,
      outputTokens: 500,
      durationMs: 2_000,
      avgTtftMs: 8_000,
    });
  });

  test("TTFT 异常（0/负数/不小于总时长/非数字）按端到端回退", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [
        llmCall(0, 1_000, 100, "ok", { ttftMs: 0 }),
        llmCall(1_000, 2_000, 100, "ok", { ttftMs: -5 }),
        llmCall(2_000, 3_000, 100, "ok", { ttftMs: 3_000 }),
        llmCall(3_000, 4_000, 100, "ok", { ttftMs: "800" }),
      ]),
    ]);
    expect(speed).toEqual({
      tokensPerSecond: 100,
      calls: 4,
      outputTokens: 400,
      durationMs: 4_000,
      avgTtftMs: null,
    });
  });

  test("排除失败/空输出/零时长调用", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [
        llmCall(0, 1_000, 100),
        llmCall(1_000, 2_000, 500, "error"),
        llmCall(2_000, 3_000, 0),
        llmCall(3_000, 3_000, 100),
      ]),
    ]);
    expect(speed).toEqual({
      tokensPerSecond: 100,
      calls: 1,
      outputTokens: 100,
      durationMs: 1_000,
      avgTtftMs: null,
    });
  });

  test("排除子代理 run，只统计主代理", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [llmCall(0, 1_000, 100)]),
      run("subagent", [llmCall(0, 1_000, 1_000)]),
    ]);
    expect(speed?.tokensPerSecond).toBe(100);
    expect(speed?.calls).toBe(1);
  });

  test("切模型后只统计最近一次调用所用的模型", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [
        llmCall(0, 1_000, 100, "ok", { model: "p/old" }),
        llmCall(1_000, 3_000, 900, "ok", { model: "p/new", ttftMs: 1_000 }),
        llmCall(3_000, 5_000, 200, "ok", { model: "p/new", ttftMs: 1_000 }),
      ]),
    ]);
    // 旧模型的 100 tokens/1s 不掺入；新模型 = 1100 / (1s + 1s) = 550 tok/s
    expect(speed).toEqual({
      tokensPerSecond: 550,
      calls: 2,
      outputTokens: 1_100,
      durationMs: 2_000,
      avgTtftMs: 1_000,
    });
  });

  test("口径一致：有 TTFT 记录时只用带 TTFT 的调用，旧记录不拖低读数", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [
        // 旧记录只有端到端 10s（看似 10 tok/s）；新记录解码窗口 1s（500 tok/s）
        llmCall(0, 10_000, 100),
        llmCall(10_000, 12_000, 500, "ok", { ttftMs: 1_000 }),
      ]),
    ]);
    expect(speed).toEqual({
      tokensPerSecond: 500,
      calls: 1,
      outputTokens: 500,
      durationMs: 1_000,
      avgTtftMs: 1_000,
    });
  });

  test("平均 TTFT 按调用算术平均，速度仍按 token 加权", () => {
    const speed = outputSpeedFromTrace([
      run("ui", [
        // 解码窗口 8s + 2s = 10s；平均 TTFT = (2s + 4s) / 2 = 3s
        llmCall(0, 10_000, 1_000, "ok", { ttftMs: 2_000 }),
        llmCall(10_000, 16_000, 10, "ok", { ttftMs: 4_000 }),
      ]),
    ]);
    expect(speed).toEqual({
      tokensPerSecond: 101,
      calls: 2,
      outputTokens: 1_010,
      durationMs: 10_000,
      avgTtftMs: 3_000,
    });
  });

  test("只取最近 maxCalls 次调用", () => {
    const speed = outputSpeedFromTrace(
      [
        run("ui", [
          llmCall(0, 1_000, 100),
          llmCall(1_000, 3_000, 200),
          llmCall(3_000, 6_000, 300),
        ]),
      ],
      2,
    );
    expect(speed).toEqual({
      tokensPerSecond: 100,
      calls: 2,
      outputTokens: 500,
      durationMs: 5_000,
      avgTtftMs: null,
    });
  });

  test("没有有效调用时返回 null", () => {
    expect(outputSpeedFromTrace([run("ui", [])])).toBeNull();
    expect(outputSpeedFromTrace([run("ui", [llmCall(0, 1_000, 100)])], 0)).toBeNull();
  });

  test("跨 run 按调用开始时间取最近，不按 run 顺序盲取", () => {
    const newerRun = run("ui", [llmCall(5_000, 6_000, 300)]);
    const olderRun = run("ui", [llmCall(0, 1_000, 100)]);
    // trace_query 的输入顺序不稳定时，maxCalls=1 仍应选中更晚开始的那次
    expect(outputSpeedFromTrace([newerRun, olderRun], 1)?.tokensPerSecond).toBe(300);
    expect(outputSpeedFromTrace([olderRun, newerRun], 1)?.tokensPerSecond).toBe(300);
  });

  test("忽略非数字的 outputTokens", () => {
    const span: PiTraceSpan = {
      kind: "llm_call",
      startMs: 0,
      endMs: 1_000,
      status: "ok",
      attrs: { outputTokens: "100" },
    };
    expect(outputSpeedFromTrace([run("ui", [span])])).toBeNull();
  });
});

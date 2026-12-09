import { describe, expect, test } from "bun:test";
import type { PiTraceRun, PiTraceSpan, PiTraceStatus } from "@/lib/pi/pi-bridge";
import { outputSpeedFromTrace } from "./output-speed";

function llmCall(
  startMs: number,
  endMs: number,
  outputTokens: number,
  status: PiTraceStatus = "ok",
): PiTraceSpan {
  return {
    kind: "llm_call",
    startMs,
    endMs,
    status,
    attrs: { outputTokens },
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

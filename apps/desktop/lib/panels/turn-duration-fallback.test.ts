import { describe, expect, test } from "bun:test";

import {
  computeTurnDurationMs,
  getTurnTiming,
  noteTurnEnd,
  noteTurnStart,
} from "./turn-collapse";

describe("computeTurnDurationMs 的 startFallback", () => {
  const key = "t:fallback";
  const start = 1_700_000_000_000;

  test("台账缺 start 时用轮首时间戳兜底，能算出时长", () => {
    // 只有结束时刻 + 轮首时间戳（中断/旧转录的典型形态）
    expect(computeTurnDurationMs(undefined, start + 8_000, false, start)).toBe(8_000);
  });

  test("台账有 start 时以台账为准，兜底不覆盖", () => {
    noteTurnStart(key, start + 5_000);
    noteTurnEnd(key, start + 9_000);
    expect(
      computeTurnDurationMs(getTurnTiming(key), start + 9_000, false, start),
    ).toBe(4_000);
  });

  test("两者都缺时返回 undefined（调用方据此整行不渲染）", () => {
    expect(computeTurnDurationMs(undefined, null, false, null)).toBeUndefined();
    expect(computeTurnDurationMs(undefined, start + 8_000, false, null)).toBeUndefined();
  });

  test("运行中恒为 undefined", () => {
    expect(computeTurnDurationMs(undefined, start + 8_000, true, start)).toBeUndefined();
  });
});

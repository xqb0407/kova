import { describe, expect, test } from "bun:test";
import {
  consumePendingStop,
  isPromptStarting,
  notePromptSettled,
  notePromptStarting,
  requestPendingStop,
  resetPendingStopsForTest,
} from "../../src/sessions/pending-stops";

describe("pending stop", () => {
  test("同一 threadId 只消费一次", () => {
    resetPendingStopsForTest();
    notePromptStarting("th-1");
    expect(requestPendingStop("th-1")).toBe(true);
    expect(consumePendingStop("th-1")).toBe(true);
    expect(consumePendingStop("th-1")).toBe(false);
  });

  test("不同 threadId 互不影响", () => {
    resetPendingStopsForTest();
    notePromptStarting("th-1");
    expect(requestPendingStop("th-1")).toBe(true);
    expect(requestPendingStop("th-2")).toBe(false);
    expect(consumePendingStop("th-2")).toBe(false);
    expect(consumePendingStop("th-1")).toBe(true);
  });

  test("没有 prompt 在开跑：迟到 Stop 直接忽略", () => {
    resetPendingStopsForTest();
    expect(requestPendingStop("th-late")).toBe(false);
    expect(consumePendingStop("th-late")).toBe(false);
  });

  test("turn 收尾清 starting 与未消费的 pending", () => {
    resetPendingStopsForTest();
    notePromptStarting("th-1");
    expect(requestPendingStop("th-1")).toBe(true);
    notePromptSettled("th-1");
    expect(isPromptStarting("th-1")).toBe(false);
    expect(consumePendingStop("th-1")).toBe(false);
  });
});

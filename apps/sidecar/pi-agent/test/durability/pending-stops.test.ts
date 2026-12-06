import { describe, expect, test } from "bun:test";
import {
  consumePendingStop,
  requestPendingStop,
  resetPendingStopsForTest,
} from "../../src/sessions/pending-stops";

describe("pending stop", () => {
  test("同一 threadId 只消费一次", () => {
    resetPendingStopsForTest();
    requestPendingStop("th-1");
    expect(consumePendingStop("th-1")).toBe(true);
    expect(consumePendingStop("th-1")).toBe(false);
  });

  test("不同 threadId 互不影响", () => {
    resetPendingStopsForTest();
    requestPendingStop("th-1");
    expect(consumePendingStop("th-2")).toBe(false);
    expect(consumePendingStop("th-1")).toBe(true);
  });
});

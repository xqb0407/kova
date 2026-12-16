import { describe, expect, test } from "bun:test";
import {
  clearTurnShotsForSession,
  recordTurnShot,
  resetTurnShotsForTest,
  turnShotsForTest,
  type TurnShot,
} from "@/lib/pi/pi-turn-shots";

/**
 * 轮尾截图台账：按 turnId 键入、同轮覆盖（goal 续跑最后一张 = 最终状态）、
 * 上限淘汰最旧。localStorage 在 bun test 里不可用，写入静默降级为内存态——
 * 持久层往返由桌面端手测覆盖（刷新后卡片仍在）。
 */

const shot = (turnId: string, overrides: Partial<TurnShot> = {}): TurnShot => ({
  turnId,
  ref: `turn-shots/s1/${turnId}.png`,
  mimeType: "image/png",
  capturedAt: Date.now(),
  ...overrides,
});

describe("recordTurnShot", () => {
  test("同 turnId 覆盖：同轮多段 run 只留最终状态那张", () => {
    resetTurnShotsForTest();
    recordTurnShot("t-overwrite", shot("pi-1", { ref: "turn-shots/s1/first.png" }));
    recordTurnShot("t-overwrite", shot("pi-1", { ref: "turn-shots/s1/final.png" }));
    const map = turnShotsForTest("t-overwrite");
    expect(map.size).toBe(1);
    expect(map.get("pi-1")?.ref).toBe("turn-shots/s1/final.png");
  });

  test("不同轮并存；超上限淘汰最旧条目", () => {
    resetTurnShotsForTest();
    for (let i = 0; i < 22; i += 1) {
      recordTurnShot("t-cap", shot(`pi-${i}`));
    }
    const map = turnShotsForTest("t-cap");
    expect(map.size).toBe(20);
    // Map 插入序淘汰：最早的 pi-0/pi-1 出局，最新的保留
    expect(map.has("pi-0")).toBe(false);
    expect(map.has("pi-1")).toBe(false);
    expect(map.has("pi-21")).toBe(true);
  });

  test("turnId/ref/mimeType 缺失的载荷拒收（坏帧不进台账）", () => {
    resetTurnShotsForTest();
    recordTurnShot("t-invalid", shot("", { ref: "turn-shots/s1/x.png" }));
    recordTurnShot("t-invalid", shot("pi-1", { ref: "" }));
    recordTurnShot("t-invalid", shot("pi-2", { mimeType: "" }));
    expect(turnShotsForTest("t-invalid").size).toBe(0);
  });

  test("会话删除只清本会话；空 turnId 的 threadId 调用无副作用", () => {
    resetTurnShotsForTest();
    recordTurnShot("t-clear-a", shot("pi-1"));
    recordTurnShot("t-clear-b", shot("pi-2"));
    clearTurnShotsForSession("t-clear-a");
    clearTurnShotsForSession("");
    expect(turnShotsForTest("t-clear-a").size).toBe(0);
    expect(turnShotsForTest("t-clear-b").size).toBe(1);
  });
});

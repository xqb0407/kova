/**
 * 并入投递登记：受理 → 落盘 → 回队/终止的 active 集合语义。
 * 只测状态机；thread_event 出帧由 prompt-pipeline/protocol 测试覆盖。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  clearSteerDeliveries,
  noteSteerAccepted,
  noteSteerRecorded,
  resetSteerDeliveriesForTests,
  settleSteerDelivery,
  steerDeliveriesFor,
} from "../../src/sessions/steer-delivery";

beforeEach(() => {
  resetSteerDeliveriesForTests();
});

describe("steer-delivery registry", () => {
  test("受理 → 落盘 → 回队：active 集合只在受理/落盘阶段保留", () => {
    noteSteerAccepted("s1", {
      requestId: "pi-1",
      turnId: "turn-1",
      text: "先查日志",
      attachments: [{ name: "a.png", mimeType: "image/png", data: "AAAA" }],
    });
    expect(steerDeliveriesFor("s1")).toEqual([
      {
        requestId: "pi-1",
        turnId: "turn-1",
        text: "先查日志",
        attachments: [{ name: "a.png", mimeType: "image/png", data: "AAAA" }],
        phase: "accepted",
      },
    ]);

    noteSteerRecorded("s1", "pi-1", 42);
    expect(steerDeliveriesFor("s1")[0]).toMatchObject({
      phase: "recorded",
      messageSeq: 42,
    });

    // 回队后 active 集合里不再有它：队列行是接替展示，不能靠它延长 FIFO 引擎
    settleSteerDelivery("s1", "pi-1", "requeued");
    expect(steerDeliveriesFor("s1")).toEqual([]);
  });

  test("同一 requestId 重复受理：更新而不是追加（回队后再次并入）", () => {
    noteSteerAccepted("s1", { requestId: "pi-1", text: "v1" });
    noteSteerAccepted("s1", { requestId: "pi-1", text: "v2" });
    expect(steerDeliveriesFor("s1")).toEqual([
      { requestId: "pi-1", text: "v2", phase: "accepted" },
    ]);
  });

  test("落盘回调早于受理（乱序）：不凭空创建投递", () => {
    noteSteerRecorded("s1", "pi-1", 7);
    expect(steerDeliveriesFor("s1")).toEqual([]);
  });

  test("会话删除清空整表", () => {
    noteSteerAccepted("s1", { requestId: "pi-1", text: "a" });
    noteSteerAccepted("s1", { requestId: "pi-2", text: "b" });
    clearSteerDeliveries("s1");
    expect(steerDeliveriesFor("s1")).toEqual([]);
  });
});

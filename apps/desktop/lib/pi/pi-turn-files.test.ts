import { describe, expect, test } from "bun:test";
import {
  clearTurnFilesForSession,
  recordTurnFiles,
  resetTurnFilesForTest,
  turnFilesForTest,
  type TurnFiles,
} from "@/lib/pi/pi-turn-files";

/**
 * 轮文件增量台账：按 turnId 键入、同轮路径并集合并（goal 续跑多段上报）、
 * 锚点 pi-msg:<seq> 保留、上限淘汰最旧。localStorage 在 bun test 里不可用，
 * 写入静默降级为内存态。
 */

const entry = (turnId: string, paths: string[], overrides: Partial<TurnFiles> = {}): TurnFiles => ({
  turnId,
  paths,
  capturedAt: Date.now(),
  ...overrides,
});

describe("recordTurnFiles", () => {
  test("同 turnId 多次上报：路径并集合并、去重，锚点保留", () => {
    resetTurnFilesForTest();
    recordTurnFiles(
      "t-merge",
      entry("pi-1", ["out/report.pdf"], { anchorMessageId: "pi-msg:7" }),
    );
    recordTurnFiles("t-merge", entry("pi-1", ["out/report.pdf", "img/cover.png"]));
    const map = turnFilesForTest("t-merge");
    expect(map.size).toBe(1);
    expect(map.get("pi-1")?.paths).toEqual(["out/report.pdf", "img/cover.png"]);
    expect(map.get("pi-1")?.anchorMessageId).toBe("pi-msg:7");
  });

  test("不同轮并存；超上限淘汰最旧条目", () => {
    resetTurnFilesForTest();
    for (let i = 0; i < 22; i += 1) {
      recordTurnFiles("t-cap", entry(`pi-${i}`, [`f${i}.md`]));
    }
    const map = turnFilesForTest("t-cap");
    expect(map.size).toBe(20);
    expect(map.has("pi-0")).toBe(false);
    expect(map.has("pi-1")).toBe(false);
    expect(map.has("pi-21")).toBe(true);
  });

  test("空 turnId / 空 paths 的载荷拒收（坏帧不进台账）", () => {
    resetTurnFilesForTest();
    recordTurnFiles("t-invalid", entry("", ["a.pdf"]));
    recordTurnFiles("t-invalid", entry("pi-1", []));
    recordTurnFiles("t-invalid", entry("pi-2", ["", 123 as unknown as string]));
    expect(turnFilesForTest("t-invalid").size).toBe(0);
  });

  test("会话删除只清本会话；空 threadId 无副作用", () => {
    resetTurnFilesForTest();
    recordTurnFiles("t-clear-a", entry("pi-1", ["a.pdf"]));
    recordTurnFiles("t-clear-b", entry("pi-2", ["b.pdf"]));
    clearTurnFilesForSession("t-clear-a");
    clearTurnFilesForSession("");
    expect(turnFilesForTest("t-clear-a").size).toBe(0);
    expect(turnFilesForTest("t-clear-b").size).toBe(1);
  });
});

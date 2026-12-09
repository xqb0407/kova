import { describe, expect, it } from "bun:test";
import {
  filterHistoryItems,
  filterTasks,
  flattenRunHistory,
  formatRunDuration,
  groupHistory,
  groupHistoryByDay,
  historyStatusLabel,
  isStoppedMessage,
  isStoppedRun,
  localDayKey,
  type HistoryItem,
} from "./automation-history";

/** 本地时刻构造 ISO（断言与时区无关） */
const at = (y: number, mo: number, d: number, h = 0, mi = 0) =>
  new Date(y, mo, d, h, mi).toISOString();

const item = (over: Partial<HistoryItem>): HistoryItem => ({
  runId: "r",
  taskId: "t",
  taskName: "任务",
  status: "success",
  createdAt: at(2026, 8, 15, 10, 0),
  ...over,
});

describe("automation-history", () => {
  it("historyStatusLabel 已知状态翻中文，未知原样", () => {
    expect(historyStatusLabel("success")).toBe("成功");
    expect(historyStatusLabel("queued")).toBe("排队中");
    expect(historyStatusLabel("custom-thing")).toBe("custom-thing");
  });

  it("flattenRunHistory 摊平补任务名并按时间倒序", () => {
    const tasks = [
      {
        id: "a",
        name: "晨报",
        runHistory: [
          { id: "a1", status: "success", createdAt: at(2026, 8, 14, 9, 0) },
          { id: "a2", status: "error", createdAt: at(2026, 8, 15, 9, 0) },
        ],
      },
      { id: "b", runHistory: [{ id: "b1", status: "success", createdAt: at(2026, 8, 15, 8, 0) }] },
      { id: "c" },
    ];
    const flat = flattenRunHistory(tasks);
    expect(flat.map((i) => i.runId)).toEqual(["a2", "b1", "a1"]);
    expect(flat[1]?.taskName).toBe("未命名任务");
    expect(flat[0]?.message).toBeUndefined();
  });

  it("groupHistoryByDay 今天/昨天/更早标签，组内保持倒序", () => {
    const now = new Date(2026, 8, 15, 23, 0).getTime();
    const groups = groupHistoryByDay(
      [
        item({ runId: "x1", createdAt: at(2026, 8, 15, 20, 0) }),
        item({ runId: "x2", createdAt: at(2026, 8, 15, 8, 0) }),
        item({ runId: "x3", createdAt: at(2026, 8, 14, 22, 0) }),
        item({ runId: "x4", createdAt: at(2025, 8, 14, 10, 0) }),
      ],
      now,
    );
    expect(groups.map((g) => g.label)).toEqual(["今天", "昨天", "2025年9月14日"]);
    expect(groups[0]?.items.map((i) => i.runId)).toEqual(["x1", "x2"]);
  });

  it("localDayKey 用本地日历日", () => {
    expect(localDayKey(at(2026, 8, 15, 23, 59))).toBe("2026-09-15");
    expect(localDayKey("not-a-date")).toBe("invalid");
  });

  it("filterTasks 关键词命中名称/指令，状态按启用/暂停/失败", () => {
    const tasks = [
      { id: "1", name: "每日晨报", prompt: "汇总日程", enabled: true, lastStatus: "success" },
      { id: "2", name: "备份", prompt: "打包 CHANGELOG 归档", enabled: false, lastStatus: "error" },
      { id: "3", name: "", prompt: "清理临时文件", enabled: true },
    ];
    expect(filterTasks(tasks, "晨报", "all").map((t) => t.id)).toEqual(["1"]);
    expect(filterTasks(tasks, "changelog", "all").map((t) => t.id)).toEqual(["2"]);
    expect(filterTasks(tasks, "", "paused").map((t) => t.id)).toEqual(["2"]);
    expect(filterTasks(tasks, "", "error").map((t) => t.id)).toEqual(["2"]);
    expect(filterTasks(tasks, "", "enabled").map((t) => t.id)).toEqual(["1", "3"]);
  });

  it("filterHistoryItems 命中任务名或状态中文", () => {
    const items = [
      item({ runId: "1", taskName: "晨报", status: "success" }),
      item({ runId: "2", taskName: "备份", status: "error" }),
    ];
    expect(filterHistoryItems(items, "晨报").map((i) => i.runId)).toEqual(["1"]);
    expect(filterHistoryItems(items, "失败").map((i) => i.runId)).toEqual(["2"]);
    expect(filterHistoryItems(items, "  ")).toHaveLength(2);
  });

  it("filterHistoryItems 支持任务与状态下拉", () => {
    const items = [
      item({ runId: "1", taskId: "a", status: "success" }),
      item({ runId: "2", taskId: "b", status: "error" }),
      item({ runId: "3", taskId: "a", status: "running" }),
    ];
    expect(filterHistoryItems(items, "", { taskId: "a" }).map((i) => i.runId)).toEqual([
      "1",
      "3",
    ]);
    expect(filterHistoryItems(items, "", { status: "error" }).map((i) => i.runId)).toEqual([
      "2",
    ]);
    expect(filterHistoryItems(items, "", { taskId: "all", status: "all" })).toHaveLength(3);
  });

  it("flattenRunHistory 透传 trigger / finishedAt", () => {
    const flat = flattenRunHistory([
      {
        id: "a",
        name: "晨报",
        runHistory: [
          {
            id: "a1",
            status: "success",
            createdAt: at(2026, 8, 15, 9, 0),
            finishedAt: at(2026, 8, 15, 9, 2),
            trigger: "manual",
          },
        ],
      },
    ]);
    expect(flat[0]).toMatchObject({
      trigger: "manual",
      finishedAt: at(2026, 8, 15, 9, 2),
    });
  });

  it("groupHistory 支持按周 / 按月，且保留组内倒序", () => {
    const now = new Date(2026, 8, 16, 12, 0).getTime();
    const items = [
      item({ runId: "w1", createdAt: at(2026, 8, 16, 10, 0) }),
      item({ runId: "w2", createdAt: at(2026, 8, 14, 10, 0) }),
      item({ runId: "w3", createdAt: at(2026, 8, 9, 10, 0) }),
      item({ runId: "m1", createdAt: at(2026, 7, 31, 10, 0) }),
    ];
    expect(groupHistory(items, "week", now).map((g) => g.label)).toEqual([
      "本周",
      "上周",
      "8月31日 – 9月6日",
    ]);
    expect(groupHistory(items, "month", now).map((g) => g.label)).toEqual([
      "本月",
      "上月",
    ]);
    expect(groupHistory(items, "week", now)[0]?.items.map((i) => i.runId)).toEqual([
      "w1",
      "w2",
    ]);
  });

  it("formatRunDuration 从开始到结算算耗时，缺结束时刻回空串", () => {
    const start = new Date(2026, 8, 15, 9, 0, 0).toISOString();
    expect(formatRunDuration(start, new Date(2026, 8, 15, 9, 0, 1).toISOString())).toBe("1s");
    expect(formatRunDuration(start, new Date(2026, 8, 15, 9, 3, 36).toISOString())).toBe(
      "3m 36s",
    );
    expect(formatRunDuration(start, new Date(2026, 8, 15, 10, 5, 0).toISOString())).toBe("1h 5m");
    expect(formatRunDuration(start)).toBe("");
  });

  it("isStoppedRun 只认用户主动停止的 error 文案", () => {
    expect(isStoppedRun({ status: "error", message: "Run aborted by stop request" })).toBe(true);
    expect(isStoppedRun({ status: "error", message: "boom" })).toBe(false);
    expect(isStoppedRun({ status: "success", message: "Run aborted by stop request" })).toBe(
      false,
    );
  });

  it("isStoppedMessage 不看状态，只认停止文案（卡片/横幅隐藏内部错误用）", () => {
    expect(isStoppedMessage("run aborted by stop request")).toBe(true);
    expect(isStoppedMessage("stopped by user")).toBe(true);
    expect(isStoppedMessage("boom")).toBe(false);
    expect(isStoppedMessage(undefined)).toBe(false);
  });

  it("filterHistoryItems 的「失败」不含手动停止，停止记录单独筛", () => {
    const items = [
      item({ runId: "stopped", status: "error", message: "Run aborted by stop request" }),
      item({ runId: "failed", status: "error", message: "boom" }),
      item({ runId: "ok", status: "success" }),
    ];
    expect(filterHistoryItems(items, "", { status: "error" }).map((i) => i.runId)).toEqual([
      "failed",
    ]);
    expect(filterHistoryItems(items, "", { status: "stopped" }).map((i) => i.runId)).toEqual([
      "stopped",
    ]);
    expect(filterHistoryItems(items, "已停止").map((i) => i.runId)).toEqual(["stopped"]);
  });
});

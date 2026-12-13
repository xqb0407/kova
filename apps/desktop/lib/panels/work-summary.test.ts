import { describe, expect, test } from "bun:test";
import type { PartState } from "@assistant-ui/react";
import { packWorkSummary } from "./work-summary";

/** 只造 packWorkSummary 用得到的字段：type / toolName / args / text */
const tool = (toolName: string, args?: unknown): PartState =>
  ({ type: "tool-call", toolName, args }) as unknown as PartState;
const reasoning = (text = "想一下"): PartState =>
  ({ type: "reasoning", text }) as unknown as PartState;
const text = (t = "正文"): PartState =>
  ({ type: "text", text: t }) as unknown as PartState;

const pack = (parts: PartState[]) =>
  packWorkSummary(
    parts,
    parts.map((_, i) => i),
  );

describe("packWorkSummary", () => {
  test("按类别计数：查阅/命令/浏览各自累加", () => {
    const s = pack([tool("read"), tool("grep"), tool("bash"), tool("browser_click")]);
    expect(s).toMatchObject({
      inspect: 2,
      terminal: 1,
      browser: 1,
      modify: 0,
      skill: 0,
      opened: 0,
      other: 0,
    });
  });

  test("改动文件按 file_path 去重，拿不到路径时退回调用次数", () => {
    const dedup = pack([
      tool("edit", { file_path: "/a.ts" }),
      tool("write", { file_path: "/a.ts" }),
      tool("edit", { file_path: "/b.ts" }),
    ]);
    expect(dedup.modify).toBe(2);

    const noPath = pack([tool("edit", {}), tool("edit")]);
    expect(noPath.modify).toBe(2);
  });

  test("技能与面板打开走独立计数，其余进 other", () => {
    const s = pack([
      tool("use_skill"),
      tool("open_file", { path: "/a.html" }),
      tool("mcp_status"),
      tool("Task"),
    ]);
    expect(s).toMatchObject({ skill: 1, opened: 1, other: 2, inspect: 0 });
  });

  test("run_code（代码模式）单列，不算「其他工具」", () => {
    const s = pack([tool("run_code"), tool("run_code"), tool("mcp_status")]);
    expect(s).toMatchObject({ code: 2, other: 1, terminal: 0, inspect: 0 });
  });

  test("隐藏工具与正文/空白正文都不计数，思考段单独累加", () => {
    const s = pack([
      reasoning(),
      reasoning(),
      tool("todo"),
      tool("code_review_comment"),
      text(),
      text("\n\n"),
    ]);
    expect(s).toMatchObject({ thoughts: 2, inspect: 0, other: 0, terminal: 0 });
  });

  test("越界索引静默跳过（分组 indices 与 parts 长度短暂不一致时不炸）", () => {
    const parts = [tool("read")];
    expect(packWorkSummary(parts, [0, 5, -1])).toMatchObject({ inspect: 1 });
  });
});

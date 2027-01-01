import { describe, expect, test } from "bun:test";
import type { PartState } from "@assistant-ui/react";
import {
  packWorkSummary,
  workSectionHasVisibleContent,
} from "./work-summary";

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

  test("技能与面板打开走独立计数，其余进 other；委派不计入组头", () => {
    const s = pack([
      tool("use_skill"),
      tool("open_file", { path: "/a.html" }),
      tool("mcp_status"),
      // 委派族：行的专属 UI（子智能体名 · 描述）已表达语义，组头不数
      tool("Task"),
      tool("TaskWait"),
      tool("SendMessage"),
    ]);
    expect(s).toMatchObject({
      skill: 1,
      opened: 1,
      other: 1,
      inspect: 0,
      // 委派不计入组头，但行要渲染：空判据用 visibleCalls
      visibleCalls: 6,
    });
  });

  test("纯委派块 visibleCalls 非零，不会被空判据吞掉", () => {
    const s = pack([tool("Task"), tool("TaskWait")]);
    expect(s).toMatchObject({
      visibleCalls: 2,
      inspect: 0,
      terminal: 0,
      other: 0,
      thoughts: 0,
    });
    expect(workSectionHasVisibleContent(s)).toBe(true);
  });

  test("WorkSection 空判据：隐藏工具不算，委派与思考算", () => {
    expect(workSectionHasVisibleContent(pack([tool("TodoWrite")]))).toBe(false);
    expect(workSectionHasVisibleContent(pack([tool("TodoRead")]))).toBe(false);
    expect(
      workSectionHasVisibleContent(pack([tool("code_comment")])),
    ).toBe(false);
    // 改名前的工具名（历史会话）同样不占工具行
    expect(
      workSectionHasVisibleContent(pack([tool("code_review_comment")])),
    ).toBe(false);
    expect(workSectionHasVisibleContent(pack([tool("Task")]))).toBe(true);
    expect(workSectionHasVisibleContent(pack([reasoning()]))).toBe(true);
    expect(workSectionHasVisibleContent(pack([]))).toBe(false);
  });

  test("run_code（代码模式）单列，不算「其他工具」", () => {
    const s = pack([tool("run_code"), tool("run_code"), tool("mcp_status")]);
    expect(s).toMatchObject({ code: 2, other: 1, terminal: 0, inspect: 0 });
  });

  test("MCP 网关与直连 mcp__server__tool 单列，不再算「其他工具」", () => {
    const s = pack([
      tool("mcp", { action: "call", tool: "dbx__dbx_execute_query" }),
      tool("mcp__dbx__dbx_execute_query", { query: "select 1" }),
      tool("mcp_status"),
    ]);
    expect(s).toMatchObject({ mcp: 2, other: 1, visibleCalls: 3 });
  });

  test("隐藏工具与正文/空白正文都不计数，思考段单独累加", () => {
    const s = pack([
      reasoning(),
      reasoning(),
      tool("TodoWrite"),
      tool("TodoRead"),
      tool("code_comment"),
      tool("code_review_comment"),
      text(),
      text("\n\n"),
    ]);
    expect(s).toMatchObject({
      thoughts: 2,
      inspect: 0,
      other: 0,
      terminal: 0,
      visibleCalls: 0,
    });
  });

  test("越界索引静默跳过（分组 indices 与 parts 长度短暂不一致时不炸）", () => {
    const parts = [tool("read")];
    expect(packWorkSummary(parts, [0, 5, -1])).toMatchObject({ inspect: 1 });
  });
});

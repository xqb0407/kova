import { describe, expect, it } from "bun:test";
import {
  collectReviewFindings,
  reviewFindingsToCodeComments,
} from "./review-findings";

describe("审查 findings 聚合（用户评论 + Agent 工具）", () => {
  it("收集用户评论与 Agent tool-call，保持消息顺序", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "data",
            name: "codeComments",
            data: {
              comments: [
                {
                  id: "c1",
                  path: "src/a.ts",
                  startLine: 3,
                  endLine: 4,
                  comment: "这里的边界对吗？",
                },
              ],
            },
          },
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t1",
            args: {
              file: "src/b.ts",
              title: "Off-by-one",
              body: "Loop goes past the end.",
              startLine: 10,
              severity: 2,
            },
          },
        ],
      },
    ]);
    expect(findings).toEqual([
      expect.objectContaining({
        source: "user",
        id: "c1",
        path: "src/a.ts",
        startLine: 3,
        endLine: 4,
        body: "这里的边界对吗？",
      }),
      expect.objectContaining({
        source: "agent",
        id: "t1",
        path: "src/b.ts",
        title: "Off-by-one",
        severity: 2,
      }),
    ]);
  });

  it("同一 id 只保留一次；缺失路径/正文的 finding 丢弃", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t1",
            args: { file: "src/a.ts", title: "A", body: "a" },
          },
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t1",
            args: { file: "src/a.ts", title: "A", body: "a" },
          },
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t2",
            args: { title: "missing path", body: "x" },
          },
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t2b",
            args: { file: "src/a.ts", body: "missing title" },
          },
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t2c",
            args: { file: "src/a.ts", title: "missing body" },
          },
          {
            type: "tool-call",
            toolName: "read",
            toolCallId: "t3",
            args: { file: "src/a.ts" },
          },
        ],
      },
    ]);
    expect(findings).toHaveLength(1);
  });

  it("severity 越界/非数字丢弃；endLine 缺省回填 startLine", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t1",
            args: {
              file: "src/a.ts",
              title: "A",
              body: "a",
              startLine: 5,
              severity: 9,
            },
          },
        ],
      },
    ]);
    expect(findings[0]?.endLine).toBe(5);
    expect(findings[0]?.severity).toBeUndefined();
  });

  it("不完整/失败的工具调用不作为 finding", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t-failed",
            status: { type: "incomplete" },
            args: {
              file: "src/a.ts",
              title: "A",
              body: "a",
              startLine: 1,
            },
          },
        ],
      },
    ]);
    expect(findings).toEqual([]);
  });

  it("流式中的工具调用（参数还在部分解析）不作为 finding", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t-running",
            status: { type: "running" },
            // 流式期 args 是部分解析：file/title 先到、body 后到
            args: { file: "src/a.ts", title: "半截标题" },
          },
        ],
      },
    ]);
    expect(findings).toEqual([]);
  });

  it("生产内容态：isError / isPreliminary 不作为 finding", () => {
    const content = [
      {
        type: "tool-call",
        toolName: "code_comment",
        toolCallId: "t-error",
        isError: true,
        args: { file: "src/a.ts", title: "A", body: "a" },
      },
      {
        type: "tool-call",
        toolName: "code_comment",
        toolCallId: "t-live",
        isPreliminary: true,
        args: { file: "src/a.ts", title: "B", body: "b" },
      },
    ];
    expect(collectReviewFindings([{ content }])).toEqual([]);
  });

  it("生产内容态：没有 status/flags 时按 args 完整性兜底", () => {
    const complete = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t-ok",
            args: { file: "src/a.ts", title: "A", body: "a" },
          },
        ],
      },
    ]);
    expect(complete).toHaveLength(1);

    // 中止后留下的半截 args：file/title 已到，body 未到
    const partial = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t-partial",
            args: { file: "src/a.ts", title: "半截标题" },
          },
        ],
      },
    ]);
    expect(partial).toEqual([]);
  });

  it("转成行内评论：只保留当前路径、带行号的 finding，只读 + 来源/严重级", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t1",
            args: {
              file: "/repo/src/a.ts",
              title: "A",
              body: "a",
              startLine: 5,
              severity: 0,
            },
          },
          {
            type: "tool-call",
            toolName: "code_comment",
            toolCallId: "t2",
            args: { file: "/repo/src/b.ts", title: "B", body: "b" },
          },
        ],
      },
    ]);
    const comments = reviewFindingsToCodeComments(
      findings,
      "src/a.ts",
      "/repo",
    );
    expect(comments).toHaveLength(1);
    expect(comments[0]).toEqual(
      expect.objectContaining({
        id: "agent:t1",
        path: "src/a.ts",
        startLine: 5,
        endLine: 5,
        source: "agent",
        severity: 0,
        readOnly: true,
        title: "A",
      }),
    );
    // 没有行号（t2）无法内联
    expect(reviewFindingsToCodeComments(findings, "src/b.ts", "/repo")).toEqual(
      [],
    );
  });

  it("兼容改名前的工具名：历史会话里的 code_review_comment 仍算 Agent 评论", () => {
    const findings = collectReviewFindings([
      {
        content: [
          {
            type: "tool-call",
            toolName: "code_review_comment",
            toolCallId: "legacy",
            args: { file: "src/a.ts", title: "Legacy", body: "旧名" },
          },
        ],
      },
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toEqual(
      expect.objectContaining({
        source: "agent",
        id: "legacy",
        path: "src/a.ts",
      }),
    );
  });
});

import { describe, expect, test } from "bun:test";
import {
  buildCodeCommentChip,
  buildCodeCommentsBlock,
} from "@/lib/composer/code-comment";
import { createCodeCommentEntry } from "@/lib/composer/code-comment-store";
import {
  previewQueueContent,
  sessionReportSummary,
} from "./queue-preview";

describe("previewQueueContent（队列条引用/正文拆分）", () => {
  test("引用 + 正文", () => {
    expect(previewQueueContent("> 引用的原文\n\n问题是什么？")).toEqual({
      quote: "引用的原文",
      text: "问题是什么？",
      warnings: [],
      codeComments: [],
    });
  });

  test("纯引用：正文为空", () => {
    expect(previewQueueContent("> 引用的原文")).toEqual({
      quote: "引用的原文",
      text: "",
      warnings: [],
      codeComments: [],
    });
  });

  test("多行引用逐行还原，空行保留", () => {
    expect(
      previewQueueContent("> 第一行\n>\n> 第三行\n\n正文"),
    ).toEqual({
      quote: "第一行\n\n第三行",
      text: "正文",
      warnings: [],
      codeComments: [],
    });
  });

  test("普通消息不受影响", () => {
    expect(previewQueueContent("普通消息")).toEqual({
      quote: null,
      text: "普通消息",
      warnings: [],
      codeComments: [],
    });
  });

  test("IM 群聊发言人哨兵不进入队列展示与编辑回填", () => {
    expect(previewQueueContent("[[im-group:张三]] 代码审查")).toEqual({
      quote: null,
      text: "代码审查",
      warnings: [],
      codeComments: [],
    });
    expect(previewQueueContent("[群聊 · 张三] 代码审查")).toEqual({
      quote: null,
      text: "代码审查",
      warnings: [],
      codeComments: [],
    });
  });

  test("引用 + 资料库隐藏块：隐藏块不进入正文", () => {
    const content =
      "> 引用\n\n问题\n\n[[library-refs:abc123]]\n- notes/a.md\n[[/library-refs:abc123]]";
    expect(previewQueueContent(content)).toEqual({
      quote: "引用",
      text: "问题",
      warnings: [],
      codeComments: [],
    });
  });

  test("引用 + 图片注记：隐藏注记不进入正文", () => {
    const content = "> 引用\n\n问题\n\n[图片已缩放：坐标乘以 2]";
    expect(previewQueueContent(content)).toEqual({
      quote: "引用",
      text: "问题",
      warnings: [],
      codeComments: [],
    });
  });

  test("图片省略告警保留在 warnings，供编辑回填提示", () => {
    const content = "> 引用\n\n问题\n\n[图片已省略：超过大小上限]";
    expect(previewQueueContent(content)).toEqual({
      quote: "引用",
      text: "问题",
      warnings: ["[图片已省略：超过大小上限]"],
      codeComments: [],
    });
  });

  test("代码评论块：芯片留在正文，完整评论供编辑回填", () => {
    const entry = createCodeCommentEntry(
      { path: "src/foo.ts", startLine: 11, endLine: 16 },
      "这段为什么要这样写？",
    );
    const chip = buildCodeCommentChip(entry);
    const preview = previewQueueContent(
      `看下 ${chip}\n\n${buildCodeCommentsBlock([entry], "q")}`,
    );
    expect(preview.text).toBe(`看下 ${chip}`);
    expect(preview.codeComments).toEqual([
      expect.objectContaining({
        id: entry.id,
        path: "src/foo.ts",
        startLine: 11,
        endLine: 16,
        comment: "这段为什么要这样写？",
      }),
    ]);
  });

  test("派发会话回投摘要：短 id + 终态，不回显哨兵正文", () => {
    const completed =
      "[[subagent-report]] Dispatched conversation b4f7c965 finished with status completed.\n\nResult:\n\n2";
    expect(sessionReportSummary(completed)).toBe("派发会话 b4f7c965 · 已完成");
    expect(
      sessionReportSummary(
        "[[subagent-report]] Dispatched conversation abcd1234 finished with status failed.\n\nReason: boom",
      ),
    ).toBe("派发会话 abcd1234 · 失败");
    expect(
      sessionReportSummary(
        "[[subagent-report]] Dispatched conversation abcd1234 finished with status interrupted.",
      ),
    ).toBe("派发会话 abcd1234 · 已中断");
    // 正文格式漂移/缺失 id：回落中性文案，绝不把原文当队列正文展示
    expect(sessionReportSummary("[[subagent-report]] 格式不认识")).toBe(
      "派发会话已结束",
    );
  });
});

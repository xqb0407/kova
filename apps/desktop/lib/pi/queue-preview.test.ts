import { describe, expect, test } from "bun:test";
import {
  buildCodeCommentChip,
  buildCodeCommentsBlock,
} from "@/lib/composer/code-comment";
import { createCodeCommentEntry } from "@/lib/composer/code-comment-store";
import { buildChatAnnotationsBlock } from "@/lib/composer/chat-annotation";
import { previewQueueContent } from "./queue-preview";

describe("previewQueueContent（队列条引用/正文拆分）", () => {
  test("引用 + 正文", () => {
    expect(previewQueueContent("> 引用的原文\n\n问题是什么？")).toEqual({
      quote: "引用的原文",
      text: "问题是什么？",
      warnings: [],
      codeComments: [],
      chatAnnotations: [],
    });
  });

  test("纯引用：正文为空", () => {
    expect(previewQueueContent("> 引用的原文")).toEqual({
      quote: "引用的原文",
      text: "",
      warnings: [],
      codeComments: [],
      chatAnnotations: [],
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
      chatAnnotations: [],
    });
  });

  test("普通消息不受影响", () => {
    expect(previewQueueContent("普通消息")).toEqual({
      quote: null,
      text: "普通消息",
      warnings: [],
      codeComments: [],
      chatAnnotations: [],
    });
  });

  test("IM 群聊发言人哨兵不进入队列展示与编辑回填", () => {
    expect(previewQueueContent("[[im-group:张三]] 代码审查")).toEqual({
      quote: null,
      text: "代码审查",
      warnings: [],
      codeComments: [],
      chatAnnotations: [],
    });
    expect(previewQueueContent("[群聊 · 张三] 代码审查")).toEqual({
      quote: null,
      text: "代码审查",
      warnings: [],
      codeComments: [],
      chatAnnotations: [],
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
      chatAnnotations: [],
    });
  });

  test("引用 + 图片注记：隐藏注记不进入正文", () => {
    const content = "> 引用\n\n问题\n\n[图片已缩放：坐标乘以 2]";
    expect(previewQueueContent(content)).toEqual({
      quote: "引用",
      text: "问题",
      warnings: [],
      codeComments: [],
      chatAnnotations: [],
    });
  });

  test("图片省略告警保留在 warnings，供编辑回填提示", () => {
    const content = "> 引用\n\n问题\n\n[图片已省略：超过大小上限]";
    expect(previewQueueContent(content)).toEqual({
      quote: "引用",
      text: "问题",
      warnings: ["[图片已省略：超过大小上限]"],
      codeComments: [],
      chatAnnotations: [],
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

  test("划词注释块：原文与评论供编辑回填，不进入正文", () => {
    const annotation = {
      id: "ann-1",
      messageId: "pi-msg:3",
      text: "被选中的原文",
      comment: "这里再解释一下",
      startOffset: 5,
      endOffset: 12,
      createdAt: 0,
    };
    const preview = previewQueueContent(
      `追问\n\n${buildChatAnnotationsBlock([annotation], "q")}`,
    );
    expect(preview.text).toBe("追问");
    expect(preview.chatAnnotations).toEqual([annotation]);
  });

});

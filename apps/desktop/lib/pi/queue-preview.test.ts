import { describe, expect, test } from "bun:test";
import {
  buildCodeCommentChip,
  buildCodeCommentsBlock,
} from "@/lib/composer/code-comment";
import { createCodeCommentEntry } from "@/lib/composer/code-comment-store";
import { buildChatAnnotationsBlock } from "@/lib/composer/chat-annotation";
import { previewQueueContent, queueDisplayBody, queueRowPresentation } from "./queue-preview";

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

  test("纯划词评论：queueDisplayBody 为空但 inlineText 给出评论文本，不再显示空白行", () => {
    const annotation = {
      id: "ann-2",
      messageId: "pi-msg:4",
      text: "被评论的那段回答原文",
      comment: "看看怎么处理并且给他修复",
      startOffset: 0,
      endOffset: 12,
      createdAt: 0,
    };
    const p = previewQueueContent(`\n\n${buildChatAnnotationsBlock([annotation], "q")}`);
    const view = queueRowPresentation(p);
    expect(view.body).toBe("");
    expect(view.inlineText).toBe("看看怎么处理并且给他修复");
    expect(view.annotations).toEqual([{ id: "ann-2", text: "被评论的那段回答原文", comment: "看看怎么处理并且给他修复" }]);
  });

  test("划词注释无评论正文时退回原文摘要，空白折叠为单行", () => {
    const annotation = {
      id: "ann-3",
      messageId: "pi-msg:5",
      text: "多行\n原文   内容",
      comment: "",
      startOffset: 0,
      endOffset: 10,
      createdAt: 0,
    };
    const p = previewQueueContent(buildChatAnnotationsBlock([annotation], "q"));
    expect(queueRowPresentation(p).inlineText).toBe("多行 原文 内容");
  });

  test("评论 + 普通正文并存：inlineText 不抢占正文，正文保留（含换行折叠）", () => {
    const annotation = {
      id: "ann-4",
      messageId: "pi-msg:6",
      text: "原文",
      comment: "评论内容",
      startOffset: 0,
      endOffset: 2,
      createdAt: 0,
    };
    const p = previewQueueContent(`看看怎么\n处理并且给他修复\n\n${buildChatAnnotationsBlock([annotation], "q")}`);
    const view = queueRowPresentation(p);
    expect(view.body).toBe("看看怎么 处理并且给他修复");
    expect(view.inlineText).toBe("");
    expect(view.annotations.length).toBe(1);
  });

  test("代码评论：正文里的内部芯片被剥掉，纯代码评论给出评论正文摘要且不重复", () => {
    const entry = createCodeCommentEntry(
      { path: "src/components/deep/nested/long-file-name.tsx", startLine: 3, endLine: 9 },
      "这个错误分支没有兜底",
    );
    const chip = buildCodeCommentChip(entry);
    const block = buildCodeCommentsBlock([entry], "q");

    const pure = previewQueueContent(`${chip}\n\n${block}`);
    const viewPure = queueRowPresentation(pure);
    expect(viewPure.body).toBe("");
    expect(viewPure.inlineText).toBe("这个错误分支没有兜底");
    // 隐藏块已有完整评论时只出一条（不重复叠加芯片 label）
    expect(viewPure.codeItems).toEqual([
      expect.objectContaining({ id: entry.id, comment: "这个错误分支没有兜底", path: "long-file-name.tsx · L3-9" }),
    ]);
    expect(viewPure.codeItems).toHaveLength(1);

    const mixed = previewQueueContent(`${chip} 看看怎么处理并且给他修复。给出单侧。\n\n${block}`);
    const viewMixed = queueRowPresentation(mixed);
    expect(viewMixed.body).toBe("看看怎么处理并且给他修复。给出单侧。");
    expect(viewMixed.inlineText).toBe("");
    expect(viewMixed.codeItems).toHaveLength(1);
  });

  test("隐藏评论块缺失/损坏时：从正文 :comment 芯片 label 兜底还原引用与预览，不丢评论", () => {
    const entry = createCodeCommentEntry(
      { path: "src/foo.ts", startLine: 5, endLine: 8 },
      "这里需要判空",
    );
    const chip = buildCodeCommentChip(entry);
    // 只有芯片，没有 [[code-comments]] 隐藏块（模拟异常丢失块的历史队列项）
    const p = previewQueueContent(`${chip}`);
    const view = queueRowPresentation(p);
    expect(view.body).toBe("");
    expect(view.codeItems).toHaveLength(1);
    expect(view.codeItems[0]!.comment).toBe("这里需要判空");
    expect(view.inlineText).toBe("这里需要判空");
  });

});

describe("queueRowPresentation 多条纯评论展开", () => {
  test("多条纯评论（无正文）：expandedCommentLines 逐条给出全部评论，不只第一条", () => {
    const anns = [
      { id: "a1", messageId: "m1", text: "原文A", comment: "第一条评论", startOffset: 0, endOffset: 3, createdAt: 0 },
      { id: "a2", messageId: "m2", text: "原文B", comment: "", startOffset: 4, endOffset: 6, createdAt: 0 },
    ];
    const p = previewQueueContent(buildChatAnnotationsBlock(anns, "q"));
    const v = queueRowPresentation(p);
    expect(v.expandedCommentLines).toEqual([
      { id: "a1", source: "annotation", text: "第一条评论" },
      { id: "a2", source: "annotation", text: "原文B" },
    ]);
  });

  test("单条纯评论不重复展开（expandedCommentLines 为空，inlineText 给出文本）", () => {
    const p = previewQueueContent(buildChatAnnotationsBlock([{ id: "a1", messageId: "m1", text: "原文", comment: "单条评论", startOffset: 0, endOffset: 2, createdAt: 0 }], "q"));
    const v = queueRowPresentation(p);
    expect(v.expandedCommentLines).toEqual([]);
    expect(v.inlineText).toBe("单条评论");
  });

  test("多条评论但同时有普通正文：保持紧凑模式（不展开行，走胶囊）", () => {
    const p = previewQueueContent(`补充正文\n\n${buildChatAnnotationsBlock([
      { id: "a1", messageId: "m1", text: "原文A", comment: "评1", startOffset: 0, endOffset: 3, createdAt: 0 },
      { id: "a2", messageId: "m1", text: "原文B", comment: "评2", startOffset: 4, endOffset: 6, createdAt: 0 },
    ], "q")}`);
    const v = queueRowPresentation(p);
    expect(v.body).toBe("补充正文");
    expect(v.expandedCommentLines).toEqual([]);
  });
});

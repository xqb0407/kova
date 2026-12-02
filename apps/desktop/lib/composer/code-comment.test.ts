import { describe, expect, it } from "bun:test";
import {
  buildCodeCommentChip,
  buildCodeCommentsBlock,
  buildCodeCommentsBlockForText,
  collectCodeCommentIds,
  expandCodeCommentDirectives,
  extractCodeCommentsBlock,
  extractPatchLineRange,
  getTextForLineRange,
  normalizeDiffLineSelection,
  stripCodeCommentDirectives,
} from "./code-comment";
import {
  clearCodeComments,
  createCodeCommentEntry,
  getCodeComment,
  listCodeComments,
  putCodeComment,
  removeCodeComment,
} from "./code-comment-store";

describe("代码行评论", () => {
  describe("normalizeDiffLineSelection", () => {
    it("additions 侧：保留行范围、不标删除", () => {
      expect(
        normalizeDiffLineSelection({ start: 5, end: 5, side: "additions" }),
      ).toEqual({ startLine: 5, endLine: 5 });
      expect(
        normalizeDiffLineSelection({ start: 9, end: 4, side: "additions" }),
      ).toEqual({ startLine: 4, endLine: 9 });
    });

    it("无 side（File 模式）按 additions 处理", () => {
      expect(normalizeDiffLineSelection({ start: 3, end: 7 })).toEqual({
        startLine: 3,
        endLine: 7,
      });
    });

    it("deletions 侧：标 deleted，行号按旧文件", () => {
      expect(
        normalizeDiffLineSelection({ start: 8, end: 10, side: "deletions" }),
      ).toEqual({ startLine: 8, endLine: 10, deleted: true });
    });

    it("跨旧/新两侧：退回单侧单行，避免混用行号", () => {
      expect(
        normalizeDiffLineSelection({
          start: 12,
          end: 8,
          side: "additions",
          endSide: "deletions",
        }),
      ).toEqual({ startLine: 12, endLine: 12 });
      expect(
        normalizeDiffLineSelection({
          start: 8,
          end: 12,
          side: "deletions",
          endSide: "additions",
        }),
      ).toEqual({ startLine: 12, endLine: 12 });
    });
  });

  describe("评论芯片 ↔ 发送展开", () => {
    it("芯片只携带 id + 预览；发送展开成引用 + 完整正文", () => {
      const entry = createCodeCommentEntry(
        { path: "src/foo.ts", startLine: 11, endLine: 12 },
        "换个写法\n因为 [x] 会慢",
      );
      putCodeComment(entry);
      try {
        const chip = buildCodeCommentChip(entry);
        expect(chip).toContain(":comment[src/foo.ts:11-12 · 换个写法 因为 x 会慢]");
        expect(chip).toContain(`{name=comment:${entry.id}}`);
        expect(expandCodeCommentDirectives(chip, getCodeComment)).toBe(
          "@src/foo.ts (lines 11-12)\n换个写法\n因为 [x] 会慢",
        );
      } finally {
        removeCodeComment(entry.id);
      }
    });

    it("删除侧：展开带 deleted 行号语义", () => {
      const entry = createCodeCommentEntry(
        { path: "src/foo.ts", startLine: 7, endLine: 7, deleted: true },
        "这行删除的理由？",
      );
      putCodeComment(entry);
      try {
        expect(
          expandCodeCommentDirectives(buildCodeCommentChip(entry), getCodeComment),
        ).toBe("@src/foo.ts (deleted line 7)\n这行删除的理由？");
      } finally {
        removeCodeComment(entry.id);
      }
    });

    it("store 丢失时 label 前缀仍能还原引用（不把内部 token 发给模型）", () => {
      expect(
        expandCodeCommentDirectives(
          ":comment[src/foo.ts:7-8 · 旧预览]{name=comment:missing}",
          () => undefined,
        ),
      ).toBe("@src/foo.ts (lines 7-8)");
    });

    it("发送后从待发送区清理，但保留历史副本供编辑/队列重发", () => {
      const entry = createCodeCommentEntry(
        { path: "src/foo.ts", startLine: 3, endLine: 3 },
        "清理测试",
      );
      putCodeComment(entry);
      const ids = collectCodeCommentIds(buildCodeCommentChip(entry));
      expect(ids).toEqual([entry.id]);
      clearCodeComments(ids);
      // 右侧面板不再显示待发送卡片
      expect(listCodeComments("src/foo.ts").some((c) => c.id === entry.id)).toBe(
        false,
      );
      // 芯片 id 仍能解析出完整正文（队列编辑/已发送消息编辑）
      expect(getCodeComment(entry.id)).toEqual(
        expect.objectContaining({ comment: "清理测试" }),
      );
    });
  });

  describe("Dialog 源码快照", () => {
    it("按行范围从整份源码取文本（越界夹取）", () => {
      const code = "one\ntwo\nthree";
      expect(getTextForLineRange(code, 2, 3)).toBe("two\nthree");
      expect(getTextForLineRange(code, 3, 9)).toBe("three");
      expect(getTextForLineRange(code, 0, 1)).toBe("one");
    });

    it("从 unified patch 按侧提取行文本", () => {
      const patch = [
        "diff --git a/a.ts b/a.ts",
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,3 +1,4 @@",
        " one",
        "-two",
        "+two new",
        "+added",
        " three",
      ].join("\n");
      expect(extractPatchLineRange(patch, "additions", 2, 3)).toBe(
        "two new\nadded",
      );
      expect(extractPatchLineRange(patch, "deletions", 2, 2)).toBe("two");
      expect(extractPatchLineRange(patch, "additions", 4, 4)).toBe("three");
    });
  });
});

describe("代码评论隐藏块（发送持久化 / 消息投影）", () => {
  const entry = createCodeCommentEntry(
    { path: "src/foo.ts", startLine: 11, endLine: 16 },
    "这段为什么要这样写？",
    "const value = 1;",
  );

  it("build ⇄ extract 回环：正文、选区、deleted 都保留", () => {
    const deleted = {
      ...entry,
      id: "deleted-comment",
      startLine: 7,
      endLine: 7,
      deleted: true,
    };
    const block = buildCodeCommentsBlock([entry, deleted], "test-boundary");
    const extracted = extractCodeCommentsBlock(
      `看下这段\n\n${block}\n\n然后继续`,
    );
    expect(extracted.text).toContain("看下这段");
    expect(extracted.text).toContain("然后继续");
    expect(extracted.text).not.toContain("\[\[code-comments");
    expect(extracted.comments).toEqual([
      expect.objectContaining({
        id: entry.id,
        path: "src/foo.ts",
        startLine: 11,
        endLine: 16,
        comment: "这段为什么要这样写？",
        selectedText: "const value = 1;",
      }),
      expect.objectContaining({ id: "deleted-comment", deleted: true }),
    ]);
  });

  it("损坏/未闭合块：只剥离，不产生评论也不漏 JSON", () => {
    const broken = extractCodeCommentsBlock(
      "正文\n[[code-comments:b]]\n{not json}\n[[/code-comments:b]]",
    );
    expect(broken.text).toBe("正文");
    expect(broken.comments).toEqual([]);

    const unclosed = extractCodeCommentsBlock(
      "正文\n[[code-comments:b]]\n{\"comments\":[]}",
    );
    expect(unclosed.text).toBe("正文");
    expect(unclosed.comments).toEqual([]);
  });

  it("buildCodeCommentsBlockForText：store 命中用完整正文，丢失时退回 label 预览", () => {
    putCodeComment(entry);
    try {
      const chip = buildCodeCommentChip(entry);
      const hit = buildCodeCommentsBlockForText(`看下 ${chip}`, getCodeComment);
      expect(hit).not.toBeNull();
      expect(extractCodeCommentsBlock(hit!).comments[0]).toEqual(
        expect.objectContaining({ comment: "这段为什么要这样写？" }),
      );

      const fallback = buildCodeCommentsBlockForText(`看下 ${chip}`, () => undefined);
      expect(fallback).not.toBeNull();
      const parsed = extractCodeCommentsBlock(fallback!);
      expect(parsed.comments[0]).toEqual(
        expect.objectContaining({
          path: "src/foo.ts",
          startLine: 11,
          endLine: 16,
          comment: "这段为什么要这样写？",
        }),
      );
    } finally {
      removeCodeComment(entry.id);
    }
  });

  it("stripCodeCommentDirectives：只删评论芯片，其它指令保留", () => {
    const chip = buildCodeCommentChip(entry);
    const stripped = stripCodeCommentDirectives(
      `看下 ${chip} 这段 :skill[网页搜索]{name=skill:web}`,
    );
    expect(stripped).not.toContain(":comment[");
    expect(stripped).toContain(":skill[网页搜索]{name=skill:web}");
    expect(stripped).toContain("看下");
  });
});

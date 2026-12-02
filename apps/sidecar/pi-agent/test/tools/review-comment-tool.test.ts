import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CODE_REVIEW_COMMENT_TOOL,
  buildCodeReviewCommentTool,
} from "../../src/tools/review-comment-tool";
import { buildTools } from "../../src/tools/tools";

const textOf = (result: { content: unknown }) =>
  (result.content as Array<{ text: string }>)[0]?.text ?? "";

describe("code_review_comment tool", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-review-comment-"));

  beforeAll(() => {
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("记录一条行级 finding：路径归一、行号/严重级进回执", async () => {
    const tool = buildCodeReviewCommentTool(dir);
    const result = await tool.execute("c1", {
      file: path.join(dir, "src", "a.ts"),
      title: "Loop bound",
      body: "Iterates past the end.",
      startLine: 10,
      endLine: 11,
      severity: 2,
    });
    const text = textOf(result);
    expect(text).toContain("src/a.ts:10-11");
    expect(text).toContain("P2");
    expect(text).toContain("Loop bound");
  });

  test("end < start 收紧到 start，不产生反向区间", async () => {
    const tool = buildCodeReviewCommentTool(dir);
    const result = await tool.execute("c2", {
      file: "src/a.ts",
      title: "t",
      body: "b",
      startLine: 5,
      endLine: 2,
    });
    expect(textOf(result)).toContain("src/a.ts:5");
    expect(textOf(result)).not.toContain("5-2");
  });

  test("缺 file/title/body：回文本错误，不抛异常", async () => {
    const tool = buildCodeReviewCommentTool(dir);
    expect(textOf(await tool.execute("c3", { title: "t", body: "b" }))).toContain(
      "缺少 file",
    );
    expect(
      textOf(await tool.execute("c4", { file: "src/a.ts", body: "b" })),
    ).toContain("缺少 title");
    expect(
      textOf(await tool.execute("c5", { file: "src/a.ts", title: "t" })),
    ).toContain("缺少 body");
  });

  test("文件不存在（远程/已删除）：仍记录，回执带本地未找到提示", async () => {
    const tool = buildCodeReviewCommentTool(dir);
    const text = textOf(
      await tool.execute("c6", {
        file: "src/nope.ts",
        title: "t",
        body: "b",
      }),
    );
    expect(text).toContain("已记录");
    expect(text).toContain("本地未找到");
  });

  test("目标是目录：回文本错误", async () => {
    const tool = buildCodeReviewCommentTool(dir);
    expect(
      textOf(
        await tool.execute("c7", { file: "src", title: "t", body: "b" }),
      ),
    ).toContain("是目录");
  });

  test("buildTools 装配 code_review_comment", () => {
    expect(buildTools("/tmp", "t-wire").map((t) => t.name)).toContain(
      CODE_REVIEW_COMMENT_TOOL,
    );
  });
});

import { describe, expect, test } from "bun:test";
import {
  isOversizedPastedText,
  PASTED_TEXT_ATTACHMENT_THRESHOLD,
  pastedTextName,
} from "./pasted-text";

describe("粘贴长文本转附件", () => {
  test("阈值边界：4000 字符不转，4001 才转", () => {
    expect(PASTED_TEXT_ATTACHMENT_THRESHOLD).toBe(4000);
    expect(isOversizedPastedText("a".repeat(4000))).toBe(false);
    expect(isOversizedPastedText("a".repeat(4001))).toBe(true);
  });

  test("附件名取首行摘要 + 时分秒，扩展名固定 .txt", () => {
    const at = new Date(2026, 11, 22, 9, 5, 3);
    expect(pastedTextName("第一行摘要\n第二行正文", at)).toBe(
      "第一行摘要-090503.txt",
    );
  });

  test("首行空白/为空时回退「粘贴的文本」，路径分隔符与非法字符被剔除", () => {
    const at = new Date(2026, 11, 22, 10, 15, 0);
    expect(pastedTextName("\n\n正文", at)).toBe("粘贴的文本-101500.txt");
    const fromPath = pastedTextName("C:\\tmp/a:b*c?.txt\n正文", at);
    expect(fromPath.startsWith("C tmp a b c")).toBe(true);
    expect(fromPath.endsWith("-101500.txt")).toBe(true);
    // 空格合并成单个，路径分隔符不会被带进名字
    expect(fromPath).not.toContain("  ");
    expect(fromPath).not.toContain("/");
  });

  test("摘要超长截断到 20 个字符（按码点切，不切坏中文）", () => {
    const at = new Date(2026, 0, 1, 0, 0, 0);
    const name = pastedTextName(`${"一".repeat(30)}`, at);
    expect(name).toBe(`${"一".repeat(20)}-000000.txt`);
  });
});

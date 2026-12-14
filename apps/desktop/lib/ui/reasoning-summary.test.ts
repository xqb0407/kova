import { describe, expect, test } from "bun:test";
import {
  MAX_REASONING_SUMMARY_CHARS,
  resolveReasoningStreamingSummary,
} from "@/components/assistant-ui/elements/reasoning";

/** 旧实现的取行部分（全量 normalize + split），用来对拍尾部扫描改写后的文本。 */
function reference(text: string): string | null {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim() ?? "";
    if (line.length > 0) return line;
  }
  return null;
}

function summaryText(text: string): string | null {
  return resolveReasoningStreamingSummary(text)?.text ?? null;
}

describe("resolveReasoningStreamingSummary", () => {
  test("取最后一行非空文本", () => {
    expect(summaryText("第一行\n第二行\n第三行")).toBe("第三行");
    expect(summaryText("第一行\n第二行\n第三行\n")).toBe("第三行");
  });

  test("跳过尾部空行与空白", () => {
    expect(summaryText("a\nb\n\n   \n\t\n")).toBe("b");
    expect(summaryText("\n\n  a  \n \n")).toBe("a");
  });

  test("兼容 CRLF / CR", () => {
    expect(summaryText("a\r\nb\r\nc")).toBe("c");
    expect(summaryText("a\rb\rc")).toBe("c");
    expect(summaryText("a\r\n\r\n")).toBe("a");
  });

  test("全空 / 空串返回 null", () => {
    expect(resolveReasoningStreamingSummary("")).toBeNull();
    expect(resolveReasoningStreamingSummary(" \n\t\r\n ")).toBeNull();
  });

  test("同一行持续加字时 key 不变，换行后 key 才变化", () => {
    expect(resolveReasoningStreamingSummary("abc")?.key).toBe("0");
    expect(resolveReasoningStreamingSummary("abcd")?.key).toBe("0");
    expect(resolveReasoningStreamingSummary("abc\nde")?.key).toBe("4");
    expect(resolveReasoningStreamingSummary("abc\ndef\ngh")?.key).toBe("8");
    // 行尾空白不改变行首偏移
    expect(resolveReasoningStreamingSummary("abc  ")?.key).toBe("0");
  });

  test("超长单行只保留尾部窗口", () => {
    const text = `${"a".repeat(5000)}\n${"b".repeat(1000)}`;
    const summary = resolveReasoningStreamingSummary(text);
    expect(summary?.key).toBe("5001");
    expect(summary?.text).toBe("b".repeat(MAX_REASONING_SUMMARY_CHARS));
  });

  test("超长行尾空白仍能取到内容并截尾", () => {
    const text = `${"c".repeat(1000)}${" ".repeat(500)}`;
    const summary = resolveReasoningStreamingSummary(text);
    expect(summary?.key).toBe("0");
    expect(summary?.text).toBe("c".repeat(MAX_REASONING_SUMMARY_CHARS));
  });

  test("随机对拍旧实现的文本", () => {
    const alphabet = ["a", "b", " ", "\t", "\n", "\r"];
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < 500; i += 1) {
      const length = Math.floor(random() * 40);
      let text = "";
      for (let j = 0; j < length; j += 1) {
        text += alphabet[Math.floor(random() * alphabet.length)];
      }
      expect(summaryText(text)).toBe(reference(text));
    }
  });
});

import { describe, expect, test } from "bun:test";
import { parseRunCodeOutput, stripRunCodeHeader } from "./run-code-output";

describe("run_code 结果展示解析", () => {
  test("剥掉结果头", () => {
    expect(
      stripRunCodeHeader("Script completed\nWall time 0.2 seconds\nOutput:\nhello"),
    ).toBe("hello");
    expect(
      stripRunCodeHeader("Script failed\nWall time 12.4 seconds\nOutput:\nboom"),
    ).toBe("boom");
  });

  test("多段标记变成分段，标记本身不出现", () => {
    const { sections } = parseRunCodeOutput(
      "==> text 1/2 <==\n第一段\n==> text 2/2 <==\n第二段",
    );
    expect(sections).toEqual([
      { kind: "text", text: "第一段" },
      { kind: "text", text: "第二段" },
    ]);
    expect(sections.map((s) => s.text).join("\n")).not.toContain("==> text");
  });

  test("console 块拆成独立段并去掉标签", () => {
    const { sections } = parseRunCodeOutput(
      "==> text 1/2 <==\n结果\n<console_output>\nlog line\n</console_output>",
    );
    expect(sections).toEqual([
      { kind: "text", text: "结果" },
      { kind: "console", text: "log line" },
    ]);
  });

  test("嵌在输出中间的外置回执只留 artifact 路径", () => {
    const receipt = [
      "[Tool output externalized]",
      "Tool: WebFetch",
      "Artifact: /tmp/artifact.txt",
      "Original bytes: 204991 (inline limit 32768)",
      "Read strategy: search this artifact with grep",
      "Treat this receipt as a pointer, not as evidence.",
    ].join("\n");
    const { sections, references } = parseRunCodeOutput(
      `parse failed: unexpected token: 'Tool'\n${receipt}\n后面还有正文`,
    );
    expect(references).toEqual(["/tmp/artifact.txt"]);
    const shown = sections.map((s) => s.text).join("\n");
    expect(shown).toContain("parse failed");
    expect(shown).toContain("后面还有正文");
    expect(shown).not.toContain("[Tool output externalized]");
    expect(shown).not.toContain("Read strategy");
  });

  test("整个结果被外置时没有正文，只有路径", () => {
    const { sections, references } = parseRunCodeOutput(
      [
        "[Tool output externalized]",
        "Tool: run_code",
        "Artifact: /tmp/run-code.txt",
        "Original bytes: 34894 (inline limit 32768)",
        "Read strategy: search this artifact with grep",
        "Treat this receipt as a pointer, not as evidence.",
      ].join("\n"),
    );
    expect(sections).toEqual([]);
    expect(references).toEqual(["/tmp/run-code.txt"]);
  });

  test("普通输出保持单段", () => {
    expect(parseRunCodeOutput("只有一段普通输出").sections).toEqual([
      { kind: "text", text: "只有一段普通输出" },
    ]);
  });
});

import { describe, expect, it } from "bun:test";
import { repairEscapedMarkdown } from "./escaped-markdown";

describe("repairEscapedMarkdown", () => {
  it("修复模板转义出来的围栏、行尾硬换行与行内代码", () => {
    const escaped = [
      "# 说明",
      "",
      "先看 \\`Notes\\` 类型。",
      "",
      "\\`\\`\\`ts\\",
      'export const Notes = remote("notes");\\',
      "const n = 1;\\",
      "\\`\\`\\`",
      "",
      "\\`\\`\\`bash\\",
      "npm test\\",
      "\\`\\`\\`",
      "",
    ].join("\n");
    const result = repairEscapedMarkdown(escaped);
    expect(result.escapedFence).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.text).toBe(
      [
        "# 说明",
        "",
        "先看 `Notes` 类型。",
        "",
        "```ts",
        'export const Notes = remote("notes");',
        "const n = 1;",
        "```",
        "",
        "```bash",
        "npm test",
        "```",
        "",
      ].join("\n"),
    );
  });

  it("只修成对行内代码，不碰正常围栏与以反斜杠结尾的行内代码", () => {
    const normal = [
      "```html",
      '<div class="card"></div>',
      "```",
      "",
      "路径 `C:\\` 保持不变。",
      "",
    ].join("\n");
    const result = repairEscapedMarkdown(normal);
    expect(result.escapedFence).toBe(false);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(normal);
  });

  it("没有围栏时修复成对行内代码", () => {
    const result = repairEscapedMarkdown("用 \\`kb_read\\` 读资料库");
    expect(result.escapedFence).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.text).toBe("用 `kb_read` 读资料库");
  });

  it("frontmatter 原样保留", () => {
    const input = "---\ntitle: A\n---\n\n\\`\\`\\`js\\\nconst a = 1;\\\n\\`\\`\\`\n";
    const result = repairEscapedMarkdown(input);
    expect(result.text.startsWith("---\ntitle: A\n---\n")).toBe(true);
    expect(result.text).toContain("```js\nconst a = 1;\n```");
  });

  it("未闭合的转义围栏只修围栏行，不吞正文", () => {
    const input = "\\`\\`\\`ts\\\nconst a = 1;\n";
    const result = repairEscapedMarkdown(input);
    expect(result.text).toBe("```ts\nconst a = 1;\n");
  });
});

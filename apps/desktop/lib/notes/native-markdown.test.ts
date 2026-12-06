import { describe, expect, it } from "bun:test";
import { NodeApi, type Descendant } from "platejs";
import { createPlateEditor } from "platejs/react";
import { PLATE_PLUGINS } from "@/components/files/plate-editor/plugins";
import {
  markdownFromNativeValue,
  nativeNoteFromMarkdown,
  repairEscapedNativeNote,
} from "./native-markdown";
import {
  createNativeNote,
  parseNativeNote,
  serializeNativeNote,
} from "./native-note";

describe("native note from markdown", () => {
  it("把 Markdown 转成可解析的 native envelope", () => {
    const note = nativeNoteFromMarkdown({
      title: "迁移测试",
      tags: ["ops"],
      markdown: `---
title: 旧标题
---

# 迁移测试

- 第一项
- 第二项

| A | B |
| --- | --- |
| 1 | 2 |
`,
    });
    expect(note.title).toBe("迁移测试");
    expect(note.tags).toEqual(["ops"]);
    expect(note.frontmatter).toContain("title: 旧标题");
    expect(note.markdown).toContain("# 迁移测试");
    expect(note.markdown.startsWith("---")).toBe(false);
    expect(note.blocks.length).toBeGreaterThan(0);
    expect(note.blocks.some((block) => "type" in block && block.type === "table")).toBe(true);

    const parsed = parseNativeNote(serializeNativeNote(note));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.note.blocks).toEqual(note.blocks);
  });
});

describe("native → markdown 降级", () => {
  it("callout/toggle/分栏按内容展开，不丢正文", () => {
    const editor = createPlateEditor({ plugins: PLATE_PLUGINS });
    const markdown = markdownFromNativeValue(editor, [
      {
        type: "callout",
        icon: "💡",
        children: [{ type: "p", children: [{ text: "提示内容" }] }],
      },
      {
        type: "toggle",
        title: "折叠标题",
        open: true,
        children: [{ type: "p", children: [{ text: "折叠正文" }] }],
      },
      {
        type: "column_group",
        children: [
          { type: "column", children: [{ type: "p", children: [{ text: "左栏" }] }] },
          { type: "column", children: [{ type: "p", children: [{ text: "右栏" }] }] },
        ],
      },
    ]);
    expect(markdown).toContain("> 提示内容");
    expect(markdown).toContain("**折叠标题**");
    expect(markdown).toContain("折叠正文");
    expect(markdown).toContain("左栏");
    expect(markdown).toContain("右栏");
    expect(markdown).not.toContain("column_group");
  });
});

describe("导入 frontmatter 标签", () => {
  it("无显式 tags 时从 YAML flow/block 提取", () => {
    const flow = nativeNoteFromMarkdown({
      title: "A",
      markdown: '---\ntags: ["ops", "api"]\n---\n\n正文\n',
    });
    expect(flow.tags).toEqual(["ops", "api"]);

    const block = nativeNoteFromMarkdown({
      title: "B",
      markdown: "---\ntags:\n  - ops\n  - api\n---\n\n正文\n",
    });
    expect(block.tags).toEqual(["ops", "api"]);
  });
});

describe("围栏代码块保真", () => {
  /** 递归找 code_block 的纯文本内容 */
  function codeTexts(nodes: ReturnType<typeof nativeNoteFromMarkdown>["blocks"]) {
    const out: string[] = [];
    const walk = (items: typeof nodes) => {
      for (const node of items) {
        if (!("children" in node) || !Array.isArray(node.children)) continue;
        if (node.type === "code_block") {
          out.push(node.children.map((line) => NodeApi.string(line)).join("\n"));
        }
        walk(node.children);
      }
    };
    walk(nodes);
    return out;
  }

  it("HTML 代码块里的 class/注释不被改写成 JSX", () => {
    const note = nativeNoteFromMarkdown({
      title: "HTML",
      markdown: [
        "```html",
        '<div class="card">',
        "  <!-- comment -->",
        '  <span>Map<String, Integer></span>',
        "</div>",
        "```",
      ].join("\n"),
    });
    expect(codeTexts(note.blocks)).toEqual([
      [
        '<div class="card">',
        "  <!-- comment -->",
        "  <span>Map<String, Integer></span>",
        "</div>",
      ].join("\n"),
    ]);
  });

  it("br 仍按硬换行处理，不变成 rawHtml 文本", () => {
    const note = nativeNoteFromMarkdown({
      title: "br",
      markdown: "第一行<br>第二行",
    });
    const text = JSON.stringify(note.blocks);
    expect(text).not.toContain("rawHtml");
    expect(text).toContain('"text":"\\n"');
  });

  it("模板转义过的 Markdown 仍能落成代码块与行内代码", () => {
    const note = nativeNoteFromMarkdown({
      title: "转义",
      markdown: [
        "先看 \\`Notes\\` 类型。",
        "",
        "\\`\\`\\`ts\\",
        "export const Notes = remote(\"notes\");\\",
        "\\`\\`\\`",
        "",
      ].join("\n"),
    });
    expect(codeTexts(note.blocks)).toEqual([
      'export const Notes = remote("notes");',
    ]);
    const text = JSON.stringify(note.blocks);
    expect(text).toContain('"code":true');
    expect(text).toContain("Notes");
  });
});

describe("repairEscapedNativeNote", () => {
  const docsFrontmatter = "---\nmanaged_by: kova-docs\n---\n";

  it("旧迁移把围栏落成段落时，用修好的 Markdown 缓存重建 blocks", () => {
    const broken = createNativeNote({
      title: "旧笔记",
      frontmatter: docsFrontmatter,
      markdown: [
        "先看 \\`Notes\\` 类型。",
        "",
        "\\`\\`\\`ts\\",
        "const a = 1;\\",
        "\\`\\`\\`",
        "",
      ].join("\n"),
      blocks: [
        {
          type: "p",
          children: [{ text: "先看 `Notes` 类型。" }],
        },
        {
          type: "p",
          children: [{ text: "```ts\nconst a = 1;\n```" }],
        },
      ],
    });
    const repaired = repairEscapedNativeNote(broken);
    expect(repaired).not.toBeNull();
    expect(JSON.stringify(repaired!.blocks)).toContain('"code_block"');
    expect(JSON.stringify(repaired!.blocks)).toContain('"code":true');
    expect(repaired!.markdown).toContain("```ts");
  });

  it("已有部分代码块但仍有转义围栏时补全重建；原生高级块不动", () => {
    const already = createNativeNote({
      title: "A",
      frontmatter: docsFrontmatter,
      markdown: [
        "\\`\\`\\`js\\",
        "const a = 1;\\",
        "\\`\\`\\`",
        "",
        "\\`\\`\\`ts\\",
        "const b = 2;\\",
        "\\`\\`\\`",
        "",
      ].join("\n"),
      blocks: [
        {
          type: "code_block",
          children: [{ type: "code_line", children: [{ text: "const a = 1;" }] }],
        },
        { type: "p", children: [{ text: "```ts\nconst b = 2;\n```" }] },
      ],
    });
    const repaired = repairEscapedNativeNote(already);
    expect(repaired).not.toBeNull();
    expect(JSON.stringify(repaired!.blocks).match(/"code_block"/g)?.length).toBe(
      2,
    );

    const nativeOnly = createNativeNote({
      title: "B",
      frontmatter: docsFrontmatter,
      markdown: "\\`\\`\\`js\\\nconst a = 1;\\\n\\`\\`\\`\n",
      blocks: [
        {
          type: "callout",
          children: [{ type: "p", children: [{ text: "提示" }] }],
        },
      ],
    });
    expect(repairEscapedNativeNote(nativeOnly)).toBeNull();
  });

  it("不是 kova-docs 生成的笔记不动", () => {
    const userNote = createNativeNote({
      title: "用户笔记",
      markdown: "\\`\\`\\`js\\\nconst a = 1;\\\n\\`\\`\\`\n",
      blocks: [{ type: "p", children: [{ text: "```js\nconst a = 1;\n```" }] }],
    });
    expect(repairEscapedNativeNote(userNote)).toBeNull();
  });
});

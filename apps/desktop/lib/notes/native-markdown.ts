"use client";

/**
 * Markdown → 原生笔记 envelope。
 *
 * 只在「存为笔记 / 导入 Markdown / 迁移」时使用：用与编辑器同一套插件
 * 反序列化，保证 blocks 能被 Plate 直接打开。Markdown 原文写进缓存字段，
 * frontmatter 原样保留，未知字段不丢。
 */

import { createPlateEditor, type PlateEditor } from "platejs/react";
import { serializeMd } from "@platejs/markdown";
import { KEYS, type Descendant, type TElement } from "platejs";
import {
  PLATE_PLUGINS,
  plateValueFromMarkdown,
} from "@/components/files/plate-editor/plugins";
import { repairEscapedMarkdown } from "@/lib/markdown/escaped-markdown";
import { splitEditorMarkdown } from "@/lib/markdown/rich-markdown";
import {
  createNativeNote,
  type NativeNoteFile,
} from "./native-note";

export interface NativeNoteFromMarkdownOptions {
  title: string;
  markdown: string;
  tags?: readonly string[];
  icon?: string;
  cover?: string;
}

/**
 * 高级块 → Markdown 兼容渲染：callout 降级为引用、toggle 展开为
 * 标题段落 + 正文、分栏按列顺序铺平。Markdown 只是 AI/导出缓存，
 * native blocks 才是事实源，所以这里优先保证「内容不丢」而不是还原。
 */
function degradeNodes(nodes: Descendant[]): Descendant[] {
  const out: Descendant[] = [];
  for (const node of nodes) {
    if (!("children" in node) || !Array.isArray(node.children)) {
      out.push(node);
      continue;
    }
    const element = node as TElement;
    const children = degradeNodes(element.children);
    switch (element.type) {
      case KEYS.callout:
        out.push({ ...element, type: KEYS.blockquote, children });
        break;
      case KEYS.toggle: {
        const title =
          typeof (element as unknown as { title?: unknown }).title === "string"
            ? (element as unknown as { title: string }).title
            : "";
        if (title) {
          out.push({
            type: KEYS.p,
            children: [{ text: title, [KEYS.bold]: true }],
          });
        }
        out.push(...children);
        break;
      }
      case KEYS.columnGroup:
      case KEYS.column:
        // 分栏没有 Markdown 对应结构：按阅读顺序平铺
        out.push(...children);
        break;
      default:
        out.push({ ...element, children });
    }
  }
  return out;
}

/** 原生值 → Markdown 缓存（高级块降级）；调用方负责容错 */
export function markdownFromNativeValue(
  editor: PlateEditor,
  value: Descendant[],
): string {
  const markdown = serializeMd(editor, {
    value: degradeNodes(value),
    preserveEmptyParagraphs: false,
  }).replace(/^\n+/, "");
  const trimmed = markdown.trimEnd();
  return trimmed ? `${trimmed}\n` : "";
}

/** 从导入的 YAML frontmatter 里提取 tags（flow/block/逗号三种常见写法） */
function tagsFromFrontmatter(raw: string): string[] {
  if (!raw) return [];
  const flow = /^tags:\s*\[(.*?)\]\s*$/mu.exec(raw);
  if (flow?.[1]) {
    return flow[1]
      .split(",")
      .map((tag) => tag.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  const inline = /^tags:\s*(.+)$/mu.exec(raw);
  if (inline?.[1]) {
    const value = inline[1].trim();
    if (value.startsWith("[")) {
      try {
        const parsed = JSON.parse(value.replace(/'/g, '"'));
        if (Array.isArray(parsed)) {
          return parsed.filter((tag): tag is string => typeof tag === "string");
        }
      } catch {
        /* 继续按逗号切 */
      }
    }
    if (!value.startsWith("-")) {
      return value
        .split(",")
        .map((tag) => tag.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    }
  }
  const block = /^tags:\s*\n((?:\s*-\s*.+\n?)+)/mu.exec(raw);
  if (block?.[1]) {
    return block[1]
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*-\s*/, "").trim())
      .map((tag) => tag.replace(/^["']|["']$/g, ""))
      .filter((tag) => tag && tag !== "---" && !tag.startsWith("--"));
  }
  return [];
}

export function nativeNoteFromMarkdown(
  options: NativeNoteFromMarkdownOptions,
): NativeNoteFile {
  // agent 偶发把整页写成模板字面量（每个反引号前多一个 `\`）；不先修，
  // 围栏会退化成段落，代码块永远进不了 blocks。修完再按标准 Markdown 解析。
  const repaired = repairEscapedMarkdown(options.markdown);
  const { raw, body } = splitEditorMarkdown(repaired.text);
  const editor = createPlateEditor({ plugins: PLATE_PLUGINS });
  // 与资料库编辑器同一条反序列化路径：代码块内容不做 HTML→JSX 改写，
  // 同时保留 <br> = 换行
  const blocks = plateValueFromMarkdown(editor, body);
  const tags =
    options.tags && options.tags.length > 0
      ? [...options.tags]
      : tagsFromFrontmatter(raw);
  return createNativeNote({
    title: options.title,
    tags,
    icon: options.icon,
    cover: options.cover,
    blocks: blocks.length > 0 ? blocks : undefined,
    // 缓存正文用去掉 frontmatter 的版本；AI 内联不需要 YAML
    markdown: body.replace(/^\n+/, "").replace(/\s+$/u, ""),
    frontmatter: raw || undefined,
  });
}

/** Markdown 缓存能无损表达的块类型；出现其它类型说明是原生笔记，不能重建 */
const MARKDOWN_SAFE_BLOCK_TYPES = new Set<string>([
  KEYS.p,
  KEYS.h1,
  KEYS.h2,
  KEYS.h3,
  KEYS.h4,
  KEYS.h5,
  KEYS.h6,
  KEYS.blockquote,
  KEYS.hr,
  KEYS.codeBlock,
  KEYS.codeLine,
  KEYS.table,
  KEYS.tr,
  KEYS.td,
  KEYS.th,
  KEYS.img,
  KEYS.a,
]);

function hasOnlyMarkdownSafeBlocks(nodes: Descendant[]): boolean {
  return nodes.every((node) => {
    if (!("children" in node) || !Array.isArray(node.children)) return true;
    const element = node as TElement;
    if (
      typeof element.type !== "string" ||
      !MARKDOWN_SAFE_BLOCK_TYPES.has(element.type)
    ) {
      return false;
    }
    return hasOnlyMarkdownSafeBlocks(element.children);
  });
}

/**
 * 旧迁移/存为笔记留下的原生笔记：Markdown 缓存被模板转义过（`\`\`\``），
 * 当时反序列化把围栏当成了普通段落，代码块缺失或只剩一部分。打开时用修好
 * 的 Markdown 重建 blocks，避免「代码块永远不渲染」。
 *
 * 只修 Kova docs 生成、且 blocks 全部是标准 Markdown 可表达类型的笔记——
 * 这类内容重建是无损的；含 callout/toggle/分栏等原生块的笔记一律不碰。
 * 返回 null 表示无需处理。
 */
export function repairEscapedNativeNote(
  note: NativeNoteFile,
): NativeNoteFile | null {
  if (!note.markdown) return null;
  if (!/managed_by:\s*kova-docs/u.test(note.frontmatter ?? "")) return null;
  const repair = repairEscapedMarkdown(note.markdown);
  if (!repair.changed || !repair.escapedFence) return null;
  if (!hasOnlyMarkdownSafeBlocks(note.blocks)) return null;

  const rebuilt = nativeNoteFromMarkdown({
    title: note.title,
    markdown: repair.text,
    tags: note.tags,
    icon: note.icon,
    cover: note.cover,
  });
  if (rebuilt.blocks.length === 0) return null;
  return {
    ...note,
    blocks: rebuilt.blocks,
    markdown: rebuilt.markdown,
  };
}

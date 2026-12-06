/**
 * 修复「被模板字符串整体转义」的 Markdown。
 *
 * 偶发场景：agent 把整页正文当成 JS 模板字面量写出来，于是文档里的每个
 * 反引号都变成 `\``，代码块行尾还留着一个转义换行 `\`。这种文本在标准
 * Markdown 里只是字面量反引号和硬换行：行内代码不生效，围栏代码块退化成
 * 普通段落（资料库查看器里表现为「代码块没渲染」）。
 *
 * 判定与修复都保持保守：
 * - 只有出现**转义围栏行**（行首是 `\`\`\`` / `\~\~\~`，即每个反引号前都
 *   有反斜杠）才整篇反转义，并清掉围栏内成片的行尾 `\`；
 * - 其它文档只修复成对出现的行内 `\`code\``，不会碰正常代码块里结尾为
 *   反斜杠的行内代码（例如 `` `C:\` ``）；
 * - frontmatter 原样保留，不参与反转义。
 */

import { joinEditorMarkdown, splitEditorMarkdown } from "./rich-markdown";

export interface EscapedMarkdownRepair {
  text: string;
  changed: boolean;
  /** 文档出现了模板转义出来的围栏：可用于判断原生笔记是否需要重建 blocks */
  escapedFence: boolean;
}

/** 行首的转义围栏：`\`\`\`` 或 `\~\~\~` */
const ESCAPED_FENCE_RE = /^[ \t]*(?:\\`){3,}/m;

/** 成对的行内代码：`\`code\``。第一个反引号前不能是反斜杠，避免把
 *  `` `C:\\` `` 这种以反斜杠结尾的普通行内代码误当成转义。 */
const ESCAPED_INLINE_RE = /(?<!\\)\\`([^`\n]*?)\\`/g;

const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const TRAILING_HARD_BREAK_RE = /(?<!\\)\\[ \t]*$/;

/** 模板转义留下的行尾硬换行；`\\`（真实反斜杠）不动 */
function stripTrailingHardBreak(line: string): string {
  return line.replace(TRAILING_HARD_BREAK_RE, "");
}

/** 反转义反引号 + 按围栏清掉成片的行尾 `\` */
function unescapeTemplateMarkdown(body: string): string {
  const lines = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/(?<!\\)\\`/g, "`"));

  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const open = FENCE_RE.exec(line);
    // 反引号围栏的 info string 不允许含反引号（CommonMark）：按普通文本处理
    if (!open || (open[2]!.startsWith("`") && open[3]!.includes("`"))) {
      out.push(line);
      index += 1;
      continue;
    }

    const fenceChar = open[2]![0];
    const fenceLength = open[2]!.length;
    let close = index + 1;
    while (close < lines.length) {
      const candidate = CLOSING_FENCE_RE.exec(lines[close] ?? "");
      if (
        candidate &&
        candidate[1]![0] === fenceChar &&
        candidate[1]!.length >= fenceLength
      ) {
        break;
      }
      close += 1;
    }

    // 未闭合：只修围栏行本身，正文保持原样
    if (close >= lines.length) {
      out.push(stripTrailingHardBreak(line));
      index += 1;
      continue;
    }

    const content = lines.slice(index + 1, close);
    const nonEmpty = content.filter((item) => item.trim() !== "");
    // 只有整块代码行都以 `\` 结尾时才按转义产物清理，避免误删真实的
    // 行尾反斜杠（C 宏续行之类）
    const allHardBreak =
      nonEmpty.length > 0 && nonEmpty.every((item) => /\\[ \t]*$/.test(item));

    out.push(stripTrailingHardBreak(line));
    for (const item of content) {
      out.push(allHardBreak ? stripTrailingHardBreak(item) : item);
    }
    out.push(stripTrailingHardBreak(lines[close] ?? ""));
    index = close + 1;
  }
  return out.join("\n");
}

export function repairEscapedMarkdown(markdown: string): EscapedMarkdownRepair {
  const parts = splitEditorMarkdown(markdown);
  const body = parts.body;
  if (!body.includes("\\`")) {
    return { text: markdown, changed: false, escapedFence: false };
  }

  const escapedFence = ESCAPED_FENCE_RE.test(body);
  const repairedBody = escapedFence
    ? unescapeTemplateMarkdown(body)
    : body.replace(ESCAPED_INLINE_RE, "`$1`");
  const text = joinEditorMarkdown(parts.raw, repairedBody);
  return {
    text,
    changed: text !== markdown,
    escapedFence,
  };
}

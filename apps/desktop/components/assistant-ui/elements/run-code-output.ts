/**
 * run_code 结果的纯展示解析（无 React 依赖，便于单测）。
 *
 * sidecar 的 result 文本是给模型看的：多段输出带 `==> text i/n <==` 标记，
 * 控制台走 `<console_output>` 包一层，超大子调用还会塞 `[Tool output
 * externalized]` 回执。这些标记直接铺给用户会很怪，这里统一拆成：
 * - sections：普通文本段 / 控制台段（渲染时已经不带标记）
 * - references：外置回执里的 artifact 路径（UI 只显示"全文已存盘"）
 */

export type RunCodeOutputSection = { kind: "text" | "console"; text: string };

const RUN_CODE_HEADER =
  /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/;

/** 外置回执：从 marker 到结尾那句固定说明（含），整块从展示文本里移除。 */
const EXTERNALIZED_RECEIPT =
  /\[Tool output externalized\]\n(?:[^\n]*\n)*?Treat this receipt as a pointer[^\n]*(?:\n|$)/g;

const ARTIFACT_PATH = /Artifact:\s*([^\n]+)/;

export function stripRunCodeHeader(text: string): string {
  return text.replace(RUN_CODE_HEADER, "").trim();
}

/** 剥掉所有外置回执块，收集 artifact 路径；回执可能嵌在脚本输出中间。 */
export function extractRunCodeReceipts(text: string): {
  text: string;
  references: string[];
} {
  const references: string[] = [];
  const stripped = text.replace(EXTERNALIZED_RECEIPT, (block) => {
    const path = ARTIFACT_PATH.exec(block)?.[1]?.trim();
    if (path) references.push(path);
    return "";
  });
  return { text: stripped, references };
}

/**
 * 把模型侧输出拆成展示段：
 * - `==> text i/n <==` 是段边界，不渲染；
 * - `<console_output>…</console_output>` 变成 console 段；
 * - 外置回执只留路径。
 */
export function parseRunCodeOutput(raw: string): {
  sections: RunCodeOutputSection[];
  references: string[];
} {
  const receipts = extractRunCodeReceipts(raw);
  const sections: RunCodeOutputSection[] = [];
  let buffer = "";

  const flushText = () => {
    const text = buffer.trim();
    if (text) sections.push({ kind: "text", text });
    buffer = "";
  };

  const token =
    /==> text \d+\/\d+ <==\n?|<console_output>\n?([\s\S]*?)\n?<\/console_output>/g;
  let last = 0;
  for (const match of receipts.text.matchAll(token)) {
    buffer += receipts.text.slice(last, match.index);
    if (match[1] !== undefined) {
      flushText();
      const consoleText = match[1].trim();
      if (consoleText) sections.push({ kind: "console", text: consoleText });
    } else {
      flushText();
    }
    last = (match.index ?? 0) + match[0].length;
  }
  buffer += receipts.text.slice(last);
  flushText();

  return { sections, references: receipts.references };
}

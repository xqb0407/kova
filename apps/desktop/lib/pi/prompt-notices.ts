"use client";

/**
 * sidecar 会把**给模型看的注记行**拼进 prompt 文本（protocol/prompt-pipeline 的
 * noticeAppendedText：`text + "\n" + notices`），并随用户消息一起落盘。它们对
 * 用户是噪音，不该出现在自己的气泡里：
 *
 * - 缩放/转码注记只是模型的坐标换算提示（`[图片已缩放：…坐标乘以 N…]`、
 *   `[图片已从 a 转为 b]`）→ 显示层直接隐藏；
 * - 「已省略」表示图片**根本没发出去**（张数/体积/解码失败）→ 不能藏，改成
 *   气泡下方的系统提示，让用户知道模型没收到图。
 *
 * 只在渲染层做（历史消息同样生效）；落盘文本保持原样，模型侧语义不变。
 */

export type PromptNotices = {
  /** 去掉注记后的正文 */
  text: string;
  /** 纯模型提示（对用户隐藏） */
  hidden: string[];
  /** 需要告知用户的告警（图片被省略等） */
  warnings: string[];
};

/** 整行匹配才剥离，避免误伤用户自己写的方括号文本 */
const HIDDEN_LINE_RES = [
  /^\[图片已缩放：.*\]$/,
  /^\[图片已从 .+ 转为 .+\]$/,
];
const WARNING_LINE_RE = /^\[.+已省略：.+\]$/;

/** 资料库上下文隐藏块（发送端 buildPiSendInput 追加，带随机边界；兼容旧的无
 *  边界格式）。块内是给模型的引用路径/笔记正文/自动召回提示，用户气泡只该
 *  看到芯片。 */
const LIBRARY_CONTEXT_BLOCK_RE =
  /\[\[library-(?:refs|notes|hints)(?::[^\]]+)?\]\][\s\S]*?\[\[\/library-(?:refs|notes|hints)(?::[^\]]+)?\]\]/g;
const LIBRARY_CONTEXT_START_RE =
  /\[\[library-(?:refs|notes|hints)(?::[^\]]+)?\]\]/;

/** 收件箱事项上下文隐藏块（「交给 Agent」的芯片展开，同款随机边界格式） */
const INBOX_CONTEXT_BLOCK_RE =
  /\[\[inbox-ctx(?::[^\]]+)?\]\][\s\S]*?\[\[\/inbox-ctx(?::[^\]]+)?\]\]/g;
const INBOX_CONTEXT_START_RE = /\[\[inbox-ctx(?::[^\]]+)?\]\]/;

/** 代码评论隐藏块（评论芯片的完整正文/选区；展示层只显示评论卡片） */
const CODE_COMMENTS_BLOCK_RE =
  /\[\[code-comments(?::[^\]]+)?\]\][\s\S]*?\[\[\/code-comments(?::[^\]]+)?\]\]/g;
const CODE_COMMENTS_START_RE = /\[\[code-comments(?::[^\]]+)?\]\]/;

/** 工作区文件/文件夹引用隐藏块（芯片留在正文展示，细节只给模型） */
const WORKSPACE_REFS_BLOCK_RE =
  /\[\[workspace-refs(?::[^\]]+)?\]\][\s\S]*?\[\[\/workspace-refs(?::[^\]]+)?\]\]/g;
const WORKSPACE_REFS_START_RE = /\[\[workspace-refs(?::[^\]]+)?\]\]/;

/** 剥掉隐藏上下文块（资料库 refs/notes/hints + 收件箱事项 + 代码评论 +
 *  工作区引用）：气泡渲染、编辑回填、标题摘要共用这一份 */
export function stripLibraryContextBlocks(input: string): string {
  if (input.includes("[[workspace-refs")) {
    input = input.replace(WORKSPACE_REFS_BLOCK_RE, "");
    const workspaceStart = input.search(WORKSPACE_REFS_START_RE);
    if (workspaceStart >= 0) input = input.slice(0, workspaceStart);
  }
  if (input.includes("[[code-comments")) {
    input = input.replace(CODE_COMMENTS_BLOCK_RE, "");
    // 未闭合块（异常转录）：从第一个起始标记剥到末尾
    const commentsStart = input.search(CODE_COMMENTS_START_RE);
    if (commentsStart >= 0) input = input.slice(0, commentsStart);
  }
  if (input.includes("[[inbox-")) {
    input = input.replace(INBOX_CONTEXT_BLOCK_RE, "");
    // 未闭合块（异常转录）：从第一个起始标记剥到末尾
    const inboxStart = input.search(INBOX_CONTEXT_START_RE);
    if (inboxStart >= 0) input = input.slice(0, inboxStart);
  }
  if (!input.includes("[[library-")) {
    return input.replace(/[ \t]+$/gm, "").trimEnd();
  }
  let out = input.replace(LIBRARY_CONTEXT_BLOCK_RE, "");
  // 未闭合块（异常转录）：从第一个起始标记剥到末尾
  const start = out.search(LIBRARY_CONTEXT_START_RE);
  if (start >= 0) out = out.slice(0, start);
  return out.replace(/[ \t]+$/gm, "").trimEnd();
}

export function splitPromptNotices(input: string): PromptNotices {
  // 先剥资料库上下文隐藏块（多行块，行扫描剥不了），再做逐行注记剥离
  input = stripLibraryContextBlocks(input);
  // 绝大多数消息没有注记：快速返回，不做行扫描
  if (!input.includes("[")) return { text: input, hidden: [], warnings: [] };
  const kept: string[] = [];
  const hidden: string[] = [];
  const warnings: string[] = [];
  for (const line of input.split("\n")) {
    const trimmed = line.trim();
    if (HIDDEN_LINE_RES.some((re) => re.test(trimmed))) {
      hidden.push(trimmed);
      continue;
    }
    if (WARNING_LINE_RE.test(trimmed)) {
      warnings.push(trimmed);
      continue;
    }
    kept.push(line);
  }
  return {
    // 注记总在末尾：剥掉后可能留下空行，收一下尾部空白
    text: kept.join("\n").replace(/[ \t]+$/, "").replace(/\n+$/, ""),
    hidden,
    warnings,
  };
}
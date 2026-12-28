/**
 * 排队条的展示文本解析：把 prompt 原文拆成「引用」与「真正正文」。
 *
 * 「询问」发送时，引用文本以 Markdown 引用块前置进正文（见 ThreadController
 * 的 buildPiSendInput）；sidecar 的队列项 text 就是这段给模型看的原文。队列条
 * 不该把 `>` 前缀和隐藏上下文块原样展示，这里统一剥一层：
 * - [[library-refs]] / [[library-notes]] 与图片注记：splitPromptNotices；
 * - 前导引用块：splitLeadingQuoteBlock（与消息气泡投影同一口径）。
 *
 * 队列条只用 quote 判断是否出「询问」徽标，不展示引用正文；编辑回填时再把
 * quote 还原成 composer 的引用预览。
 */

import { stripImGroupPrompt } from "pi-protocol";
import { collectCodeCommentRefs, extractCodeCommentsBlock, stripCodeCommentDirectives } from "@/lib/composer/code-comment";
import type { CodeCommentEntry } from "@/lib/composer/code-comment-store";
import { extractChatAnnotationsBlock } from "@/lib/composer/chat-annotation";
import type { ChatAnnotation } from "@/lib/composer/chat-annotation";
import { splitPromptNotices } from "./prompt-notices";
import { splitLeadingQuoteBlock } from "./pi-runtime/runtime/messageProjection";

export type QueueContentPreview = {
  /** 前导引用文本（无引用或空引用为 null） */
  quote: string | null;
  /** 剥掉引用块与隐藏块后的正文 */
  text: string;
  /** 需要让用户知道的告警（图片被省略等）；队列行不展示，编辑回填保留 */
  warnings: string[];
  /** 队列项里的代码评论：编辑回填时 hydrate 回 store，重发才不丢正文 */
  codeComments: CodeCommentEntry[];
  /** 队列项里的划词注释：编辑回填时回填 store，重发才不丢注释 */
  chatAnnotations: ChatAnnotation[];
};

export function previewQueueContent(content: string): QueueContentPreview {
  // 注记/隐藏块总在正文末尾；先剥掉再做前导引用解析，避免块内容干扰。
  // warnings 单独保留：队列行可以不展示，但编辑回填不能把“图片没发出去”吞掉。
  // IM 群聊发言人哨兵同理：只给模型看，队列行/编辑回填都按用户原文展示。
  const imStripped = stripImGroupPrompt(content);
  const annotationBlock = extractChatAnnotationsBlock(imStripped);
  const commentBlock = extractCodeCommentsBlock(annotationBlock.text);
  const notices = splitPromptNotices(commentBlock.text);
  const cleaned = notices.text;
  const split = splitLeadingQuoteBlock(cleaned);
  if (!split || split.quote.trim() === "") {
    return {
      quote: null,
      text: cleaned,
      warnings: notices.warnings,
      codeComments: commentBlock.comments,
      chatAnnotations: annotationBlock.annotations,
    };
  }
  return {
    quote: split.quote,
    text: split.rest,
    warnings: notices.warnings,
    codeComments: commentBlock.comments,
    chatAnnotations: annotationBlock.annotations,
  };
}

/** 压成单行文本（去掉换行/制表/多余空白），用于队列条单行摘要与详情行防串行 */
function singleLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** 展示用正文：与已发送气泡 NoticeStrippedText 同口径，剥掉 :comment[...] 内部芯片 token
 *  （代码评论统一由 QueueRow 的评论徽标/摘要展示，避免长路径芯片挤出或泄露内部 id），压成单行 */
export function queueDisplayBody(text: string): string {
  return singleLine(stripCodeCommentDirectives(text));
}

export type QueueRowPresentation = {
  /** 剥掉隐藏块与评论芯片后的单行正文 */
  body: string;
  /** 结构化划词注释（来自 [[chat-annotations]] 隐藏块） */
  annotations: { id: string; text: string; comment: string }[];
  /** 结构化代码评论：优先取隐藏块完整评论；隐藏块缺失时从正文 :comment[...] 芯片 label 兜底 */
  codeItems: { id: string; path: string; comment: string }[];
  /** 无任何普通正文时行内直接展示的评论摘要（无评论内容则取原文/芯片预览） */
  inlineText: string;
  /**
   * 纯评论（无普通正文且无引用）且评论条数 > 1 时，逐条摊开显示的行列表：
   * 划词注释取「评论（或原文）」，代码评论取「文件名·行号：评论（或预览）」。
   * 单条纯评论时 inlineText 已够展示，这里返回空数组避免重复。
   */
  expandedCommentLines: { id: string; source: "annotation" | "code"; text: string }[];
};

/**
 * 队列行评论展示模型（QueueRow 渲染与单测共用同一口径）：
 * - 隐藏块存在时用完整数据，不再重复读取正文里的 :comment 芯片（避免一条评论显示两次）；
 * - 旧消息/异常块导致隐藏块缺失时，用 collectCodeCommentRefs 从芯片 label 还原最小引用兜底，绝不丢评论；
 * - 无普通正文时用 inlineText 直接展示评论摘要（纯评论排队不再是一行空白）；
 * - 多条纯评论时给出 expandedCommentLines 供逐行展开（不再只显示第一条）。
 */
export function queueRowPresentation(preview: QueueContentPreview): QueueRowPresentation {
  const body = queueDisplayBody(preview.text);
  const annotations = preview.chatAnnotations.map((a) => ({
    id: a.id,
    text: singleLine(a.text),
    comment: singleLine(a.comment),
  }));
  let codeItems: QueueRowPresentation["codeItems"];
  if (preview.codeComments.length > 0) {
    codeItems = preview.codeComments.map((c) => {
      const base = c.path.split(/[\\/]/).pop() || c.path;
      const rangeText = c.startLine === c.endLine ? `L${c.startLine}` : `L${c.startLine}-${c.endLine}`;
      return {
        id: c.id,
        path: `${base} · ${rangeText}`,
        comment: singleLine(c.comment),
      };
    });
  } else {
    codeItems = collectCodeCommentRefs(preview.text).map((ref) => {
      const [head, ...rest] = ref.label.split(" · ");
      return {
        id: ref.id,
        path: singleLine(head ?? ref.label),
        comment: singleLine(rest.join(" · ")),
      };
    });
  }

  const allCommentLines: QueueRowPresentation["expandedCommentLines"] = [
    ...annotations.map((a) => ({ id: a.id, source: "annotation" as const, text: a.comment || a.text })).filter((x) => x.text),
    ...codeItems.map((c) => ({ id: c.id, source: "code" as const, text: c.comment ? `${c.path}：${c.comment}` : c.path })),
  ];
  const hasPlainTextOrQuote = Boolean(body || (preview.quote && preview.quote.trim()));
  // 单条纯评论：行内只显示评论文字本身（路径在前方代码图标/详情里，不加路径前缀）
  const firstPlain = !hasPlainTextOrQuote
    ? (annotations[0] ? (annotations[0].comment || annotations[0].text) : (codeItems[0]?.comment || ""))
    : "";
  const inlineText = !hasPlainTextOrQuote ? (allCommentLines.length === 1 ? firstPlain || allCommentLines[0]!.text : "") : "";
  const expandedCommentLines = !hasPlainTextOrQuote && allCommentLines.length > 1 ? allCommentLines : [];

  return { body, annotations, codeItems, inlineText, expandedCommentLines };
}



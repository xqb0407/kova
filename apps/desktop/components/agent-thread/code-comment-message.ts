"use client";

import type { CodeCommentEntry } from "@/lib/composer/code-comment-store";

/** 用户消息里承载代码评论的 data part（messageProjection 从 [[code-comments]] 解析） */
export const CODE_COMMENTS_DATA_PART = "codeComments";

/** 稳定空数组：useAuiState 的 selector 每次返回新 [] 会触发无限重渲染 */
export const EMPTY_CODE_COMMENTS: readonly CodeCommentEntry[] = [];

type ContentPartLike = {
  type: string;
  name?: string;
  data?: unknown;
};

/** 消息 content 里的评论列表；没有 data part 时返回稳定空数组 */
export function codeCommentsFromContent(
  content: readonly ContentPartLike[],
): readonly CodeCommentEntry[] {
  for (const part of content) {
    if (part.type !== "data" || part.name !== CODE_COMMENTS_DATA_PART) continue;
    const comments = (part.data as { comments?: unknown } | undefined)?.comments;
    if (!Array.isArray(comments)) continue;
    return comments as CodeCommentEntry[];
  }
  return EMPTY_CODE_COMMENTS;
}

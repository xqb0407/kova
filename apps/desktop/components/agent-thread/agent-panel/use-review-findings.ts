"use client";

import { useMemo } from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  collectReviewFindings,
  type ReviewFinding,
} from "@/lib/composer/review-findings";

/** 当前线程的审查 findings（用户评论 + Agent code_review_comment 工具）。
 *  优先取增强态 parts（带 tool-call status）：流式中的工具参数是部分解析，
 *  未落定的调用不作为 finding（见 review-findings 的 findingsFromToolCall）；
 *  运行时不提供 parts 的消息退回原始 content（历史/其它 runtime）。 */
export function useReviewFindings(): ReviewFinding[] {
  const messages = useAuiState((s) => s.thread.messages);
  return useMemo(
    () =>
      collectReviewFindings(
        messages.map((message) => ({
          content:
            (message as { parts?: readonly unknown[] }).parts ??
            message.content,
        })),
      ),
    [messages],
  );
}

"use client";

import { useMemo } from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  collectReviewFindings,
  type ReviewFinding,
} from "@/lib/composer/review-findings";

/** 当前线程的审查 findings（用户评论 + Agent code_review_comment 工具） */
export function useReviewFindings(): ReviewFinding[] {
  const messages = useAuiState((s) => s.thread.messages);
  return useMemo(() => collectReviewFindings(messages), [messages]);
}

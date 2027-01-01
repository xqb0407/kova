"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useAui } from "@assistant-ui/react";
import type { ReviewFinding } from "@/lib/composer/review-findings";
import {
  createReviewFindingsStore,
  type ReviewFindingsStore,
} from "@/lib/composer/review-findings-store";

/** 当前线程的 findings（用户评论 + Agent code_comment 工具）。
 *  优先取增强态 parts（带 tool-call status）：流式中的工具参数是部分解析，
 *  未落定的调用不作为 finding（见 review-findings 的 findingsFromToolCall）；
 *  运行时不提供 parts 的消息退回原始 content（历史/其它 runtime）。
 *
 *  走增量 store + useSyncExternalStore（同 panel-activity）：纯文本流式期间
 *  findings 引用稳定 → 审查面板 / 文件预览不随每个 token 重渲染、不重扫历史
 *  消息里的 code_comment。 */
const EMPTY_FINDINGS: ReviewFinding[] = [];
const storesByClient = new WeakMap<object, ReviewFindingsStore>();

function storeFor(client: object): ReviewFindingsStore {
  let store = storesByClient.get(client);
  if (!store) {
    store = createReviewFindingsStore();
    storesByClient.set(client, store);
  }
  return store;
}

export function useReviewFindings(): ReviewFinding[] {
  const aui = useAui();
  const store = useMemo(() => storeFor(aui), [aui]);
  const getSnapshot = useCallback(
    () => store.derive(aui.thread.getState().messages),
    [aui, store],
  );
  return useSyncExternalStore(
    aui.subscribe,
    getSnapshot,
    () => EMPTY_FINDINGS,
  );
}

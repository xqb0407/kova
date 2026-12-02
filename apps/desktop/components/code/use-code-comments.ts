"use client";

import { useMemo, useSyncExternalStore } from "react";
import {
  getCodeCommentsVersion,
  listArchivedCodeComments,
  listCodeComments,
  mergeCodeComments,
  subscribeCodeComments,
  type CodeCommentEntry,
} from "@/lib/composer/code-comment-store";

/** 当前文件下的评论：草稿（可编辑/删除）+ 已发送历史（只读）+ 消息里的
 *  历史/Agent 审查意见（只读），按 id 去重；`extra` 由宿主从消息 findings
 *  转换后传入。历史区与消息 data part 同 id，合并时不会重复。 */
export function useCodeComments(
  path: string | undefined,
  extra: readonly CodeCommentEntry[] = [],
): readonly CodeCommentEntry[] {
  const version = useSyncExternalStore(
    subscribeCodeComments,
    getCodeCommentsVersion,
    getCodeCommentsVersion,
  );
  return useMemo(
    () =>
      mergeCodeComments(listCodeComments(path), [
        ...listArchivedCodeComments(path),
        ...extra,
      ]),
    [path, version, extra],
  );
}

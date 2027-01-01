"use client";

import type { TurnEdit } from "@/lib/pi/pi-edits";

/**
 * 文件撤销预检（纯函数）：把本轮所有权记录分成「可安全撤销 / 不能安全撤销 / 已忽略」三组。
 *
 * 判定口径与 sidecar 的 `checkpoint_undo` 一致，只是提前算给用户看：
 * - bash 窄版认领的写入（`source: "bash"`）不是结构化编辑证据，按忽略项列出、不参与撤销；
 * - `undoable` 为真 → 可安全撤销（磁盘现值仍等于该轮 after，回滚不会覆盖第三方改动）；
 * - 其余 → 不能安全撤销：磁盘在本轮结束后被改过（external_modified），
 *   或该路径没有本轮的登记记录（checkpoint_missing）；
 * - 没有任何可撤销文件时不放行（canApply 为假）。
 */
export type RewindReason =
  | "bash_ignored"
  | "checkpoint_missing"
  | "external_modified";

export type RewindPlanFile = {
  rel: string;
  /** 项目附加根（绝对路径）；缺省 = 会话主根 */
  root?: string;
  reason?: RewindReason;
  /** 该路径在本轮被登记的记录数（同路径多条记录时取最大值） */
  operationCount: number;
};

export type RewindPlan = {
  safeFiles: RewindPlanFile[];
  unsafeFiles: RewindPlanFile[];
  ignoredFiles: RewindPlanFile[];
  /** 全部可撤销文件都能安全撤销、且没有不能撤销的文件时才允许提交 */
  canApply: boolean;
};

/** 三条理由的中文文案（界面与测试共用一份，避免两处漂移） */
export const REWIND_REASON_TEXT: Record<RewindReason, string> = {
  bash_ignored: "bash/shell 修改已忽略",
  checkpoint_missing: "缺少 checkpoint",
  external_modified: "当前文件已被外部修改",
};

const fileKey = (file: { rel: string; root?: string }): string =>
  `${file.root ?? ""}\u0000${file.rel}`;

/**
 * @param edits 本轮所有权记录（`fetchTurnEdits` 的结果）
 * @param expectedPaths 卡片认为本轮改动过的路径（含无记录的：gitignored 被旧卡记录等），
 *   没有对应记录的一律按「缺少 checkpoint」列入不能安全撤销
 */
export function buildRewindPlan(
  edits: readonly TurnEdit[],
  expectedPaths: readonly { rel: string; root?: string }[] = [],
): RewindPlan {
  const seen = new Set<string>();
  const safeFiles: RewindPlanFile[] = [];
  const unsafeFiles: RewindPlanFile[] = [];
  const ignoredFiles: RewindPlanFile[] = [];

  for (const edit of edits) {
    const file: RewindPlanFile = {
      rel: edit.rel,
      operationCount: 1,
      ...(edit.primary === false ? { root: edit.root } : {}),
    };
    const key = fileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    if (edit.source === "bash") {
      ignoredFiles.push({ ...file, reason: "bash_ignored" });
    } else if (edit.undoable) {
      safeFiles.push(file);
    } else {
      unsafeFiles.push({ ...file, reason: "external_modified" });
    }
  }

  for (const expected of expectedPaths) {
    const key = fileKey(expected);
    if (seen.has(key)) continue;
    seen.add(key);
    // 卡片清单里有、所有权层却没有记录：没有可回滚的基线边界
    unsafeFiles.push({
      rel: expected.rel,
      operationCount: 1,
      reason: "checkpoint_missing",
      ...(expected.root ? { root: expected.root } : {}),
    });
  }

  const byPath = (left: RewindPlanFile, right: RewindPlanFile): number =>
    left.rel.localeCompare(right.rel) || (left.root ?? "").localeCompare(right.root ?? "");
  safeFiles.sort(byPath);
  unsafeFiles.sort(byPath);
  ignoredFiles.sort(byPath);

  return {
    safeFiles,
    unsafeFiles,
    ignoredFiles,
    canApply: safeFiles.length > 0 && unsafeFiles.length === 0,
  };
}

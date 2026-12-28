"use client";

/**
 * 审查（Changes）面板的本地偏好。
 *
 * 偏好是全局 UI 选择（换行等）；localStorage 读写都容错——隐私模式或配额
 * 写失败只影响跨启动记忆，不影响当前会话。
 */

export type ReviewPrefs = {
  wrap: boolean;
  /** 审查面板文件树列宽（px）；缺省用默认宽。存 px 而不是百分比：
   *  文件树是“我就要这么宽”的侧栏，窗口变大时不该跟着变宽。 */
  treeWidthPx?: number;
};

export const REVIEW_PREFS_DEFAULT: ReviewPrefs = {
  wrap: false,
};

const PREFS_KEY = "kova.review.prefs";

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function normalizePrefs(raw: unknown): ReviewPrefs {
  if (!raw || typeof raw !== "object") return { ...REVIEW_PREFS_DEFAULT };
  const value = raw as { wrap?: unknown; treeWidthPx?: unknown };
  // 像素宽只在合理区间才采信（面板自身 min/max 会再钳一次，这里只防脏值）
  const treeWidthPx =
    typeof value.treeWidthPx === "number" &&
    Number.isFinite(value.treeWidthPx) &&
    value.treeWidthPx >= 120 &&
    value.treeWidthPx <= 800
      ? Math.round(value.treeWidthPx)
      : undefined;
  return {
    wrap:
      typeof value.wrap === "boolean" ? value.wrap : REVIEW_PREFS_DEFAULT.wrap,
    ...(treeWidthPx !== undefined ? { treeWidthPx } : {}),
  };
}

export function loadReviewPrefs(): ReviewPrefs {
  const s = storage();
  if (!s) return { ...REVIEW_PREFS_DEFAULT };
  try {
    const raw = s.getItem(PREFS_KEY);
    return raw ? normalizePrefs(JSON.parse(raw)) : { ...REVIEW_PREFS_DEFAULT };
  } catch {
    return { ...REVIEW_PREFS_DEFAULT };
  }
}

export function saveReviewPrefs(prefs: ReviewPrefs): void {
  const s = storage();
  if (!s) return;
  try {
    s.setItem(PREFS_KEY, JSON.stringify(normalizePrefs(prefs)));
  } catch {
    /* 配额/隐私模式：仅本次会话生效 */
  }
}

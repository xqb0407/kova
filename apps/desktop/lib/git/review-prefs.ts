"use client";

/**
 * 审查（Changes）面板的本地偏好。
 *
 * 偏好是全局 UI 选择（换行等）；localStorage 读写都容错——隐私模式或配额
 * 写失败只影响跨启动记忆，不影响当前会话。
 */

export type ReviewPrefs = {
  wrap: boolean;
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
  const value = raw as { wrap?: unknown };
  return {
    wrap:
      typeof value.wrap === "boolean" ? value.wrap : REVIEW_PREFS_DEFAULT.wrap,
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

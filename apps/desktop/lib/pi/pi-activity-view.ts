"use client";

import { useSyncExternalStore } from "react";

/**
 * 侧栏「活动视图」（Activity view）开关与显示选项。
 *
 * - enabled 与视图选项持久化在 localStorage（模块 store 模式）；
 * - 默认展示三个类别分区：优先事项、置顶、定时任务；「最近会话」日期分组默认关闭（可从菜单开启）。
 * - storage key 用 v2：旧版 v1 存过 showPinned/showScheduled=false，升级后采用新默认值。
 */

const STORAGE_KEY = "pi.activity-view-prefs-v2";

export type ActivityViewPrefs = {
  enabled: boolean;
  showPriority: boolean;
  showPinned: boolean;
  showScheduled: boolean;
  /** 是否显示「今天/昨天/星期几…」最近会话分区（默认关闭） */
  showRecent: boolean;
};

export type ActivityViewState = ActivityViewPrefs & {
  activatedAt: number | null;
};

const DEFAULT_PREFS: ActivityViewPrefs = {
  enabled: false,
  showPriority: true,
  showPinned: true,
  showScheduled: true,
  showRecent: false,
};

const listeners = new Set<() => void>();

function loadPrefs(): ActivityViewPrefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<ActivityViewPrefs>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      showPriority: typeof parsed.showPriority === "boolean" ? parsed.showPriority : true,
      showPinned: typeof parsed.showPinned === "boolean" ? parsed.showPinned : true,
      showScheduled: typeof parsed.showScheduled === "boolean" ? parsed.showScheduled : true,
      showRecent: typeof parsed.showRecent === "boolean" ? parsed.showRecent : false,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

let state: ActivityViewState = {
  ...loadPrefs(),
  activatedAt: null,
};

function persist() {
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        enabled: state.enabled,
        showPriority: state.showPriority,
        showPinned: state.showPinned,
        showScheduled: state.showScheduled,
        showRecent: state.showRecent,
      }),
    );
  } catch {
    /* ignore */
  }
}

function emit(next: ActivityViewState) {
  state = next;
  persist();
  for (const l of listeners) l();
}

export function getActivityViewState(): ActivityViewState {
  return state;
}

export function isActivityViewEnabled(): boolean {
  return state.enabled;
}

export function toggleActivityView(): void {
  setActivityViewEnabled(!state.enabled);
}

export function setActivityViewEnabled(enabled: boolean, nowMs: number = Date.now()): void {
  if (state.enabled === enabled) return;
  emit({
    ...state,
    enabled,
    activatedAt: enabled ? nowMs : null,
  });
}

export function setActivityViewOption(
  key: "showPriority" | "showPinned" | "showScheduled" | "showRecent",
  value: boolean,
): void {
  if (state[key] === value) return;
  emit({ ...state, [key]: value });
}

export function isActivityViewPrefsDefault(state: ActivityViewPrefs): boolean {
  return (
    state.showPriority === DEFAULT_PREFS.showPriority &&
    state.showPinned === DEFAULT_PREFS.showPinned &&
    state.showScheduled === DEFAULT_PREFS.showScheduled &&
    state.showRecent === DEFAULT_PREFS.showRecent
  );
}

export function resetActivityViewDefaults(): void {
  emit({
    enabled: state.enabled,
    activatedAt: state.enabled ? (state.activatedAt ?? Date.now()) : null,
    showPriority: DEFAULT_PREFS.showPriority,
    showPinned: DEFAULT_PREFS.showPinned,
    showScheduled: DEFAULT_PREFS.showScheduled,
    showRecent: DEFAULT_PREFS.showRecent,
  });
}

export function subscribeActivityView(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useActivityView(): ActivityViewState {
  return useSyncExternalStore(subscribeActivityView, getActivityViewState, () => state);
}

export function __resetActivityViewForTest(): void {
  state = { ...DEFAULT_PREFS, activatedAt: null };
  for (const l of listeners) l();
}

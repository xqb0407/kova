"use client";

import { useSyncExternalStore } from "react";

/**
 * 侧栏「活动视图」（Activity view）开关与显示选项。
 *
 * - enabled 与视图选项持久化在 localStorage（同 pi-thread-filter / pi-pinned 的模块 store 模式）；
 * - 置顶会话直接并入「优先事项」，不再单独设置置顶分区显隐（`showPinned` 字段保留兼容旧存数据）；
 * - activatedAt 记录开启时刻（仅用于兼容性保留，不再用于截断日期列表）。
 */

const STORAGE_KEY = "pi.activity-view-prefs-v1";

export type ActivityViewPrefs = {
  enabled: boolean;
  showPriority: boolean;
  showPinned: boolean;
  /** 是否在活动视图显示定时任务产生的会话（默认隐藏，避免定时刷屏） */
  showScheduled: boolean;
};

export type ActivityViewState = ActivityViewPrefs & {
  activatedAt: number | null;
};

const DEFAULT_PREFS: ActivityViewPrefs = {
  enabled: false,
  showPriority: true,
  showPinned: false,
  showScheduled: false,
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
      showPriority:
        typeof parsed.showPriority === "boolean" ? parsed.showPriority : true,
      showPinned:
        typeof parsed.showPinned === "boolean" ? parsed.showPinned : false,
      showScheduled:
        typeof parsed.showScheduled === "boolean" ? parsed.showScheduled : false,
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
  key: "showPriority" | "showPinned" | "showScheduled",
  value: boolean,
): void {
  if (state[key] === value) return;
  emit({ ...state, [key]: value });
}

export function isActivityViewPrefsDefault(state: ActivityViewPrefs): boolean {
  return (
    state.showPriority === DEFAULT_PREFS.showPriority &&
    state.showPinned === DEFAULT_PREFS.showPinned &&
    state.showScheduled === DEFAULT_PREFS.showScheduled
  );
}

export function resetActivityViewDefaults(): void {
  emit({
    enabled: state.enabled,
    activatedAt: state.enabled ? (state.activatedAt ?? Date.now()) : null,
    showPriority: DEFAULT_PREFS.showPriority,
    showPinned: DEFAULT_PREFS.showPinned,
    showScheduled: DEFAULT_PREFS.showScheduled,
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

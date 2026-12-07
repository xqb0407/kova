"use client";

import { useSyncExternalStore } from "react";

/**
 * 「打开方式」上次选择的编辑器（默认 file-manager，即 Finder / 资源管理器）。
 * 只存 id，不存路径/命令；重启后主按钮继续用同一项。
 */
const STORAGE_KEY = "kova.openWith.editor";
const DEFAULT_EDITOR_ID = "file-manager";

let preferred = DEFAULT_EDITOR_ID;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readStored(): string {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw && raw.trim()) return raw.trim();
  } catch {
    /* 隐私模式/无 localStorage：用默认值 */
  }
  return DEFAULT_EDITOR_ID;
}

if (typeof window !== "undefined") preferred = readStored();

export function getPreferredEditorId(): string {
  return preferred;
}

export function usePreferredEditorId(): string {
  return useSyncExternalStore(subscribe, getPreferredEditorId, () => DEFAULT_EDITOR_ID);
}

export function setPreferredEditorId(editorId: string): void {
  const next = editorId.trim() || DEFAULT_EDITOR_ID;
  if (next === preferred) return;
  preferred = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* 写失败：仅本进程生效 */
  }
  emit();
}

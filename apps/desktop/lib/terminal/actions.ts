"use client";

/**
 * 终端快捷 Action 的前端 store（Header 下拉 / 管理弹窗共用）。
 *
 * 事实源在主进程 SQLite（terminal_actions 表），这里只做缓存 + 订阅：
 * - 菜单首次打开时拉一次；保存/删除用应答里的全量列表直接替换缓存；
 * - 主进程保存/删除后会广播 `terminal-actions-changed`，多窗口同步；
 * - 不绑定 workspace/thread，列表全局一套。
 */

import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@/desktop-bridge/core";
import { listen } from "@/desktop-bridge/event";
import { isDesktop } from "@/lib/desktop-env";

export type TerminalAction = {
  id: string;
  name: string;
  /** Lucide 命令图标键（play / squareterminal / code…） */
  icon: string;
  command: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

export type TerminalActionDraft = {
  id?: string;
  name: string;
  icon: string;
  command: string;
};

/** 与主进程 terminal-actions-db 的默认值保持一致（Lucide play） */
export const DEFAULT_TERMINAL_ACTION_ICON = "play";

const EMPTY: TerminalAction[] = [];
let actions: TerminalAction[] = EMPTY;
let started = false;
let inflight: Promise<TerminalAction[]> | null = null;
let eventBridge: boolean | null = null;
const listeners = new Set<() => void>();

function normalize(raw: unknown): TerminalAction[] {
  if (!Array.isArray(raw)) return EMPTY;
  const out: TerminalAction[] = [];
  for (const value of raw) {
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    if (
      typeof row.id !== "string" ||
      typeof row.name !== "string" ||
      typeof row.command !== "string"
    ) {
      continue;
    }
    out.push({
      id: row.id,
      name: row.name,
      icon:
        typeof row.icon === "string" && row.icon
          ? row.icon
          : DEFAULT_TERMINAL_ACTION_ICON,
      command: row.command,
      sortOrder: Number(row.sortOrder ?? 0),
      createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
      updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
    });
  }
  return out;
}

function commit(next: TerminalAction[]): void {
  actions = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function ensureStarted(): void {
  if (started || !isDesktop()) return;
  started = true;
  void refreshTerminalActions();
}

/** 保存/删除后由主进程广播：其它窗口不用等下次打开菜单才看到新列表 */
function ensureEventBridge(): void {
  if (eventBridge !== null || !isDesktop()) return;
  eventBridge = true;
  void listen<{ actions?: unknown }>("terminal-actions-changed", (event) => {
    commit(normalize(event.payload?.actions));
  }).catch(() => {
    eventBridge = null;
  });
}

/** 非 hook 读取（快捷键/外部入口判定用） */
export function getTerminalActions(): TerminalAction[] {
  ensureStarted();
  return actions;
}

/** 重新拉取；菜单打开时调用，保证在别处（其它窗口）新增后能及时看到 */
export async function refreshTerminalActions(): Promise<TerminalAction[]> {
  if (!isDesktop()) return actions;
  if (inflight) return inflight;
  const request = invoke<{ actions?: unknown }>("terminal_actions_list")
    .then((res) => {
      const next = normalize(res?.actions);
      commit(next);
      return next;
    })
    .catch(() => actions)
    .finally(() => {
      inflight = null;
    });
  inflight = request;
  return request;
}

export function useTerminalActions(): TerminalAction[] {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => {
      ensureStarted();
      return actions;
    },
    () => EMPTY,
  );
  useEffect(() => {
    ensureStarted();
    ensureEventBridge();
  }, []);
  return snapshot;
}

/** 新建/更新；应答即刷新后的全量列表 */
export async function saveTerminalAction(
  draft: TerminalActionDraft,
): Promise<TerminalAction[]> {
  const res = await invoke<{ actions?: unknown }>("terminal_actions_save", {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name,
    icon: draft.icon,
    command: draft.command,
  });
  const next = normalize(res?.actions);
  commit(next);
  return next;
}

/** 删除；应答即刷新后的全量列表 */
export async function deleteTerminalAction(
  id: string,
): Promise<TerminalAction[]> {
  const res = await invoke<{ actions?: unknown }>("terminal_actions_delete", {
    id,
  });
  const next = normalize(res?.actions);
  commit(next);
  return next;
}

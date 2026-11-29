"use client";

import { useSyncExternalStore } from "react";
import type { WorktreeSessionRequest } from "pi-protocol";

export type WorktreeDraft = {
  request: WorktreeSessionRequest;
  status: "idle" | "creating" | "failed";
  error?: string;
};

const drafts = new Map<string, WorktreeDraft>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function getWorktreeDraft(threadId: string): WorktreeDraft | null {
  return drafts.get(threadId) ?? null;
}

export function setWorktreeDraft(threadId: string, options: Omit<WorktreeSessionRequest, "requestId"> | null): void {
  if (!options) drafts.delete(threadId);
  else {
    const previous = drafts.get(threadId);
    if (previous?.status === "creating") return;
    const sameOptions = previous && previous.request.projectId === options.projectId && previous.request.repoRoot === options.repoRoot
      && previous.request.worktreeId === options.worktreeId && previous.request.base === options.base
      && previous.request.includeUncommitted === options.includeUncommitted && previous.request.name === options.name;
    drafts.set(threadId, {
      request: { ...options, requestId: sameOptions ? previous.request.requestId : crypto.randomUUID() },
      status: "idle",
    });
  }
  emit();
}

export function setWorktreeDraftStatus(threadId: string, status: WorktreeDraft["status"], error?: string): void {
  const draft = drafts.get(threadId);
  if (!draft) return;
  drafts.set(threadId, { ...draft, status, error });
  emit();
}

export function useWorktreeDraft(threadId: string): WorktreeDraft | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => getWorktreeDraft(threadId),
    () => null,
  );
}

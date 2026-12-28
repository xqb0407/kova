/**
 * 划词注释草稿 store（按线程键控）+ 注释弹层状态。
 *
 * 与代码评论 store 同口径：模块级 Map，生命周期跟随页面、不落盘——注释只
 * 存在于当前 composer 草稿；发送成功后清掉对应条目（转录里由隐藏块持久化）。
 * 快照数组按线程缓存，仅在增删时换引用，满足 useSyncExternalStore 的
 * Object.is 比较（流式期间不会无故重渲）。
 */
import {
  EMPTY_CHAT_ANNOTATIONS,
  type ChatAnnotation,
} from "./chat-annotation";

const byThread = new Map<string, readonly ChatAnnotation[]>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeChatAnnotations(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function createId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `annotation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 某线程当前的草稿注释（无则返回稳定空数组） */
export function listChatAnnotations(
  threadId: string,
): readonly ChatAnnotation[] {
  return byThread.get(threadId) ?? EMPTY_CHAT_ANNOTATIONS;
}

export type NewChatAnnotation = Omit<ChatAnnotation, "id" | "createdAt">;

export function addChatAnnotation(
  threadId: string,
  input: NewChatAnnotation,
): ChatAnnotation {
  const entry: ChatAnnotation = {
    ...input,
    id: createId(),
    createdAt: Date.now(),
  };
  const prev = listChatAnnotations(threadId);
  byThread.set(threadId, [...prev, entry]);
  notify();
  return entry;
}

/** 合并写入（编辑/重发/队列回填用）：按 id 去重，已有条目保留 */
export function addChatAnnotations(
  threadId: string,
  entries: readonly ChatAnnotation[],
): void {
  if (entries.length === 0) return;
  const prev = listChatAnnotations(threadId);
  const seen = new Set(prev.map((entry) => entry.id));
  const merged = [...prev];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    merged.push(entry);
  }
  if (merged.length === prev.length) return;
  byThread.set(threadId, merged);
  notify();
}

/** 编辑某条草稿注释（目前只改评论；空评论 = 只保留原文） */
export function updateChatAnnotation(
  threadId: string,
  id: string,
  patch: Partial<Pick<ChatAnnotation, "comment">>,
): boolean {
  const prev = byThread.get(threadId);
  if (!prev) return false;
  let changed = false;
  const next = prev.map((entry) => {
    if (entry.id !== id) return entry;
    if (patch.comment === undefined || patch.comment === entry.comment) {
      return entry;
    }
    changed = true;
    return { ...entry, comment: patch.comment };
  });
  if (!changed) return false;
  byThread.set(threadId, next);
  notify();
  return true;
}

export function removeChatAnnotation(threadId: string, id: string): void {
  const prev = byThread.get(threadId);
  if (!prev) return;
  const next = prev.filter((entry) => entry.id !== id);
  if (next.length === prev.length) return;
  if (next.length === 0) byThread.delete(threadId);
  else byThread.set(threadId, next);
  notify();
}

/** 发送成功后清理已发出的注释；不传 ids 清空整个线程 */
export function clearChatAnnotations(
  threadId: string,
  ids?: readonly string[],
): void {
  const prev = byThread.get(threadId);
  if (!prev) return;
  if (ids === undefined) {
    byThread.delete(threadId);
    notify();
    return;
  }
  if (ids.length === 0) return;
  const idSet = new Set(ids);
  const next = prev.filter((entry) => !idSet.has(entry.id));
  if (next.length === prev.length) return;
  if (next.length === 0) byThread.delete(threadId);
  else byThread.set(threadId, next);
  notify();
}

/* ------------------------------ 注释弹层状态 ------------------------------ */

export type ChatAnnotationPopoverState = {
  /** 发起划词的线程 id（与 mainThreadId 同口径） */
  threadId: string;
  messageId: string;
  text: string;
  startOffset: number;
  endOffset: number;
  rect: { left: number; top: number; width: number; height: number };
};

let popoverState: ChatAnnotationPopoverState | null = null;
const popoverListeners = new Set<() => void>();

function notifyPopover(): void {
  for (const listener of popoverListeners) listener();
}

export function openChatAnnotationPopover(
  state: ChatAnnotationPopoverState,
): void {
  popoverState = state;
  notifyPopover();
}

export function closeChatAnnotationPopover(): void {
  if (!popoverState) return;
  popoverState = null;
  notifyPopover();
}

export function getChatAnnotationPopover(): ChatAnnotationPopoverState | null {
  return popoverState;
}

export function subscribeChatAnnotationPopover(
  listener: () => void,
): () => void {
  popoverListeners.add(listener);
  return () => {
    popoverListeners.delete(listener);
  };
}

/* --------------------------- 消息角标点击编辑弹层 --------------------------- */

export type ChatAnnotationEditPopoverState = {
  threadId: string;
  annotationId: string;
  rect: { left: number; top: number; width: number; height: number };
};

let editPopoverState: ChatAnnotationEditPopoverState | null = null;
const editPopoverListeners = new Set<() => void>();

function notifyEditPopover(): void {
  for (const listener of editPopoverListeners) listener();
}

export function openChatAnnotationEditPopover(
  state: ChatAnnotationEditPopoverState,
): void {
  editPopoverState = state;
  notifyEditPopover();
}

export function closeChatAnnotationEditPopover(): void {
  if (!editPopoverState) return;
  editPopoverState = null;
  notifyEditPopover();
}

export function getChatAnnotationEditPopover(): ChatAnnotationEditPopoverState | null {
  return editPopoverState;
}

export function subscribeChatAnnotationEditPopover(
  listener: () => void,
): () => void {
  editPopoverListeners.add(listener);
  return () => {
    editPopoverListeners.delete(listener);
  };
}

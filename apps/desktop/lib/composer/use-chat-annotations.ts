"use client";

import { useSyncExternalStore } from "react";
import { piStoreKeyForThread } from "@/lib/pi/pi-thread-adapter";
import {
  EMPTY_CHAT_ANNOTATIONS,
  type ChatAnnotation,
} from "./chat-annotation";
import {
  listChatAnnotations,
  subscribeChatAnnotations,
} from "./chat-annotation-store";

/** 当前线程的草稿划词注释（store 键与会话偏好镜像同口径归一） */
export function useChatAnnotations(
  threadId: string | undefined,
): readonly ChatAnnotation[] {
  const key = threadId ? piStoreKeyForThread(threadId) : "";
  return useSyncExternalStore(
    subscribeChatAnnotations,
    () => listChatAnnotations(key),
    () => EMPTY_CHAT_ANNOTATIONS,
  );
}

/** store 键归一：组件与控制器读写注释 store 共用这一条 */
export function chatAnnotationStoreKey(threadId: string): string {
  return piStoreKeyForThread(threadId);
}

"use client";

/**
 * 辅助会话「有没有内容」的本地实时读数（面板标签栏用）。
 *
 * 标签栏渲染在主 runtime 的 AUI 上下文里，读不到副屏嵌套 runtime 的消息列表；
 * 会话摘要镜像的 messageCount 又只在列表/摘要重拉时更新（首条消息落盘后主列表
 * reload 不带 includeSide，镜像不会自己跟上）。「置顶到侧边栏」要对空会话禁用，
 * 所以由副屏内部（SideChatRuntime）把可见消息数发布到这里，标签栏按会话订阅。
 *
 * 不在卸载时清除：后台标签没挂载，留着最后一次读数仍比没有强；标签栏另以
 * 菜单打开时重拉的摘要兜底（两者取大，见 useSideChatSessionActions）。
 */
import { useSyncExternalStore } from "react";

const counts = new Map<string, number>();
const listeners = new Set<() => void>();

/** 订阅读数变化（useSideChatMessageCount 与单测共用） */
export function subscribeSideChatMessageCount(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 发布副屏当前可见消息数（同一读数重复发布不通知） */
export function publishSideChatMessageCount(sessionId: string, count: number): void {
  if (counts.get(sessionId) === count) return;
  counts.set(sessionId, count);
  for (const listener of listeners) listener();
}

/** 最近一次发布的可见消息数；从未发布（标签没挂载过）返回 undefined */
export function getSideChatMessageCount(
  sessionId: string | undefined,
): number | undefined {
  return sessionId ? counts.get(sessionId) : undefined;
}

/** 标签栏用：按会话订阅可见消息数。传 undefined 时快照恒为 undefined——
 *  非辅助会话的 tab 不因别的副屏发消息而重渲。 */
export function useSideChatMessageCount(
  sessionId: string | undefined,
): number | undefined {
  return useSyncExternalStore(
    subscribeSideChatMessageCount,
    () => getSideChatMessageCount(sessionId),
    () => undefined,
  );
}

"use client";

// 「立即挂载全部历史」的请求通道。
//
// 消息列表默认只挂最近若干轮，其余历史在空闲时分帧补挂（见
// components/agent-thread/message-window.tsx）。查找栏跳转、全局搜索定位这些
// 需要任意历史消息的入口，目标可能还在窗口之外：先在这里请求一次全量挂载，
// 挂载提交后重试定位，避免静默失败。
//
// 与 thread-list/pending-selection 同款：模块级单值 + useSyncExternalStore，
// 只服务一次性请求，不参与渲染状态。

import { useSyncExternalStore } from "react";

let requested = false;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

/** 请求挂载全部历史（幂等）；消费前重复请求不会重复触发 */
export function requestRevealAllMessages(): void {
  if (requested) return;
  requested = true;
  notify();
}

/** 窗口已全量挂载后消费请求，让后续入口可以重新请求 */
export function consumeRevealAllMessages(): void {
  if (!requested) return;
  requested = false;
  notify();
}

/** React 之外的读法（跳转重试判定用） */
export function isRevealAllRequested(): boolean {
  return requested;
}

/**
 * 是否还有「未挂载的更早历史」。message-window 在窗口变化时上报：刻度条
 * 的刻度是从 DOM 锚点里采集的，按需补挂后它只代表已挂载的那一段——用户
 * 一旦显式去操作刻度条（点击/滚轮），说明他要导航整段对话，此时再请求
 * 全量挂载，避免刻度条「只剩最近几轮」。
 */
let hiddenHistory = false;

export function noteHiddenHistory(hidden: boolean): void {
  if (hiddenHistory === hidden) return;
  hiddenHistory = hidden;
  notify();
}

export function hasHiddenHistory(): boolean {
  return hiddenHistory;
}

export function useRevealAllRequest(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => requested,
    () => false,
  );
}

/** 测试缝：用例之间隔离 */
export function resetMessageWindowStoreForTest(): void {
  requested = false;
  hiddenHistory = false;
  listeners.clear();
}

"use client";

import { useSyncExternalStore } from "react";

/**
 * 聊天视口的滚动锚定模式（对应框架的 turnAnchor）。
 *
 * "top"（默认）：顶部锚定——发送后新用户消息钉在视口顶部，更早的历史滚出
 *   上方，回复在其下方流式展开。框架在视口下方插一块垫片（reserve）顶住
 *   锚点，折叠块开合期间靠它守住阅读位置。
 * "bottom"：贴底跟随——视口始终跟着最新内容走；框架不插垫片、不做一次性
 *   置顶，折叠开合时视口直接跟着内容高度走。
 *
 * **这是视口的初始配置**：框架在视口挂载时读一次 turnAnchor 就冻住
 * （@assistant-ui/react 的 ThreadViewportProvider 用 useState 惰性初始化建
 * 视口 store），之后改 prop 不会热更新。所以切换必须重挂视口——本仓给视口
 * 加了 key 跟着这个设置走（thread.tsx），设置一改就重挂，即时生效，不用
 * 重启应用。
 *
 * 重挂的代价：滚动位置复位、消息 DOM 重建（长会话会卡一下）、视口内组件
 * 的本地状态回到初始值（折叠块的开合状态会重置）。切换是低频操作，可接受。
 *
 * 持久化 localStorage，按客户端各自保存（桌面 WebView 与远程网页互不影响）。
 */
export type ScrollAnchorMode = "top" | "bottom";

const STORAGE_KEY = "kova.scrollAnchor";

let mode: ScrollAnchorMode = "top";
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readStored(): ScrollAnchorMode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "bottom" || raw === "top") return raw;
  } catch {
    /* 隐私模式/无 localStorage：用默认值 */
  }
  return "top";
}

if (typeof window !== "undefined") mode = readStored();

export const getScrollAnchorMode = (): ScrollAnchorMode => mode;

export const useScrollAnchorMode = (): ScrollAnchorMode =>
  useSyncExternalStore(subscribe, getScrollAnchorMode, () => "top");

export const setScrollAnchorMode = (next: ScrollAnchorMode): void => {
  if (next === mode) return;
  mode = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* 写失败：仅本进程生效 */
  }
  emit();
};

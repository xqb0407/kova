"use client";

/**
 * 共享读秒器：消息流里所有「运行中每秒刷新用时」的组件共用同一个 1s 定时器。
 *
 * 旧实现是每个 LiveElapsed / 子代理卡 / 任务胶囊 / 工具行各自 setInterval；
 * 长会话同时挂载十几条运行中内容时，每秒有十几个定时器各触发一次独立
 * setState，全部落在同一帧里。这里收口成模块级单例：第一个订阅者出现时
 * 起定时器，最后一个退订时停，订阅者共享同一次 now 更新。
 */
import { useCallback, useSyncExternalStore } from "react";

type Listener = () => void;

const listeners = new Set<Listener>();
let timer: number | null = null;
let now = Date.now();

function tick(): void {
  now = Date.now();
  for (const listener of listeners) listener();
}

function start(): void {
  if (timer !== null || typeof window === "undefined") return;
  timer = window.setInterval(tick, 1000);
}

function stop(): void {
  if (timer === null || listeners.size > 0) return;
  window.clearInterval(timer);
  timer = null;
}

function subscribe(listener: Listener): () => void {
  // 不在这里修改共享 now（只读快照必须稳定，避免已订阅组件 React tearing）：
  // 第一个订阅者启动定时器后下一拍自然刷新，其余场景 1s 内跟随。
  listeners.add(listener);
  if (listeners.size === 1) start();
  return () => {
    listeners.delete(listener);
    stop();
  };
}

function getSnapshot(): number {
  return now;
}

/** SSR/静态导出首帧用固定 0，水合后由客户端 now 接管。 */
function getServerSnapshot(): number {
  return 0;
}

/** 订阅共享秒针；返回值是最近一次 tick 的墙钟毫秒（仅需要读秒的场景用）。 */
export function useSharedNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * 只需要「每秒重渲染一次」时用：不读返回值，订阅本身驱动刷新。
 * enabled=false 时退订（运行结束的卡片不再参与每秒通知），但 hook 调用
 * 保持无条件，符合 hooks 规则。
 */
export function useSharedSecondTick(enabled = true): void {
  const subscribeWhenEnabled = useCallback(
    (listener: Listener) => (enabled ? subscribe(listener) : () => {}),
    [enabled],
  );
  useSyncExternalStore(subscribeWhenEnabled, getSnapshot, getServerSnapshot);
}

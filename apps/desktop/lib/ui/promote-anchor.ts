"use client";

import { useSyncExternalStore } from "react";

/**
 * 顶部锚点接管意图（模块级 store，跨组件共享，按线程分开记账）。
 *
 * 覆盖所有「新用户气泡上屏、随后应有回复」的发送：普通发送、队列立即发送
 * （promote）、接力泵重发。气泡挂载时 assistant 回复还不存在，框架的顶部锚点
 * 三元组（anchor + target + clamp）不齐、垫片建不出来——气泡先停在列表末尾，
 * 等首个 token 才被框架的 smooth 滚动拉到视口顶部（「先出去、再慢慢拉上去」
 * 的来源）。登记后由 PromoteTopAnchor 消费：新气泡上屏后先建临时 target +
 * instant 钉顶，抢在框架 smooth 之前；线程空闲 / 用户接管后撤销意图。
 *
 * 不接管的路径（对应 ThreadController.sendUserAppend 的口径）：
 *  - steer 并入：无感操作，气泡随回显落位，没有新的锚点时机；
 *  - 编辑重发（optimisticMirror）：气泡随截断同一提交上屏，位置由用户刚操作的
 *    位置承接，抢钉反而把刚编辑的气泡拽走。
 *
 * 基线用「最后一条**用户**消息 id」而不是最后一条消息 id：发送后 assistant
 * 占位可能和用户气泡同帧出现，`lastRole` 不再是 user；用最后一条消息 id 会
 * 漏掉这个窗口，压缩分隔线插入也可能误触发。用户气泡 id 变化本身才是「新气泡
 * 上屏」的权威信号。
 *
 * 意图按线程 key 分槽（不是单槽全局）：A 线程发送后切到 B 线程再发送，不能
 * 把 A 的意图覆盖掉。key 优先用 pi sessionId（ThreadController 与队列 promote
 * 统一按它记账），未初始化的草稿才回退 aui mainThreadId；读取侧两个都接受。
 * 每个槽位独立 62s 看门狗，兜住「发送被拒 / 气泡永远没上屏」的病态路径。
 */
export type PromoteAnchorIntent = {
  threadKey: string;
  baselineLastUserId: string | null;
  /** 本次登记的调用方唯一 id（requestId / 队列项 id）：旧失败只按它清理，
   *  即使两次发送的基线相同也不会误清后一次。 */
  armId: string;
};

const intents = new Map<string, PromoteAnchorIntent>();
const expiries = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const notify = (): void => {
  for (const listener of [...listeners]) listener();
};

const clearExpiry = (threadKey: string): void => {
  const expiry = expiries.get(threadKey);
  if (expiry === undefined) return;
  clearTimeout(expiry);
  expiries.delete(threadKey);
};

const removeIntent = (threadKey: string): boolean => {
  if (!intents.has(threadKey)) return false;
  clearExpiry(threadKey);
  intents.delete(threadKey);
  return true;
};

/** 登记一次接管：该线程的最后一条用户消息换成新气泡时钉到顶部锚点 */
export const armPromoteAnchor = (
  threadKey: string,
  baselineLastUserId: string | null,
  armId: string,
): void => {
  removeIntent(threadKey);
  intents.set(threadKey, { threadKey, baselineLastUserId, armId });
  expiries.set(
    threadKey,
    setTimeout(() => {
      expiries.delete(threadKey);
      if (!intents.has(threadKey)) return;
      intents.delete(threadKey);
      notify();
    }, 62_000),
  );
  notify();
};

/** 撤销指定线程的意图（RPC 失败 / 线程空闲 / 用户接管）。
 *  `armId` 传入时只清本次登记的那一条：较早一次发送的失败返回时不能清掉
 *  同一线程里更新的一次发送（同槽位后写覆盖先写；两次基线相同也安全）。 */
export type ClearPromoteAnchorOptions = {
  armId?: string;
};

export const clearPromoteAnchor = (
  threadKey: string,
  options?: ClearPromoteAnchorOptions,
): void => {
  const current = intents.get(threadKey);
  if (!current) return;
  if (
    options !== undefined &&
    "armId" in options &&
    current.armId !== options.armId
  ) {
    return;
  }
  removeIntent(threadKey);
  notify();
};

/** 当前线程是否有待接管的意图；有则返回登记槽位与基线用户消息 id。
 *  命中口径同时接受 aui 的 mainThreadId（草稿 promote 用）与 pi sessionId
 *  （ThreadController 发送时用）——新建会话里两者不同值（`__LOCALID_`
 *  草稿 id vs 线上 sessionId）。优先 sessionId：它是发送侧的统一 key。 */
export const promoteAnchorIntentOf = (
  threadId: string | undefined,
  sessionId?: string | undefined,
): PromoteAnchorIntent | null => {
  if (sessionId !== undefined) {
    const bySession = intents.get(sessionId);
    if (bySession) return bySession;
  }
  if (threadId !== undefined) {
    return intents.get(threadId) ?? null;
  }
  return null;
};

export const usePromoteAnchorIntent = (
  threadId: string | undefined,
  sessionId?: string | undefined,
): PromoteAnchorIntent | null =>
  useSyncExternalStore(
    subscribe,
    () => promoteAnchorIntentOf(threadId, sessionId),
    () => null,
  );

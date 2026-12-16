"use client";

import { useCallback, useMemo } from "react";

/**
 * 折叠开合闸：全应用同时只允许一段折叠高度动画。
 *
 * 一次开合 = 一段高度动画 + 一套 scroll 补偿/垫片重算。连续快速点击（或
 * 「自动收尾」与手动点击撞在一起）会在上一段还没收尾时再起一段：两套
 * ResizeObserver、两次 reserve 重算、两套滚动锁叠在一起，收尾时互相拉扯，
 * 观感就是折叠块自己上下抖。动画窗口内直接吞掉后续开合，等高度稳定后恢复。
 *
 * 用模块级时间戳而不是每个组件各自的 ref：不同折叠（思考/工具组/轮过程/
 * 长消息……）之间也要互斥，否则点完一个再点另一个仍然会叠两段动画。
 * 只做「动画期间拒绝」，不做延迟补触发——延迟会让第二次点击在动画结束后
 * 再执行，反而多一次改动。
 */
let lockedUntil = 0;
/** 最近一次「用户主动开合」的时刻：useScrollLock 据此把本轮的滚动权交还用户——
 *  手动点开的折叠块是「我要停在这里读」，动画结束后不能再被
 *  ViewportScrollManager 贴回流式底部。自动收起走 mark()，不置用户意图。 */
let userIntentAt = 0;

/** 同一拍里可能有多个折叠锁（展开一轮会同时打开多条过程消息），
 *  这里只读时间窗、不消费：让它们都按「用户手动开合」处理。 */
export const hasRecentUserFoldIntent = (withinMs = 120): boolean =>
  performance.now() - userIntentAt <= withinMs;

type FoldToggleGuard = (() => boolean) & {
  /** 标记一段非用户触发的动画（流式收尾、数据到达后自动展开等），
   *  只占窗口，不参与「是否允许点击」的返回值。 */
  mark: () => void;
};

export const useFoldToggleGuard = (
  animationDuration: number,
): FoldToggleGuard => {
  const mark = useCallback(() => {
    const next = performance.now() + animationDuration + 32;
    if (next > lockedUntil) lockedUntil = next;
  }, [animationDuration]);

  const allow = useCallback(() => {
    const now = performance.now();
    if (now < lockedUntil) return false;
    lockedUntil = now + animationDuration + 32;
    // 手动开合：记下用户意图，交给 useScrollLock 让位
    userIntentAt = now;
    return true;
  }, [animationDuration]);

  return useMemo(() => {
    const guard = (() => allow()) as FoldToggleGuard;
    guard.mark = mark;
    return guard;
  }, [allow, mark]);
};

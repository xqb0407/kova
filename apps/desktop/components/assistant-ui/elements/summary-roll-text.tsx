"use client";

// 参考成熟聊天前端的通用做法（QueuedSummaryContent 式队列滚动，
// 原实现见第三方参考仓库），按本项目简化：只保留单文本快照的纵向滚动，
// 不带 secondary/trailing 槽位。
//
// 解决的问题：折叠态思考预览逐 token 硬切，文字每帧「闪变」。这里把新内容
// 排队，换行时旧文本淡出、新文本原地淡入；播放期间到达的新快照只保留
// 「下一条 + 可插队条」两格（SUMMARY_ROLL_MAX_PENDING），主线程卡顿导致 timer
// 晚到超过 250ms 时直接跳到最新一条，不逐条补播过期状态。
//
// 这里不做纵向位移（原本是旧字上滚出 0.8em、新字下滚入）：预览是**单行**行盒，
// 纵向位移会让两层各露半行压在同一个盒子里（退场层被 popLayout 绝对定位在盒
// 内，入场层在流内），看起来像字叠字/上下错位。原地交叉淡入淡出没有这个
// 叠加，行高也稳定在单行（外层还有 max-h 兜底）。

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

export const SUMMARY_ROLL_TRANSITION_MS = 300;
export const SUMMARY_ROLL_HOLD_MS = 500;
export const SUMMARY_ROLL_TOTAL_MS =
  SUMMARY_ROLL_TRANSITION_MS + SUMMARY_ROLL_HOLD_MS;
const SUMMARY_ROLL_TIMER_DRIFT_SKIP_MS = 250;
const SUMMARY_ROLL_MAX_PENDING = 2;
const SUMMARY_ROLL_TRANSITION = {
  duration: SUMMARY_ROLL_TRANSITION_MS / 1000,
  ease: [0.4, 0, 0.2, 1],
} as const;

interface SummarySnapshot {
  key: string;
  text: string;
}

function getCurrentTimestamp() {
  if (typeof performance !== "undefined") {
    return performance.now();
  }
  return Date.now();
}

export function resolveQueuedSummaryPlaybackQueue<T>(
  queuedContent: readonly T[],
  timerDriftMs: number,
): T[] {
  if (queuedContent.length > 1 && timerDriftMs > SUMMARY_ROLL_TIMER_DRIFT_SKIP_MS) {
    return queuedContent.slice(-1);
  }
  return [...queuedContent];
}

export function shouldAnimateQueuedSummaryContent({
  enabled,
  reducedMotion,
}: {
  enabled: boolean;
  reducedMotion: boolean;
}) {
  return enabled && !reducedMotion;
}

export function SummaryRollText({
  contentKey,
  text,
  enabled,
  className,
}: {
  /** 内容身份：key 变化才触发滚动，同一 key 内的文字增长直接就位 */
  contentKey: string;
  text: string;
  enabled: boolean;
  className?: string;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const shouldAnimate = shouldAnimateQueuedSummaryContent({
    enabled,
    reducedMotion,
  });
  if (!shouldAnimate) {
    return <span className={className}>{text}</span>;
  }
  return (
    <AnimatedSummaryRoll
      className={className}
      content={{ key: contentKey, text }}
    />
  );
}

function AnimatedSummaryRoll({
  content,
  className,
}: {
  content: SummarySnapshot;
  className?: string;
}) {
  const [displayed, setDisplayed] = useState(content);
  const displayedRef = useRef(content);
  const queuedRef = useRef<SummarySnapshot[]>([]);
  const animationTimerRef = useRef<number | null>(null);
  const isAnimatingRef = useRef(false);

  useEffect(() => {
    const clearAnimationTimer = () => {
      if (animationTimerRef.current !== null) {
        window.clearTimeout(animationTimerRef.current);
        animationTimerRef.current = null;
      }
    };
    const enqueue = (snapshot: SummarySnapshot) => {
      const queue = queuedRef.current;
      const existingIndex = queue.findIndex((item) => item.key === snapshot.key);
      if (existingIndex >= 0) {
        // 等待播放的同一条摘要持续到达新文字时只更新那份快照，不为每次
        // token 到达新增一条滚动项。
        const nextQueue = [...queue];
        nextQueue[existingIndex] = snapshot;
        queuedRef.current = nextQueue;
        return;
      }
      if (queue.length === 0) {
        queuedRef.current = [snapshot];
        return;
      }
      // 播放队列最多两格：下一条（不可覆盖）+ 可插队条（新摘要替换它）。
      queuedRef.current = [queue[0]!, snapshot].slice(0, SUMMARY_ROLL_MAX_PENDING);
    };
    const promote = (snapshot: SummarySnapshot) => {
      displayedRef.current = snapshot;
      setDisplayed(snapshot);
      isAnimatingRef.current = true;
      clearAnimationTimer();
      const expectedTimerAt = getCurrentTimestamp() + SUMMARY_ROLL_TOTAL_MS;
      animationTimerRef.current = window.setTimeout(() => {
        isAnimatingRef.current = false;
        animationTimerRef.current = null;
        const queuedContent = queuedRef.current;
        const timerDrift = getCurrentTimestamp() - expectedTimerAt;
        // 主线程繁忙时 timeout 晚到：继续逐条补播会让用户在卡顿恢复后
        // 看到过期状态排队播放，体感更卡；此时只播最新一条。
        const nextQueue = resolveQueuedSummaryPlaybackQueue(queuedContent, timerDrift);
        const [nextQueued, ...restQueued] = nextQueue;
        if (!nextQueued) {
          queuedRef.current = [];
          return;
        }
        queuedRef.current = restQueued;
        promote(nextQueued);
      }, SUMMARY_ROLL_TOTAL_MS);
    };
    const nextContent = content;
    if (displayedRef.current.key === nextContent.key) {
      // 同一条摘要的文字增长直接派生，不触发滚动；提交后保存快照，
      // 下一项排队时仍能冻结当前项的最新内容。
      displayedRef.current = nextContent;
      return;
    }
    if (isAnimatingRef.current) {
      enqueue(nextContent);
      return;
    }
    if (queuedRef.current.length > 0) {
      enqueue(nextContent);
      return;
    }
    promote(nextContent);
  }, [content]);

  useEffect(() => {
    return () => {
      if (animationTimerRef.current !== null) {
        window.clearTimeout(animationTimerRef.current);
      }
    };
  }, []);

  // state 只推进播放项；ref 保存该项的最新已提交文字，不在 render 中写入。
  const rendered = content.key === displayed.key ? content : displayedRef.current;

  return (
    <span className="relative inline-flex min-w-0 items-center overflow-hidden align-middle">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={rendered.key}
          className={className}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={SUMMARY_ROLL_TRANSITION}
        >
          {rendered.text}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

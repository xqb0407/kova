"use client";

import { memo, useCallback, useRef } from "react";
import type { ReasoningMessagePartComponent } from "@assistant-ui/react";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import {
  ReasoningRoot as ReasoningRootBase,
  ReasoningTrigger,
  ReasoningChevron,
  ReasoningContent,
  ReasoningText,
  reasoningVariants,
  resolveReasoningStreamingSummary,
  type ReasoningRootProps,
} from "./reasoning";

export type { ReasoningRootProps } from "./reasoning";

/** `ReasoningRoot` with the thread viewport scroll locked during disclosure animations. */
function ReasoningRoot({
  ref,
  onAnimationStart,
  ...props
}: ReasoningRootProps) {
  const collapsibleRef = useRef<HTMLDivElement | null>(null);
  // 滚动锁只有一把：基础组件（./reasoning）自己在开合与自动收尾时调
  // useScrollLock。这里再挂一把会让同一次折叠跑两套锁定 + 两份探针采样
  // （日志里出现过数据完全相同的两条「思考#N」）。
  const handleAnimationStart = useCallback(() => {
    onAnimationStart?.();
  }, [onAnimationStart]);

  const composedRef = useCallback(
    (node: HTMLDivElement | null) => {
      collapsibleRef.current = node;
      if (typeof ref === "function") {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  return (
    <ReasoningRootBase
      ref={composedRef}
      onAnimationStart={handleAnimationStart}
      {...props}
    />
  );
}

const ReasoningImpl: ReasoningMessagePartComponent = () => <MarkdownText />;

const Reasoning = memo(
  ReasoningImpl,
) as unknown as ReasoningMessagePartComponent & {
  Root: typeof ReasoningRoot;
  Trigger: typeof ReasoningTrigger;
  Chevron: typeof ReasoningChevron;
  Content: typeof ReasoningContent;
  Text: typeof ReasoningText;
};

Reasoning.displayName = "Reasoning";
Reasoning.Root = ReasoningRoot;
Reasoning.Trigger = ReasoningTrigger;
Reasoning.Chevron = ReasoningChevron;
Reasoning.Content = ReasoningContent;
Reasoning.Text = ReasoningText;

export {
  Reasoning,
  ReasoningRoot,
  ReasoningTrigger,
  ReasoningChevron,
  ReasoningContent,
  ReasoningText,
  reasoningVariants,
  resolveReasoningStreamingSummary,
};

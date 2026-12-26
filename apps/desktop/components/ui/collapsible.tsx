"use client";

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { cn } from "@/lib/utils";
import { mergeRefs } from "@/lib/merge-refs";
import {
  getFoldDuration,
  startFoldScroll,
} from "@/components/agent-thread/fold-scroll-coordinator";
import { FOLD_DURATION_STYLE } from "@/lib/motion/fold";

/**
 * 折叠根：所有用共享 Collapsible 的折叠都在这里统一登记折叠滚动协调器——
 * 开合状态变化时把折叠根元素和动画时长交给协调器，由它按滚动容器决定挂起
 * 管理器、补偿 scrollTop 还是钉顶锚点；折叠组件自己不再碰滚动。
 */
function Collapsible({
  ref,
  open,
  onOpenChange,
  style,
  ...props
}: CollapsiblePrimitive.Root.Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const mergedRef = useMemo(() => mergeRefs(rootRef, ref), [ref]);
  const prevOpenRef = useRef(open);

  const notifyFold = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    startFoldScroll(
      el,
      getFoldDuration(el),
      el.getAttribute("data-slot") ?? "折叠",
    );
  }, []);

  useLayoutEffect(() => {
    if (open === undefined) return;
    if (prevOpenRef.current === open) return;
    prevOpenRef.current = open;
    // 受控开合（用户点击或程序化自动收起/展开）都在这里统一登记：layout
    // effect 在提交后、绘制前跑，既能拿到新的 open，又还没开始高度动画。
    notifyFold();
  }, [open, notifyFold]);

  const handleOpenChange = useCallback<
    NonNullable<CollapsiblePrimitive.Root.Props["onOpenChange"]>
  >(
    (nextOpen, details) => {
      onOpenChange?.(nextOpen, details);
      // 非受控折叠没有 open prop 变化可观察：Base UI 改变内部状态前先登记
      if (open === undefined) notifyFold();
    },
    [open, onOpenChange, notifyFold],
  );

  return (
    <CollapsiblePrimitive.Root
      ref={mergedRef}
      data-slot="collapsible"
      open={open}
      onOpenChange={handleOpenChange}
      // 所有共享折叠的默认时长：调用点可经 style 覆盖，否则统一走共享常量
      style={{ ...FOLD_DURATION_STYLE, ...style }}
      {...props}
    />
  );
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return (
    <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />
  );
}

type CollapsibleContentProps = CollapsiblePrimitive.Panel.Props & {
  /** 关闭统一的内容淡入：自带完整折叠动效的面板（如侧边栏会话树）传入。 */
  fade?: boolean;
};

function CollapsibleContent({
  className,
  fade = true,
  ...props
}: CollapsibleContentProps) {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-content"
      // 显式禁用 CSS transition：只有 duration/ease 而没有 transition-property 时
      // 浏览器会退化成 transition-property: all，把 scrollbar-color 也纳入过渡，
      // 拖窗口时触发非合成动画。折叠动画只走 keyframes。
      //
      // 展开反馈默认由「当前面板的直接子层」淡入承担。聊天视口里的折叠
      // （轮过程/工具组/工具行）传 fade={false} 关掉：opacity/transform/filter
      // 的合成层会在 Windows 分数 DPR 下让展开中的文字重栅格化（约 1px 轻抖）。
      // 只作用直接子层，避免嵌套折叠被祖先的 open 误触发。
      className={cn(
        "transition-none",
        // 统一高度关键帧：展开 0 → 面板实测高度、收起反向，
        // 关闭态靠 fill-mode-forwards 钉在高度 0。原先视口内被归零，导致
        // 展开没有动画、收起瞬间消失；分层做齐后恢复。
        "data-open:animate-collapsible-down",
        "data-closed:animate-collapsible-up",
        "data-closed:fill-mode-forwards",
        "data-closed:pointer-events-none",
        // 展开反馈叠加直接子层淡入：无位移、不改变布局，只作用当前面板的子层，
        // 避免嵌套折叠被祖先的 open 误触发。
        fade && [
          "data-open:[&>div]:animate-in",
          "data-open:[&>div]:fade-in-0",
          "data-open:[&>div]:[animation-duration:var(--animation-duration,300ms)]",
        ],
        className,
      )}
      {...props}
    />
  );
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };

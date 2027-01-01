"use client";

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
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
  /** false = 跳过高度过渡，立即就位（如流式首轮过程面板避免 0→内容高度白抖）。 */
  animateHeight?: boolean;
};

/**
 * 统一的高度过渡：走 Base UI 官方设计的 CSS transition（globals.css `.aui-fold-panel`），
 * 不再用「0 → 挂载首帧像素值」的一次性 keyframes。
 *
 * 换掉 keyframes 的原因（Windows 用户反馈「展开时一闪」「展开状态收起先抬高再掉下去」）：
 * - keyframes 的 to 高度在挂载那帧量死后不再变；动画期间内容高度若发生变化（异步高亮、
 *   字体度量、DPR 取整、兄弟折叠联动），300ms 结束时 Base UI 把变量切回 auto，computed
 *   height 瞬间从旧 px 跳到真实 px —— 肉眼看到的就是「收尾闪一下/跳一下」。
 * - transition 方案稳定态恒为 `height: var(--collapsible-panel-height)`，结束后变量切回
 *   auto 时两者高度相等、零跳变；下面再配一个仅过渡期间生效的 ResizeObserver，内容在
 *   过渡中长高/变矮时把变量同步为新值，transition 平滑接上。
 */
function CollapsibleContent({
  className,
  fade = true,
  animateHeight = true,
  ref,
  ...props
}: CollapsibleContentProps) {
  // 把 RO 挂在独立 callback 上、用 mergeRefs 转发 ref：
  // - ref 的合并/清理完全交给 React callback ref 契约，不做手动 null 赋值；
  // - Base UI 收起卸载会销毁内部 <div>、重开新建一个，用 callback ref 保证每次
  //   重开的 DOM 都重新挂上 RO（避免观察到已卸载的旧节点）；
  // - RO 观察面板直接子元素（并随子元素增删重绑），目标高度读面板 scrollHeight
  //   ——与 Base UI 量取 --collapsible-panel-height 的口径一致，支持 Fragment
  //   多根子元素，不依赖 currentTarget 的当前高度（当前 height 正在过渡）。
  const cleanupRoRef = useRef<(() => void) | null>(null);
  const observePanel = useCallback(
    (el: HTMLDivElement | null) => {
      cleanupRoRef.current?.();
      cleanupRoRef.current = null;
      if (!el || !animateHeight || typeof ResizeObserver === "undefined") return;
      let frame = 0;
      const syncHeight = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          if (!el.isConnected) return;
          // 仅在 Base UI 仍写像素变量（过渡未收尾到 auto）时跟随更新
          const currentVar = el.style
            .getPropertyValue("--collapsible-panel-height")
            .trim();
          if (!currentVar || currentVar === "auto") return;
          const nextH = el.scrollHeight;
          if (nextH > 0 && currentVar !== `${nextH}px`) {
            el.style.setProperty("--collapsible-panel-height", `${nextH}px`);
          }
        });
      };
      const ro = new ResizeObserver(syncHeight);
      const observeChildren = () => {
        ro.disconnect();
        for (const child of Array.from(el.children)) ro.observe(child);
      };
      observeChildren();
      // 子节点异步插入（懒加载 diff / 条件块晚挂载）时补齐观察
      const mo =
        typeof MutationObserver !== "undefined"
          ? new MutationObserver(observeChildren)
          : null;
      mo?.observe(el, { childList: true });
      cleanupRoRef.current = () => {
        cancelAnimationFrame(frame);
        ro.disconnect();
        mo?.disconnect();
      };
    },
    [animateHeight],
  );
  const mergedRef = useMemo(
    () => mergeRefs(observePanel, ref),
    [observePanel, ref],
  );

  // 组件卸载兜底清理 RO
  useEffect(() => {
    return () => {
      cleanupRoRef.current?.();
      cleanupRoRef.current = null;
    };
  }, []);

  return (
    <CollapsiblePrimitive.Panel
      ref={mergedRef}
      data-slot="collapsible-content"
      className={cn(
        "aui-fold-panel data-closed:pointer-events-none",
        !animateHeight && "aui-fold-panel-static",
        // 展开反馈默认由「当前面板的直接子层」淡入承担。聊天视口里的折叠
        // （轮过程/工具组/工具行）传 fade={false} 关掉：opacity/transform/filter
        // 的合成层会在 Windows 分数 DPR 下让展开中的文字重栅格化（轻闪/轻抖）。
        // 只作用直接子层，避免嵌套折叠被祖先的 open 误触发。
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

"use client";

/**
 * 单行省略 + 悬停/键盘高亮补全全文（自绘浮层，不用 ui/tooltip）。
 *
 * 为什么不用 `Tooltip`：这个组件要嵌在 Base UI 的 DropdownMenu 里，菜单弹层
 * 打开时嵌套 Tooltip 实测不弹（trigger 就活在菜单项里，浮层起不来）；而菜单
 * 弹层自己又是 overflow-y-auto，浮层必须 portal 到 body 才不会被裁掉。
 * 所以这里直接 portal 一个 fixed 浮层，z 值高于菜单（菜单是 z-50）。
 *
 * 触发面：整行菜单项（Base UI 的 data-highlighted 同时代表键盘高亮与悬停），
 * 不是只认名字那一段——行右侧空白/副行也算。
 * 只要**真的被截断**（scrollWidth > clientWidth）才弹：短名字不打扰。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FC,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { TOOLTIP_SURFACE_CLASS } from "@/components/ui/tooltip";

type TipPlacement = {
  top: number;
  /** 左锚：浮层左缘对齐名字左缘（视口右侧够宽时用） */
  left: number | null;
  /** 右锚：浮层右缘对齐行右缘（贴右边时用，避免「全文」被屏幕裁掉） */
  right: number | null;
  /** true = 放在锚点下方（上方空间不够时的翻转） */
  below: boolean;
};

/** 浮层与锚点的间距（px） */
const GAP = 6;
/** 上方小于这个高度就翻到下方 */
const FLIP_THRESHOLD = 56;
/** 与 TooltipContent 的量级一致；实际宽度再受视口约束 */
const MAX_WIDTH = 512;
/** 浮层与视口边缘的最小留白 */
const EDGE = 8;

function samePlacement(a: TipPlacement, b: TipPlacement): boolean {
  return (
    a.left === b.left &&
    a.right === b.right &&
    a.top === b.top &&
    a.below === b.below
  );
}

export const TruncateWithTooltip: FC<{
  text: string;
  className?: string;
}> = ({ text, className }) => {
  const ref = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<TipPlacement | null>(null);

  const hide = useCallback(() => setTip(null), []);

  const show = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    // 没被截断就不弹：省略号都没出现，浮层只是噪音
    if (el.scrollWidth <= el.clientWidth + 1) return;
    const rect = el.getBoundingClientRect();
    const viewport = window.innerWidth;
    // 右侧放不下就改用右锚：面板是右列，行常常贴着视口右边，左锚定会让
    // 浮层（最多 512px）越过屏幕右缘被裁——被裁的正是「全文」本身
    const anchorRight =
      rect.left + Math.min(MAX_WIDTH, viewport * 0.8) > viewport - EDGE;
    const next: TipPlacement = {
      left: anchorRight ? null : Math.max(EDGE, rect.left),
      right: anchorRight ? Math.max(EDGE, viewport - rect.right) : null,
      top: rect.top < FLIP_THRESHOLD ? rect.bottom + GAP : rect.top - GAP,
      below: rect.top < FLIP_THRESHOLD,
    };
    // 同一位置重复触发（键盘高亮/悬停都会打到）不制造无意义的重渲染
    setTip((prev) => (prev && samePlacement(prev, next) ? prev : next));
  }, []);

  // 菜单行：Base UI 把键盘高亮和悬停都落到 data-highlighted 上，用它当触发面，
  // 比只监听名字 span 的 pointerenter 覆盖得全（键盘用户也能看到全文）
  useEffect(() => {
    const el = ref.current;
    const row = el?.closest<HTMLElement>(
      '[role="menuitem"], [data-slot="dropdown-menu-item"]',
    );
    if (!row) {
      // 不在菜单里（或菜单实现换了选择器）：退回 span 自身的悬停
      const onEnter = () => show();
      const onLeave = () => hide();
      el?.addEventListener("pointerenter", onEnter);
      el?.addEventListener("pointerleave", onLeave);
      return () => {
        el?.removeEventListener("pointerenter", onEnter);
        el?.removeEventListener("pointerleave", onLeave);
      };
    }
    const onEnter = () => show();
    // 指针离开行就收：菜单可能把上一行继续保持高亮（键盘续位），
    // 但那不等于鼠标还停在上面，留着浮层会悬在菜单外
    const onLeave = () => hide();
    const syncHighlight = () => {
      if (row.hasAttribute("data-highlighted")) show();
      else if (!row.matches(":hover")) hide();
    };
    row.addEventListener("pointerenter", onEnter);
    row.addEventListener("pointerleave", onLeave);
    const observer = new MutationObserver(syncHighlight);
    observer.observe(row, {
      attributes: true,
      attributeFilter: ["data-highlighted"],
    });
    return () => {
      row.removeEventListener("pointerenter", onEnter);
      row.removeEventListener("pointerleave", onLeave);
      observer.disconnect();
    };
  }, [show, hide]);

  // 浮层期间列表被滚走 / 窗口尺寸变化：锚点已不在原处，直接收起
  useEffect(() => {
    if (!tip) return;
    const close = () => hide();
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [tip, hide]);

  return (
    <>
      <span ref={ref} className={cn("block truncate", className)}>
        {text}
      </span>
      {tip
        ? createPortal(
            <div
              // 同一段文本已经在菜单项里（CSS 截断不影响 DOM），这里只做视觉
              // 补全，别再进无障碍树读第二遍
              aria-hidden="true"
              // 表面样式复用 Tooltip 的同一份 recipe，避免两处漂移；
              // 浮层自身不吃指针：鼠标划过去不会触发 leave→show 的闪烁
              className={cn(
                TOOLTIP_SURFACE_CLASS,
                "pointer-events-none fixed z-[60] leading-5 [overflow-wrap:anywhere]",
              )}
              style={{
                top: tip.top,
                left: tip.left ?? "auto",
                right: tip.right ?? "auto",
                maxWidth: `min(${MAX_WIDTH}px, calc(100vw - ${EDGE * 2}px))`,
                transform: tip.below ? undefined : "translateY(-100%)",
              }}
            >
              {text}
            </div>,
            document.body,
          )
        : null}
    </>
  );
};

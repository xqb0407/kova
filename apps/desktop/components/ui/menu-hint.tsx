"use client";

/**
 * 菜单项/悬浮面板行的补充说明浮层（自绘 portal，不用 ui/tooltip）。
 *
 * 为什么不用 `Tooltip`：Base UI 的 DropdownMenu 弹层打开时，嵌在菜单项里的
 * Tooltip 实测不弹（trigger 活在菜单项内部，浮层起不来）——与
 * `truncate-with-tooltip.tsx` 同一约束。这里挂到最近的菜单项/面板行上，
 * 指针悬停或键盘高亮（data-highlighted / data-active）时在行上方/下方显示，
 * 鼠标划走、滚动、resize 即收起。
 *
 * 用法：放进 DropdownMenuItem / DropdownMenuRadioItem 内部任意位置：
 *   <MenuHint text={description} />
 */
import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { TOOLTIP_SURFACE_CLASS } from "@/components/ui/tooltip";

type Placement = {
  top: number;
  left: number;
  below: boolean;
};

const GAP = 6;
const FLIP_THRESHOLD = 56;
const MAX_WIDTH = 360;
const EDGE = 8;

const ROW_SELECTOR =
  '[role="menuitem"], [role="menuitemradio"], [data-slot="dropdown-menu-item"], [data-slot="dropdown-menu-radio-item"], [data-row]';

function samePlacement(a: Placement, b: Placement): boolean {
  return a.top === b.top && a.left === b.left && a.below === b.below;
}

export const MenuHint: FC<{ text: string; className?: string }> = ({
  text,
  className,
}) => {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<Placement | null>(null);

  const hide = useCallback(() => setTip(null), []);

  const show = useCallback(() => {
    const anchor = anchorRef.current;
    const row = anchor?.closest<HTMLElement>(ROW_SELECTOR);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const viewport = window.innerWidth;
    const maxLeft = Math.max(EDGE, viewport - EDGE - MAX_WIDTH);
    const below = rect.top < FLIP_THRESHOLD;
    const next: Placement = {
      top: below ? rect.bottom + GAP : rect.top - GAP,
      left: Math.min(Math.max(EDGE, rect.left), maxLeft),
      below,
    };
    setTip((prev) => (prev && samePlacement(prev, next) ? prev : next));
  }, []);

  useEffect(() => {
    if (!text) return;
    const anchor = anchorRef.current;
    const row = anchor?.closest<HTMLElement>(ROW_SELECTOR);
    if (!row) return;
    const onEnter = () => show();
    const onLeave = () => hide();
    const syncHighlight = () => {
      if (row.hasAttribute("data-highlighted") || row.hasAttribute("data-active")) {
        show();
      } else if (!row.matches(":hover")) {
        hide();
      }
    };
    row.addEventListener("pointerenter", onEnter);
    row.addEventListener("pointerleave", onLeave);
    const observer = new MutationObserver(syncHighlight);
    observer.observe(row, {
      attributes: true,
      attributeFilter: ["data-highlighted", "data-active"],
    });
    return () => {
      row.removeEventListener("pointerenter", onEnter);
      row.removeEventListener("pointerleave", onLeave);
      observer.disconnect();
    };
  }, [show, hide, text]);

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

  if (!text) return null;

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden className={className} />
      {tip
        ? createPortal(
            <div
              aria-hidden="true"
              className={cn(
                TOOLTIP_SURFACE_CLASS,
                "pointer-events-none fixed z-[9999] max-w-sm leading-5 [overflow-wrap:anywhere] whitespace-pre-wrap",
              )}
              style={{
                top: tip.top,
                left: tip.left,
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

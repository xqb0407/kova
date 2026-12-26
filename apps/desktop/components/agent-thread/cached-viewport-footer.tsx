"use client";

/**
 * 替代 `ThreadPrimitive.ViewportFooter`：DOM 结构与 sticky 行为不变，但内容
 * inset 高度改用缓存测量。
 *
 * assistant-ui 的 autoScroll 在每次视口内容 resize（流式 Markdown 每帧）时
 * 都会回调已注册的 measure；原 `ThreadViewportFooter` 的 measure 是
 * `offsetHeight + getComputedStyle(marginTop)`，刚从 DOM 改完读布局等于每帧
 * 强制同步 layout。实测 4x CPU 降速下 measureContentInsetHeight 占 125ms/1.9s，
 * 是流式掉帧的主要 JS 热点之一。
 *
 * 这里只在 footer 自身 ResizeObserver / class/style 变更 / 窗口 resize 时实测，
 * 其余时候 measure 直接返回缓存高度（O(1)、零布局读取）。
 */
import { useThreadViewportStore } from "@assistant-ui/react";
import { useLayoutEffect, useRef, type FC, type ReactNode } from "react";

export const CachedViewportFooter: FC<{
  className?: string;
  children?: ReactNode;
}> = ({ className, children }) => {
  const store = useThreadViewportStore();
  const ref = useRef<HTMLDivElement>(null);
  const heightRef = useRef(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 原 measureContentInsetHeight 的同口径（含 marginTop）
    const measureNow = (handle: { setHeight: (height: number) => void }) => {
      const next =
        el.offsetHeight +
        (Number.parseFloat(getComputedStyle(el).marginTop) || 0);
      if (next === heightRef.current) return;
      heightRef.current = next;
      handle.setHeight(next);
    };
    const handle = store.getState().registerContentInset(() => heightRef.current);
    // 帧尾复核：若同帧内 core 的内容 ResizeObserver 先于 footer 自身 RO 调用
    // measure，本次拿到了上一帧缓存；再排一个 rAF 在下一次布局后补测并校准，
    // 避免自动贴底/inset 计算晚一帧。正常无变化时 measureNow 直接命中缓存。
    let recomputeFrame = 0;
    const scheduleRecompute = () => {
      if (typeof requestAnimationFrame !== "function" || recomputeFrame) return;
      recomputeFrame = requestAnimationFrame(() => {
        recomputeFrame = 0;
        measureNow(handle);
      });
    };
    const update = () => {
      measureNow(handle);
      scheduleRecompute();
    };
    const ro =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(el);
    const mo =
      typeof MutationObserver === "undefined" ? null : new MutationObserver(update);
    mo?.observe(el, { attributes: true, attributeFilter: ["class", "style"] });
    window.addEventListener("resize", update);
    update();
    return () => {
      if (recomputeFrame) cancelAnimationFrame(recomputeFrame);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", update);
      handle.unregister();
    };
  }, [store]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
};

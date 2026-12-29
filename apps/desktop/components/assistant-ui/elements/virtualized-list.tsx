"use client";

/**
 * 侧栏长列表局部虚拟化容器（基于 @tanstack/react-virtual）。
 *
 * 约束（与侧边栏既有交互兼容）：
 * 1. 滚动容器是外层 ThreadListRoot（[data-slot="aui_thread-list-root"]），本组件只画
 *    视口附近的行；用 scrollMargin 记录本区块相对滚动容器顶部的偏移。
 * 2. scrollMargin 只在布局尺寸变化时更新（ResizeObserver），不监听 scroll、不轮询；
 *    绝不调用 virtualizer.measure()——那会清空 itemSizeCache，导致所有已测行高退回估算值。
 * 3. measureElement 把 null 也透传给 virtual-core（它在 node=null 时会清理断开的缓存节点）。
 * 4. 虚拟行用 memo 缓存（前提：调用方传入稳定的 renderItem 引用，不要在 JSX 里写内联箭头函数）。
 */
import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

export const VIRTUAL_LIST_THRESHOLD = 80;

/** E2E 对照测试缝：localStorage["debug.sidebarVirtualThreshold"] 可覆盖默认阈值 */
export function sidebarVirtualThreshold(): number {
  if (typeof window !== "undefined") {
    try {
      const stored = window.localStorage.getItem("debug.sidebarVirtualThreshold");
      if (stored !== null) {
        const v = Number(stored);
        if (Number.isFinite(v) && v >= 0) return v;
      }
    } catch {
      /* ignore */
    }
  }
  return VIRTUAL_LIST_THRESHOLD;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  let cur: HTMLElement | null = el.parentElement;
  while (cur) {
    if (cur.dataset.slot === "aui_thread-list-root") return cur;
    const style = window.getComputedStyle(cur);
    if (style.overflowY === "auto" || style.overflowY === "scroll") return cur;
    cur = cur.parentElement;
  }
  return document.scrollingElement as HTMLElement | null;
}

export function VirtualizedBlock<T>({
  items,
  getKey,
  renderItem,
  estimateSize = 34,
  overscan = 10,
  className,
}: {
  items: readonly T[];
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  estimateSize?: number;
  overscan?: number;
  className?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => findScrollParent(rootRef.current),
    estimateSize: () => estimateSize,
    overscan,
    // 防御数组缩短瞬间的越界下标：tanstack 在 layout effect 前仍可能按旧 count 请求 key
    getItemKey: (index) => (index < items.length ? getKey(items[index]!, index) : `oob-${index}`),
    scrollMargin,
  });

  useLayoutEffect(() => {
    const updateMargin = () => {
      const el = rootRef.current;
      const scroller = findScrollParent(el);
      if (!el || !scroller) return;
      const next =
        el.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop;
      setScrollMargin((prev) => (Math.abs(prev - next) > 0.5 ? next : prev));
    };
    updateMargin();
    let raf = 0;
    const scheduleUpdate = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(updateMargin);
    };
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleUpdate) : null;
    if (rootRef.current) ro?.observe(rootRef.current);
    // 监听上方兄弟面板的容器尺寸变化（折叠开合时块位置会移动）
    if (rootRef.current?.parentElement) ro?.observe(rootRef.current.parentElement);
    window.addEventListener("resize", scheduleUpdate);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", scheduleUpdate);
    };
  }, [items.length]);

  // 官方 measureElement 直接处理 node 与 null（断开清理），用 useCallback 保持引用稳定
  const measureRef = useCallback(
    (el: HTMLDivElement | null) => {
      virtualizer.measureElement(el);
    },
    [virtualizer],
  );

  const getOffset = (start: number) =>
    `translateY(${Math.round(start - scrollMargin)}px)`;

  const liveItems = virtualizer.getVirtualItems();
  // 行内右键菜单（portal，data-state=open 不一定在 root 下，还要靠焦点判断）、批量勾选等
  // 打开期间锁定当前窗口切片：防止鼠标滚轮滚动时行被卸载销毁菜单/打断操作。
  // 背景仍可滚动，关闭菜单/焦点移出后下一次渲染恢复窗口跟随。
  const frozenRef = useRef<typeof liveItems | null>(null);
  const isInteracting = (() => {
    const el = rootRef.current;
    if (!el) return false;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const focusInside = Boolean(active && active !== document.body && el.contains(active));
    const hasOpenOverlay = Boolean(
      el.querySelector('[data-state="open"]') ||
        (typeof document !== "undefined" &&
          document.querySelector('[role="menu"][data-state="open"], [role="dialog"][data-state="open"]')),
    );
    return focusInside || hasOpenOverlay;
  })();
  // 冻结只为「当前挂载的行仍在屏幕附近」服务；若用户大幅滚动已经把冻结窗口甩出视口，
  // 必须解除冻结重算切片，否则屏幕会一片空白但菜单还开着。
  const isFrozenStillVisible = (() => {
    const frozen = frozenRef.current;
    if (!frozen || frozen.length === 0) return false;
    const el = rootRef.current;
    const scroller = findScrollParent(el);
    if (!el || !scroller) return true;
    const first = frozen[0]!;
    const last = frozen[frozen.length - 1]!;
    const blockTopInScroller = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const visibleStart = blockTopInScroller + (first.start - scrollMargin);
    const visibleEnd = blockTopInScroller + (last.start - scrollMargin) + (last.size || estimateSize);
    const viewStart = scroller.scrollTop;
    const viewEnd = viewStart + scroller.clientHeight;
    return visibleEnd > viewStart - estimateSize && visibleStart < viewEnd + estimateSize;
  })();
  if (isInteracting && (!frozenRef.current || isFrozenStillVisible)) {
    if (!frozenRef.current) frozenRef.current = liveItems;
  } else {
    frozenRef.current = null;
  }
  const visibleSlots = frozenRef.current ?? liveItems;

  return (
    <div
      ref={rootRef}
      data-slot="aui-virtualized-block"
      className={className}
      style={{ position: "relative", width: "100%", height: virtualizer.getTotalSize() }}
    >
      {visibleSlots.map((vi) => (
        <MeasuredSlot
          key={vi.key}
          measureRef={measureRef}
          index={vi.index}
          item={items[vi.index]!}
          transform={getOffset(vi.start)}
          render={renderItem}
        />
      ))}
    </div>
  );
}

const MeasuredSlot = memo(function MeasuredSlot<T>({
  measureRef,
  index,
  item,
  transform,
  render,
}: {
  measureRef: (el: HTMLDivElement | null) => void;
  index: number;
  item: T;
  transform: string;
  render: (item: T, index: number) => ReactNode;
}) {
  return (
    <div
      data-index={index}
      ref={measureRef}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        transform,
        paddingBottom: 2,
      }}
    >
      {render(item, index)}
    </div>
  );
}) as <T>(props: {
  measureRef: (el: HTMLDivElement | null) => void;
  index: number;
  item: T;
  transform: string;
  render: (item: T, index: number) => ReactNode;
}) => React.ReactElement;

"use client";

import { useAui } from "@assistant-ui/react";
import { useEffect, useRef, type RefObject } from "react";
import { suspendViewportScroll, yieldViewportFollow } from "@/components/agent-thread/viewport-scroll-manager";
import { hasRecentUserFoldIntent } from "@/hooks/use-fold-toggle-guard";
import { recomputeTopAnchorReserve } from "@/lib/ui/top-anchor-reserve";

/** 重钉的亚像素余量 */
const REPIN_TOLERANCE_PX = 2;
/**
 * 消息内部的局部滚动容器标记（工具组列表限高后就地滚动）。
 * 滚动锁找「最近滚动祖先」时跳过这类层：锁要落在真正被读的容器上
 * （聊天视口 / 面板滚动区），落在这里会让视口的钉位与让位整段失效。
 */
const INNER_SCROLL_ATTR = "data-inner-scroll";

/**
 * 本地替换 `@assistant-ui/react` 的 `useScrollLock`：签名与激活语义一致
 * （高度动画期间守住最近滚动祖先的阅读位置），但不做滚动条补偿。
 *
 * 库版本在动画期间对滚动容器执行 `scrollbar-width: none` 并把实测滚动条宽度
 * 加进 `paddingRight`，假定隐藏一定生效。WKWebView（Electron）不支持
 * `scrollbar-width`：globals.css 的 `*::-webkit-scrollbar { width: 6px }`
 * 仍占着布局空间，padding 补偿却照常叠加——整个对话列右侧凭空宽 6px，
 * 动画结束还原时再弹回，即展开/收起时的 margin 闪烁。
 *
 * 位置写入走 `scrollTo({ behavior: "instant" })`，绕过容器的
 * `scroll-behavior: smooth`，保证同帧钉住而非平滑回滚。
 *
 * 聊天视口在运行中还要先 `suspendViewportScroll()` 让流式跟随交权（见下方
 * 注释）：展开动画把正在流的消息撑高，管理器会把这截当流式增长补到底，与
 * 钉位对打；空闲态管理器不写位置，本钩子自己补偿折叠造成的高度差。
 */
export const useScrollLock = <T extends HTMLElement = HTMLElement>(
  animatedElementRef: RefObject<T | null>,
  animationDuration: number,
): (() => void) => {
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  // 读线程运行态：运行中动画期间要让 ViewportScrollManager 挂起；空闲期
  // 管理器本来就不写位置，只需本钩子自己守阅读位置。
  const aui = useAui();

  useEffect(
    () => () => {
      cleanupRef.current?.();
    },
    [],
  );

  return () => {
    cleanupRef.current?.();

    if (!scrollContainerRef.current && animatedElementRef.current) {
      // 找「最近的滚动祖先」——但跳过标记为 data-inner-scroll 的层。
      // 那类容器（工作块列表限高后就地滚动）是消息内部的局部滚动区：把
      // 它当锁定目标会让 isChatViewport 判否 → 视口的钉位/让位整段失效，
      // 折叠动画期间视口被管理器拽走。跳过它，锁继续落在真正的阅读容器
      // （聊天视口 / 面板滚动区）上，与加内层滚动之前的行为一致。
      let el: HTMLElement | null = animatedElementRef.current;
      while (el) {
        if (!el.hasAttribute(INNER_SCROLL_ATTR)) {
          const { overflowY } = getComputedStyle(el);
          if (overflowY === "scroll" || overflowY === "auto") {
            scrollContainerRef.current = el;
            break;
          }
        }
        el = el.parentElement;
      }
    }
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    // 聊天视口：展开/收起折叠块是用户明确的「停在这里读」意图，先让 ViewportScrollManager
    // 的贴尾/钉顶写让位，否则高度动画期间两个写源同帧对打（锁往回钉、管理器往下补），
    // 观感即流式中点开「思考」上下闪。滚回底部由 onScroll 接管、新一轮 effect 重建复位。
    // 只认聊天视口：面板内卡片（checkpoint/artifact）的锁不越权交还对话滚动权。
    // 只让位一个动画时长（+余量），不是整轮：思考块自动收起后管理器要能继续补钉，
    // 否则折叠把 scrollTop 夹低一次就没人复位（表现是用户消息被往下推后停住）。
    //
    // 空闲态也要守阅读位置：管理器不写位置不代表折叠可以随便改布局——聊天视口
    // 关掉了原生 scroll anchoring（globals.css），没有本钩子补偿时，回看老轮次
    // 展开/收起会把下方内容直接推走。这里只对「折叠块整体在视口上方」的情况
    // 补偿 scrollTop；折叠块在视口内时就地开合，不抢位置。
    const isChatViewport = scrollContainer.matches(
      '[data-slot="aui_thread-viewport"]',
    );
    const threadLive = isChatViewport && aui.thread.getState().isRunning;
    const userFoldIntent = isChatViewport ? hasRecentUserFoldIntent() : false;
    if (isChatViewport) {
      // 用户主动开合（useFoldToggleGuard 的 allow 刚记过意图）：本轮的「贴尾
      // 跟随」权归用户（滚回底部会自动接管回来），并让管理器只挂起一个动画
      // 时长——动画期间不让它把视口贴回底部。
      // 只让跟随、不让钉顶：顶部锚定模式下钉顶是核心行为（用户气泡钉在视口
      // 顶），一次开合折叠不该把整轮的钉顶掐掉。
      // 注意这里不提前 return：下面的稳定器继续跑，负责在动画期间把位置钉住
      // （顶部锚定模式尤其需要——管理器正被挂起，没有它这一帧就没人钉了）。
      if (threadLive && userFoldIntent) {
        yieldViewportFollow();
      }
      if (threadLive) {
        suspendViewportScroll(animationDuration + 32);
      }
    }

    /** 视口稳定器（仅聊天视口）：
     *  折叠面板的高度变化不在框架 reserve 的观察范围内，聊天视口又关掉了
     *  原生 scroll anchoring，所以阅读位置只能由这里守。分两种阅读位置：
     *  1) 用户消息贴顶、内容又短于一屏：scrollTop 会被夹低、整屏下移。
     *     按「锚点位置 + 一屏」补垫片，保证 scrollTop 不被夹。
     *  2) 折叠块整体在视口上方：高度变化发生在阅读位置上方，按内容高度差
     *     补偿 scrollTop，让正在读的那段文字原位不动。
     *  折叠块在视口内时不动滚动：展开/收起就该在点击位置就地发生；旧实现
     *  按总高度差无条件补偿，会把点击的折叠块自己顶走（即「上下动」）。
     *  贴底时也不额外补偿：浏览器收缩夹取会把底部钉住，展开则让内容在
     *  点击位置下方自然长出来。 */
    let stopAnchorSync: (() => void) | null = null;
    if (isChatViewport) {
      const reserve = scrollContainer.querySelector<HTMLElement>(
        "[data-aui-top-anchor-reserve]",
      );
      // 动画开始时的阅读位置决定整段动画用哪种策略（见上）
      const pinnedTop = scrollContainer.scrollTop;
      const viewportRect = scrollContainer.getBoundingClientRect();
      const animatedRect = animatedElementRef.current?.getBoundingClientRect();
      const foldAboveViewport = Boolean(
        animatedRect && animatedRect.bottom <= viewportRect.top + 1,
      );
      const isAnchorAtTop = () => {
        const anchor = scrollContainer.querySelector<HTMLElement>(
          "[data-aui-top-anchor-user]",
        );
        if (!anchor) return false;
        const delta =
          anchor.getBoundingClientRect().top -
          scrollContainer.getBoundingClientRect().top;
        return Math.abs(delta) <= 2;
      };
      const startsPinned = isAnchorAtTop();
      // 动画期间用户自己滚了：后续帧不再抢位置（空闲回看尤其重要）
      let userInterrupted = false;
      let disposed = false;
      let prevContentHeight: number | null = null;
      const markUserIntent = () => {
        userInterrupted = true;
      };
      const contentHeight = () =>
        scrollContainer.scrollHeight -
        (reserve?.isConnected ? reserve.offsetHeight : 0);
      const syncReserve = () => {
        if (disposed) return;
        const height = contentHeight();
        if (startsPinned && reserve) {
          const needed = Math.max(
            0,
            pinnedTop + scrollContainer.clientHeight - height,
          );
          const next = `${Math.round(needed)}px`;
          if (reserve.style.height !== next) reserve.style.height = next;
          // 贴顶态只补垫片；scrollTop 被浏览器夹低时拉回起始值。用户动手
          // 滚过就放手，避免「点了展开却像被按住」。
          if (!userInterrupted && scrollContainer.scrollTop !== pinnedTop) {
            scrollContainer.scrollTo({ top: pinnedTop, behavior: "instant" });
          }
        } else if (prevContentHeight !== null && foldAboveViewport) {
          const delta = height - prevContentHeight;
          const maxTop =
            scrollContainer.scrollHeight - scrollContainer.clientHeight;
          // 收缩贴底时浏览器已经把 scrollTop 夹到新 max：再补一次 delta
          // 会多退一截（底部往上跳），只在「没贴底」时补偿。
          if (
            delta !== 0 &&
            !userInterrupted &&
            scrollContainer.scrollTop < maxTop - 1
          ) {
            const next = Math.min(
              maxTop,
              Math.max(0, scrollContainer.scrollTop + delta),
            );
            if (Math.abs(next - scrollContainer.scrollTop) > 0.5) {
              scrollContainer.scrollTo({ top: next, behavior: "instant" });
            }
          }
        }
        prevContentHeight = height;
      };
      syncReserve();
      const group = scrollContainer.querySelector<HTMLElement>(
        '[data-slot="aui_message-group"]',
      );
      const observer =
        typeof ResizeObserver === "undefined"
          ? null
          : new ResizeObserver(syncReserve);
      const observed = group ?? animatedElementRef.current;
      if (observer && observed) observer.observe(observed);
      scrollContainer.addEventListener("wheel", markUserIntent, {
        passive: true,
      });
      scrollContainer.addEventListener("touchstart", markUserIntent, {
        passive: true,
      });
      scrollContainer.addEventListener("pointerdown", markUserIntent);
      stopAnchorSync = () => {
        if (disposed) return;
        observer?.disconnect();
        scrollContainer.removeEventListener("wheel", markUserIntent);
        scrollContainer.removeEventListener("touchstart", markUserIntent);
        scrollContainer.removeEventListener("pointerdown", markUserIntent);
        // 框架内部的 reserve 状态还停在旧值：按最终布局重算一次。空闲态也
        // 要做——否则垫片停在旧高度，下一次折叠收缩会把用户消息夹下去。
        recomputeTopAnchorReserve();
        // 清理前最后同步一帧（此时 disposed 仍为 false）
        syncReserve();
        disposed = true;
        // 等框架的 apply 落下来（两拍），贴顶态兜底重钉，吸收亚像素误差
        if (startsPinned && !userInterrupted) {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              if (!scrollContainer.isConnected) return;
              const liveAnchor = scrollContainer.querySelector<HTMLElement>(
                "[data-aui-top-anchor-user]",
              );
              if (!liveAnchor) return;
              const delta =
                liveAnchor.getBoundingClientRect().top -
                scrollContainer.getBoundingClientRect().top;
              if (delta > REPIN_TOLERANCE_PX) {
                scrollContainer.scrollTop += delta;
              }
            });
          });
        }
      };
    }

    const scrollPosition = scrollContainer.scrollTop;
    const resetPosition = () => {
      if (scrollContainer.scrollTop !== scrollPosition) {
        scrollContainer.scrollTo({ top: scrollPosition, behavior: "instant" });
      }
    };
    // 聊天视口不做无条件位置复位：折叠块在阅读位置上方时，稳定器会按内容
    // 高度差补偿 scrollTop；这个监听会把补偿再拉回起始值，两者每帧对打，
    // 表现就是收尾时上下抖一下。
    if (!isChatViewport) {
      scrollContainer.addEventListener("scroll", resetPosition);
    }
    const timeoutId = setTimeout(() => {
      scrollContainer.removeEventListener("scroll", resetPosition);
      cleanupRef.current = null;
      stopAnchorSync?.();
      stopAnchorSync = null;
    }, animationDuration);
    cleanupRef.current = () => {
      clearTimeout(timeoutId);
      scrollContainer.removeEventListener("scroll", resetPosition);
      stopAnchorSync?.();
      stopAnchorSync = null;
    };
  };
};

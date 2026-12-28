"use client";

/**
 * 折叠滚动协调器（集中式，替代原先每个折叠组件各自挂的 useScrollLock）。
 *
 * 折叠高度动画只改布局，不该由折叠组件自己管滚动；这里统一接收「某元素开始
 * 一段折叠动画」的信号（共享 Collapsible 在 open 变化时调用，长消息/子智能体
 * 气泡的高度 transition 直接调用），并按滚动容器分两种处理：
 *
 * - 聊天视口（aui_thread-viewport）：
 *   1. 动画期间 suspendViewportScroll，避免 ViewportScrollManager 的贴尾/钉顶
 *      与折叠动画逐帧对打；
 *   2. 用户手动开合且线程在跑时 yieldViewportFollow（只让跟随、不让钉顶）；
 *   3. 顶锚钉住态：逐帧同步垫片高度并按 decideFoldRepin 回钉；其它情况仅当折叠
 *      块整体在视口上方时按内容高度差补偿 scrollTop；
 *   4. 动画结束重算 reserve，顶锚态再补一次亚像素对齐。
 * - 其它滚动容器（面板/子智能体等）：动画期间把 scrollTop 钉在起始位置；用户
 *   自己滚动（wheel/touch/pointer/key）立即放手。
 *
 * 多个折叠动画重叠时按容器合并会话：只取第一份阅读位置快照，结束时间取最晚
 * 的一段，避免嵌套折叠互相拆台。
 */

import {
  isViewportThreadLive,
  suspendViewportScroll,
  yieldViewportFollow,
} from "./viewport-scroll-manager";
import { hasRecentUserFoldIntent } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS } from "@/lib/motion/fold";
import { recomputeTopAnchorReserve } from "@/lib/ui/top-anchor-reserve";
import {
  readTopAnchorClamp,
  topAnchorScrollTop,
} from "@/lib/ui/top-anchor-target";
import { decideFoldRepin } from "@/lib/ui/fold-scroll-decision";
import {
  beginFoldProbe,
  foldReadingAnchor,
  noteFoldWrite,
} from "@/lib/ui/fold-jitter-probe";

/** 重钉的亚像素余量 */
const REPIN_TOLERANCE_PX = 2;
/** 消息内部的局部滚动容器标记（工具组列表限高后就地滚动）。找滚动容器时跳过它 */
const INNER_SCROLL_ATTR = "data-inner-scroll";
const CHAT_VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]';
const GROUP_SELECTOR = '[data-slot="aui_message-group"]';
const RESERVE_SELECTOR = "[data-aui-top-anchor-reserve]";
const ANCHOR_SELECTOR = "[data-aui-top-anchor-user]";
/** 动画结束后的收尾余量：动画最后一帧到高度确认至少跨一帧 */
const AFTER_ANIMATION_MS = 32;

type ChatSession = {
  viewport: HTMLElement;
  pinnedTop: number;
  startsPinned: boolean;
  foldAboveViewport: boolean;
  prevContentHeight: number | null;
  userInterrupted: boolean;
  positionLost: boolean;
  disposed: boolean;
  endAt: number;
  timer: number;
  sync: () => void;
  finalize: () => void;
};

type GenericSession = {
  container: HTMLElement;
  scrollPosition: number;
  endAt: number;
  timer: number;
  finalize: () => void;
};

const chatSessions = new Map<HTMLElement, ChatSession>();
const genericSessions = new Map<HTMLElement, GenericSession>();
/** 每个聊天视口上活跃的折叠会话计数：用于维护 data-fold-suspend（框架补丁据此暂停 followGrowth） */
const chatSuspendRefs = new Map<HTMLElement, number>();

/** 挂上/摘除框架滚动挂起标记（配合 @assistant-ui/store 补丁：挂起期间框架不写 scrollTop、
 *  不翻转 followBottom/intent）。只设我们自己的属性，不动框架内部状态。 */
const syncFoldSuspendAttr = (viewport: HTMLElement) => {
  const count = chatSuspendRefs.get(viewport) ?? 0;
  if (count > 0) {
    if (!viewport.hasAttribute("data-fold-suspend")) {
      viewport.setAttribute("data-fold-suspend", "");
    }
  } else if (viewport.hasAttribute("data-fold-suspend")) {
    // 摘除后无需手动派发合成 scroll 事件：补丁在挂起期间每次 handleScroll 已同步
    // lastScrollTop / lastScrollHeight 几何基准，合成 scroll 只会误触历史预取等无关监听器。
    viewport.removeAttribute("data-fold-suspend");
  }
};

const acquireFoldSuspend = (viewport: HTMLElement) => {
  chatSuspendRefs.set(viewport, (chatSuspendRefs.get(viewport) ?? 0) + 1);
  syncFoldSuspendAttr(viewport);
};

const releaseFoldSuspend = (viewport: HTMLElement) => {
  const next = Math.max(0, (chatSuspendRefs.get(viewport) ?? 1) - 1);
  if (next === 0) chatSuspendRefs.delete(viewport);
  else chatSuspendRefs.set(viewport, next);
  syncFoldSuspendAttr(viewport);
};

const parseOneTime = (raw: string): number => {
  const value = raw.trim();
  if (!value) return 0;
  if (value.endsWith("ms")) return Number.parseFloat(value.slice(0, -2)) || 0;
  if (value.endsWith("s")) return (Number.parseFloat(value.slice(0, -1)) || 0) * 1000;
  return 0;
};

const parseTimeList = (raw: string): number => {
  let max = 0;
  for (const part of raw.split(",")) {
    const ms = parseOneTime(part);
    if (ms > max) max = ms;
  }
  return max;
};

/**
 * 读取折叠动画时长：优先根元素上的 `--animation-duration`（调用点按组件覆写），
 * 其次读面板当前动画时长，最后回落共享常量 FOLD_ANIMATION_MS（300ms）。
 */
export function getFoldDuration(
  element: HTMLElement,
  fallback = FOLD_ANIMATION_MS,
): number {
  const fromVar =
    parseOneTime(element.style.getPropertyValue("--animation-duration")) ||
    parseOneTime(
      getComputedStyle(element).getPropertyValue("--animation-duration"),
    );
  if (fromVar > 0) return fromVar;
  const panel = element.querySelector<HTMLElement>(
    '[data-slot="collapsible-content"]',
  );
  if (panel) {
    const fromPanel = parseTimeList(getComputedStyle(panel).animationDuration);
    if (fromPanel > 0) return fromPanel;
  }
  return fallback;
}

const findScrollContainer = (start: HTMLElement): HTMLElement | null => {
  let el: HTMLElement | null = start;
  while (el) {
    if (!el.hasAttribute(INNER_SCROLL_ATTR)) {
      const { overflowY } = getComputedStyle(el);
      if (overflowY === "scroll" || overflowY === "auto") return el;
    }
    el = el.parentElement;
  }
  return null;
};

const contentHeightOf = (viewport: HTMLElement): number => {
  const reserve = viewport.querySelector<HTMLElement>(RESERVE_SELECTOR);
  return (
    viewport.scrollHeight -
    (reserve?.isConnected ? reserve.offsetHeight : 0)
  );
};

const isAnchorAtTop = (viewport: HTMLElement): boolean => {
  const anchor = viewport.querySelector<HTMLElement>(ANCHOR_SELECTOR);
  if (!anchor) return false;
  const delta =
    anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  return Math.abs(delta) <= 2;
};

const anchorTargetTop = (viewport: HTMLElement): number | null => {
  const anchor = viewport.querySelector<HTMLElement>(ANCHOR_SELECTOR);
  if (!anchor) return null;
  return topAnchorScrollTop(viewport, anchor, readTopAnchorClamp());
};

const isFoldAboveViewport = (
  viewport: HTMLElement,
  animated: HTMLElement,
): boolean => {
  const viewportRect = viewport.getBoundingClientRect();
  const animatedRect = animated.getBoundingClientRect();
  return animatedRect.bottom <= viewportRect.top + 1;
};

const createChatSession = (
  viewport: HTMLElement,
  animated: HTMLElement,
  duration: number,
  label: string,
): ChatSession => {
  // 动画开始时的阅读位置决定整段动画用哪种策略
  const pinnedTop = viewport.scrollTop;
  const startsPinned = isAnchorAtTop(viewport);

  if (hasRecentUserFoldIntent() && isViewportThreadLive(viewport)) {
    // 用户主动开合：把本轮贴尾跟随权交还用户（只让跟随、不让钉顶）
    yieldViewportFollow();
  }
  acquireFoldSuspend(viewport);
  suspendViewportScroll(duration + AFTER_ANIMATION_MS);

  // 逐帧探针（只诊断，不改行为）：生产构建短路放在调用点之前
  if (process.env.NODE_ENV !== "production") {
    beginFoldProbe({
      label,
      viewport,
      animated,
      reading: foldReadingAnchor(animated),
      durationMs: duration,
    });
  }

  let observer: ResizeObserver | null = null;
  const markUserIntent = () => {
    session.userInterrupted = true;
  };

  const session: ChatSession = {
    viewport,
    pinnedTop,
    startsPinned,
    foldAboveViewport: isFoldAboveViewport(viewport, animated),
    prevContentHeight: null,
    userInterrupted: false,
    positionLost: false,
    disposed: false,
    endAt: performance.now() + duration + AFTER_ANIMATION_MS,
    timer: 0,
    sync: () => {
      if (session.disposed) return;
      const reserve = viewport.querySelector<HTMLElement>(RESERVE_SELECTOR);
      // 内容高 = 视口总高 − 垫片高度（框架算垫片用的是同一个口径）
      const height = contentHeightOf(viewport);
      if (startsPinned && reserve) {
        // 垫片高度必须与框架逐位一致：框架下一帧 apply 算出来与我们这次写的
        // 完全相同，才不会多排一帧覆盖、每帧抖一下
        const target = anchorTargetTop(viewport);
        if (target !== null) {
          const needed = Math.max(
            0,
            target + viewport.clientHeight - height,
          );
          const next = `${needed}px`;
          if (reserve.style.height !== next) reserve.style.height = next;
        }
        const maxTop = viewport.scrollHeight - viewport.clientHeight;
        const decision = decideFoldRepin({
          pinnedTop,
          maxTop,
          scrollTop: viewport.scrollTop,
          userInterrupted: session.userInterrupted,
          positionLost: session.positionLost,
        });
        if (decision === "pin") {
          noteFoldWrite("lock");
          viewport.scrollTo({ top: pinnedTop, behavior: "instant" });
        } else if (decision === "lost") {
          session.positionLost = true;
        }
      } else if (
        session.prevContentHeight !== null &&
        session.foldAboveViewport
      ) {
        const delta = height - session.prevContentHeight;
        const maxTop = viewport.scrollHeight - viewport.clientHeight;
        // 收缩贴底时浏览器已经把 scrollTop 夹到新 max：再补一次 delta 会多退
        // 一截（底部往上跳），只在没贴底时补偿
        if (
          delta !== 0 &&
          !session.userInterrupted &&
          viewport.scrollTop < maxTop - 1
        ) {
          const next = Math.min(
            maxTop,
            Math.max(0, viewport.scrollTop + delta),
          );
          if (Math.abs(next - viewport.scrollTop) > 0.5) {
            noteFoldWrite("lock");
            viewport.scrollTo({ top: next, behavior: "instant" });
          }
        }
      }
      session.prevContentHeight = height;
    },
    finalize: () => {
      if (session.disposed) return;
      observer?.disconnect();
      viewport.removeEventListener("wheel", markUserIntent);
      viewport.removeEventListener("touchstart", markUserIntent);
      viewport.removeEventListener("pointerdown", markUserIntent);
      // 框架内部 reserve 状态还停在旧值：按最终布局重算一次
      recomputeTopAnchorReserve();
      session.sync();
      session.disposed = true;
      chatSessions.delete(viewport);
      releaseFoldSuspend(viewport);
      window.clearTimeout(session.timer);
      // 等框架 apply 落下来（两拍），贴顶态兜底重钉，吸收亚像素误差
      if (
        startsPinned &&
        !session.userInterrupted &&
        !session.positionLost
      ) {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (!viewport.isConnected) return;
            const liveAnchor =
              viewport.querySelector<HTMLElement>(ANCHOR_SELECTOR);
            if (!liveAnchor) return;
            const delta =
              liveAnchor.getBoundingClientRect().top -
              viewport.getBoundingClientRect().top;
            if (delta > REPIN_TOLERANCE_PX) {
              noteFoldWrite("lock");
              viewport.scrollTop += delta;
            }
          });
        });
      }
    },
  };

  session.sync();

  const group = viewport.querySelector<HTMLElement>(GROUP_SELECTOR);
  observer =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => session.sync());
  const observed = group ?? animated;
  if (observer) observer.observe(observed);

  viewport.addEventListener("wheel", markUserIntent, { passive: true });
  viewport.addEventListener("touchstart", markUserIntent, { passive: true });
  viewport.addEventListener("pointerdown", markUserIntent);

  return session;
};

const armChatTimer = (session: ChatSession, duration: number): void => {
  const nextEndAt = performance.now() + duration + AFTER_ANIMATION_MS;
  if (nextEndAt > session.endAt) session.endAt = nextEndAt;
  window.clearTimeout(session.timer);
  const remaining = Math.max(0, session.endAt - performance.now());
  session.timer = window.setTimeout(() => {
    if (performance.now() < session.endAt) {
      armChatTimer(session, 0);
      return;
    }
    session.finalize();
  }, remaining + 1);
};

const createGenericSession = (
  container: HTMLElement,
  duration: number,
): GenericSession => {
  const scrollPosition = container.scrollTop;
  let userInterrupted = false;
  const resetPosition = () => {
    if (
      userInterrupted ||
      container.scrollTop === scrollPosition
    ) {
      return;
    }
    noteFoldWrite("lock");
    container.scrollTo({ top: scrollPosition, behavior: "instant" });
  };
  const markUserIntent = () => {
    userInterrupted = true;
    container.removeEventListener("scroll", resetPosition);
  };
  container.addEventListener("scroll", resetPosition);
  container.addEventListener("wheel", markUserIntent, { passive: true });
  container.addEventListener("touchstart", markUserIntent, { passive: true });
  container.addEventListener("pointerdown", markUserIntent);
  container.addEventListener("keydown", markUserIntent);

  const session: GenericSession = {
    container,
    scrollPosition,
    endAt: performance.now() + duration + AFTER_ANIMATION_MS,
    timer: 0,
    finalize: () => {
      container.removeEventListener("scroll", resetPosition);
      container.removeEventListener("wheel", markUserIntent);
      container.removeEventListener("touchstart", markUserIntent);
      container.removeEventListener("pointerdown", markUserIntent);
      container.removeEventListener("keydown", markUserIntent);
      if (genericSessions.get(container) === session) {
        genericSessions.delete(container);
      }
      window.clearTimeout(session.timer);
    },
  };
  return session;
};

const armGenericTimer = (session: GenericSession, duration: number): void => {
  const nextEndAt = performance.now() + duration + AFTER_ANIMATION_MS;
  if (nextEndAt > session.endAt) session.endAt = nextEndAt;
  window.clearTimeout(session.timer);
  const remaining = Math.max(0, session.endAt - performance.now());
  session.timer = window.setTimeout(() => {
    if (performance.now() < session.endAt) {
      armGenericTimer(session, 0);
      return;
    }
    if (genericSessions.get(session.container) === session) {
      genericSessions.delete(session.container);
    }
    session.finalize();
  }, remaining + 1);
};

/**
 * 登记一段折叠高度动画。`animatedElement` 是高度会变化的折叠根元素；
 * 协调器自己找最近的滚动容器（跳过 `data-inner-scroll` 局部滚动区）。
 */
export function startFoldScroll(
  animatedElement: HTMLElement | null,
  durationMs: number,
  label = "折叠",
): void {
  if (!animatedElement || !animatedElement.isConnected) return;
  const duration =
    Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : FOLD_ANIMATION_MS;
  const container = findScrollContainer(animatedElement);
  if (!container) return;

  if (container.matches(CHAT_VIEWPORT_SELECTOR)) {
    const existing = chatSessions.get(container);
    if (existing) {
      if (isFoldAboveViewport(container, animatedElement)) {
        existing.foldAboveViewport = true;
      }
      if (hasRecentUserFoldIntent() && isViewportThreadLive(container)) {
        yieldViewportFollow();
      }
      const remaining = Math.max(duration, existing.endAt - performance.now());
      suspendViewportScroll(remaining + AFTER_ANIMATION_MS);
      // 已有会话在飞：不额外 acquire（计数只跟 ChatSession 生命周期绑定，避免泄漏）
      if (process.env.NODE_ENV !== "production") {
        beginFoldProbe({
          label,
          viewport: container,
          animated: animatedElement,
          reading: foldReadingAnchor(animatedElement),
          durationMs: duration,
        });
      }
      armChatTimer(existing, duration);
      existing.sync();
      return;
    }
    const session = createChatSession(
      container,
      animatedElement,
      duration,
      label,
    );
    chatSessions.set(container, session);
    armChatTimer(session, 0);
    return;
  }

  const existing = genericSessions.get(container);
  if (existing) {
    armGenericTimer(existing, duration);
    return;
  }
  const session = createGenericSession(container, duration);
  genericSessions.set(container, session);
  armGenericTimer(session, 0);
}

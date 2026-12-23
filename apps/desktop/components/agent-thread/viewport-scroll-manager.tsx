"use client";

// 视口滚动管理器：把「锚点兜底重放」（top-anchor-keeper）与「流式贴尾跟随」
// 合并成一套监听、一个节拍。
//
// 一轮里视口只有两件事，都挂在同一个内容节拍上（ResizeObserver，每帧至多一次
// 回调；垫片阶段差值恒为 0，贴尾分支自动空转）：
//   · 钉顶兜底：框架的一次性置顶被 isRunning 空窗吃掉时补一次——只在该轮还在跑、
//     锚点已重新挂上、且用户这一轮还没表达过滚动意图时；
//   · 贴尾跟随：正文长过视口之后，每帧把差值补掉，让最新输出留在视野里。
//     两道闸：只在该轮进行中、且高出来的确实是正在流的那条消息。展开折叠轮、
//     检查点卡出现、图片加载都会让内容变高，但视口不该跟着走——否则用户展开
//     一轮折叠内容时，用户消息会被顶出视野（实测：注入 900px 后 top 被拽到底）。
//
// 用户意图只认手势（wheel 向上 / 触摸 / 翻页键 / 在视口上按下=拖滚动条），
// 不从 scroll 事件反推方向：框架自己的置顶修正是一次向上平滑滚动、内容变短
// 时浏览器会把 scrollTop 夹小、content-visibility 的占位还会让高度反复跳变
// ——认方向的判据（"高度没变时的向上位移"）在这些情况下会把它们误判成用户
// 意图，于是整轮跟随被关掉（在 long-turn 页上实测踩到）。位置只用来"接管"：
// 贴回底部就恢复跟随，位置本身不需要方向推断。
//
// 视口外的程序化跳转（刻度条点击定位）没有手势可听：由跳转方显式调用
// yieldViewportScroll() 让位。
//
// 相比两份补丁各挂一套监听，这里省掉：350ms 轮询、周期 getBoundingClientRect
// （只剩钉顶兜底那条窄路径要用）、以及 scroll 路径上的 scrollHeight 读取
// （贴底判定用内容节拍里缓存的上限）。
//
// 探针（dev 构建计时，生产零开销）：视口-节拍 / 视口-贴尾写 / 视口-钉顶写 +
// 计数（有差值 / 让位 / 接管 / 钉顶真滚），累计量走 perf-store 供对照实验读取。

import { useAuiState, useThreadViewportStore } from "@assistant-ui/react";
import { useEffect, useRef } from "react";
import { isResizing, onResizeSettled } from "@/lib/ui/resize-session";
import { getTurnIndex } from "@/lib/panels/message-turns";
import { reportFrontendWarning } from "@/lib/frontend-logging";
import { noteFoldWrite } from "@/lib/ui/fold-jitter-probe";
import {
  noteCount,
  noteSpan,
  noteSpanAccum,
} from "@/components/debug/perf-store";

const VIEWPORT_SELECTOR = '[data-slot="aui_thread-viewport"]';
const GROUP_SELECTOR = '[data-slot="aui_message-group"]';
/** 各聊天视口当前的「线程是否运行中」：折叠滚动协调器据此判断用户手动开合
 *  时要不要让贴尾跟随让位（只读镜像，写方是 ViewportScrollManager）。 */
const liveViewports = new WeakMap<HTMLElement, boolean>();
export const isViewportThreadLive = (viewport: HTMLElement): boolean =>
  liveViewports.get(viewport) === true;
/** 位置容差：垫片按整像素对齐（snapScrollTop），留 1px 吸收取整误差 */
const TOL_PX = 1;
/** 目标消息"长高了"的最小幅度：小于它当作噪声（不会一路攒差，差值按累计算） */
const GROW_TOL_PX = 2;
/** 钉顶写入的滚动静默期（ms）：框架在新轮 anchor 上跑 smooth scroll，动画期间
 *  每拍都有滚动事件；这期间再写 scrollTop 会与动画互相拉扯（表现为聊天区上下
 *  跳一下）。等滚动停稳后再校正，把「两个写入者」收敛成一次。 */
const PIN_SCROLL_IDLE_MS = 160;
/** 用户滚动后的跟随抑制窗口（ms）：窗口内贴尾与钉顶都不写位置。
 *  没有它时只有「向上滚」会让位，向下滚仍留在跟随位——而每次 scroll 事件都会
 *  跑一次内容节拍，贴尾分支把剩余差值一次补满，用户滚一格、视口自己滑到底
 *  （2026-12-23 用户报「流式输出时滚动，对话框也跟着动」）。
 *  250ms 覆盖一次滚轮/惯性的间隔：滚动过程完全归用户，停稳后若停在底部附近
 *  再恢复跟随（见 holdFollow 的定时器），「向下滚=回底部」的意图仍然保留。 */
const USER_SCROLL_HOLD_MS = 250;
/** 用户滚动键（文本输入键不在此列；编辑框内的翻页键另按目标元素过滤） */
const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);
/** 交互元素内的 pointerdown 不算「用户要滚视图」（点按钮/开合折叠/点输入框） */
const INTERACTIVE_SELECTOR =
  "button, a, input, textarea, select, label, summary, [role='button'], [contenteditable]";

/**
 * 这次滚轮是不是被某个内层滚动容器吃掉了（而不是滚动聊天视口）。
 *
 * 判据：从事件目标往上找第一个能滚的祖先（跳过视口自身），看它此刻
 * 还有没有可滚余量。有余量 = 滚轮作用在它身上（列表限高后就地滚动），
 * 视口不会动；没余量 = 滚轮溢出后会串给视口，视口确实在滚。
 *
 * 为什么要分清：视口管理器把「向上滚」当成用户要读历史，整轮交权
 * （钉顶 + 贴尾全停）。用户在过程列表里往上翻时视口一动不动，若照样
 * 交权，正在流的回复就再也不自动跟随了。
 */
const innerScrollerConsumes = (
  event: WheelEvent,
  viewport: HTMLElement,
): boolean => {
  let el = event.target instanceof Element ? event.target : null;
  while (el && el !== viewport) {
    if (el.hasAttribute("data-inner-scroll")) {
      const canScroll =
        event.deltaY < 0
          ? el.scrollTop > 0
          : el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      return canScroll;
    }
    el = el.parentElement;
  }
  return false;
};

/** 视口内有非空文本选区：用户正在划词（询问/辅助会话/复制）。此时暂停一切
 *  程序化 scrollTop 写入——流式贴尾/钉顶会把选区滚出视野，并触发
 *  SelectionToolbar 的 document scroll 监听把它收起，表现为「气泡一直消失」。 */
const hasSelectionInViewport = (viewport: HTMLElement): boolean => {
  try {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
    const node = sel.anchorNode;
    const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
    return Boolean(el && viewport.contains(el));
  } catch {
    return false;
  }
};

/** 计时探针：布局读写在同一条回调里交替（读 scrollHeight → 写 scrollTop），
 *  是候选卡顿源。只在开发构建计时，生产直接跑。 */
const span = <T,>(label: string, fn: () => T): T => {
  if (process.env.NODE_ENV === "production") return fn();
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    const ms = performance.now() - t0;
    noteSpan(label, ms);
    noteSpanAccum(label, ms);
  }
};

/** 让位入口（模块级）：视口外的程序化跳转也是用户意图，但手势监听收不到。
 *  刻度条的"跳到第 N 轮"这类跳转在跳之前调一次，跟随就交还给用户。 */
const yielders = new Set<() => void>();
/** 只让「贴尾跟随」让位的入口：用户手动开合折叠块时用。折叠展开是「我要停在
 *  这里读折叠内容」，但顶部锚定模式下钉顶是该模式的核心（用户气泡要钉在视口
 *  顶），不能被一次开合掐掉——所以这条只收跟随权，钉顶继续。 */
const followYielders = new Set<() => void>();
/** 视口挂起（临时）：折叠动画期间管理器不写位置，结束后自动恢复。
 *  与 yieldViewportScroll 的整轮让位不同，这里只借出一次动画时长，
 *  收尾后仍由管理器兜底钉顶/贴尾。 */
const settlers = new Set<() => void>();
let suspendedUntil = 0;
let resumeResetPinSuppression = false;

export const suspendViewportScroll = (ms: number): void => {
  suspendedUntil = performance.now() + ms;
  window.setTimeout(() => {
    // 已被更长的挂起覆盖：等后一个计时器
    if (performance.now() < suspendedUntil) return;
    suspendedUntil = 0;
    resumeResetPinSuppression = true;
    for (const settleNow of settlers) settleNow();
  }, ms + 16);
};

export const yieldViewportScroll = (): void => {
  for (const yieldNow of yielders) yieldNow();
};

/** 只让贴尾跟随让位（钉顶不受影响）：手动开合折叠块时用——用户要在原地读
 *  展开的内容，不希望视口被拽走；但顶部锚定模式下钉顶要继续（问题钉在视口顶
 *  是这个模式的核心）。贴底模式下没有钉顶分支，这条等价于整轮让位。 */
export const yieldViewportFollow = (): void => {
  for (const yieldNow of followYielders) yieldNow();
};

/** 「该轮还在跑」：线程级 ∨ 消息级。线程级有排队准备段/中止收尾的空窗（见
 *  message-turns 的 Turn.running 注释），消息级在压缩期间没有消息在流。 */
const useTurnLive = () =>
  useAuiState(
    (s) =>
      s.thread.isRunning ||
      s.thread.messages.at(-1)?.status?.type === "running",
  );

/** 本轮锚点 = 最后一个 user 轮的轮首消息 id。不能要求「末两条恰好是
 *  user + assistant」：投影会在长轮里把过程切块，末两条可能都是 assistant
 *  （或 assistant 之后还有分隔线），那样 anchorId 会变成空串、管理器整轮
 *  被卸载，yielded 复位后又开始贴尾——运行中插入工具调用/展开折叠时上下跳
 *  的根因之一。轮次索引已按消息数组身份缓存，选择器里取仍然是 O(1)。 */
const useAnchorId = () =>
  useAuiState((s) => {
    const messages = s.thread.messages;
    if (messages.at(-1)?.role !== "assistant") return "";
    const turn = getTurnIndex(messages).turns.at(-1);
    const start = turn ? messages[turn.start] : undefined;
    return start?.role === "user" ? String(start.id) : "";
  });

/** 正在流的那条 assistant 消息 id：贴尾只认「它自己在长」——投影切块会在一轮内
 *  换掉末尾消息，所以取值要走 ref，不能只依赖 effect 的重建时机。 */
const useTargetId = () =>
  useAuiState((s) => {
    const last = s.thread.messages.at(-1);
    return last?.role === "assistant" ? String(last.id) : "";
  });

/**
 * 挂载点：ThreadPrimitive.Viewport 内（渲染 null）。
 */
export const ViewportScrollManager = () => {
  const live = useTurnLive();
  const anchorId = useAnchorId();
  const targetId = useTargetId();
  // 贴底模式（turnAnchor="bottom"）：框架那条 autoScroll 也开着（thread.tsx
  // 里 autoScroll 是显式打开的），它按「位置在不在底部」跟，两套跟的落点
  // 相同（都是底部），不打架；这里这一套负责「任何内容增长」而不只目标
  // 消息自身（收尾时过程收起/答案面切换、检查点卡出现都要贴回底部）。
  // 用户手势与手动展开折叠已通过 yieldToUser/yieldViewportScroll 让位，
  // 不会误跟。
  const viewportStore = useThreadViewportStore();
  // store 的 turnAnchor 是静态配置，读一次即可
  const bottomAnchor = viewportStore.getState().turnAnchor === "bottom";
  // live 变化不重建监听：重建会把「用户已让位」的状态一起丢掉
  const liveRef = useRef(live);
  useEffect(() => {
    liveRef.current = live;
    const viewport = document.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
    if (!viewport) return;
    liveViewports.set(viewport, live);
    return () => {
      if (liveViewports.get(viewport) === live) liveViewports.delete(viewport);
    };
  }, [live]);
  const targetIdRef = useRef(targetId);
  useEffect(() => {
    targetIdRef.current = targetId;
  }, [targetId]);
  /** 收缩夹取后的钉顶暂停截止时刻：内容塌陷（重发截断/折叠）会让浏览器把
   *  scrollTop 夹到新 max；若紧接着再钉顶，会把视口重新拽回去，观感是
   *  「上下一跳」。暂停期内交给贴尾跟随，等新一轮内容长起来自然复位。 */
  const pinSuppressedUntilRef = useRef(0);

  useEffect(() => {
    if (!anchorId) return;
    const viewport = document.querySelector<HTMLElement>(VIEWPORT_SELECTOR);
    const group = viewport?.querySelector<HTMLElement>(GROUP_SELECTOR);
    if (!viewport || !group) return;

    // 贴底上限在内容节拍里缓存：scroll 路径只比一次 scrollTop。
    let maxTop = viewport.scrollHeight - viewport.clientHeight;
    /** 跟随权（管贴尾）：新一轮默认在跟随位——发起这一轮之前视口本来就在底部
     *  或被锚点钉着。不能拿"挂载那一刻的位置"当初值：挂载时正文已经在长了，
     *  位置没动也会显得"不在底部"，整轮跟不上（踩过）。 */
    let followed = true;
    /** 用户这一轮表达过滚动意图没有（管钉顶兜底）：一旦表达过，这一轮滚动权归用户 */
    let yielded = false;
    /** 目标消息元素（正在流的那条）：被投影换掉时重新查一次——isConnected 是
     *  廉价属性读，不触发布局；查不到返回 -1，此时不认为有流式增长 */
    let target: HTMLElement | null = null;
    let lastTargetHeight = 0;
    /** 上一次测量的目标消息 id：投影切块会在一轮内换末尾消息，换 id 时目标
     *  高度天然不可比（新块可能比旧块矮/高），必须重建基线，否则一次切块
     *  就会被当成「流式增长」补一次底——运行中插入工具调用时的上下跳即此形。 */
    let lastTargetId = "";
    /** 本次节拍目标消息是否换了 id（投影切块）：换块时基线已重建，但若用户
     *  正在贴底跟随，仍要把新块带来的高度差补到底，不能停在半空。 */
    let targetIdChanged = false;
    /** 最近一次「本轮还在跑」的时刻：贴底模式在收尾那一拍 liveNow 已落下，
     *  但最终布局（过程收起/答案面切换/卡片落地）还要贴回底部。用 1.5s 窗口
     *  区分「刚流式完的收尾」与「空闲时用户手动展开折叠」——后者绝不能跟，
     *  否则展开的历史块会把视口拽到底（e2e 实测 95px 跳）。 */
    let lastLiveAt = 0;
    /** 最近一次滚动事件（框架 smooth 置顶、浏览器 scroll anchoring、用户手势
     *  都算）：钉顶写入只在它静默后做，避免与框架动画互相拉扯。 */
    let lastScrollAt = performance.now();
    let idleSettleTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    /** 跳变留痕（仅 dev）：单次滚动事件位移 ≥24px 说明有一次性跳，记下前后值
     *  与内容高度，排查「回复开始时聊天区上下跳」用 */
    let lastSeenTop = viewport.scrollTop;
    const traceJump = (why: string) => {
      if (process.env.NODE_ENV === "production") return;
      const top = viewport.scrollTop;
      const delta = top - lastSeenTop;
      if (Math.abs(delta) >= 24) {
        reportFrontendWarning(
          `[scroll] ${why} ${Math.round(lastSeenTop)}→${Math.round(top)} (Δ${Math.round(delta)}, h=${viewport.scrollHeight}, ch=${viewport.clientHeight})`,
        );
      }
      lastSeenTop = top;
    };
    const scheduleIdleSettle = () => {
      if (disposed) return;
      if (idleSettleTimer) clearTimeout(idleSettleTimer);
      idleSettleTimer = setTimeout(() => {
        idleSettleTimer = null;
        if (!disposed) settle();
      }, PIN_SCROLL_IDLE_MS);
    };
    const measureTargetHeight = (): number => {
      if (!target?.isConnected) {
        target = viewport.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(targetIdRef.current)}"]`,
        );
      }
      const height = target ? target.getBoundingClientRect().height : -1;
      // 目标换了（投影新切块/新消息）：只重建基线，不与旧块高度比较
      if (targetIdRef.current !== lastTargetId) {
        lastTargetId = targetIdRef.current;
        lastTargetHeight = height > 0 ? height : 0;
        targetIdChanged = true;
      }
      return height;
    };

    /** 用户滚动抑制截止时刻：窗口内贴尾与钉顶都不写位置。
     *  所有手势入口都调 holdFollow（滚轮/触摸/翻页键/拖滚动条），窗口结束的
     *  定时器里按「是否停在底部」决定要不要恢复跟随——滚动过程完全归用户，
     *  停稳后仍保留「向下滚=回底部」的接管语义。 */
    let scrollHoldUntil = 0;
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    const holdFollow = () => {
      followed = false;
      scrollHoldUntil = performance.now() + USER_SCROLL_HOLD_MS;
      if (holdTimer) clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (disposed) return;
        // 上限重新读一次：窗口里内容可能又长了一截，缓存值会误判「已在底部」
        maxTop = viewport.scrollHeight - viewport.clientHeight;
        if (viewport.scrollTop >= maxTop - TOL_PX) {
          if (!followed) noteCount("视口-接管");
          followed = true;
        }
        settle();
      }, USER_SCROLL_HOLD_MS);
    };

    const onScroll = () => {
      const prevTop = lastSeenTop;
      // 用户滚动的每一拍都只对齐跳变基准、不落日志（噪声太大）；留痕只管
      // 程序写入（钉顶/贴尾）那两处
      lastSeenTop = viewport.scrollTop;
      lastScrollAt = performance.now();
      // 贴底上限走缓存：内容高度变化由 group 的 ResizeObserver 在 settle 前
      // 刷新（每帧至多一次）。滚动帧里不再读 scrollHeight——流式时布局每帧
      // 都是脏的，这一读会把整棵子树的布局同步拉到滚动事件里。
      // 缓存最多落后一帧（几 px）：夹取判定与接管判定都带 TOL_PX 容差，
      // 差一帧只会让接管/暂停晚一拍，不会误判到「离底还远」的状态。
      // 内容变矮导致 scrollTop 被夹到新 max：这是重发截断/折叠的收缩信号。
      // 立刻钉顶会把视口再拽一次（上一下、下一下），暂停钉顶让跟随接管。
      if (
        viewport.scrollTop < prevTop - 2 &&
        Math.abs(viewport.scrollTop - maxTop) <= TOL_PX
      ) {
        pinSuppressedUntilRef.current = performance.now() + 1500;
        noteCount("视口-收缩夹取-暂停钉顶");
      }
      // 接管（滚回底部就恢复跟随）只在抑制窗口之外做：窗口内用户正在滚，
      // 刚落到底部就立刻接管的话，下一条 scroll 又会触发一次贴尾补底。
      if (
        performance.now() >= scrollHoldUntil &&
        viewport.scrollTop >= maxTop - TOL_PX
      ) {
        if (!followed) noteCount("视口-接管");
        followed = true;
      }
      // 滚动本身就是"置顶可能已经丢了"的证据（夹取、框架的平滑置顶被中断、
      // 别的组件跳转）：顺势补一次判定——只等内容节拍的话，置顶丢失时若内容
      // 恰好不再变化，这一拍永远不来（实测：破坏后 700ms 没人补回）
      noteCount("视口-滚动补判");
      settle();
    };
    /** 用户滚动意图入口：手势滚动＝整轮交权（钉顶 + 贴尾都停——用户离开
     *  当前轮去读历史了，钉顶继续会把他们拽回来） */
    const yieldToUser = () => {
      if (!yielded) noteCount("视口-让位");
      yielded = true;
      followed = false;
    };
    /** 只让贴尾让位：钉顶继续（顶部锚定模式的核心行为不受手动开合影响） */
    const yieldFollow = () => {
      followed = false;
    };
    const onWheel = (event: WheelEvent) => {
      // 用户手势：探针用来区分"位置是用户滚的"还是"程序写的"
      noteFoldWrite("user");
      // 任意方向都先进抑制窗口：滚动过程里贴尾与钉顶都不写位置。
      holdFollow();
      // 向下滚不交整轮：那是"我要回底部"，钉顶在顶部锚定模式下继续
      // （用户往下滚时锚点顶边为负，钉顶分支的 delta 判定不会写）。
      if (event.deltaY >= 0) return;
      // 滚轮被内层滚动容器吃掉（思考正文/工具输出列表限高后就地滚动）时视口
      // 根本没动，只是列表在滚：不交整轮，钉顶继续。
      if (innerScrollerConsumes(event, viewport)) return;
      yieldToUser();
    };
    const onPointerDown = (event: PointerEvent) => {
      noteFoldWrite("user");
      // 目标就是视口本身 = 点在滚动条或内边距上（拖滚动条）；点消息内容不算
      if (event.target !== viewport) return;
      holdFollow();
      yieldToUser();
    };
    /** 触摸手势：同样算用户动作（探针用来区分"用户滚的"与"程序写的"） */
    const onUserGesture = () => {
      noteFoldWrite("user");
      holdFollow();
      yieldToUser();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(event.key)) return;
      noteFoldWrite("user");
      const target = event.target as Element | null;
      if (target?.closest?.(INTERACTIVE_SELECTOR)) return;
      holdFollow();
      yieldToUser();
    };

    /** 钉顶阶段：垫片还在吃高度（正文还没超过视口）——框架的置顶只在
     *  anchorId 变化那一刻做一次，丢了就整轮不置顶，这里按内容节拍补。
     *  读 style 字符串不触发布局（垫片高度是框架写的内联样式）。
     *  元素缓存复用：垫片在一轮内是同一个节点，逐拍 querySelector 会在
     *  几百条消息的 DOM 上重复扫描；只有断开（换轮/被拆）时才重新查。 */
    let reserve: HTMLElement | null = null;
    const inPinPhase = (): boolean => {
      if (!reserve?.isConnected) {
        reserve = viewport.querySelector<HTMLElement>(
          "[data-aui-top-anchor-reserve]",
        );
      }
      return !!reserve && reserve.style.height !== "0px";
    };

    const settle = () => {
      // 拖拽调宽期间正文每帧 rewrap：逐帧 scrollHeight/scrollTop 读写会与
      // 布局互相踩踏，拖动中跳过内容节拍，松手后 resize-settled 补一次
      if (isResizing()) return;
      span("视口-节拍", settleInner);
    };

    const settleInner = () => {
      // 折叠动画期间挂起：锁内部自己在钉位，管理器不参与，避免同帧对打
      if (performance.now() < suspendedUntil) return;
      // 挂起刚结束：折叠造成的 scrollTop 夹取不应再触发 1.5s 钉顶暂停，
      // 否则位置会停在「用户消息被推下」的状态直到下一轮
      const justResumed = resumeResetPinSuppression;
      if (justResumed) {
        resumeResetPinSuppression = false;
        pinSuppressedUntilRef.current = 0;
        // 挂起期间用户开合折叠块把目标消息撑高了：那是用户动作，不是流式
        // 输出。恢复前先把高度基线对齐到当前值，否则恢复后的第一拍会把它
        // 当成 targetGrew，直接贴一次底——观感就是动画结束后又跳一下。
        if (followed) lastTargetHeight = measureTargetHeight();
      }

      // 两个阶段都不可能动作时直接返回：用户在读历史（手势已让位、也不在
      // 跟随位）与轮结束后是滚动帧的绝大多数，此前这些帧还要读 scrollHeight、
      // 量目标消息高度、扫垫片、查选区——全是入帧的布局/DOM 成本，而结果
      // 必然是"什么都不做"。贴底上限改由 group 的 ResizeObserver 在 settle
      // 之前刷新（见下方 observer），这里不再逐拍读。
      const liveNow = liveRef.current;
      if (liveNow) lastLiveAt = performance.now();
      const recentlyLive =
        bottomAnchor && performance.now() - lastLiveAt < 1500;
      // 用户刚滚过（含窗口期）：这一拍视口完全归用户，钉顶与贴尾都不写。
      // 窗口结束后由 holdFollow 的定时器按位置决定是否恢复。
      const userScrolling = performance.now() < scrollHoldUntil;
      const pinPossible =
        (liveNow || justResumed) && !yielded && !userScrolling;
      // 贴底模式：跟随不要求「本轮还在跑」——收尾那一拍 liveNow 已经落下，
      // 但最终布局（过程收起/答案面切换/卡片落地）还要贴回底部。只认「最近
      // 1.5s 内跑过」的窗口；空闲时用户手动展开历史折叠不跟（followed 会因
      // 折叠滚动协调器让位而 false，这里再加一道时间闸）。
      const followPossible =
        followed && (liveNow || recentlyLive) && !userScrolling;
      if (!pinPossible && !followPossible) return;

      // 划词期间不抢滚动：SelectionToolbar 挂在 document scroll 上，任何
      // 程序化贴尾/钉顶都会让刚弹出的「询问 / 辅助会话」气泡收起。
      if (hasSelectionInViewport(viewport)) {
        noteCount("视口-划词暂停");
        return;
      }

      // 钉顶阶段优先，与贴尾互斥（靠垫片高度分界）：正文短于视口时视口只有
      // 一件事——把用户消息钉在顶部，更早的历史滚出上方、回复在下方展开。
      // 门只认「用户有没有自己滚过」，不认位置：用户正停在底部（followed）时
      // 恰恰最需要这次补钉——框架那次一次性置顶被空窗吃掉就没人再来补，
      // 表现就是"有时顶上去、有时不"（贴尾先接管会让它整轮顶不上去）。
      if (
        pinPossible &&
        performance.now() >= pinSuppressedUntilRef.current &&
        inPinPhase()
      ) {
        // 框架新轮的 smooth 置顶/浏览器 scroll anchoring 正在动：这一拍只
        // 安排静默后补判，不写 scrollTop（两个写入者会互相拉扯 = 上下跳）
        if (performance.now() - lastScrollAt < PIN_SCROLL_IDLE_MS) {
          scheduleIdleSettle();
          return;
        }
        span("视口-钉顶写", () => {
          const anchor = viewport.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(anchorId)}"][data-aui-top-anchor-user]`,
          );
          if (!anchor) return;
          const delta =
            anchor.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top;
          if (delta <= TOL_PX) return; // 负值 = 已在上方（用户在往下读），不抢
          noteFoldWrite("pin");
          viewport.scrollTop += delta;
          traceJump("钉顶写");
          noteCount("视口-钉顶真滚");
        });
        return;
      }

      // 贴尾阶段：正文长过视口之后，每帧把差值补掉，让最新输出留在视野里。
      if (followPossible) {
        // 「正在流的那条消息自己在长」才算流式增长。展开折叠轮、检查点卡出现、
        // 图片加载、折叠收放都会让内容变高，但那不是流式输出：把视口补到底部
        // 会把用户消息顶出视野（"展开折叠轮把用户消息往上推"就是这么来的）。
        // 度量放在真正要用它的分支：钉顶阶段与历史阅读不再逐帧量目标消息。
        const targetHeight = measureTargetHeight();
        const targetGrew =
          lastTargetHeight > 0 && targetHeight > lastTargetHeight + GROW_TOL_PX;
        if (targetHeight > 0) lastTargetHeight = targetHeight;
        if (targetIdChanged) {
          targetIdChanged = false;
          // 贴底跟随中换块：新块高度不可比，但底部仍应贴住
          if (followed && maxTop - viewport.scrollTop > TOL_PX) {
            noteFoldWrite("follow");
            viewport.scrollTop += maxTop - viewport.scrollTop;
          }
        }

        const slack = maxTop - viewport.scrollTop;
        // 钉顶模式只跟「正在流的那条消息自己在长」；贴底模式跟任何增长
        // （收尾布局、卡片、图片都算），用户手势/手动开合已让位。
        if (slack > TOL_PX && (targetGrew || recentlyLive)) {
          noteCount("视口-节拍-有差值");
          span("视口-贴尾写", () => {
            noteFoldWrite("follow");
            viewport.scrollTop += slack;
            traceJump("贴尾写");
          });
        }
        return;
      }

      // 两个阶段都不适用：用户在看历史，或这一轮已结束——视口归用户
    };

    yielders.add(yieldToUser);
    followYielders.add(yieldFollow);
    settlers.add(settle);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    viewport.addEventListener("wheel", onWheel, { passive: true });
    viewport.addEventListener("touchstart", onUserGesture, { passive: true });
    viewport.addEventListener("touchmove", onUserGesture, { passive: true });
    viewport.addEventListener("pointerdown", onPointerDown);
    viewport.addEventListener("keydown", onKeyDown);
    // 内容高度变化时先刷新贴底上限，再跑内容节拍：滚动帧只比缓存的
    // scrollTop，不再读 scrollHeight（流式时每次读都会同步整棵子树布局）。
    // 同时观察视口本身：窗口缩放、终端坞开合、分栏拖拽只改视口高度，
    // 内容 group 尺寸不变——只观察 group 会让 maxTop 无限期过期（接管
    // 判定与收缩夹取都基于它）。
    const observer = new ResizeObserver(() => {
      maxTop = viewport.scrollHeight - viewport.clientHeight;
      settle();
    });
    observer.observe(group);
    observer.observe(viewport);
    // resize 停稳回调同样先刷一次上限再 settle：RO 与停稳事件之间有间隙
    const offSettled = onResizeSettled(() => {
      maxTop = viewport.scrollHeight - viewport.clientHeight;
      settle();
    });
    maxTop = viewport.scrollHeight - viewport.clientHeight;
    settle();
    return () => {
      disposed = true;
      if (idleSettleTimer) clearTimeout(idleSettleTimer);
      if (holdTimer) clearTimeout(holdTimer);
      yielders.delete(yieldToUser);
      followYielders.delete(yieldFollow);
      settlers.delete(settle);
      offSettled();
      viewport.removeEventListener("scroll", onScroll);
      viewport.removeEventListener("wheel", onWheel);
      viewport.removeEventListener("touchstart", onUserGesture);
      viewport.removeEventListener("touchmove", onUserGesture);
      viewport.removeEventListener("pointerdown", onPointerDown);
      viewport.removeEventListener("keydown", onKeyDown);
      observer.disconnect();
    };
  }, [anchorId, bottomAnchor]);

  return null;
};

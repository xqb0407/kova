"use client";

import { cn } from "@/lib/utils";
import {
  AuiIf,
  ThreadPrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type FC,
  type ReactNode,
} from "react";

// Import other components
import { ThreadWelcome } from "./thread-welcome";
import { EmptyInkField } from "./empty-ink-field";
import { Composer } from "./composer";
import { CompactionDataUI } from "./compaction-banner";
import { ModelChangeDataUI } from "./model-change-banner";
import { ImageDataUI } from "@/components/assistant-ui/elements/image-data";
import {
  highlightMessageBySeq,
  highlightMessageBySeqWithoutScroll,
  isMessageInViewport,
} from "./thread-find";
import {
  isIntentFresh,
  peekThreadNavigateIntent,
  takeThreadNavigateIntent,
} from "@/lib/pi/pi-thread-navigate";
import { piSessionIdForThread } from "@/lib/pi/pi-thread-adapter";
import { requestRevealAllMessages } from "@/lib/panels/message-window-store";
import { ThreadViewport } from "./thread-viewport";
import { RenderProbe } from "@/components/debug/render-probe";
import { noteFact } from "@/components/debug/perf-store";
import { useScrollAnchorMode } from "@/lib/settings/scroll-anchor-pref";
import {
  isHistoryLoadingView,
  isNewChatView,
  useDockFlip,
} from "@/components/agent-thread/thread-state";
import {
  resolveThreadFeatures,
  type ThreadFeatures,
  type ThreadPreset,
} from "@/components/agent-thread/thread-features";
import {
  ThreadChrome,
  ThreadFooter,
  ThreadHistorySkeleton,
  ThreadMessageGroup,
} from "@/components/agent-thread/thread-sections";

// base.tsx 的「新对话/有内容」判定仍从这里取，保持原有导入路径不变。
export { isNewChatView, isHistoryLoadingView } from "./thread-state";

/** 事实探针：把当前消息条数上报（渲染耗时要配这个数才读得出含义）。 */
const ThreadSizeProbe: FC = () => {
  const count = useAuiState((s) => s.thread.messages.length);
  noteFact("消息条数", count);
  return null;
};

/**
 * 全局搜索定位意图的消费端（pi-thread-navigate store → thread 层）：
 * 目标消息不在已加载窗时（分页裁掉/历史仍在到达），消息数每变一次就重试
 * 一次；立即命中则滚动+高亮并消费掉意图。订阅收在槽位组件里，不牵动
 * 整棵 Thread。切换会话时 base 已写入意图，这里随新会话挂载接管。
 */
const NavigateIntentSlot: FC = () => {
  const messageCount = useAuiState((s) => s.thread.messages.length);
  const mainThreadId = useAuiState((s) => s.threads.mainThreadId);
  const aui = useAui();
  // 定位后的补锚定时器：消息数变化会让主 effect 反复重建，定时器挂在 ref 上
  // 才不会被下一次 effect 的 cleanup 提前清掉；换会话（mainThreadId 变化）
  // 时统一撤销，避免旧会话的补锚把新会话滚到同 seq 的消息上。
  const reanchorTimersRef = useRef<number[]>([]);
  const reanchorCleanupRef = useRef<(() => void) | null>(null);
  const clearReanchorTimers = useCallback(() => {
    for (const timer of reanchorTimersRef.current) window.clearTimeout(timer);
    reanchorTimersRef.current = [];
    reanchorCleanupRef.current?.();
    reanchorCleanupRef.current = null;
  }, []);
  useEffect(() => clearReanchorTimers, [clearReanchorTimers]);
  useEffect(() => clearReanchorTimers, [mainThreadId, clearReanchorTimers]);

  /** 深链命中后的两次补锚：滚动管理器随后才建立跟随态，可能把刚跳到的
   *  历史位置拉回底部。补锚前校验会话没切走（旧定时器不能把新会话滚到
   *  同 seq 消息上）。落点是否已在视野内只决定「要不要再滚」——高亮无论如何
   *  重放一次：目标在补锚窗口内被重渲会让 Custom Highlight 的 Range 失效。 */
  const scheduleReanchor = useCallback(
    (sessionKey: string, seq: number, query: string) => {
      clearReanchorTimers();
      // 分页/懒挂载会话：全量挂载分多批提交，滚动管理器与布局稳定耗时更长；
      // 补锚覆盖到 3s，避免初次定位被随后一次布局贴底覆盖。
      for (const delay of [250, 700, 1500, 3000]) {
        reanchorTimersRef.current.push(
          window.setTimeout(() => {
            const currentId = aui.threads.getState().mainThreadId;
            const currentKey = piSessionIdForThread(currentId) ?? currentId;
            if (currentKey !== sessionKey) return;
            if (!isMessageInViewport(seq)) {
              // 被管理器拉出去了：滚动 + 高亮一起重放
              highlightMessageBySeq(seq, query);
              return;
            }
            // 落点已正确：只修补高亮（不滚动，用户当口的滚动优先）
            highlightMessageBySeqWithoutScroll(seq, query);
          }, delay),
        );
      }
      // 用户一旦主动滚动/触摸/按键，立即撤销剩余补锚：3s 窗口内不能再把
      // 用户自己滚到的位置拽回深链目标。
      const cancelOnUser = () => clearReanchorTimers();
      const listenerOpts = { passive: true, capture: true } as const;
      window.addEventListener("wheel", cancelOnUser, listenerOpts);
      window.addEventListener("touchstart", cancelOnUser, listenerOpts);
      window.addEventListener("pointerdown", cancelOnUser, listenerOpts);
      window.addEventListener("keydown", cancelOnUser, listenerOpts);
      reanchorCleanupRef.current = () => {
        window.removeEventListener("wheel", cancelOnUser, listenerOpts);
        window.removeEventListener("touchstart", cancelOnUser, listenerOpts);
        window.removeEventListener("pointerdown", cancelOnUser, listenerOpts);
        window.removeEventListener("keydown", cancelOnUser, listenerOpts);
      };
    },
    [aui, clearReanchorTimers],
  );

  useEffect(() => {
    const intent = peekThreadNavigateIntent();
    if (!intent) return;
    // 会话键归一后比对：mainThreadId 对本会话新建的线程恒为 __LOCALID_ 草稿
    // id（见 pi-thread-adapter 命名空间注释），不经 registry 换算会和意图里
    // 的 pi sessionId 永远对不上
    const threadKey = piSessionIdForThread(mainThreadId) ?? mainThreadId;
    // 会话不匹配不消费：意图属于别的目标会话（用户已切走/还没切到）
    if (intent.sessionKey !== threadKey) return;
    // TTL 过期即废弃：目标消息永远到不了（压缩/截断/加载失败）时自愈，
    // 不残留到用户下一次任意切换
    if (!isIntentFresh(intent)) {
      takeThreadNavigateIntent();
      return;
    }
    if (highlightMessageBySeq(intent.seq, intent.query ?? "")) {
      takeThreadNavigateIntent();
      scheduleReanchor(intent.sessionKey, intent.seq, intent.query ?? "");
      return;
    }
    // 目标可能还在窗口之外（切会话只挂最近若干轮，见 message-window）：
    // 请求一次性全量挂载，随后逐帧重试到命中或 5s 兜底。固定几帧不够——
    // 200 轮会话一次挂回几百条消息要跨多个提交，重试早退后 messageCount
    // 不变、effect 不会再被驱动，深链就只挂载不定位。
    // 预算与查找栏（thread-find 的 REVEAL_WAIT_MS）对齐为 10s：分页后全量
    // 揭示要逐页拉服务端旧页，两个入口语义不同，改动时对照。
    requestRevealAllMessages();
    let tries = 0;
    // 分页后全量揭示需要逐页拉服务端旧页，给足 10s（与查找栏对齐）
    const deadline = performance.now() + 10_000;
    let raf = requestAnimationFrame(function retry() {
      if (highlightMessageBySeq(intent.seq, intent.query ?? "")) {
        takeThreadNavigateIntent();
        scheduleReanchor(intent.sessionKey, intent.seq, intent.query ?? "");
        return;
      }
      if (++tries < 600 && performance.now() < deadline) {
        raf = requestAnimationFrame(retry);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [messageCount, mainThreadId, scheduleReanchor]);
  return null;
};

export type ThreadProps = {
  /**
   * main：主对话页全集；panel：副屏（无欢迎页/免责声明/查找）。
   *
   * Thread 只负责铺满宿主容器；页面级 padding（尤其底部安全区）由宿主决定：
   * 主对话有免责声明占位，副屏没有，所以副屏容器自己要留 `pb-*`。
   */
  preset?: ThreadPreset;
  /** 在 preset 上逐项覆盖页面级特性（对象需稳定引用，否则 Thread memo 失效） */
  features?: Partial<ThreadFeatures>;
  /**
   * 替换输入区。不传时按 preset 选 `<Composer preset="side-chat" />` 或
   * `<Composer />`；其他智能体页面可传自定义 composer。
   *
   * 注意引用稳定性：Thread 是 memo 组件，内联新建的 element 会让整棵消息流
   * 随父级重渲染；自定义 composer 请用 useMemo 或模块常量。
   */
  composer?: ReactNode;
};

/**
 * 消息流 + 输入区的组合根（页面级特性由 preset / features 决定）。
 *
 * memo：Base 的任何状态翻转（侧边栏开合、面板开合/全屏动画的冻结位等）都
 * 不再牵连整棵消息列表重渲染——此前每点一次侧边栏，所有消息组件（含
 * CodeMirror 输入框）都同步 reconcile 一遍，是开合卡顿的主因。会话数据经
 * useAuiState 订阅照常驱动更新，不受 memo 影响。
 */
export const Thread = memo(function Thread({
  preset = "main",
  features: featureOverrides,
  composer,
}: ThreadProps = {}) {
  const features = useMemo(
    () => resolveThreadFeatures(preset, featureOverrides),
    [preset, featureOverrides],
  );
  // 滚动锚定模式（设置 → 通用 → 滚动）：顶部锚定 / 贴底跟随
  const scrollAnchor = useScrollAnchorMode();
  const isNewChat = useAuiState(isNewChatView);
  // 会话 id：消息窗口按它重置（切会话先只挂最近若干轮，见 message-window）
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  // 关掉 welcome = 旧 hideWelcome：布局按已有会话处理（composer 贴底、不居中）
  const isEmpty = features.welcome ? isNewChat : false;
  // 新对话 → 贴底那一下的落座动画（FLIP，见 useDockFlip）
  const composerDockRef = useDockFlip(isEmpty);
  // 输入区元素保持引用稳定：preset 是字符串，isEmpty 只在进出空态时翻转。
  const composerNode = useMemo(() => {
    if (composer) return composer;
    return (
      <Composer
        empty={isEmpty}
        preset={preset === "panel" ? "side-chat" : "main"}
      />
    );
  }, [composer, isEmpty, preset]);
  // 空闲时预建热点语言的 Shiki 缓存，消掉流式中首个代码块的高亮停顿。
  // Shiki 模块本身也走空闲动态 import：不占首屏 chunk，等应用壳落定后再拉。
  useEffect(() => {
    const load = () => {
      void import("@/lib/markdown/prewarm-shiki")
        .then((m) => m.prewarmShiki())
        .catch(() => {});
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(load, { timeout: 5000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(load, 1500);
    return () => window.clearTimeout(id);
  }, []);

  return (
    // 渲染耗时自检（仅开发构建）：与右侧面板各挂一个 label，卡顿时看 console 的
    // [perf] 行就能分清贵在消息流还是面板，见 components/debug/render-probe.tsx
    <RenderProbe label="消息流">
      <ThreadSizeProbe />
      <ThreadPrimitive.Root
        className="aui-root aui-thread-root bg-transparent relative @container flex h-full flex-col"
        style={{
          // 外观设置「对话宽度」由 ui-prefs 内联 --chat-width（rem 上限，100% = 平铺）；
          // 回退值是设置页的默认档 52.5rem（840px），改这里即改默认宽度
          ["--thread-max-width" as string]: "var(--chat-width, 52.5rem)",
          // 输入卡族（卡片/队列条/目标条/分享条/编辑框）共用的磨砂底：74% 底色薄纱 +
          // 各自 backdrop-blur（Codex 那一路：白玻璃本身几乎不染色，靠模糊 + 细描边 +
          // 一层软投影把卡片"抬"起来）。
          // 别掺前景色调灰——试过 7%/5.5%，都会把卡片压成一块灰板，不像玻璃。
          // 透过率留在 ~26%：太实（85%）卡下正文透不出来，太透（>45%）正文轮廓
          // 会重新显出来、和输入内容打架。
          ["--composer-bg" as string]:
            "color-mix(in oklab, var(--color-background) 74%, transparent)",
          // 输入卡圆角对齐 agy 的 24px（比外观设置里的 --radius-xl 大一档）；
          // 队列条 / 底栏灰带 / 编辑输入框共用此变量，一起跟着变圆
          ["--composer-radius" as string]: "24px",
          ["--composer-padding" as string]: "8px",
        }}
      >
        {/* 新对话页背景：一块随手可搅的墨，铺满空白会话区（纯装饰、不参与命中）。
            仅空态挂载，发出第一条消息即卸载，静止后自己停帧 */}
        {features.welcome && isEmpty ? <EmptyInkField /> : null}
        {/* 注册 data-compaction 渲染器（自身不可见），横幅随对应 assistant 消息出现 */}
        <CompactionDataUI />
        {/* 全局搜索内容命中的定位+高亮消费端（自身不可见） */}
        {features.navigateIntent ? <NavigateIntentSlot /> : null}
        {/* 注册 data-model-change 渲染器：快照重建的「已切换到 X」分隔线 */}
        <ModelChangeDataUI />
        {/* 「已停止」分隔线不走 data UI 注册：part 只做标记，由
            AssistantMessage 检测后渲染在操作栏下方（见 stopped-marker.tsx） */}
        {/* 注册 data-image 渲染器（同法）：工具产出的图片随消息流内联展示 */}
        <ImageDataUI />

        <ThreadViewport
          // 滚动锚定模式由设置控制（设置 → 通用 → 滚动），默认贴底跟随：
          //   "bottom" 贴底跟随——视口始终跟着最新内容走；框架不插垫片、不做
          //            一次性置顶，折叠开合时视口直接跟着内容高度走。
          //   "top"    顶部锚定——发送后新用户消息钉在视口顶部，更早的历史滚出
          //            上方，回复在其下方流式展开。框架在视口下方插一块垫片
          //            （reserve）顶住锚点，折叠块开合期间靠它守住阅读位置。
          //
          // **key 必须跟着模式走**：turnAnchor 是视口的初始配置，框架在视口挂载
          // 时读一次就冻结（ThreadViewportProvider 用 useState 惰性初始化建视口
          // store），改 prop 不会热更新——只有重挂视口才能换模式。设置一改，
          // key 变 → 视口重挂 → 即时生效，不用重启应用。
          //
          // 重挂代价：滚动位置复位、消息 DOM 重建、视口内组件本地状态回初始值
          // （折叠块开合状态重置）。切换是低频操作。
          //
          // 两种模式下的连带影响（各自判模式，见 promote-top-anchor.tsx /
          // thread-viewport.tsx / viewport-scroll-manager.tsx）：
          //   · bottom：PromoteTopAnchor（发送后抢跑钉顶）、TopAnchorKeeper
          //     （置顶兜底重放）、TopAnchorClampSync（长消息 clamp 登记）空转；
          //     折叠锁没有锚点元素就没有"钉位"，startsPinned 恒为 false，垫片
          //     补偿整段不执行，折叠块在视口上方时才按内容高度差补偿 scrollTop。
          //   · autoScroll 一直开着：框架那条贴底在「top 模式且有活动锚点」
          //     时让位，其余情况（含 bottom）都跟；bottom 下它与
          //     ViewportScrollManager 一起跟，落点相同（都是底部）不打架。
          key={scrollAnchor}
          turnAnchor={scrollAnchor}
          autoScroll
          // autoScroll={false}
          data-slot="aui_thread-viewport"
          className={cn(
            // 消息流禁止横向滚动：超长内容（工具行、composer 工具条等）应在各自层
            // 截断成省略号；overflow-x-clip 兜底，漏网溢出不产生底部滚动条
            // 不加 scroll-smooth：容器级平滑会把 behavior:"auto" 的赋值（回底按钮、
            // 框架内部的落底滚动）也变成动画，连续触发互相打断、看起来像永远追不上；
            // 需要平滑跳转的入口（锚点刻度条、面板定位）自行显式传 "smooth"
            "relative flex flex-1 flex-col overflow-x-clip overflow-y-scroll px-4 pt-4",
            isEmpty && "justify-center",
          )}
        >
          {/* 欢迎页/推荐区都改用父层已算好的 isEmpty 卸载，不再各自 AuiIf 订阅
              一次：推荐区挂在 composer **下方**，它的卸载只要比 isEmpty 晚一次
              提交，贴底那一帧它就还占着位置——输入框先停在「离底还差一截」，
              下一帧推荐区卸掉才落到底（2026-12 实测的「下来一点，然后再到底部」）。
              同一个值 ⇒ 同一次提交，发送瞬间一步到位。 */}
          {features.welcome && isEmpty ? <ThreadWelcome /> : null}
          <AuiIf condition={isHistoryLoadingView}>
            <ThreadHistorySkeleton />
          </AuiIf>

          <ThreadMessageGroup
            empty={isEmpty}
            threadId={threadId}
            features={features}
          />
          <ThreadFooter
            empty={isEmpty}
            features={features}
            composerDockRef={composerDockRef}
            composer={composerNode}
          />
        </ThreadViewport>

        <ThreadChrome empty={isEmpty} features={features} />
      </ThreadPrimitive.Root>
    </RenderProbe>
  );
});

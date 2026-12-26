"use client";

import { Skeleton } from "@/components/ui/skeleton";
import { TypingDots } from "@/components/ui/typing-dots";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { SelectionToolbar } from "@/components/assistant-ui/elements/quote.aui";
import { SelectionToolbarAuxiliary } from "./auxiliary-selection";
import { SelectionToolbarAnnotate } from "./selection-toolbar-annotate";
import { AnnotationDraftPopover } from "./annotation-draft-popover";
import { AnnotationEditPopover } from "./annotation-edit-popover";
import { AnnotationHighlightSync } from "./annotation-highlight";
import {
  SelectionToolbarCopy,
  SelectionToolbarSaveNote,
} from "./selection-toolbar-copy";
import { cn } from "@/lib/utils";
import {
  AuiIf,
  type AssistantState,
  ThreadPrimitive,
  BranchPickerPrimitive,
  useAui,
  useAuiState,
  useThreadViewport,
} from "@assistant-ui/react";
import { ArrowDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type FC,
} from "react";

// Import other components
import { ThreadWelcome } from "./thread-welcome";
import { EmptyInkField } from "./empty-ink-field";
import { ThreadSuggestions } from "./thread-suggestions";
import { Composer } from "./composer";
import {
  SILENT_WAIT_AFTER_SECONDS,
  useSilentSeconds,
  WaitingRow,
} from "./assistant-message";
import { CompactionDataUI, LiveCompactionMarker } from "./compaction-banner";
import { ModelChangeDataUI } from "./model-change-banner";
import { RetryMarker, useRetryState } from "./retry-marker";
import { ImageDataUI } from "@/components/assistant-ui/elements/image-data";
import { BranchPicker } from "./branch-picker";
import { CheckpointTail } from "./checkpoint-card";
import { ShareSelectionToolbar } from "./share/share-selection-bar";
import { ThreadPreviewRail } from "./thread-preview-rail";
import {
  ThreadFind,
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
import { CachedViewportFooter } from "./cached-viewport-footer";
import { DelegationSourceNote } from "./delegation-source-note";
import { RunRecoveryNote } from "./run-recovery-note";
import { TurnTimingRecorder } from "./turn-summary";
import { MessageWindow } from "./message-window";
import { ViewportScrollManager } from "./viewport-scroll-manager";
import { PromoteTopAnchor } from "./promote-top-anchor";
import { RenderProbe } from "@/components/debug/render-probe";
import { noteFact } from "@/components/debug/perf-store";
import { useShareState } from "@/lib/share/share-store";
import { usePiThreadState } from "@/lib/pi/pi-runtime";
import { liveCompactionBannerData } from "@/lib/pi/pi-live-compaction";
import { useT } from "@/lib/i18n";
import { useScrollAnchorMode } from "@/lib/settings/scroll-anchor-pref";

// Startup exposes a loading placeholder thread; treat it as a new chat so
// the composer mounts centered. Loads after startup keep the docked layout.
//
// 「已经聊过」闩锁：按 mainThreadId 记，只增不清。发送首条消息时运行时会
// 重建一次线程快照（消息列表瞬时读空）并触发会话列表 reload（threads.isLoading
// 同时为真），只看快照会把这一刻判回「新对话」——空态布局（composer 居中 +
// 墨底）重新挂上、下一帧再拆掉，观感就是输入框「先下来、弹回居中、又下来」。
// 草稿会话的 id 是新的 __LOCALID_ 且在本会话内不变（只有刷新恢复的线程才与
// 真实会话同 id），所以按 id 记既挡得住发送瞬间的空窗，点「新对话」拿到新
// 草稿 id 时又会正常回到居中。
const dockedThreads = new Set<string>();

export const isNewChatView = (s: AssistantState) => {
  const threadId = s.threads.mainThreadId ?? "";
  if (s.thread.messages.length > 0) {
    dockedThreads.add(threadId);
    return false;
  }
  if (dockedThreads.has(threadId)) return false;
  // 跑到一半的轮一律不是「新对话页」：用户在空态按下发送时，运行时先把
  // draft 清空、消息要晚一拍才乐观上屏——只认消息就会让「居中 + 问候」
  // 多活一帧，那一帧里输入卡因为清空草稿变矮、居中的整块跟着下移一小段，
  // 观感是「先动一下、再往下滑」（2026-12 实测）。isRunning 和清空草稿
  // 同一次提交，所以这里提前贴底，落座动画能从发送前的位置一气滑到底。
  if (s.thread.isRunning) {
    dockedThreads.add(threadId);
    return false;
  }
  // 不再看 `threads.isLoading`（会话列表后台 reload）：长会话冷读时列表接口
  // 排在慢快照后面进管理串行队列，该标志会真 true 一阵，参与判定会把切换
  // 途中的骨架屏顶成新对话页（闪「新对话」的历史病根）。「未加载完」已在
  // usePiThreadStore 源头计入 isLoading（pending 也算加载中），这里无需补位。
  return !s.thread.isLoading;
};

// A switched thread that is still fetching its history: skeleton, not welcome.
// isLoading 在源头（usePiThreadStore）把 pending 也算作加载中，所以「挂载后、
// load 生效前」的空窗不会漏回欢迎页；threads.isLoading（列表 reload）不再
// 参与，骨架屏与新对话按 isLoading 严格二选一，后台刷新不改变主区域语义。
export const isHistoryLoadingView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  s.thread.isLoading &&
  !s.thread.isDisabled;

/**
 * 新对话「落座」：空态（composer 居中、问候 + 推荐区在它周围）切到贴底
 * （composer 落到 footer 末位、推荐区卸载）是一次纯布局切换——`justify-center`、
 * `margin: auto`、`position: sticky` 都不可过渡，同一次提交也是硬跳。这里用
 * FLIP 补上位移的连续性：提交前（渲染期，DOM 还是旧样式）记下位置，提交后在
 * layout effect 里把新位置反向偏回去、再让 WAAPI 把 transform 归零——视觉上是
 * 一段「滑到底」，布局仍是同一次提交完成，不会出现中间停一帧。
 *
 * 同时包进这次位移的还有那一刻冒出来的免责声明（视口外、压缩视口高度）：
 * 量的是切换前后的真实位置差，所以这类同时发生的位移会被一起吸收进这段动画。
 */
function useDockFlip(empty: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const prevEmpty = useRef(empty);
  const beforeTop = useRef<number | null>(null);
  // 上一段动画：连续两次切换（发送后马上点新对话）时先收掉，免得两段 transform
  // 抢同一个属性
  const animRef = useRef<Animation | null>(null);
  if (prevEmpty.current !== empty) {
    prevEmpty.current = empty;
    // 渲染期读旧 DOM 量切换前的位置（此刻新样式还没提交）
    beforeTop.current = ref.current?.getBoundingClientRect().top ?? null;
  }
  useLayoutEffect(() => {
    const before = beforeTop.current;
    beforeTop.current = null;
    const el = ref.current;
    if (before === null || !el) return;
    const dy = before - el.getBoundingClientRect().top;
    // 切会话/重挂时量不到旧位置（null），差几像素也不必做成动画
    if (Math.abs(dy) < 4) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    animRef.current?.cancel();
    animRef.current = el.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }, [empty]);
  return ref;
}

const ThreadHistorySkeleton: FC = () => (
  <div
    data-slot="aui_thread-history-skeleton"
    role="status"
    className="animate-in fade-in fill-mode-both mx-auto flex w-full max-w-(--thread-max-width) flex-col gap-y-6 [animation-delay:150ms] [animation-duration:200ms]"
  >
    <span className="sr-only">Loading conversation</span>
    <Skeleton className="ml-auto h-9 w-2/5 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-11/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-4/5 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-3/5 motion-reduce:animate-none" />
    </div>
    <Skeleton className="ml-auto h-9 w-1/3 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-10/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-2/3 motion-reduce:animate-none" />
    </div>
  </div>
);

/** 回底按钮：只在滚离底部时出现（primitive 到底部会 disabled，靠
 *  disabled:invisible 收起，absolute 定位不占布局）。
 *  轮次运行中，用户向上翻历史时按钮先显示运行态三点——它同时是「下面还在
 *  产出新内容」的信号；悬停/键盘聚焦时淡出三点、让位给下箭头，说明点击
 *  动作（避免用户把「有动画的圆钮」误读成状态指示灯，不知道能点）。
 *  空闲时只有箭头，与旧行为一致。 */
const ThreadScrollToBottom: FC = () => {
  const t = useT();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  // 贴底时按钮本身被 primitive 置灰隐藏，点阵再跑就是纯耗电的隐形动画；
  // 运行态点阵只在「已滚离底部、下面还在产出」这个组合下挂载
  const isAtBottom = useThreadViewport((s) => s.isAtBottom);
  const showRunningDots = isRunning && !isAtBottom;
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip={t("chat.thread.scrollToBottom")}
        variant="outline"
        className="aui-thread-scroll-to-bottom group shadow-md border bg-background hover:bg-accent absolute -top-12 z-10 self-center rounded-full p-0 disabled:invisible"
      >
        <span className="relative grid size-4 place-items-center">
          {showRunningDots ? (
            <TypingDots
              className="col-start-1 row-start-1 text-muted-foreground transition-opacity duration-150 group-hover:opacity-0 group-focus-visible:opacity-0 motion-reduce:transition-none"
            />
          ) : null}
          <ArrowDownIcon
            aria-hidden
            className={cn(
              "col-start-1 row-start-1 size-4 shrink-0 text-foreground transition-opacity duration-150 motion-reduce:transition-none",
              showRunningDots
                ? "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
                : "opacity-100",
            )}
          />
        </span>
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};

/** turn 间隙等待动画：thread 在跑、末条是 user 消息、但 AI 回复消息尚未
 *  创建（新回复首 token 前的空窗）时，消息级 indicator 无处挂载——AI 回复
 *  消息要等首个内容块才创建——这里在列表末尾补点阵动画。
 *  自动压缩进行中由 LiveCompactionMarker 承担状态反馈，这一行让位，避免
 *  「正在压缩上下文…」下面再叠一行「连接中...」。provider 重试倒计时同款
 *  让位（RetryMarker 挂 composer 上方，重试期间同一空窗里二选一）。 */
const ThreadWorkingIndicator: FC = () => {
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const lastRole = useAuiState((s) => s.thread.messages.at(-1)?.role);
  const compaction = usePiThreadState((s) => s.compaction);
  // hook 必须无条件调用（不能进下面的短路条件）
  const retrying = useRetryState() !== null;
  const active =
    lastRole === "user" &&
    isRunning &&
    liveCompactionBannerData(compaction) === null &&
    !retrying;
  // 这条占位覆盖「请求已发、消息未建」的空窗——深度思考端点的 TTFT 常有
  // 20s+，恒定的「连接中」同样读作假死，静默超阈值就升级成中性的等待计时
  const t = useT();
  const silentSeconds = useSilentSeconds(active);
  if (!active) {
    return null;
  }
  return (
    <div
      data-slot="aui-thread-working-indicator"
      // 与回复消息内的等待行/思考触发行同高同左边界（见 WaitingRow 注释）：
      // 这行会被消息级占位原地替换，任何尺寸差都表现为「连接中」上下跳一下
      className="mx-auto flex w-full max-w-(--thread-max-width) items-center px-2"
    >
      <WaitingRow
        note={
          silentSeconds >= SILENT_WAIT_AFTER_SECONDS
            ? t("chat.message.waitingReply", { seconds: silentSeconds })
            : undefined
        }
      />
    </div>
  );
};

/**
 * memo：Base 的任何状态翻转（侧边栏开合、面板开合/全屏动画的冻结位等）都
 * 不再牵连整棵消息列表重渲染——此前每点一次侧边栏，所有消息组件（含
 * CodeMirror 输入框）都同步 reconcile 一遍，是开合卡顿的主因。会话数据经
 * useAuiState 订阅照常驱动更新，不受 memo 影响。
 */
/** 事实探针：把当前消息条数上报（渲染耗时要配这个数才读得出含义）。 */
const ThreadSizeProbe: FC = () => {
  const count = useAuiState((s) => s.thread.messages.length);
  noteFact("消息条数", count);
  return null;
};

/**
 * 分享选择模式下隐藏输入框（豆包同款：底栏是唯一操作条）。订阅放在这个
 * 槽位组件里，不把整棵 Thread 拖进分享状态的重渲染；卸载即隐藏，草稿在
 * runtime 里，退出选择模式后原样回来。
 */
const ComposerSlot: FC<{ empty?: boolean }> = ({ empty = false }) => {
  const selecting = useShareState().mode === "selecting";
  if (selecting) return null;
  return <Composer empty={empty} />;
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
  const clearReanchorTimers = useCallback(() => {
    for (const timer of reanchorTimersRef.current) window.clearTimeout(timer);
    reanchorTimersRef.current = [];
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
      for (const delay of [250, 700]) {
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
    // 预算比查找栏的 2s（thread-find 的 REVEAL_WAIT_MS）长：这里还要容忍
    // 历史仍在从 sidecar 到达；两个入口语义不同，不共用常量，改动时对照。
    requestRevealAllMessages();
    let tries = 0;
    const deadline = performance.now() + 5000;
    let raf = requestAnimationFrame(function retry() {
      if (highlightMessageBySeq(intent.seq, intent.query ?? "")) {
        takeThreadNavigateIntent();
        scheduleReanchor(intent.sessionKey, intent.seq, intent.query ?? "");
        return;
      }
      if (++tries < 300 && performance.now() < deadline) {
        raf = requestAnimationFrame(retry);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [messageCount, mainThreadId, scheduleReanchor]);
  return null;
};

export const Thread = memo(function Thread({
  hideWelcome = false,
}: {
  /** 副屏形态（划词辅助会话）：不渲染欢迎页/推荐，布局按已有会话处理
   *  （composer 贴底、不居中）。空副屏只剩引用预填 + 输入框。 */
  hideWelcome?: boolean;
} = {}) {
  const t = useT();
  // 滚动锚定模式（设置 → 通用 → 滚动）：顶部锚定 / 贴底跟随
  const scrollAnchor = useScrollAnchorMode();
  const isNewChat = useAuiState(isNewChatView);
  // 会话 id：消息窗口按它重置（切会话先只挂最近若干轮，见 message-window）
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const isEmpty = hideWelcome ? false : isNewChat;
  // 新对话 → 贴底那一下的落座动画（FLIP，见 useDockFlip）
  const composerDockRef = useDockFlip(isEmpty);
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
        {isEmpty ? <EmptyInkField /> : null}
        {/* 注册 data-compaction 渲染器（自身不可见），横幅随对应 assistant 消息出现 */}
        <CompactionDataUI />
        {/* 全局搜索内容命中的定位+高亮消费端（自身不可见） */}
        <NavigateIntentSlot />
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
        {isEmpty ? <ThreadWelcome /> : null}
        <AuiIf condition={isHistoryLoadingView}>
          <ThreadHistorySkeleton />
        </AuiIf>

        <div
          data-slot="aui_message-group"
          // 空会话里这个组没有任何可见消息，但它仍是空元素（内有 contents 包装，
          // :empty 不成立），底部的 mb-14 会凭空把问候语和输入卡推开——空态去掉
          className={cn("flex flex-col gap-y-6 empty:hidden", isEmpty ? "mb-0" : "mb-14")}
        >
          {/* 派发来源提示：贴首条用户气泡上方、右侧同一列——与「已并入当前
              回复」提示同位置（用户明确要求）。只由快照 metadata 驱动，不进
              转录与模型上下文。 */}
          <DelegationSourceNote />
          <MessageWindow key={threadId} />
          {/* 自动压缩进行中的实时分隔线：轮前压缩发生在 agent.prompt 之前，
              压缩期间消息流里的进度信号（用户气泡已在 start 帧上屏） */}
          <LiveCompactionMarker />
          {/* 检查点卡兜底尾：仅渲染锚点未知的条目；正常轮次由消息体内的 MessageCheckpoint 挂载 */}
          <CheckpointTail />
          <ThreadWorkingIndicator />
          {/* 发送后的临时顶部锚点 target：气泡上屏那一帧让框架立刻建垫片
              并直接钉到顶部（见 promote-top-anchor.tsx） */}
          <PromoteTopAnchor />
          {/* 直播轮耗时打点（渲染 null），见 turn-summary.tsx */}
          <TurnTimingRecorder />
          {/* 视口滚动管理器（渲染 null）：锚点兜底重放 + 流式贴尾跟随。
              空窗会吃掉框架的一次性置顶，由它补回；正文长过视口后由它接管
              贴尾，见 viewport-scroll-manager.tsx */}
          <ViewportScrollManager />
        </div>
{/*  bg-[color-mix(in_oklab,var(--muted)_55%,var(--background))] */}
        <CachedViewportFooter
          className={cn(
            "aui-thread-viewport-footer relative z-10 mx-auto flex w-full max-w-(--thread-max-width) flex-col gap-4 overflow-visible",
            // 对话页底栏不留 pb：输入卡就是底栏最后一项，任何透明留白都会
            // 让滚过去的消息从卡下沿露出一条。新对话页保留呼吸位
            !isEmpty
              ? "sticky bottom-0 mt-auto rounded-t-(--composer-radius)"
              : "pb-1 md:pb-1",
          )}
        >
          <ThreadScrollToBottom />
          {/* provider 重试倒计时（composer 上方锚定，方案 A 2026-11-13）：原挂消息流尾
              会随最后一条消息位置浮动——首轮重试在用户气泡下方、轮中重试在 AI 气泡
              下方，同一重试周期里两处接力跳动。锚进 footer 后位置恒定（与排队条
              同区），气泡内的加载行在重试期间照旧让位（见 AssistantWorkingIndicator） */}
          {/* 崩溃恢复：贴 composer 上方（与重试/排队条同区），手动模式点「继续」，
              auto 模式只做短暂提示；user_stop 不产生 pendingRun，不会出现。 */}
          <RunRecoveryNote />
          <RetryMarker />
          {/* 分享选择模式：composer 上方的全选/生成分享条（空闲时渲染 null） */}
          <ShareSelectionToolbar />
          {/* 空态的输入卡外面多一层量尺（落座动画用，见 useDockFlip）：布局
              上只是一个满宽块，footer 的 gap-4 间距不变 */}
          <div ref={composerDockRef} className="w-full">
            <ComposerSlot empty={isEmpty} />
          </div>
          {isEmpty ? (
            // 推荐常驻（不随 composer 为空/非空起落）：它是"接下来还能做什么"的
            // 入口，填入提示词后仍要能换个案例；离开新对话页时整块让位
            // 占位高度不再由这里兜底：推荐区自身恒定占位（分类行 + 列表满高），
            // 点选/收起不会改变这块的高度
            <div className="aui-thread-welcome-suggestions-shell">
              <ThreadSuggestions />
            </div>
          ) : null}
          {/* AI 生成内容免责声明已移出视口（见下方 </ThreadViewport> 之后）：
              它原来挂在 sticky footer 里，footer 透明，消息滚过去会从输入卡
              下沿和声明行之间透出来；铺底色又会在壁纸/主题下切出色块。
              移到视口外只占自己的高度，不再压在任何滚动内容上。 */}
        </CachedViewportFooter>
      </ThreadViewport>

      {/* AI 生成内容免责声明：仅对话页显示（贴 composer 正下方；新对话页
          还没有生成内容，不出现）。放在滚动视口之外——它不盖消息，消息也
          不会从它后面透出来；宽度与底栏同一口径。
          副屏形态不渲染（用户要求：底栏保持干净） */}
      {!hideWelcome && !isEmpty && (
        <p
          data-slot="ai-disclaimer"
          className="mx-auto w-full max-w-(--thread-max-width) px-4 pt-2 pb-1 text-center text-xs text-muted-foreground"
        >
          {t("chat.disclaimer")}
        </p>
      )}

      {/* 会话锚点定位：左侧刻度条，一轮对话一个刻度，悬停预览、点击跳转（内容溢出时出现） */}
      <ThreadPreviewRail />

      {/* Ctrl/Cmd+F：当前会话正文搜索 + 结果目录，跳转时高亮命中词。
          监听挂在 document 上，主/副两个 Thread 会各挂一份——副屏不渲染，
          避免 Cmd+F 同时打开两份搜索（副屏面板窄，搜索价值也低） */}
      {hideWelcome ? null : <ThreadFind />}

      <SelectionToolbar>
        <SelectionToolbarAnnotate />
        <SelectionToolbarAuxiliary />
        <SelectionToolbarSaveNote />
        <SelectionToolbarCopy />
      </SelectionToolbar>

      {/* 划词注释：评论弹层（图2）+ 角标点击编辑弹层 + 草稿高亮同步 */}
      <AnnotationDraftPopover />
      <AnnotationEditPopover />
      <AnnotationHighlightSync />
    </ThreadPrimitive.Root>
    </RenderProbe>
  );
});
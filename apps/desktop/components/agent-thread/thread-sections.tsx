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
  ThreadPrimitive,
  useAuiState,
  useThreadViewport,
} from "@assistant-ui/react";
import { ArrowDownIcon } from "lucide-react";
import type { FC, ReactNode, RefObject } from "react";
import { ThreadSuggestions } from "./thread-suggestions";
import {
  SILENT_WAIT_AFTER_SECONDS,
  useSilentSeconds,
  WaitingRow,
} from "./assistant-message";
import { LiveCompactionMarker } from "./compaction-banner";
import { RetryMarker, useRetryState } from "./retry-marker";
import { CheckpointTail } from "./checkpoint-card";
import { ShareSelectionToolbar } from "./share/share-selection-bar";
import { ThreadPreviewRail } from "./thread-preview-rail";
import { ThreadFind } from "./thread-find";
import { CachedViewportFooter } from "./cached-viewport-footer";
import { DelegationSourceNote } from "./delegation-source-note";
import { RunRecoveryNote } from "./run-recovery-note";
import { TurnTimingRecorder } from "./turn-summary";
import { MessageWindow } from "./message-window";
import { ViewportScrollManager } from "./viewport-scroll-manager";
import { PromoteTopAnchor } from "./promote-top-anchor";
import { useShareState } from "@/lib/share/share-store";
import { usePiThreadState } from "@/lib/pi/pi-runtime";
import { useModelGateState } from "@/lib/pi/pi-model-gate-state";
import { liveCompactionBannerData } from "@/lib/pi/pi-live-compaction";
import { useT } from "@/lib/i18n";
import type { ThreadFeatures } from "./thread-features";

export const ThreadHistorySkeleton: FC = () => (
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
const ThreadWorkingIndicator: FC<{ retryMarkerEnabled: boolean }> = ({
  retryMarkerEnabled,
}) => {
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const lastRole = useAuiState((s) => s.thread.messages.at(-1)?.role);
  const compaction = usePiThreadState((s) => s.compaction);
  const threadId = usePiThreadState((s) => s.threadId);
  const modelGate = useModelGateState(threadId);
  // hook 必须无条件调用（不能进下面的短路条件）；只有重试提示真的会渲染时，
  // 等待行才让位——否则 recovery 关闭的宿主会既没有重试行也没有等待动画
  const retryState = useRetryState();
  const retrying = retryMarkerEnabled && retryState !== null;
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
          modelGate?.queued
            ? modelGate.position !== null && modelGate.position !== undefined
              ? t("chat.message.waitingModelSlot", { position: modelGate.position })
              : t("chat.message.waitingModelSlotUnknown")
            : silentSeconds >= SILENT_WAIT_AFTER_SECONDS
              ? t("chat.message.waitingReply", { seconds: silentSeconds })
              : undefined
        }
      />
    </div>
  );
};

/**
 * 分享选择模式下隐藏输入框（豆包同款：底栏是唯一操作条）。订阅放在这个
 * 槽位组件里，不把整棵 Thread 拖进分享状态的重渲染；卸载即隐藏，草稿在
 * runtime 里，退出选择模式后原样回来。
 */
const ComposerSlot: FC<{ composer: ReactNode }> = ({ composer }) => {
  const selecting = useShareState().mode === "selecting";
  if (selecting) return null;
  return <>{composer}</>;
};

/** 消息流主体：派发来源提示、窗口化消息列表、压缩/检查点尾、等待行与滚动管理器。 */
export const ThreadMessageGroup: FC<{
  empty: boolean;
  threadId: string;
  features: ThreadFeatures;
}> = ({ empty, threadId, features }) => {
  return (
    <div
      data-slot="aui_message-group"
      // 空会话里这个组没有任何可见消息，但它仍是空元素（内有 contents 包装，
      // :empty 不成立），底部的 mb-14 会凭空把问候语和输入卡推开——空态去掉
      className={cn("flex flex-col gap-y-6 empty:hidden", empty ? "mb-0" : "mb-14")}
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
      {features.workingIndicator ? (
        <ThreadWorkingIndicator retryMarkerEnabled={features.recovery} />
      ) : null}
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
  );
};

/** 视口 footer：回底、恢复/重试提示、分享条、输入卡与推荐区。 */
export const ThreadFooter: FC<{
  empty: boolean;
  features: ThreadFeatures;
  composerDockRef: RefObject<HTMLDivElement | null>;
  composer: ReactNode;
}> = ({ empty, features, composerDockRef, composer }) => {
  return (
    <CachedViewportFooter
      className={cn(
        "aui-thread-viewport-footer relative z-10 mx-auto flex w-full max-w-(--thread-max-width) flex-col gap-4 overflow-visible",
        // 对话页底栏不留 pb：输入卡就是底栏最后一项，任何透明留白都会
        // 让滚过去的消息从卡下沿露出一条。新对话页保留呼吸位
        !empty
          ? "sticky bottom-0 mt-auto rounded-t-(--composer-radius)"
          : "pb-1 md:pb-1",
      )}
    >
      {features.scrollToBottom ? <ThreadScrollToBottom /> : null}
      {/* provider 重试倒计时（composer 上方锚定，方案 A 2026-11-13）：原挂消息流尾
          会随最后一条消息位置浮动——首轮重试在用户气泡下方、轮中重试在 AI 气泡
          下方，同一重试周期里两处接力跳动。锚进 footer 后位置恒定（与排队条
          同区），气泡内的加载行在重试期间照旧让位（见 AssistantWorkingIndicator） */}
      {/* 崩溃恢复：贴 composer 上方（与重试/排队条同区），手动模式点「继续」，
          auto 模式只做短暂提示；user_stop 不产生 pendingRun，不会出现。 */}
      {features.recovery ? (
        <>
          <RunRecoveryNote />
          <RetryMarker />
        </>
      ) : null}
      {/* 分享选择模式：composer 上方的全选/生成分享条（空闲时渲染 null） */}
      {features.shareBar ? <ShareSelectionToolbar /> : null}
      {/* 空态的输入卡外面多一层量尺（落座动画用，见 useDockFlip）：布局
          上只是一个满宽块，footer 的 gap-4 间距不变 */}
      <div ref={composerDockRef} className="w-full">
        <ComposerSlot composer={composer} />
      </div>
      {empty ? (
        // 推荐常驻（不随 composer 为空/非空起落）：它是"接下来还能做什么"的
        // 入口，填入提示词后仍要能换个案例；离开新对话页时整块让位
        // 占位高度不再由这里兜底：推荐区自身恒定占位（分类行 + 列表满高），
        // 点选/收起不会改变这块的高度
        <div className="aui-thread-welcome-suggestions-shell">
          <ThreadSuggestions />
        </div>
      ) : null}
      {/* AI 生成内容免责声明已移出视口（见 ThreadChrome）：
          它原来挂在 sticky footer 里，footer 透明，消息滚过去会从输入卡
          下沿和声明行之间透出来；铺底色又会在壁纸/主题下切出色块。
          移到视口外只占自己的高度，不再压在任何滚动内容上。 */}
    </CachedViewportFooter>
  );
};

/** 视口外的页面装饰：免责声明、刻度条、会话内查找、划词工具条与注释弹层。 */
export const ThreadChrome: FC<{
  empty: boolean;
  features: ThreadFeatures;
}> = ({ empty, features }) => {
  const t = useT();
  return (
    <>
      {/* AI 生成内容免责声明：仅对话页显示（贴 composer 正下方；新对话页
          还没有生成内容，不出现）。放在滚动视口之外——它不盖消息，消息也
          不会从它后面透出来；宽度与底栏同一口径。
          副屏形态不渲染（用户要求：底栏保持干净） */}
      {features.disclaimer && !empty ? (
        <p
          data-slot="ai-disclaimer"
          className="mx-auto w-full max-w-(--thread-max-width) px-4 pt-2 pb-1 text-center text-xs text-muted-foreground"
        >
          {t("chat.disclaimer")}
        </p>
      ) : null}

      {/* 会话锚点定位：左侧刻度条，一轮对话一个刻度，悬停预览、点击跳转（内容溢出时出现） */}
      {features.previewRail ? <ThreadPreviewRail /> : null}

      {/* Ctrl/Cmd+F：当前会话正文搜索 + 结果目录，跳转时高亮命中词。
          监听挂在 document 上，主/副两个 Thread 会各挂一份——副屏不渲染，
          避免 Cmd+F 同时打开两份搜索（副屏面板窄，搜索价值也低） */}
      {features.find ? <ThreadFind /> : null}

      {features.selectionToolbar ? (
        <>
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
        </>
      ) : null}
    </>
  );
};

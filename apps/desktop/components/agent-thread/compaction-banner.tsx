"use client";

import { makeAssistantDataUI, useAuiState } from "@assistant-ui/react";
import { type FC, type ReactNode, useEffect, useState } from "react";
import {
  ArchiveRestoreIcon,
  ArrowRightLeftIcon,
  Loader2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { fmtTokens } from "@/lib/model/model-format";
import { usePiThreadState } from "@/lib/pi/pi-runtime";
import {
  liveCompactionBannerData,
  type CompactionBannerData,
} from "@/lib/pi/pi-live-compaction";
import {
  clearManualCompactionMarker,
  compactionTakenOver,
  useManualCompactionMarker,
} from "@/lib/pi/pi-compaction-marker";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS } from "@/lib/motion/fold";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import { ToolRow } from "@/components/assistant-ui/elements/tool-row.aui";
import { useT } from "@/lib/i18n";
import { Marker, MarkerContent, MarkerIcon } from "../ui/marker";

/**
 * 上下文压缩状态行（会话流中部，工具行同款左对齐扁平行）。三条呈现路径共用
 * 这里的渲染：
 * - 自动压缩（阈值/溢出）：进行中由 LiveCompactionBanner 直接读
 *   state.compaction（sidecar 的 compaction_start/end 线程事件）渲染在本轮
 *   过程面里；完成态由检查点行在快照/历史重建时接管（同一个 data-compaction
 *   part，投影侧并入所在 assistant 消息的内容流）。
 * - 刷新/重进会话：转录里的 compactionSummary 检查点行由投影重建为
 *   data-compaction part（messageProjection），落在它发生位置的那条 assistant
 *   消息内容流里。
 * - 手动压缩（context 弹层）：不走消息流，用 ManualCompactionTail 即时渲染
 *   在列表尾部并持续显示；检查点行被快照/历史重建进消息流后由状态行接管、
 *   marker 退役（见 ManualCompactionTailAfter 的接管检测）。
 * 消息流里只保留状态行；summary 不在这里渲染——由右侧面板「活动」
 * 标签的「压缩摘要」小节汇总展示（agent-panel/compaction-section.tsx）。
 */

type CompactionData = CompactionBannerData;

export function CompactionBanner({ data }: { data: CompactionData }) {
  // 兼容缺省：无 phase 视为完成态
  const phase = data.phase ?? "complete";
  if (phase === "start") {
    return (
      <ToolRow
        label="正在压缩上下文…"
        icon={<Loader2Icon className="size-4 shrink-0 animate-spin" />}
        showMeta={false}
      />
    );
  }
  if (phase === "failed") {
    return (
      <ToolRow
        label="自动压缩未成功，按现有上下文继续"
        icon={<TriangleAlertIcon className="size-4 shrink-0" />}
        showMeta={false}
      />
    );
  }
  // 交接卡：同一 data-compaction 载荷（details.strategy=handoff），文案与展开
  // 行为都换成「从上一会话交接」；不是压缩状态行
  if (data.strategy === "handoff") {
    return <HandoffBanner data={data} />;
  }
  const details = [
    typeof data.generation === "number" ? `第 ${data.generation} 代` : null,
    typeof data.tokensBefore === "number"
      ? `压缩前 ${fmtTokens(data.tokensBefore)} tokens`
      : null,
    data.summarized === false
      ? "摘要失败，已保留最近对话"
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <ToolRow
      label="上下文已压缩"
      icon={<ArchiveRestoreIcon className="size-4 shrink-0" />}
      primary={details || undefined}
      showMeta={false}
    />
  );
}

/**
 * 交接卡：新会话的初始上下文来自上一会话。摘要默认收起，点开看全文；
 * 与压缩分隔线共用 data-compaction 注册位（strategy=handoff 分流）。
 */
const HandoffBanner: FC<{ data: CompactionData }> = ({ data }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  const title = data.handoffFrom?.title;
  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        if (!allowToggle()) return;
        setOpen(next);
      }}
    >
      <Marker variant="separator">
        <MarkerIcon>
          <ArrowRightLeftIcon className="size-3.5 shrink-0" />
        </MarkerIcon>
        <MarkerContent>
          {title
            ? t("chat.handoff.bannerLabel", { title })
            : t("chat.handoff.bannerLabelGeneric")}
        </MarkerContent>
        {data.summary ? (
          <CollapsibleTrigger className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer text-xs underline underline-offset-3">
            {open
              ? t("chat.handoff.hideSummary")
              : t("chat.handoff.showSummary")}
          </CollapsibleTrigger>
        ) : null}
      </Marker>
      {data.summary ? (
        <CollapsibleContent>
          <div className="border-border/60 bg-muted/20 mt-2 rounded-lg border px-3 py-2 text-sm">
            <MarkdownText text={data.summary} />
          </div>
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
};

export const CompactionDataUI = makeAssistantDataUI<CompactionData>({
  name: "compaction",
  render: CompactionBanner,
});

/**
 * 自动压缩进行中且本条消息就是最后一条 assistant：过程面要靠它决定「哪怕
 * 没有过程零件，也得把面板挂出来」。状态行属于这一轮的过程记录，答案面在
 * 折叠面板之外，挂在那儿就会露在线外（2026-12 实测反馈）。
 */
export function useLiveCompactionOnLastMessage(): boolean {
  const compaction = usePiThreadState((s) => s.compaction);
  const isLastMessage = useAuiState(
    (s) => s.message.index === s.thread.messages.length - 1,
  );
  return isLastMessage && liveCompactionBannerData(compaction) !== null;
}

/**
 * 自动压缩进行中的实时状态行（见 AssistantMessage 的挂载：只在过程面 / 整条
 * 渲染的内容流里，和工具行走同一套间距）。
 *
 * 仍必须挂在**消息体内**：turnAnchor="top" 的顶锚垫片由框架插在消息根之后
 * （`target.after(reserve)`），挂在 Messages 之后的同级节点会被整块垫片顶到
 * 视口底部——压缩期间回复还没开始流，垫片几乎占满一屏，状态行就孤零零贴在
 * 屏幕最下方，离「连接中」一屏远。
 */
export const LiveCompactionBanner: FC = () => {
  const compaction = usePiThreadState((s) => s.compaction);
  const isLastMessage = useAuiState(
    (s) => s.message.index === s.thread.messages.length - 1,
  );
  const data = liveCompactionBannerData(compaction);
  if (!data || !isLastMessage) return null;
  return <CompactionBanner data={data} />;
};

/**
 * 自动压缩进行中的实时分隔线（流尾兜底，Messages 之后）。状态载荷与判定见
 * lib/pi/pi-live-compaction.ts；这里只负责挂载渲染。
 * 手动压缩有自己的锚点 marker（ManualCompactionTailAfter），判定侧已按
 * reason 排除，避免同一次压缩渲染两次。
 *
 * 最后一条是 assistant 时让位给消息体内的 LiveCompactionBanner（顶锚垫片
 * 会把这边的同级节点顶到视口底部，见上）；只剩「最后一条是 user」的窗口
 * （assistant 占位消息还没挂上、也没有垫片）才由这里渲染。
 */
export const LiveCompactionMarker: FC = () => {
  const compaction = usePiThreadState((s) => s.compaction);
  const hostedInMessage = useAuiState(
    (s) => s.thread.messages.at(-1)?.role === "assistant",
  );
  const data = liveCompactionBannerData(compaction);
  if (!data || hostedInMessage) return null;
  return (
    // -mt-3 抵消消息组 gap-y-6 的一部分：实时 marker 是 Messages 之后的独立
    // flex 子项，不像手动 marker 嵌在消息体内；不抵消会比手动线多出 24px 空档
    <div className="mx-auto w-full max-w-(--thread-max-width) px-2 -mt-3 mb-2">
      <CompactionBanner data={data} />
    </div>
  );
};

/**
 * 手动压缩的即时分隔线：marker 按 anchorIndex 钉在压缩发生时那条消息之后
 * （压缩发生在空闲边界，「其前全部已压缩」语义天然属于打点时刻的尾部），
 * 持续显示且位置固定——后续新消息排在它下面；锚点消息若被回滚删掉则兜底
 * 回到列表尾部。检查点行被快照/历史重建进消息流后由分隔线接管（见
 * compactionTakenOver），marker 就地退役。
 * 挂点由 ThreadPrimitive.Messages 的渲染回调提供（见 thread.tsx），
 * 与消息同处消息流内部，间距与宽度跟消息一致。
 */
export const ManualCompactionTailAfter: FC<{
  messageId: string;
  children: ReactNode;
}> = ({ messageId, children }) => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const marker = useManualCompactionMarker(threadId ?? undefined);
  // 该消息是否就是分隔线的挂载点：优先锚点消息；锚点已被回滚删掉时兜底尾部
  const showHere = useAuiState((s) => {
    if (!marker) return false;
    const anchor = s.thread.messages[marker.anchorIndex - 1];
    return anchor
      ? anchor.id === messageId
      : s.thread.messages.at(-1)?.id === messageId;
  });
  // 流内分隔线已接管 → 不再渲染 marker，并从 store 退役（幂等，多实例并发清无害）
  const takenOver = useAuiState((s) =>
    marker ? compactionTakenOver(s.thread.messages, marker) : false,
  );
  useEffect(() => {
    if (takenOver && threadId) clearManualCompactionMarker(threadId);
  }, [takenOver, threadId]);
  if (!marker || !showHere || takenOver) return <>{children}</>;
  return (
    <>
      {children}
      <div className="mx-auto w-full max-w-(--thread-max-width) px-2 my-2">
        <CompactionBanner data={marker.data} />
      </div>
    </>
  );
};

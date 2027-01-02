"use client";

import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { ArrowUpIcon } from "lucide-react";
import type { FC } from "react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import { useModelGate } from "@/lib/pi/pi-model-gate";
import { useRunningBgTaskCount } from "@/lib/pi/pi-bg-tasks";
import { useSubagentSessionSummary } from "@/lib/subagent/subagent-runs";
import { useMissingLibraryRefs } from "@/lib/workspace/library-ref-guard";
import { usePiQueue } from "@/lib/pi/pi-runtime";
import { withoutInternalReportEntries } from "@/lib/pi/queue-rows";
import { blockSendIfQueueFull } from "@/lib/pi/pi-queue-limit";
import { useChatAnnotations } from "@/lib/composer/use-chat-annotations";
import { sendAnnotationsOnly } from "@/components/agent-thread/composer-annotations-send";

/** 发送/停止/撤队共用按钮（单按钮四态，同一槽位，方块⇄箭头随输入切换）：
 *  - 空闲且模型不可用：↑ 禁用（悬停说明原因，见 pi-model-gate）；
 *  - 空闲：↑ 发送（库原生 Send，沿用其禁用谓词）；
 *  - 运行中输入为空：■ 停止生成——**永远**是停止，不再按队列是否非空改语义。
 *    停止 = 中止本轮；排队项保留并暂停自动派发（sidecar 收尾置
 *    pauseReason="stopped"，见 usePiRuntime.onCancel），用户
 *    点队列条的「继续排队发送」再派发。这里不再兼职「删除最近入队的消息」：队列
 *    非空时把 ■ 变成删除键，用户按"暂停"只会把排队消息悄悄丢掉、还得
 *    再点一次才真停（2026-10-05 反馈）；丢弃单条走队列条上的 ✕（逐项
 *    删除），语义各自单一；
 *  - 运行中输入有内容：↑ 点击=进发送队列（sidecar 当前轮结束后自动执行），
 *    ⌥/Alt+点击=并入当前轮（steer：注入活跃轮，不排队不中止）；
 *    键盘 Enter/⌘Enter 同提交语义，Shift+⌘/Ctrl+Enter=并入。
 *  运行中走手动 aui.composer.send({ steer }) 绕开 ComposerPrimitive.Send 的
 *  isRunning 禁用谓词；车道必须显式传（core 默认运行中并入当前轮，本应用
 *  语义相反：普通发送=排队，Alt/Shift+⌘Enter=并入） */
export const AdaptiveSendButton: FC<{
  blocked?: boolean;
  /** 草稿里有划词注释时是否允许「仅注释」发送（由 ComposerFeatures 控制） */
  allowAnnotations?: boolean;
  /** 是否启用资料库失效引用守卫（input.missingRefs） */
  allowMissingRefs?: boolean;
}> = ({
  blocked = false,
  allowAnnotations = true,
  allowMissingRefs = true,
}) => {
  const aui = useAui();
  const t = useT();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const canSend = useAuiState((s) => s.composer.canSend);
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const annotations = useChatAnnotations(threadId);
  const hasAnnotations = allowAnnotations && annotations.length > 0;
  const gate = useModelGate();
  const noModel = !gate.usable;
  const gateHint = gate.hint;
  // bash 自动/显式转后台的任务（输入框上方「后台」胶囊的台账）：Stop 当前轮不会杀它们
  const runningBgTasks = useRunningBgTaskCount(threadId);
  // detached 子代理按会话计数（胶囊同源的会话索引）：别的会话的后台任务
  // 不算进本会话的停止提示
  const subSummary = useSubagentSessionSummary(threadId);
  // 资料库引用失效守卫：有失效引用（上方琥珀条）就拦下点击，bar 里一键移除
  const missingRefs = useMissingLibraryRefs(threadId);
  const hasMissingRefs = allowMissingRefs && missingRefs.length > 0;
  // 改动（4a）：队列数据源换 react-pi state.queue（条目 id = 真实 reqId）
  const { queue } = usePiQueue();
  const queueItems = queue.followUp;
  const visibleQueueCount = withoutInternalReportEntries(queueItems).length;
  // 内部自动续轮报告不作为用户排队消息展示
  const hasVisibleQueue = visibleQueueCount > 0;

  // 优化进行中（在遮罩之下仍渲染禁用态，透模糊可辨）：任何状态下都不发送
  if (blocked) {
    return (
      <span tabIndex={-1} className="inline-flex">
        <button
          type="button"
          disabled
          aria-label={t("chat.composer.optimizingAria")}
          className="aui-composer-send inline-flex size-7 items-center justify-center rounded-xl bg-foreground/[0.06]"
        >
          <ArrowUpIcon className="aui-composer-send-icon size-4 text-muted-foreground" />
        </button>
      </span>
    );
  }
  // 运行中且正文为空：停止键常驻；挂了划词注释时在旁边再给一个「仅注释」
  // 发送键（普通点击排队、Alt 并入）——注释不是正文，不能因为空输入就把发送
  // 入口撤掉，也不能因为要发送就把停止键换走
  const stopButton = (
    // onClickCapture：停止按钮只停当前回复，后台任务（detached 子代理与
    // bash 后台命令）不受影响。点下去时若还有在跑的，提示用户去对应入口停止
    // （bash 与子智能体都在输入框上方的「后台」胶囊）——capture 阶段触发，
    // 不干扰 Cancel 自身的停止逻辑（asChild 的事件合并不参与）
    <span
      className="inline-flex"
      onClickCapture={() => {
        const count = subSummary.detachedRunning + runningBgTasks;
        if (count > 0) {
          // 短提示走顶部居中的 message：右下角 notice 会压住右侧子智能体
          // 面板的 Composer
          toast.message(
            t("chat.composer.stopBackgroundInline", { count }),
          );
        }
      }}
    >
      <ComposerPrimitive.Cancel asChild>
        <TooltipIconButton
          tooltip={
            hasVisibleQueue
              ? t("chat.composer.stopWithQueue")
              : t("chat.composer.stop")
          }
          side="bottom"
          type="button"
          variant="default"
          size="icon"
          className="aui-composer-cancel size-7 rounded-full bg-primary! hover:bg-primary/85"
          aria-label={t("chat.composer.stop")}
        >
          {/* 停止符：圆角小方块，用 primary-foreground（深色主题下 primary 是浅色，
              bg-white 会直接溶进按钮里）；不用 size-3 的直角块——在 28px 圆里太满 */}
          <div className="bg-primary-foreground size-2.5 rounded-[2px]" />
        </TooltipIconButton>
      </ComposerPrimitive.Cancel>
    </span>
  );
  if (isRunning && !canSend) {
    if (!hasAnnotations) return stopButton;
    return (
      <span className="inline-flex items-center gap-1.5">
        {stopButton}
        <TooltipIconButton
          tooltip={t("chat.composer.sendQueued")}
          side="bottom"
          type="button"
          variant="default"
          size="icon"
          className="aui-composer-send size-7 rounded-full bg-primary!"
          aria-label={t("chat.composer.send")}
          onClick={(e) => {
            // 资料库引用失效守卫：有失效引用就不发（与 Enter 路径同一口径）
            if (hasMissingRefs) {
              toast.error(t("chat.composer.staleRef"));
              return;
            }
            // 空正文仅划词注释：composer.send 会被库 canSend 拦下，走 thread.append
            // + runConfig 显式车道；Alt 并入当前轮（steer）、普通点击排队（followUp）
            if (e.altKey) {
              sendAnnotationsOnly(aui, "steer");
              return;
            }
            if (blockSendIfQueueFull(true, visibleQueueCount)) {
              return;
            }
            sendAnnotationsOnly(aui, "followUp");
          }}
        >
          <ArrowUpIcon className="size-4 text-primary-foreground!" />
        </TooltipIconButton>
      </span>
    );
  }
  if (isRunning) {
    return (
      <TooltipIconButton
        tooltip={t("chat.composer.sendQueued")}
        side="bottom"
        type="button"
        variant="default"
        size="icon"
        className="aui-composer-send size-7 rounded-full bg-primary!"
        aria-label={t("chat.composer.send")}
        onClick={(e) => {
          // 资料库引用失效守卫：有失效引用就不发（与 Enter 路径同一口径）
          if (hasMissingRefs) {
            toast.error(t("chat.composer.staleRef"));
            return;
          }
          // 显式车道（steer 选项）：store 暴露 queue adapter 后，不带选项的
          // 运行中发送会被 core 默认并入当前轮（message.steer ?? isRunning），
          // 排队语义必须显式声明 followUp 才能进队列、出排队条
          if (e.altKey && threadId) {
            // 显式 steer 车道（v3.1 清理：并入成功的反馈由队列条目消失承担，
            // 「已并入」徽标记账已随 pi-steer-intent 模块删除）；
            // 并入不占队列容量——但仅当真有活跃轮可并入（运行中）。空闲时
            // Alt+点击会落回普通排队路径（sidecar steer 落空降级排队），
            // 队列已满同样静默丢，一并守卫
            if (
              blockSendIfQueueFull(
                !isRunning && queueItems.length > 0,
                visibleQueueCount,
              )
            ) {
              return;
            }
            aui.composer.send({ steer: true });
            return;
          }
          // 队列容量守卫（见 pi-queue-limit）：运行中点击 = 进排队车道，
          // 排队已满则拦下提示（sidecar 静默拒绝 + 草稿已清 = 丢一条消息）
          if (blockSendIfQueueFull(true, visibleQueueCount)) {
            return;
          }
          aui.composer.send({ steer: false });
        }}
      >
        <ArrowUpIcon className="size-4 text-primary-foreground!" />
      </TooltipIconButton>
    );
  }
  // 空闲且模型不可用：整键禁用。禁用按钮收不到指针事件，tooltip 挂到外层可聚焦
  // span 上（不用 TooltipIconButton——它自带一层 Tooltip，嵌进来会弹两层同文案）
  if (noModel) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span tabIndex={0} className="inline-flex" aria-label={gateHint ?? undefined}>
              <button
                type="button"
                disabled
                aria-label={gateHint ?? t("chat.composer.send")}
                className="aui-composer-send inline-flex size-7 items-center justify-center rounded-xl bg-foreground/[0.06]"
              >
                <ArrowUpIcon className="aui-composer-send-icon size-4 text-muted-foreground" />
              </button>
            </span>
          }
        />
        <TooltipContent side="bottom">
          <p>{gateHint}</p>
        </TooltipContent>
      </Tooltip>
    );
  }
  // 失效引用：整键禁用置灰。tooltip 同样挂到外层可聚焦 span（禁用按钮收不到
  // 指针事件）；不走 TooltipIconButton 是为了避免 disabled 按钮弹不出提示
  if (hasMissingRefs) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              tabIndex={0}
              className="inline-flex"
              aria-label={t("chat.composer.staleRef")}
            >
              <button
                type="button"
                disabled
                aria-label={t("chat.composer.staleRef")}
                className="aui-composer-send inline-flex size-7 items-center justify-center rounded-full bg-foreground/[0.06]"
              >
                <ArrowUpIcon className="aui-composer-send-icon size-4 text-muted-foreground" />
              </button>
            </span>
          }
        />
        <TooltipContent side="bottom">
          <p>{t("chat.composer.staleRef")}</p>
        </TooltipContent>
      </Tooltip>
    );
  }
  // 仅有划词注释、没有正文/附件：库原生 Send 因 canSend=false 被禁用，这里
  // 自绘同款可用发送键，走 thread.append 发空正文消息（注释块由控制器并入）
  if (!canSend && hasAnnotations) {
    return (
      <TooltipIconButton
        tooltip={t("chat.composer.send")}
        side="bottom"
        type="button"
        variant="default"
        size="icon"
        className="aui-composer-send size-7 rounded-full bg-primary! text-primary-foreground!"
        aria-label={t("chat.composer.send")}
        onClick={() => {
          if (blockSendIfQueueFull(queueItems.length > 0, visibleQueueCount)) {
            return;
          }
          sendAnnotationsOnly(aui);
        }}
      >
        <ArrowUpIcon className="aui-composer-send-icon size-4" />
      </TooltipIconButton>
    );
  }
  return (
    // 空闲分支：库原生 Send。排队区非空（暂停/孤儿队列）时此刻发送会进
    // 排队车道——已满则 preventDefault 拦下（Radix composeEventHandlers 先跑
    // 消费者 onClick 并检查 defaultPrevented，命中即跳过库的 send 回调），
    // 草稿保留。
    // 不要在这里传 disabled：asChild 的 Slot 以子元素 props 为准，会盖掉库
    // 算好的禁用谓词（isDisabled || !canSend），导致空输入时按钮看似可用
    <ComposerPrimitive.Send
      asChild
      onClick={(e) => {
        if (blockSendIfQueueFull(queueItems.length > 0, visibleQueueCount)) {
          e.preventDefault();
        }
      }}
    >
      <TooltipIconButton
        tooltip={t("chat.composer.send")}
        side="bottom"
        type="button"
        variant="default"
        size="icon"
        className="aui-composer-send size-7 rounded-full bg-primary! text-primary-foreground! disabled:bg-foreground/[0.06]! disabled:text-muted-foreground! disabled:opacity-100!"
        aria-label={t("chat.composer.send")}
      >
        <ArrowUpIcon className="aui-composer-send-icon size-4" />
      </TooltipIconButton>
    </ComposerPrimitive.Send>
  );
};

"use client";

import { useAuiState } from "@assistant-ui/react";
import { AlertTriangleIcon, ArrowRightLeftIcon, XIcon } from "lucide-react";
import type { FC } from "react";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/ui/error-boundary";
import { useT } from "@/lib/i18n";
import {
  clearAskNeedsWork,
  useAskNeedsWork,
} from "@/lib/pi/pi-ask-needs-work";
import { setSessionMode } from "@/lib/pi/pi-session-mode";
import { McpTaskStrip } from "@/components/agent-thread/mcp-task-strip";
import { MissingReferencesBar } from "@/components/agent-thread/missing-references-bar";
import { ToolApprovalCard } from "@/components/agent-thread/tool-approval-card";
import { GoalStrip } from "@/components/agent-thread/goal-strip";
import { ComposerTaskCapsules, ComposerTaskCapsuleHydrator } from "@/components/agent-thread/task-capsules";
import { PromptQueueBar } from "@/components/agent-thread/prompt-queue-bar";
import type { ComposerFeatures } from "@/components/agent-thread/composer-features";

/**
 * 问答档的切档提议：模型调 ask_needs_work 后冒一条，不弹窗、不自动切。
 * 用户点「切到编码」才发 set_mode；点「忽略」只是收起提示，本轮照常继续。
 *
 * 视觉与位置都对齐审批卡（ToolApprovalCard）：两者是同一族交互——模型卡住了、
 * 要用户拍一下板才能继续。此前这条是插在输入框内部的琥珀色小条，与审批卡
 * 一个在框外一个在框内、按钮一个实心一个描边，同一种事长得像两个物种。
 */
const AskNeedsWorkCard: FC = () => {
  const t = useT();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const view = useAskNeedsWork(threadId);
  if (!threadId || !view) return null;

  const go = () => {
    if (!threadId) return;
    clearAskNeedsWork(threadId);
    void setSessionMode(threadId, "agent", "ask").catch((err) =>
      console.error("set_mode failed:", err),
    );
  };

  const dismiss = () => clearAskNeedsWork(threadId);

  return (
    <div
      data-slot="aui-ask-needs-work-card"
      className="border-border/60 relative z-10 mb-2 bg-card overflow-hidden rounded-2xl border"
    >
      <div className="flex items-start gap-2.5 px-4 py-2.5">
        <span className="mt-0.5 shrink-0 text-amber-500 [&_svg]:size-4">
          <ArrowRightLeftIcon />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{t("chat.composer.questionTitle")}</p>
          {view.reason && (
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              {view.reason}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 rounded-lg px-3.5"
            onClick={dismiss}
          >
            <XIcon className="size-3.5" />
            {t("chat.composer.ignore")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 rounded-lg px-3.5"
            onClick={go}
          >
            <ArrowRightLeftIcon className="size-3.5" />
            {t("chat.composer.switchToCode")}
          </Button>
        </div>
      </div>
    </div>
  );
};

/**
 * 输入卡上方的状态/阻塞区。
 *
 * 顺序是产品语义：MCP 任务 → 失效引用 → 审批（这一轮卡在哪）→ 切档提议 →
 * 目标态 → 胶囊 → 队列条。队列条必须与输入卡相邻（连体灰背板），所以它在
 * 这一组的最后。各条由 ComposerFeatures.sections/input 显式开关。
 */
export const ComposerSections: FC<{ features: ComposerFeatures }> = ({
  features,
}) => {
  return (
    <>
      {features.sections.mcpTaskStrip ? <McpTaskStrip /> : null}
      {features.input.missingRefs ? <MissingReferencesBar /> : null}
      {/* 审批卡是独立数据源渲染：单卡崩了不该带走整个主区，局部兜底后
          聊天区仍可操作；错误仍由 ErrorBoundary 自动上报 */}
      {features.sections.approvals ? (
        <ErrorBoundary
          label="审批卡"
          fallback={(_error, retry) => (
            <div
              role="alert"
              className="border-border/60 bg-card relative z-10 mb-2 flex items-center gap-2.5 overflow-hidden rounded-2xl border px-4 py-2.5"
            >
              <AlertTriangleIcon className="text-destructive size-4 shrink-0" />
              <p className="text-muted-foreground min-w-0 flex-1 text-xs leading-relaxed">
                审批卡渲染失败，聊天区仍可使用。错误已记录到日志，可重试。
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 shrink-0 rounded-full px-3.5"
                onClick={retry}
              >
                重试
              </Button>
            </div>
          )}
        >
          <ToolApprovalCard />
        </ErrorBoundary>
      ) : null}
      {features.sections.askNeedsWork ? <AskNeedsWorkCard /> : null}
      {features.sections.goalStrip ? <GoalStrip /> : null}
      {/* 水合与渲染分离：副屏隐藏胶囊，但后台任务计数仍要刷新 */}
      <ComposerTaskCapsuleHydrator />
      {features.sections.taskCapsules ? <ComposerTaskCapsules /> : null}
      {features.sections.queueBar ? <PromptQueueBar /> : null}
    </>
  );
};

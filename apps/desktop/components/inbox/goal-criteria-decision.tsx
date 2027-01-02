"use client";

import { useState, type FC } from "react";
import type { GoalState } from "pi-protocol";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { useT } from "@/lib/i18n";
import {
  confirmGoalCriteriaNow,
  rejectGoalCriteriaNow,
  skipGoalCriteriaNow,
} from "@/lib/pi/pi-goal";

type GoalDetail = NonNullable<GoalState["goal"]>;

/**
 * Inbox 目标详情里的「待确认验收标准」决策卡片。
 *
 * 两个详情面（Dialog 版 InboxDetailPanel / 右侧阅读窗 LocalItemDetail）共用：
 * 条目本身就是「待你确认」的通知，只给「打开会话」会让用户收到通知却没法处理。
 * 确认沿用会话当前审批档（不传 approvalLevel），不在这条路径上偷偷提权。
 */
export const GoalCriteriaDecision: FC<{
  goal: GoalDetail;
  threadId?: string;
  sessionId?: string;
  /** 调用方判：open + requiresAction + 非历史只读 */
  enabled: boolean;
}> = ({ goal, threadId, sessionId, enabled }) => {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [done, setDone] = useState(false);

  const acceptance = goal.acceptance;
  // 只有 active + proposed 才是「等你确认后马上开跑」：目标若已 paused（例如
  // 等确认期间切出了 goal 档，pauseGoalOnModeExit 把 active 转 paused），这里的
  // 「确认并开始」只会确认契约、不会启动任何循环（kickGoalLoop 不驱动 paused 目标），
  // 按钮文案就成了谎报。此时条目走「继续」动作：resume 回到 active+proposed，
  // 决策卡再出现，那才是确认并开始。
  if (
    !enabled ||
    done ||
    goal.status !== "active" ||
    acceptance?.status !== "proposed"
  ) {
    return null;
  }
  const criteria = acceptance.items ?? [];
  const target = threadId ?? sessionId ?? "";
  if (!target) return null;

  const run = async (action: "confirm" | "skip" | "reject") => {
    if (busy) return;
    setBusy(true);
    try {
      if (action === "confirm") {
        await confirmGoalCriteriaNow(target, undefined, sessionId);
        toast.success(t("inbox.actionDone.goalConfirm"));
      } else if (action === "skip") {
        await skipGoalCriteriaNow(target, sessionId);
        toast.success(t("inbox.actionDone.goalSkip"));
      } else {
        await rejectGoalCriteriaNow(target, feedback, sessionId);
        toast.success(t("inbox.actionDone.goalReject"));
        setRejecting(false);
        setFeedback("");
      }
      setDone(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm leading-5 font-medium">
        {t("inbox.detail.goalCriteriaTitle")}
      </h3>
      {acceptance.feedback ? (
        <div className="border-border/60 text-muted-foreground rounded border border-dashed p-2 text-xs leading-relaxed">
          {t("inbox.detail.goalCriteriaFeedback")}：{acceptance.feedback}
        </div>
      ) : null}
      <ol className="flex flex-col gap-1">
        {criteria.map((criterion) => (
          <li key={criterion.id} className="flex gap-1.5 text-xs leading-relaxed">
            <span className="text-muted-foreground shrink-0 tabular-nums">
              {criterion.id}
            </span>
            <span className="min-w-0">{criterion.text}</span>
          </li>
        ))}
      </ol>
      {rejecting ? (
        <>
          <textarea
            autoFocus
            rows={3}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder={t("inbox.detail.goalRejectPlaceholder")}
            className="border-border/60 bg-background w-full resize-none rounded border p-2 text-xs leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40"
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => setRejecting(false)}
            >
              {t("inbox.detail.goalRejectBack")}
            </Button>
            <Button
              size="sm"
              className="h-7 px-3 text-xs"
              disabled={busy}
              onClick={() => void run("reject")}
            >
              {t("inbox.detail.goalRejectSubmit")}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {t("inbox.detail.goalApprovalNote")}
          </p>
          <div className="flex items-center justify-end gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => setRejecting(true)}
            >
              {t("inbox.detail.goalReject")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void run("skip")}
            >
              {t("inbox.detail.goalSkip")}
            </Button>
            <Button
              size="sm"
              className="h-7 px-3 text-xs"
              disabled={busy}
              onClick={() => void run("confirm")}
            >
              {t("inbox.detail.goalConfirm")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
};

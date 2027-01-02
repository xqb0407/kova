"use client";

import { type FC } from "react";
import {
  CheckCircle2Icon,
  CircleSlashIcon,
  TriangleAlertIcon,
  XCircleIcon,
} from "lucide-react";
import { Marker, MarkerContent, MarkerIcon } from "../ui/marker";
import { cn } from "@/lib/utils";

/**
 * 目标完成验收分隔线（独立消息，渲染在过程折叠区之外）。
 *
 * 数据来源两条路径同构：
 * - 刷新/快照：转录 goal_verification 行经 thread_snapshot 重建为
 *   goalVerification 消息，messageProjection 投影成 data part
 *   （name "goal-verification"）；
 * - 历史重建：get_history 在消息流内注入同款 data-goal-verification part。
 *
 * 四种状态：
 * - passed：独立验收器通过，目标转完成；
 * - notSatisfied：验收器明确未通过，目标保持 active 继续跑（带原因 + 下一步）；
 * - failedOpen：验收器自身异常/格式错误，按已有证据门槛通过（显式标注，不静默）；
 * - cancelled：验收期间用户 Stop/目标被替换，不完成。
 *
 * part 本身不就地渲染（未注册 data UI），由 AssistantMessage 检测后渲染在
 * 操作栏/折叠区之外——与停止/截断分隔线同款机制。
 */
export type GoalVerificationData = {
  goalId?: string;
  iteration?: number;
  status?: "passed" | "notSatisfied" | "failedOpen" | "cancelled" | string;
  passed?: boolean;
  reason?: string;
  nextAction?: string;
  verifierModel?: string;
  tokensUsed?: number;
};

export function isGoalVerificationMessageState(s: {
  message: { content: readonly { type: string; name?: string }[] };
}): boolean {
  return s.message.content.some(
    (p) => p.type === "data" && p.name === "goal-verification",
  );
}

export function goalVerificationDataFromMessage(
  message: { content: readonly { type: string; name?: string; data?: unknown }[] },
): GoalVerificationData | null {
  for (const part of message.content) {
    if (part.type === "data" && part.name === "goal-verification") {
      const data = part.data;
      return data && typeof data === "object"
        ? (data as GoalVerificationData)
        : {};
    }
  }
  return null;
}

function iterationLabel(iteration: number | undefined): string {
  return typeof iteration === "number" && Number.isFinite(iteration)
    ? `第 ${iteration} 轮`
    : "";
}

export const GoalVerificationDivider: FC<{ data: GoalVerificationData }> = ({
  data,
}) => {
  const status = data.status ?? (data.passed ? "passed" : "notSatisfied");
  const iter = iterationLabel(data.iteration);
  const prefix = iter;
  const tone =
    status === "passed"
      ? "text-emerald-600 dark:text-emerald-400"
      : status === "notSatisfied"
        ? "text-amber-600 dark:text-amber-400"
        : status === "failedOpen"
          ? "text-amber-600 dark:text-amber-400"
          : "text-muted-foreground";
  const title =
    status === "passed"
      ? `${prefix}验收通过`
      : status === "notSatisfied"
        ? `${prefix}验收未通过`
        : status === "failedOpen"
          ? `${prefix}验收器异常，按已有证据通过`
          : `${prefix}验收已取消`;
  const icon =
    status === "passed" ? (
      <CheckCircle2Icon className="size-3.5 shrink-0" />
    ) : status === "notSatisfied" ? (
      <XCircleIcon className="size-3.5 shrink-0" />
    ) : status === "failedOpen" ? (
      <TriangleAlertIcon className="size-3.5 shrink-0" />
    ) : (
      <CircleSlashIcon className="size-3.5 shrink-0" />
    );
  const reason = data.reason?.trim();
  // 通过后的 nextAction 只是裁判的附加建议，不能显示成「下一步」误导用户以为还没过
  const nextAction =
    status === "notSatisfied" || status === "failedOpen"
      ? data.nextAction?.trim()
      : undefined;
  const showDetail = Boolean(reason || nextAction);
  const meta = [
    data.verifierModel ? `验收模型 ${data.verifierModel}` : null,
    typeof data.tokensUsed === "number" ? `${data.tokensUsed} token` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      data-slot="aui-goal-verification"
      data-status={status}
      className="my-3"
    >
      <Marker variant="separator">
        <MarkerIcon className={tone}>{icon}</MarkerIcon>
        <MarkerContent className={cn("text-xs", tone)}>{title}</MarkerContent>
      </Marker>
      {showDetail ? (
        <div className="mx-auto mt-2 max-w-2xl rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs leading-relaxed">
          {reason ? (
            <p className="text-foreground/90 break-words whitespace-pre-wrap">
              {reason}
            </p>
          ) : null}
          {nextAction ? (
            <p className="text-muted-foreground mt-1 break-words whitespace-pre-wrap">
              下一步：{nextAction}
            </p>
          ) : null}
          {meta ? (
            <p className="text-muted-foreground/80 mt-1 tabular-nums">{meta}</p>
          ) : null}
        </div>
      ) : meta ? (
        <p className="text-muted-foreground mt-1 text-center text-[11px] tabular-nums">
          {meta}
        </p>
      ) : null}
    </div>
  );
};

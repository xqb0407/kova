"use client";

/**
 * 自动化运行记录时间线（一级页「运行记录」页签与任务详情页签共用）。
 *
 * 版式参考执行器类产品的时间线：左侧一条竖线串起日期分组，组内每行是
 * 时间 · 任务名 · 本地 · 状态胶囊 · 触发方式胶囊，第二行给开始时刻与耗时，
 * 失败/手动停止原因再往下单独一行。事实源仍是各任务的 runHistory
 * （lib/automation/automation-history 只做摊平、分组与筛选）。
 */

import { useEffect, useMemo, useState, type FC } from "react";
import { Loader2Icon, MessageSquareIcon, MoreHorizontalIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatRunDuration,
  groupHistory,
  historyStatusLabel,
  isStoppedRun,
  type HistoryGroupMode,
  type HistoryItem,
} from "@/lib/automation/automation-history";
import {
  useAutomationSessionForRun,
} from "@/lib/automation/automations";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const pad = (n: number) => String(n).padStart(2, "0");

/** 第一行时间：HH:MM */
function clockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 第二行开始时刻：HH:mm:ss */
function clockSeconds(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const STATUS_TONE: Record<string, string> = {
  success: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  error: "bg-red-500/10 text-red-600 dark:text-red-400",
  running: "bg-primary/10 text-primary",
  queued: "bg-muted text-muted-foreground",
  paused: "bg-muted text-muted-foreground",
  resumed: "bg-muted text-muted-foreground",
};

const HistoryRow: FC<{
  item: HistoryItem;
  showTaskName: boolean;
  /** 组内第一条：分支曲线负责接上日期节点，行内不再画上段竖线 */
  first: boolean;
  /** 组内最后一条：竖线在节点处收住；不是最后一组时继续向下，交给下一组的汇入曲线 */
  last: boolean;
  /** 最后一行但后面还有分组：线延伸到组尾，和下一组的汇入曲线接上 */
  extendTail: boolean;
  onOpenSession: (sessionId: string) => void;
  onDelete: () => void;
}> = ({ item, showTaskName, first, last, extendTail, onOpenSession, onDelete }) => {
  const t = useT();
  // 条目里的 sessionId 是调度器标签；真实会话经帧记账映射回来
  const realSession = useAutomationSessionForRun(item.runId);
  // 运行中的耗时按秒走，父级 30s 心跳不够用
  const [liveNow, setLiveNow] = useState(() => Date.now());
  useEffect(() => {
    if (item.status !== "running") return;
    const id = setInterval(() => setLiveNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [item.status]);
  const stopped = isStoppedRun(item);
  const statusText = stopped
    ? t("automation.history.stopped")
    : historyStatusLabel(item.status);
  const tone = stopped
    ? "bg-muted text-muted-foreground"
    : (STATUS_TONE[item.status] ?? "bg-muted text-muted-foreground");
  const triggerLabel = item.trigger
    ? t(`automation.history.trigger.${item.trigger}`)
    : "";
  const duration = formatRunDuration(
    item.createdAt,
    item.finishedAt ??
      (item.status === "running" ? new Date(liveNow).toISOString() : undefined),
  );
  // 用户主动 Stop 的内部文案不直接展示；其余失败原因原样给出
  const detail = stopped
    ? t("automation.history.stoppedMessage")
    : item.status === "error" && item.message
      ? item.message
      : "";

  return (
    <div className="group/row relative">
      {/* git 分支式轨道：日期节点在左轨（x=10），运行节点在右轨（x=28），
          两者之间用曲线接起来。section 留有 pl-14（56px）的独立栏位，
          节点与正文之间才有呼吸：圆点右缘 33px，正文从 56px 起。 */}
      {!first && (
        <span
          aria-hidden
          className="bg-border/70 absolute top-0 -left-[28px] h-[20px] w-px"
        />
      )}
      {(!last || extendTail) && (
        <span
          aria-hidden
          className="bg-border/70 absolute top-[20px] -left-[28px] bottom-0 w-px"
        />
      )}
      <span
        aria-hidden
        className={cn(
          "absolute top-[15px] -left-[33px] size-2.5 rounded-full",
          stopped
            ? "bg-muted-foreground/15 ring-1 ring-muted-foreground/25"
            : item.status === "running"
              ? "bg-primary ring-2 ring-primary/15"
              : item.status === "success"
                ? "bg-emerald-500"
                : item.status === "error"
                  ? "bg-red-500"
                  : item.status === "queued"
                    ? "bg-amber-500"
                    : "bg-muted-foreground/30",
        )}
      />
      <div
        role={realSession ? "button" : undefined}
        tabIndex={realSession ? 0 : undefined}
        onClick={() => realSession && onOpenSession(realSession)}
        onKeyDown={(e) => {
          if (!realSession) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpenSession(realSession);
          }
        }}
        className={cn(
          "-mx-2 rounded-lg px-2 py-2.5 transition-colors hover:bg-hover",
          realSession && "cursor-pointer",
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium tabular-nums">{clockTime(item.createdAt)}</span>
          {showTaskName && (
            <>
              <span aria-hidden className="text-muted-foreground/50">
                ·
              </span>
              <span className="min-w-0 max-w-72 truncate text-sm font-medium">
                {item.taskName}
              </span>
            </>
          )}
          <span className="text-muted-foreground flex shrink-0 items-center gap-1 text-2xs">
            <span aria-hidden className="size-1 rounded-full bg-current" />
            {t("automation.history.local")}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium",
              tone,
            )}
          >
            {item.status === "running" && !stopped && (
              <Loader2Icon className="size-3 animate-spin" />
            )}
            {statusText}
          </span>
          {triggerLabel && (
            <span className="bg-muted/70 text-muted-foreground inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-2xs">
              {triggerLabel}
            </span>
          )}
          <span
            className="ml-auto flex shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground size-7 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
                    aria-label={t("automation.view.moreActions")}
                    title={t("automation.view.moreActions")}
                  >
                    <MoreHorizontalIcon className="size-4" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="w-40">
                {realSession && (
                  <DropdownMenuItem onClick={() => onOpenSession(realSession)}>
                    <MessageSquareIcon className="size-4" />
                    {t("automation.view.openSession")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem variant="destructive" onClick={onDelete}>
                  <Trash2Icon className="size-4" />
                  {t("automation.view.deleteThisRecord")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </div>
        <div className="text-muted-foreground mt-0.5 flex items-center gap-2 text-2xs tabular-nums">
          <span>{clockSeconds(item.createdAt)}</span>
          {duration && <span>{duration}</span>}
        </div>
        {detail && (
          <p
            className={cn(
              "mt-1 line-clamp-2 text-xs leading-relaxed",
              stopped ? "text-muted-foreground" : "text-red-500/90",
            )}
            title={detail}
          >
            {detail}
          </p>
        )}
      </div>
    </div>
  );
};

export const RunHistoryTimeline: FC<{
  items: HistoryItem[];
  /** 默认按天；一级页可切按周/按月 */
  mode?: HistoryGroupMode;
  now: number;
  /** 一级页跨任务时显示任务名；任务详情页不需要重复 */
  showTaskName?: boolean;
  onOpenSession: (sessionId: string) => void;
  onDelete: (item: HistoryItem) => void;
}> = ({ items, mode = "day", now, showTaskName = true, onOpenSession, onDelete }) => {
  const groups = useMemo(() => groupHistory(items, mode, now), [items, mode, now]);
  return (
    <div className="flex flex-col">
      {groups.map((group, groupIndex) => {
        const lastGroup = groupIndex === groups.length - 1;
        return (
        <section key={group.key} className="relative pl-14">
          {/* 上一组运行线汇入本组日期节点（首组没有汇入） */}
          {groupIndex > 0 && (
            <svg
              aria-hidden
              viewBox="0 0 32 20"
              className="pointer-events-none absolute top-0 left-0 h-5 w-8"
            >
              <path
                d="M28 0 C28 8 10 6 10 14"
                fill="none"
                stroke="var(--color-border)"
                strokeWidth="1"
              />
            </svg>
          )}
          {/* 日期节点 → 首条运行节点：一条拉长的 S 形分支曲线（git 分支形态） */}
          <svg
            aria-hidden
            viewBox="0 0 32 64"
            className="pointer-events-none absolute top-0 left-0 h-16 w-8"
          >
            <path
              d="M10 14 C10 39 28 39 28 64"
              fill="none"
              stroke="var(--color-border)"
              strokeWidth="1"
            />
          </svg>
          {/* 日期节点：直接挂在 section 上，和曲线起点同在左轨（x=10） */}
          <span
            aria-hidden
            className="bg-muted-foreground/30 absolute top-[10px] left-1.5 size-2 rounded-full"
          />
          <div className="relative -ml-5 flex items-center pt-1 pb-5">
            <h2 className="text-sm font-semibold">{group.label}</h2>
          </div>
          <div>
            {group.items.map((item, index) => (
              <HistoryRow
                key={item.runId}
                item={item}
                showTaskName={showTaskName}
                first={index === 0}
                last={index === group.items.length - 1}
                extendTail={index === group.items.length - 1 && !lastGroup}
                onOpenSession={onOpenSession}
                onDelete={() => onDelete(item)}
              />
            ))}
          </div>
        </section>
        );
      })}
    </div>
  );
};

"use client";

// 轮次摘要的共享零件：主会话的「已工作 X」大折叠（turn-summary）与子智能体
// 面板共用同一套时间文案、分隔线与展开节奏，两处观感/动效保持一致。

import { useEffect, useState, type FC } from "react";
import { OdometerText } from "@/components/ui/odometer-number";
import { t, useT } from "@/lib/i18n";

/** 展开/收起：时长与缓动和 reasoning / 工具组同一套（globals.css 的
 *  collapsible-down/up 高度关键帧按这个时长跑，chevron 与内层淡入淡出同拍） */
export const PROCESS_ANIMATION_MS = 200;
export const PROCESS_EASE = "ease-drawer";

/**
 * 中文时长（对齐 Codex 的「已工作 4 分 8 秒」）：秒级不带前缀，分秒才给分。
 * 词典 chat.duration.*，按当前语言取模板（调用时解析，组件经 useT 订阅重渲染）。
 * 口径对齐成熟聊天端（formatConversationWorkDuration）：秒向最近取整、至少
 * 1 秒——「已工作 0 秒」是台账亚秒误差造出的假数字；两段封顶（1 小时 3 分
 * 不再带秒），秒数在更高档位存在时被吃掉属预期。
 */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return t("chat.duration.hoursMinutes", { hours, minutes });
  if (minutes > 0)
    return t("chat.duration.minutesSeconds", { minutes, seconds });
  return t("chat.duration.seconds", { seconds });
}

/** 运行中的秒表：每秒只重渲染这一小段文字。
 *  原先 tick 挂在摘要组件上，每秒会把整块摘要一起重渲染；抽出来共用后
 *  子智能体面板也不再为读秒重画整段过程。 */
export const LiveElapsed: FC<{
  running: boolean;
  startedAt: number | undefined;
}> = ({ running, startedAt }) => {
  const t = useT();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running || startedAt === undefined) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running, startedAt]);

  const elapsedMs =
    running && startedAt !== undefined ? Date.now() - startedAt : undefined;
  // 只让不变的「工作中」扫光，逐秒变化的数字放在外面：文字长度每帧变化
  // 会打断扫光节奏，也让读秒显得闪烁。
  // 行首不再挂图标（原先是一颗圆形 ⇄ 无限符号的形变图标，2026-12 按用户
  // 要求去掉）：「还在跑」由「工作中 N 秒」每秒跳一次的读秒表达。
  if (elapsedMs === undefined || elapsedMs < 1000) {
    return (
      <span className="inline-flex items-center gap-1.5 tabular-nums">
        <span className="shimmer">{t("chat.turnSummary.working")}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums">
      <span>
        <span className="shimmer">{t("chat.turnSummary.working")}</span>{" "}
        {/* 读秒走里程表数字：每秒一格，和组头的计数同一套动效 */}
        <OdometerText text={formatDuration(elapsedMs)} />
      </span>
    </span>
  );
};

/**
 * 轮次状态行下方的分隔线：1px 静态细线，只在「本轮还在跑」时出现。
 *
 * 线本身保留，去掉的是扫光动画：原先线上有一道 2s 循环的高光在跑，现在只留
 * 静态细线——跑动状态由「工作中 N 秒」的读秒表达，线负责分隔，
 * 不负责表演。
 *
 * 画法用真实的 border-b（不是 background）：forced-colors 下系统会把
 * border-color 强制成 CanvasText，线仍然可见；而 background 会被强制成
 * Canvas，线会整条消失（这也是当年 .aui-turn-rule-track 要单独写
 * forced-colors 回退的原因）。
 */
export const TurnRule: FC<{ running: boolean }> = ({ running }) => {
  if (!running) return null;
  return (
    <div
      aria-hidden
      data-slot="aui_turn-rule"
      className="border-border/60 absolute inset-x-0 bottom-0 h-px border-b"
    />
  );
};

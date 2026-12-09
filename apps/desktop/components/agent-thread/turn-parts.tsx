"use client";

// 轮次摘要的共享零件：主会话的「已工作 X」大折叠（turn-summary）与子智能体
// 面板共用同一套时间文案、分隔线扫光与展开节奏，两处观感/动效保持一致。

import { useEffect, useState, type FC } from "react";
import { t, useT } from "@/lib/i18n";

/** 展开/收起：时长与缓动和 reasoning / 工具组同一套（globals.css 的
 *  collapsible-down/up 高度关键帧按这个时长跑，chevron 与内层淡入淡出同拍） */
export const PROCESS_ANIMATION_MS = 200;
export const PROCESS_EASE = "ease-drawer";

/**
 * 中文时长（对齐 Codex 的「已工作 4 分 8 秒」）：秒级不带前缀，分秒才给分。
 * 词典 chat.duration.*，按当前语言取模板（调用时解析，组件经 useT 订阅重渲染）。
 */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return t("chat.duration.hoursMinutes", { hours, minutes });
  if (minutes > 0) return t("chat.duration.minutesSeconds", { minutes, seconds });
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
  if (elapsedMs === undefined || elapsedMs < 1000) {
    return (
      <span className="tabular-nums shimmer">
        {t("chat.turnSummary.working")}
      </span>
    );
  }
  return (
    <span className="tabular-nums">
      <span className="shimmer">{t("chat.turnSummary.working")}</span>
      {` ${formatDuration(elapsedMs)}`}
    </span>
  );
};

/**
 * 摘要行下方的分隔线：1px 细线，运行中叠一道扫光，结束后回到静态。
 *
 * 动效只用 background + transform：Windows 高 DPI 下 mask / filter 会把 1px
 * 细线合成进独立图层再画，容易发虚（同 shimmer 的 mask 教训）；颜色不用
 * color-mix(var())，后者构建期可能被展平成不透明色。具体样式与减弱动效/
 * 高对比度回退在 globals.css 的 .aui-turn-rule-*。
 */
export const TurnRule: FC<{ running: boolean }> = ({ running }) => {
  if (!running) {
    return (
      <div
        aria-hidden
        data-slot="aui_turn-rule"
        className="aui-turn-rule-static absolute inset-x-0 bottom-0 h-px"
      />
    );
  }
  return (
    <div
      aria-hidden
      data-slot="aui_turn-rule"
      className="absolute inset-x-0 bottom-0 h-px"
    >
      <div className="aui-turn-rule-track absolute inset-0" />
      {/* overflow-hidden 只把扫光裁在线段内，不是 mask */}
      <div className="absolute inset-0 overflow-hidden">
        <span className="aui-turn-rule-comet" />
      </div>
    </div>
  );
};

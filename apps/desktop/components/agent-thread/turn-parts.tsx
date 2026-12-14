"use client";

// 轮次摘要的共享零件：主会话的「已工作 X」大折叠（turn-summary）与子智能体
// 面板共用同一套时间文案、分隔线扫光与展开节奏，两处观感/动效保持一致。

import { useEffect, useState, type FC } from "react";
import { LoaderCircleIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { t, useT } from "@/lib/i18n";

/** 展开/收起：时长与缓动和 reasoning / 工具组同一套（globals.css 的
 *  collapsible-down/up 高度关键帧按这个时长跑，chevron 与内层淡入淡出同拍） */
export const PROCESS_ANIMATION_MS = 200;
export const PROCESS_EASE = "ease-drawer";

const GLYPH_CIRCLE_A =
  "M 12 8 C 14.21 8 16 9.79 16 12 C 16 14.21 14.21 16 12 16 C 9.79 16 8 14.21 8 12 C 8 9.79 9.79 8 12 8 Z";
const GLYPH_INFINITY =
  "M 12 12 C 14 8.5 19 8.5 19 12 C 19 15.5 14 15.5 12 12 C 10 8.5 5 8.5 5 12 C 5 15.5 10 15.5 12 12 Z";
const GLYPH_CIRCLE_B =
  "M 12 16 C 14.21 16 16 14.21 16 12 C 16 9.79 14.21 8 12 8 C 9.79 8 8 9.79 8 12 C 8 14.21 9.79 16 12 16 Z";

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

/** 运行态的行首指示器：圆形 ⇄ 无限符号的路径形变，一直循环。
 *  - `aria-hidden`：它旁边就有「工作中」文案，再挂 role="status" 会让读屏
 *    把同一件事念两遍；
 *  - 减弱动效时退回**静态**圆形图标：形变是逐帧改 SVG path（走 JS + 重绘），
 *    对「可能持续几分钟」的整轮指示器不友好；换成旋转图标只是把同一种持续
 *    动效换个实现，这里干脆不动。
 *  - 尺寸/颜色由调用方给（跟文字同一行的 14px）。 */
const WorkingGlyph: FC<{ className?: string }> = ({ className }) => {
  const reduceMotion = useReducedMotion();
  if (reduceMotion) {
    return <LoaderCircleIcon aria-hidden className={className} />;
  }
  return (
    <svg
      // 路径实际落在 5..19，用 0 0 24 24 等于四周留一半空白，14px 的图标
      // 只画出 8px；这里紧贴路径裁切，图形才撑满整个框
      viewBox="5 5 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      <motion.path
        // 显式给初始路径：不写的话首帧 d 为空，路径要在动画第一帧才被填上，
        // 弱机器上会看到一瞬间的空图标
        initial={{ d: GLYPH_CIRCLE_A }}
        animate={{
          d: [
            GLYPH_CIRCLE_A,
            GLYPH_INFINITY,
            GLYPH_CIRCLE_B,
            GLYPH_INFINITY,
            GLYPH_CIRCLE_A,
          ],
        }}
        transition={{
          d: {
            duration: 5,
            ease: "easeInOut",
            // 不限次：这就是「还活着」的唯一表达，停在圆上会被当成卡死
            // （2026-12 实测反馈）。只在运行中挂载，轮结束即卸载。
            repeat: Infinity,
            times: [0, 0.25, 0.5, 0.75, 1],
          },
        }}
      />
    </svg>
  );
};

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
  // 行首加转圈图标（对齐成熟聊天端运行态：图标 + 「工作中 N 秒」），
  // 取代原来行下那道扫光横线——横线只在运行时有意义，图标已经表达了「在跑」，
  // 两条一起上是重复信号。
  if (elapsedMs === undefined || elapsedMs < 1000) {
    return (
      <span className="inline-flex items-center gap-1.5 tabular-nums">
        <WorkingGlyph className="text-muted-foreground size-4 shrink-0" />
        <span className="shimmer">{t("chat.turnSummary.working")}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums">
      <WorkingGlyph className="text-muted-foreground size-4 shrink-0" />
      <span>
        <span className="shimmer">{t("chat.turnSummary.working")}</span>
        {` ${formatDuration(elapsedMs)}`}
      </span>
    </span>
  );
};

/**
 * 摘要行下方的运行指示线：1px 细线 + 一道扫光，只在「本轮还在跑」时出现。
 *
 * 结束态的静态线不在本组件：完成态的「状态行 + 下边界」在 turn-summary 的
 * 完成分支（文字行 + 1px border-b，两者同宽贯穿消息列）。这里只负责运行中的
 * 扫光——没有运行就没有线，行不渲染更不会有线。
 *
 * 动效只用 background + transform：Windows 高 DPI 下 mask / filter 会把 1px
 * 细线合成进独立图层再画，容易发虚（同 shimmer 的 mask 教训）；颜色不用
 * color-mix(var())，后者构建期可能被展平成不透明色。具体样式与减弱动效/
 * 高对比度回退在 globals.css 的 .aui-turn-rule-*。
 */
export const TurnRule: FC<{ running: boolean }> = ({ running }) => {
  if (!running) return null;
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

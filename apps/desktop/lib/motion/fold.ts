import type { CSSProperties } from "react";

/**
 * 折叠动画的共享常量（对齐 Codex thread 的展开/收起节奏）。
 *
 * 全应用折叠高度关键帧（共享 Collapsible 的 collapsible-down/up）、展开
 * 箭头旋转、内层淡入淡出以及自定义高度的开合过渡都消费这一组值：
 * - 时长：300ms；
 * - 缓动：cubic-bezier(0.16, 1, 0.3, 1)（globals.css 的 --ease-out / Tailwind
 *   的 ease-out）。CSS 侧无法 import 这里，globals.css 的 --animate-collapsible-*
 *   与 .tool-row-fold 兜底值按同口径写 300ms / var(--ease-out)，改时两处一起改。
 */
export const FOLD_ANIMATION_MS = 300;

/** 折叠动画统一缓动（Tailwind 类名形态，对应 globals.css --ease-out）。 */
export const FOLD_EASE = "ease-out";

/** 写到折叠根上的 CSS 变量：高度关键帧与箭头过渡共用同一个时长。 */
export const FOLD_DURATION_STYLE = {
  "--animation-duration": `${FOLD_ANIMATION_MS}ms`,
} as CSSProperties;

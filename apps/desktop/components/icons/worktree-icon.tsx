/**
 * Worktree 图标：主检出（顶部圆 + 竖线主干）分支出一个链接工作树（右下圆）。
 * 与 lucide 24px 网格对齐（stroke-width 2，round cap/join）。
 */

import type { FC, SVGProps } from "react";

type IconProps = { className?: string };

const base: SVGProps<SVGSVGElement> = {
  "aria-hidden": true,
  focusable: false,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
};

export const WorktreeIcon: FC<IconProps> = ({ className }) => (
  <svg {...base} className={className}>
    <path d="M6 21V9C6.16667 12 8.2 18 15 18M6 9C7.65685 9 9 7.65685 9 6C9 4.34315 7.65685 3 6 3C4.34315 3 3 4.34315 3 6C3 7.65685 4.34315 9 6 9ZM18 21C19.6569 21 21 19.6569 21 18C21 16.3431 19.6569 15 18 15C16.3431 15 15 16.3431 15 18C15 19.6569 16.3431 21 18 21Z" />
  </svg>
);

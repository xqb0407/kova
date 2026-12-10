/**
 * 会话控制工具行图标（派发新建 / 等待）：按指定 SVG 原样落地，24px 网格、
 * stroke 2、round cap/join，与 lucide 行内图标同形。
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

/** 新建/派发会话：圆角窗口 + 右下加号 */
export const SessionCreateIcon: FC<IconProps> = ({ className }) => (
  <svg {...base} className={className}>
    <path d="M11 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3H18C19.6569 3 21 4.34315 21 6V11M18 15V21M15 18H21" />
  </svg>
);

/** 等待会话：沙漏（上下横线 + 两侧收腰） */
export const SessionWaitIcon: FC<IconProps> = ({ className }) => (
  <svg {...base} className={className}>
    <path d="M4 2L20 2M4 22L20 22M6 2L6 6.0633C6 6.6568 6.2636 7.2197 6.7196 7.5997L12 12L17.2804 7.5997C17.7364 7.2197 18 6.6568 18 6.0633L18 2L6 2ZM6 22L6 17.9367C6 17.3432 6.2636 16.7803 6.7196 16.4003L12 12L17.2804 16.4003C17.7364 16.7803 18 17.3432 18 17.9367L18 22L6 22Z" fill="none" />
  </svg>
);

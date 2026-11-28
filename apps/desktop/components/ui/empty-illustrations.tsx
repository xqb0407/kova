"use client";

/**
 * 空态插画：三张自有线稿（200×140 画布，纯 currentColor 描边）。
 *
 * 为什么自绘而不是引第三方：unDraw 是彩色扁平、Open Doodles 全是人物动作，
 * 都没有「空收件箱 / 空资料库 / 空市场」这种场景；硬套会在黑白界面里显得突兀。
 * 这里沿用界面已有的线条语言（1.4px 圆头描边、6~8px 圆角），零授权风险、
 * 不增加网络依赖，暗色主题直接继承 currentColor。
 *
 * 约定：只用描边 + 极少量实心点表示「有东西」，不填大面积色块，
 * 这样 12~16px 缩小时仍能看出形状。
 */
import type { FC } from "react";

type ArtProps = { className?: string };

const svg = (className?: string) => ({
  viewBox: "0 0 200 140",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  className,
  "aria-hidden": true,
});

/** 收件箱：托盘 + 一封投进来的信 + 未读点 */
export const InboxEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 托盘 */}
    <path d="M42 94v20a8 8 0 0 0 8 8h100a8 8 0 0 0 8-8V94" />
    <path d="M42 94h36l9 13h30l9-13h32" />
    <path d="M42 102h26M158 102h-26" opacity=".45" />
    {/* 后面那封（露一角，给纵深） */}
    <g transform="rotate(5 104 46)" opacity=".5">
      <rect x="78" y="30" width="52" height="30" rx="5" />
    </g>
    {/* 信 */}
    <g transform="rotate(-6 100 66)">
      <rect x="66" y="42" width="72" height="44" rx="6" />
      <path d="M66 50l36 22 36-22" />
      <path d="M66 78l24-16M138 78l-24-16" opacity=".45" />
    </g>
    {/* 未读 */}
    <circle cx="146" cy="36" r="4" fill="currentColor" stroke="none" />
    {/* 动势 */}
    <path d="M52 44c-5 3-8 8-9 13" opacity=".45" />
    <path d="M154 56c4 4 6 9 6 14" opacity=".45" />
  </svg>
);

/** 资料库：两本立书 + 一本斜靠 + 书签 */
export const LibraryEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 立书 */}
    <rect x="58" y="46" width="24" height="62" rx="4" />
    <rect x="88" y="38" width="26" height="70" rx="4" />
    <path d="M94 38v18l7-5 7 5V38" />
    {/* 斜靠（右下角为轴向左倾，靠在书堆上） */}
    <g transform="rotate(-16 136 112)">
      <rect x="116" y="76" width="20" height="36" rx="4" />
      <path d="M122 84v6M122 94v6" opacity=".45" />
    </g>
    {/* 书脊线 */}
    <path d="M64 58h12M64 66h12M64 74h12M94 60h14M94 68h14" opacity=".5" />
    {/* 桌面 */}
    <path d="M46 116h108" />
  </svg>
);

/** 市场：四宫格 + 一枚加号 + 一枚星 */
export const MarketEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    <rect x="52" y="40" width="40" height="40" rx="7" />
    <rect x="100" y="40" width="40" height="40" rx="7" />
    <rect x="52" y="88" width="40" height="40" rx="7" />
    <rect x="100" y="88" width="40" height="40" rx="7" strokeDasharray="4 5" />
    {/* 加号 */}
    <path d="M120 55v12M114 61h12" />
    {/* 星 */}
    <path d="M72 100l2.4 5.4 5.6.6-4.2 3.8 1.2 5.6-5-2.9-5 2.9 1.2-5.6-4.2-3.8 5.6-.6z" />
  </svg>
);

/** 文件查看器：两页叠放的文档 + 一支笔 */
export const FileEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 后面一页（露一角，给纵深） */}
    <g transform="rotate(-5 104 74)" opacity=".45">
      <rect x="66" y="30" width="72" height="88" rx="6" />
    </g>
    {/* 前面一页 */}
    <rect x="74" y="26" width="72" height="88" rx="6" />
    <path d="M86 44h48M86 56h48M86 68h32" />
    {/* 笔 */}
    <path d="M132 96l16-16 7 7-16 16-9 2z" />
    <path d="M132 96l2-9 7 7z" opacity=".45" />
    {/* 桌面线 */}
    <path d="M52 118h96" />
  </svg>
);
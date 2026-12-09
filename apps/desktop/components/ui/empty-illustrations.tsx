"use client";

/**
 * 空态插画：十三张自有线稿（200×140 画布，纯 currentColor 描边）。
 *
 * 为什么自绘而不是引第三方：unDraw 是彩色扁平、Open Doodles 全是人物动作，
 * 都没有「空收件箱 / 空资料库 / 空插件 / 空连接器 / 空技能 / 空子智能体 /
 * 空 MCP / 空命令 / 空搜索 / 空目录」这种场景；硬套会在黑白界面里显得突兀。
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

/** 插件：四宫格 + 一枚加号 + 一枚星（插件目录＝可拼装的模块） */
export const PluginsEmptyArt: FC<ArtProps> = ({ className }) => (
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

/** 连接器：插头 + 插座 + 插入动势（对接口的两半） */
export const ConnectorsEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 插头与线 */}
    <rect x="44" y="76" width="42" height="36" rx="8" />
    <path d="M44 94c-6 0-9 5-10 11" opacity=".7" />
    <path d="M78 78v32" opacity=".45" />
    <path d="M86 86h14M86 98h14" strokeWidth={2} />
    {/* 插座与孔 */}
    <rect x="114" y="64" width="44" height="48" rx="10" />
    <path d="M114 86h8M114 98h8" />
    {/* 插入动势 + 桌面 */}
    <path d="M104 92h6" opacity=".45" />
    <path d="M46 62c-4 2-6 5-7 9" opacity=".45" />
    <path d="M162 56c4 3 6 7 7 11" opacity=".45" />
    <path d="M44 118h112" />
  </svg>
);

/** 技能：星芒奖章 + 绶带（已掌握的技能＝一枚徽章） */
export const SkillsEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 绶带（在奖章后面） */}
    <path d="M80 90l-6 26 26-13 26 13-6-26" opacity=".45" />
    {/* 奖章 */}
    <circle cx="100" cy="62" r="32" />
    <circle cx="100" cy="62" r="23" opacity=".4" />
    {/* 星芒 */}
    <path d="M100 42l5 15 15 5-15 5-5 15-5-15-15-5 15-5z" />
    {/* 动势 + 桌面 */}
    <path d="M52 44c-5 3-8 9-8 15" opacity=".45" />
    <path d="M148 44c5 3 8 9 8 15" opacity=".45" />
    <path d="M44 118h112" />
  </svg>
);

/** 子智能体：主节点向下委派两个子节点（一张委派树） */
export const SubagentsEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 主智能体 */}
    <rect x="82" y="30" width="36" height="32" rx="7" />
    <path d="M92 46h16" opacity=".45" />
    {/* 委派连线 */}
    <path d="M100 62v10M62 72h76M62 72v14M138 72v14" />
    <circle cx="62" cy="72" r="2" fill="currentColor" stroke="none" />
    <circle cx="138" cy="72" r="2" fill="currentColor" stroke="none" />
    {/* 两个子智能体 */}
    <rect x="46" y="86" width="32" height="28" rx="6" />
    <rect x="122" y="86" width="32" height="28" rx="6" />
    <path d="M56 100h12M132 100h12" opacity=".45" />
    {/* 桌面 */}
    <path d="M44 118h112" />
  </svg>
);

/** MCP 服务器：三单元机架 + 状态灯与出线 */
export const McpEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 机架 */}
    <rect x="64" y="34" width="72" height="78" rx="8" />
    <path d="M64 58h72M64 82h72" />
    {/* 状态灯 + 单元线 */}
    <circle cx="76" cy="46" r="2" fill="currentColor" stroke="none" />
    <circle cx="76" cy="70" r="2" fill="currentColor" stroke="none" />
    <circle cx="76" cy="94" r="2" fill="currentColor" stroke="none" />
    <path d="M92 46h30M92 70h30M92 94h18" opacity=".45" />
    {/* 出线 + 桌面 */}
    <path d="M136 94c8 0 12 4 14 10" opacity=".6" />
    <path d="M44 118h112" />
  </svg>
);

/** 命令：终端窗口 + 提示符/光标（斜杠命令的落点） */
export const CommandsEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 终端窗口 */}
    <rect x="50" y="32" width="100" height="78" rx="8" />
    <path d="M50 52h100" />
    <circle cx="62" cy="42" r="2" fill="currentColor" stroke="none" />
    <circle cx="72" cy="42" r="2" fill="currentColor" stroke="none" />
    <circle cx="82" cy="42" r="2" fill="currentColor" stroke="none" />
    {/* 提示符与光标 */}
    <path d="M64 70l8 7-8 7" />
    <path d="M80 84h28" />
    <path d="M116 76v16" />
    {/* 桌面 */}
    <path d="M44 118h112" />
  </svg>
);

/** 全局搜索：两页叠放的结果页 + 一枚放大镜（镜片一道高光） */
export const SearchEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 后面一页（露一角，给纵深） */}
    <g transform="rotate(-6 92 78)" opacity=".45">
      <rect x="50" y="34" width="62" height="78" rx="6" />
    </g>
    {/* 结果页 */}
    <rect x="60" y="36" width="62" height="78" rx="6" />
    <path d="M72 54h34M72 66h34M72 78h20" />
    <path d="M72 90h12" opacity=".45" />
    {/* 放大镜 */}
    <circle cx="130" cy="72" r="25" />
    <path d="M148 89l16 16" />
    <path d="M116 63c2-6 7-10 13-11" opacity=".4" />
    {/* 动势 + 桌面 */}
    <path d="M52 52c-5 3-8 8-9 13" opacity=".45" />
    <path d="M44 118h112" />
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

/** 自动化：日历卡 + 时钟 + 循环箭头（定时任务＝可重复的排期） */
export const AutomationsEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 日历卡 */}
    <rect x="50" y="40" width="98" height="68" rx="9" />
    <path d="M50 59h98" />
    <path d="M70 32v14M128 32v14" />
    {/* 时钟（左半） */}
    <circle cx="79" cy="85" r="15" />
    <path d="M79 76v9l6 4" />
    {/* 任务行 + 勾选（右半） */}
    <path d="M104 76h26M104 86h18" opacity=".45" />
    <path d="M104 98l4 4 8-9" />
    {/* 循环箭头（右上，绕出卡外） */}
    <path d="M150 36c12 3 20 12 22 24" opacity=".5" />
    <path d="M168 58l5 5 4-6" opacity=".5" />
    {/* 动势 + 桌面 */}
    <path d="M42 52c-4 3-7 8-8 13" opacity=".45" />
    <path d="M44 118h112" />
  </svg>
);

/** 自动化运行记录：时间轴节点 + 记录卡 + 历史回环箭头 */
export const AutomationHistoryEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 时间轴 */}
    <path d="M58 34v68" opacity=".5" />
    <circle cx="58" cy="46" r="3" fill="currentColor" stroke="none" />
    <circle cx="58" cy="72" r="3" fill="currentColor" stroke="none" />
    <circle cx="58" cy="98" r="3" fill="currentColor" stroke="none" />
    {/* 记录卡 */}
    <rect x="74" y="36" width="64" height="26" rx="6" />
    <path d="M86 46h36M86 54h24" opacity=".45" />
    <rect x="78" y="70" width="64" height="26" rx="6" opacity=".7" />
    <path d="M90 80h32M90 88h20" opacity=".4" />
    <rect x="74" y="104" width="44" height="14" rx="4" opacity=".45" />
    {/* 历史时钟 */}
    <circle cx="152" cy="40" r="10" opacity=".55" />
    <path d="M152 33v7l4 3" opacity=".55" />
    {/* 桌面 */}
    <path d="M44 118h112" />
  </svg>
);

/** 文件树空目录：开着的文件夹 + 虚线空槽与加号（空 = 可以往里放） */
export const FileTreeEmptyArt: FC<ArtProps> = ({ className }) => (
  <svg {...svg(className)}>
    {/* 文件夹后板 */}
    <path d="M58 58a6 6 0 0 1 6-6h24l7 8h47a6 6 0 0 1 6 6v40a6 6 0 0 1-6 6H64a6 6 0 0 1-6-6z" />
    {/* 空槽：虚线卡 + 加号 */}
    <rect
      x="72"
      y="62"
      width="56"
      height="20"
      rx="4"
      strokeDasharray="3 4"
      opacity=".7"
    />
    <path d="M100 66v12M94 72h12" />
    {/* 前袋 */}
    <path d="M58 86h84l-6 20a6 6 0 0 1-6 5H70a6 6 0 0 1-6-5z" />
    {/* 动势 + 桌面 */}
    <path d="M48 72c-4 2-6 6-7 10" opacity=".45" />
    <path d="M152 66c4 3 6 7 7 11" opacity=".45" />
    <path d="M44 118h112" />
  </svg>
);
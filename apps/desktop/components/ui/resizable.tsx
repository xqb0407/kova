"use client";

import type { FC } from "react";
import {
  Group,
  Panel,
  Separator,
  type GroupProps,
  type PanelProps,
  type SeparatorProps,
} from "react-resizable-panels";
import { cn } from "@/lib/utils";

/**
 * react-resizable-panels v4 的薄封装（对齐 shadcn/ui 的 resizable 命名习惯）。
 * v4 导出的原语叫 Group/Panel/Separator；这里转名为 Resizable* 便于阅读。
 * 注意：Panel/Separator 必须作为 Group 的直接子元素。
 */

const ResizablePanelGroup: FC<GroupProps> = ({
  className,
  orientation = "horizontal",
  ...props
}) => (
  <Group
    data-slot="resizable-panel-group"
    orientation={orientation}
    className={cn(
      "flex h-full w-full",
      orientation === "vertical" && "flex-col",
      className,
    )}
    {...props}
  />
);
ResizablePanelGroup.displayName = "ResizablePanelGroup";

const ResizablePanel: FC<PanelProps> = (props) => (
  <Panel data-slot="resizable-panel" {...props} />
);
ResizablePanel.displayName = "ResizablePanel";

/**
 * 面板间分隔线的几何（两套拖拽共用）：1px 细线，通高、不渐隐——两端 2rem
 * 淡出会让两栏分界“看起来不存在”，用户只能靠鼠标一点点试位置。
 * 颜色/可见性由使用方追加：`ResizableHandle` 常显发丝线 + hover/拖动加深；
 * 手写拖拽条（如文件树栏）同样常显。
 *
 * 抽出来是为了避免同一视觉 recipe 出现两份实现：改粗细时两边一起变。
 */
export const PANEL_DIVIDER_LINE_CLASS =
  "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-[background-color,width,opacity]";

/**
 * 拖拽把手：本体 6px 宽（保证命中区），中心 1px 发丝线常显（先看见分界，
 * 再去拖），悬停/拖动（含键盘 focus）时加粗变深。
 * data-separator 是库加在根元素上的属性，用于挂 hover/active 样式。
 */
const ResizableHandle: FC<SeparatorProps> = ({ className, ...props }) => (
  <Separator
    data-slot="resizable-handle"
    className={cn(
      "group/handle relative flex w-1.5 shrink-0 items-center justify-center outline-none",
      className,
    )}
    {...props}
  >
    <div
      className={cn(
        PANEL_DIVIDER_LINE_CLASS,
        "bg-border",
        "group-hover/handle:w-0.5 group-hover/handle:bg-foreground/25 group-active/handle:w-0.5 group-active/handle:bg-foreground/45 group-focus-visible/handle:w-0.5 group-focus-visible/handle:bg-foreground/45",
      )}
    />
  </Separator>
);
ResizableHandle.displayName = "ResizableHandle";

export { ResizablePanelGroup, ResizablePanel, ResizableHandle };

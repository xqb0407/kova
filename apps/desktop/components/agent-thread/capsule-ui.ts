import { cn } from "@/lib/utils";

/**
 * 输入框上方状态胶囊（进度 / 后台 / 目标）共用的视觉类。
 *
 * 按 DESIGN.md：平铺色阶分层 + 发丝线描边（静态表面无阴影、禁玻璃拟态、
 * 禁 rgb/hex 字面量）；hover / active / 展开选中走 bg-hover / bg-active /
 * bg-selected token；focus-visible 必须有可见环。rounded-full 按「状态角标 /
 * chip」用例（图 2 的 chip 行语言）。
 */
export const CAPSULE_PILL = cn(
  "inline-flex h-7 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-full",
  "border border-(--composer-hairline) bg-background pl-2.5 pr-2 text-xs text-foreground",
  "transition-colors",
  "hover:bg-hover active:bg-active aria-expanded:bg-selected",
  "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
);

/** popover 内容的行按钮（list-row 口径：8px 圆角 / min-h-8 / 满色文字） */
export const CAPSULE_ROW = cn(
  "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-sm transition-colors",
  "hover:bg-hover active:bg-active",
  "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
  "disabled:cursor-default disabled:opacity-60",
);

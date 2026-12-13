"use client";

/**
 * 快捷命令的图标库（统一 Lucide 线条风格）。
 *
 * 不混用工作区图标档的「Lucide 吉祥物 + Bootstrap 线条图标」——那套本身是
 * 两种画风，放在同一个网格里会显得粗细/轮廓不一致。这里只取一组常用的
 * Lucide 命令图标，和设置页「命令」图标是同一套语言。
 */
import { useState, type FC } from "react";
import {
  Bell,
  Code,
  Columns2,
  Database,
  DicesIcon,
  FileText,
  GitBranch,
  Image as ImageIcon,
  LayoutGrid,
  Package,
  Play,
  Shield,
  SquareTerminal,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";

export type TerminalActionIconChoice = {
  key: string;
  Icon: LucideIcon;
  label: string;
};

export const TERMINAL_ACTION_ICONS: readonly TerminalActionIconChoice[] = [
  { key: "play", Icon: Play, label: "运行" },
  { key: "squareterminal", Icon: SquareTerminal, label: "终端" },
  { key: "layoutgrid", Icon: LayoutGrid, label: "网格" },
  { key: "code", Icon: Code, label: "代码" },
  { key: "image", Icon: ImageIcon, label: "图片" },
  { key: "gitbranch", Icon: GitBranch, label: "Git" },
  { key: "columns2", Icon: Columns2, label: "分屏" },
  { key: "bell", Icon: Bell, label: "通知" },
  { key: "package", Icon: Package, label: "包" },
  { key: "shield", Icon: Shield, label: "安全" },
  { key: "database", Icon: Database, label: "数据库" },
  { key: "filetext", Icon: FileText, label: "文件" },
  { key: "zap", Icon: Zap, label: "闪电" },
];

export const TERMINAL_ACTION_ICON_BY_KEY: Record<
  string,
  TerminalActionIconChoice
> = Object.fromEntries(
  TERMINAL_ACTION_ICONS.map((choice) => [choice.key, choice]),
);

export const DEFAULT_TERMINAL_ACTION_ICON = "play";

/** 图标值渲染：未知/旧值回落闪电，保证 Header/菜单永远有图标 */
export const TerminalActionIcon: FC<{
  icon: string;
  className?: string;
}> = ({ icon, className }) => {
  const Icon = TERMINAL_ACTION_ICON_BY_KEY[icon]?.Icon ?? Zap;
  return <Icon className={cn("size-4 shrink-0", className)} />;
};

const CELL_BASE =
  "relative grid size-8 shrink-0 place-items-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const CELL_IDLE = "hover:bg-muted";
const CELL_ON =
  "bg-foreground/[0.06] after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-2 after:ring-inset after:ring-foreground/40 after:content-['']";

/** 添加/编辑弹窗里的图标选择器：13 个统一风格图标，两行网格 */
export const TerminalActionIconPicker: FC<{
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}> = ({ value, onChange, disabled, className }) => {
  const t = useT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t("chat.terminalAction.iconLabel")}
            title={t("chat.terminalAction.iconLabel")}
            className={cn(
              "border-border/80 bg-muted/30 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring grid size-9 shrink-0 cursor-pointer place-items-center rounded-lg border transition-colors disabled:cursor-not-allowed disabled:opacity-60",
              className,
            )}
          >
            <TerminalActionIcon icon={value} className="size-5" />
          </button>
        }
      />
      <PopoverContent
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
        className="w-[23rem] gap-0 border border-border/50 p-3 ring-0"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">
            {t("chat.terminalAction.iconLabel")}
          </span>
          <button
            type="button"
            onClick={() => {
              const next =
                TERMINAL_ACTION_ICONS[
                  Math.floor(Math.random() * TERMINAL_ACTION_ICONS.length)
                ]!;
              onChange(next.key);
            }}
            className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs transition-colors"
          >
            <DicesIcon className="size-3.5" />
            {t("chat.workspaceDialog.random")}
          </button>
        </div>
        <div
          role="group"
          aria-label={t("chat.terminalAction.iconLabel")}
          className="mt-2 grid grid-cols-8 justify-items-center gap-1.5 p-1"
        >
          {TERMINAL_ACTION_ICONS.map(({ key, Icon, label }) => {
            const active = value === key;
            return (
              <button
                key={key}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={active}
                onClick={() => onChange(key)}
                className={cn(CELL_BASE, active ? CELL_ON : CELL_IDLE)}
              >
                <Icon className="size-[18px]" />
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
};

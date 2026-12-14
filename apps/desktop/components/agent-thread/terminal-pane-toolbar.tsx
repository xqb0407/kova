"use client";

/**
 * 终端窗格工具栏：左右分屏 / 上下分屏 / 新建终端 / 配色 / 关闭当前窗格。
 * 底部坞放在标签条右缘；右侧面板终端放在视口右上角浮层。
 */
import type { FC } from "react";
import { Columns2Icon, PlusIcon, Rows2Icon, XIcon } from "lucide-react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { TerminalThemeButton } from "./terminal-theme-button";

export const TerminalPaneToolbar: FC<{
  onSplitRight: () => void;
  onSplitDown: () => void;
  onNew: () => void;
  onClose: () => void;
  /** 会话池已满时禁用分屏/新建 */
  canSplit?: boolean;
  /** 新建标签的独立门控（坞标签上限与分屏容量不同） */
  canNew?: boolean;
  canClose?: boolean;
  className?: string;
}> = ({
  onSplitRight,
  onSplitDown,
  onNew,
  onClose,
  canSplit = true,
  canNew = canSplit,
  canClose = true,
  className,
}) => {
  const t = useT();
  const splitTip = canSplit
    ? t("chat.terminalToolbar.splitRight")
    : t("chat.terminalToolbar.capacityFull");
  return (
    <div className={cn("flex shrink-0 items-center gap-0.5", className)}>
      <TooltipIconButton
        tooltip={splitTip}
        side="bottom"
        disabled={!canSplit}
        onClick={onSplitRight}
        className="size-6"
      >
        <Columns2Icon className="size-3.5" />
      </TooltipIconButton>
      <TooltipIconButton
        tooltip={canSplit ? t("chat.terminalToolbar.splitDown") : splitTip}
        side="bottom"
        disabled={!canSplit}
        onClick={onSplitDown}
        className="size-6"
      >
        <Rows2Icon className="size-3.5" />
      </TooltipIconButton>
      <TooltipIconButton
        tooltip={
          canNew
            ? t("chat.terminalToolbar.newTerminal")
            : t("chat.terminalToolbar.capacityFull")
        }
        side="bottom"
        disabled={!canNew}
        onClick={onNew}
        className="size-6"
      >
        <PlusIcon className="size-3.5" />
      </TooltipIconButton>
      <TerminalThemeButton />
      <TooltipIconButton
        tooltip={t("chat.terminalToolbar.closeTerminal")}
        side="bottom"
        disabled={!canClose}
        onClick={onClose}
        className="size-6"
      >
        <XIcon className="size-3.5" />
      </TooltipIconButton>
    </div>
  );
};

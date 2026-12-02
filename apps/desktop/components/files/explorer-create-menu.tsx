"use client";

import type { FC } from "react";
import { FilePlus2Icon, FolderPlusIcon, PlusIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { FileExplorerActions } from "./file-explorer";

/**
 * 文件树「新建」菜单：文件树标签与右侧文件树栏共用。
 *
 * action 由 FileExplorer.onActionsReady 暴露，父级用 ref 持有——菜单项点击时
 * 读 ref.current，不要求父级为了动作就绪额外重渲染。
 */
export const ExplorerCreateMenu: FC<{
  actionsRef: { current: FileExplorerActions | null };
  disabled?: boolean;
  /** 触发按钮的额外类（如标签栏的 ml-auto） */
  className?: string;
  /** 图标尺寸按使用处传（标签栏 3.5，侧栏 4） */
  iconClassName?: string;
}> = ({ actionsRef, disabled, className, iconClassName = "size-3.5" }) => {
  const t = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t("common.action.create")}
            title={t("common.action.create")}
            className={cn(
              "text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded disabled:cursor-default disabled:opacity-40",
              className,
            )}
          >
            <PlusIcon className={iconClassName} />
          </button>
        }
      />
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuItem onClick={() => actionsRef.current?.newFile()}>
          <FilePlus2Icon className="size-3.5" />
          {t("library.common.newFile")}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => actionsRef.current?.newFolder()}>
          <FolderPlusIcon className="size-3.5" />
          {t("library.common.newFolder")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

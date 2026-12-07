"use client";

import { type FC, type ReactElement, type ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { isDesktop } from "@/lib/desktop-env";
import { t } from "@/lib/i18n";
import { useIsRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { OpenWithMenuLoader } from "@/components/files/open-with/open-with";

/**
 * 菜单行外壳：对齐会话「…」菜单的 MoreItemShell——系统菜单式排版
 * （不带行内图标、行更高、justify-between 给右侧留位），hover/focus/禁用
 * 与 destructive 变体共用同一套 token。
 */
const MenuItemRow: FC<{
  label: string;
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
}> = ({ label, onClick, destructive, disabled, trailing }) => (
  <DropdownMenuItem
    variant={destructive ? "destructive" : "default"}
    disabled={disabled}
    onClick={onClick}
    className={cn(
      "justify-between gap-6 rounded-md px-3 py-2",
      !destructive && "focus:bg-accent",
    )}
  >
    <span className="min-w-0 truncate">{label}</span>
    {trailing}
  </DropdownMenuItem>
);

/**
 * 项目操作菜单（紧贴项目行），形态对齐会话行的 ⋯ 菜单：
 * 纯菜单项（置顶项目 / 编辑项目 / 打开方式 / 复制路径 / 归档 / 从侧栏移除）。
 * 用 Base UI DropdownMenu 而不是 Popover：只有前者支持「打开方式」真正的二级菜单。
 */
export const ProjectSettingsPopover: FC<{
  cwd: string;
  label: string;
  /** ⋯ 触发按钮：base-ui 会把开合语义合并进这个元素 */
  children: ReactElement;
  /** 项目当前是否置顶（置顶项目卡里显示「取消置顶项目」） */
  pinned?: boolean;
  /** 置顶 / 取消置顶项目（无项目实体时不给这个入口） */
  onTogglePin?: () => void;
  /** 打开「编辑项目」弹窗（名称/目录/图标/颜色） */
  onEdit?: () => void;
  /** 仅从侧栏隐藏项目卡（不归档、不解绑会话） */
  onRemove?: () => void;
  /** 归档项目（含会话）。远程 cwd 分组没有项目实体，不给这个入口 */
  onArchive?: () => void;
}> = ({
  cwd,
  label,
  children,
  pinned = false,
  onTogglePin,
  onEdit,
  onRemove,
  onArchive,
}) => {
  const desktop = isDesktop();
  const remote = useIsRemoteWorkspace(cwd);

  const copyProjectPath = async () => {
    try {
      await navigator.clipboard.writeText(cwd);
    } catch {
      toast.error("复制失败");
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={children} />
      <DropdownMenuContent
        side="right"
        align="start"
        sideOffset={6}
        className="w-56 rounded-xl p-1"
        aria-label={`${label} 项目操作`}
      >
        {onTogglePin ? (
          <MenuItemRow
            label={pinned ? "取消置顶项目" : "置顶项目"}
            onClick={onTogglePin}
          />
        ) : null}
        {onEdit ? <MenuItemRow label="编辑项目…" onClick={onEdit} /> : null}

        {/* 文件管理 / 复制：只在桌面壳出现；远程项目不给本机应用入口 */}
        {desktop ? (
          <>
            {!remote ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="gap-6 rounded-md px-3 py-2 focus:bg-accent">
                  <span className="min-w-0 flex-1 truncate">
                    {t("common.openWith.title")}
                  </span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-64">
                  <OpenWithMenuLoader
                    target={{ path: cwd, pathKind: "directory" }}
                    variant="dropdown"
                  />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : null}
            <MenuItemRow
              label="复制路径"
              onClick={() => void copyProjectPath()}
            />
          </>
        ) : null}

        {/* 分隔线与会话「…」菜单同款：-mx-1 铺满卡片内宽（容器已有 p-1） */}
        {onArchive ? (
          <>
            <DropdownMenuSeparator className="bg-border/70 -mx-1" />
            {/* 归档：破坏性动作单独分隔收在菜单最末，红色文字与普通行区分 */}
            <MenuItemRow
              label="归档项目"
              destructive
              onClick={onArchive}
            />
          </>
        ) : null}
        {/* 移除：只隐藏侧栏卡片，不归档、不解绑会话（设置页可恢复显示） */}
        {onRemove ? (
          <MenuItemRow label="从侧栏移除" onClick={onRemove} />
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

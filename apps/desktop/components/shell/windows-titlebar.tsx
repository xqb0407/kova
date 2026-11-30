"use client";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { ThreadNavButtons } from "@/components/agent-thread/thread-nav-buttons";
import { WindowControls } from "@/components/window-controls";
import { Logo } from "@/components/agent-thread/header";
import { MenuIcon, SearchIcon } from "lucide-react";
import { Panel2Icon } from "@/components/icons/panel2-icons";
import { useT } from "@/lib/i18n";
import { editCommand, type EditAction } from "@/desktop-bridge/app";
import { invoke } from "@/desktop-bridge/core";
import { openResourceManager } from "@/lib/resource/api";
import { openExternal } from "@/lib/external-link";
import { FEEDBACK_ISSUES_URL } from "@/lib/feedback";
import { cn } from "@/lib/utils";
import { useEffect, useRef, type FC } from "react";
import { formatShortcutParts, useShortcuts } from "@/lib/shortcuts";
import { captureEditTarget } from "./edit-target";
import { APP_MENUS, type AppActionId } from "./app-menu";

/**
 * Windows / Linux 自绘标题栏（macOS 保持系统标题栏 + 红绿灯，不渲染本组件）。
 *
 * 布局：左侧品牌 + 前进/后退 + 搜索 + 侧栏开合；其右是应用菜单；右端是
 * Win11 尺寸的窗口三键（46×32，贴右缘铺满高度）。整条是深拖拽区（
 * data-drag-region="deep"），preload 会跳过按钮等交互元素，所以菜单/图标
 * 按钮照常可点，空格处可拖窗、双击最大化。
 *
 * 挂在应用壳（base.tsx）而不是聊天壳：设置页与聊天共用同一条窗口 chrome，
 * 设置页只负责标题栏下方的全高内容。设置态隐藏会话导航/侧栏开合（那两项
 * 只对聊天列有意义），菜单与搜索仍在，动作由宿主切回聊天后再落位。
 */
export const WindowsTitlebar: FC<{
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  /** 窄窗（<900px）侧栏是抽屉：标题栏里的菜单键负责打开它 */
  onOpenMobileSidebar: () => void;
  onSearch: () => void;
  onNewThread: () => void;
  /** 切主区视图（收件箱/自动化/插件/资料库/统计/远程） */
  onSelectMenu: (id: string) => void;
  onOpenSettings: () => void;
  /** 跳到设置页指定分区（帮助 → 关于） */
  onOpenSection: (id: string) => void;
  onQuit: () => void;
  /** 设置页打开：标题栏常驻，但会话级控件（历史导航/侧栏开合）隐藏 */
  settingsOpen?: boolean;
}> = ({
  sidebarCollapsed,
  onToggleSidebar,
  onOpenMobileSidebar,
  onSearch,
  onNewThread,
  onSelectMenu,
  onOpenSettings,
  onOpenSection,
  onQuit,
  settingsOpen = false,
}) => {
  const t = useT();
  const bindings = useShortcuts();
  const titlebar = useRef<HTMLElement>(null);
  const editTarget = useRef<ReturnType<typeof captureEditTarget> | null>(null);
  const pendingEdit = useRef<EditAction | null>(null);

  function rememberTarget(target: EventTarget | null) {
    if (target instanceof HTMLElement && !titlebar.current?.contains(target) && !target.closest('[role="menu"]')) {
      editTarget.current = captureEditTarget(target);
    }
  }

  useEffect(() => {
    // 键盘从正文进入标题栏时，菜单打开前的 activeElement 已是按钮。
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && titlebar.current?.contains(event.relatedTarget)) {
        rememberTarget(event.target);
      }
    };
    document.addEventListener("focusout", onFocusOut, true);
    return () => document.removeEventListener("focusout", onFocusOut, true);
  }, []);

  function finishEdit() {
    const action = pendingEdit.current;
    pendingEdit.current = null;
    if (!action) return true; // Esc 等取消路径沿用菜单的焦点返回行为
    const restore = editTarget.current;
    queueMicrotask(() => {
      if (!restore?.()) return;
      if (window.kovaHost) void editCommand(action).catch(console.error);
      else document.execCommand(action); // 浏览器预览
    });
    return false;
  }

  const run = (id: AppActionId) => {
    switch (id) {
      case "newThread":
        return onNewThread();
      case "search":
        return onSearch();
      case "settings":
        return onOpenSettings();
      case "quit":
        return onQuit();
      case "inbox":
      case "automation":
      case "connector":
      case "files":
      case "usage":
      case "remote":
        return onSelectMenu(id);
      case "toggleSidebar":
        return window.matchMedia("(min-width: 900px)").matches ? onToggleSidebar() : onOpenMobileSidebar();
      case "about":
        return onOpenSection("about");
      case "issues":
        openExternal(FEEDBACK_ISSUES_URL);
        return;
      case "devTools":
        // 开/关 WebView DevTools（不写 dev.mode，重启不会自动再开）
        void invoke("toggle_devtools").catch(console.error);
        return;
      case "resourceManager":
        void openResourceManager().catch(console.error);
        return;
      case "undo":
      case "redo":
      case "cut":
      case "copy":
      case "paste":
      case "selectAll":
        // 等 Menu.Popup 解除焦点约束，再恢复编辑器并发出一次命令。
        pendingEdit.current = id;
        return;
    }
  };

  return (
    <header
      ref={titlebar}
      onPointerDownCapture={() => rememberTarget(document.activeElement)}
      data-drag-region="deep"
      // 壁纸模式：标题栏也铺同一张底图，避免窗口顶端出现一条没有壁纸的色带
      data-wallpaper-surface="chrome"
      // 与侧栏同一个淡灰底：整条标题栏是「窗口 chrome」，下方内容才是白卡
      // overflow-hidden：壁纸伪元素的 inset 会按模糊半径向外扩（防边缘发虚），
      // 不裁的话会越过标题栏下缘、以"没盖染色的原图"压在内容区顶部，壁纸下
      // 标题栏就成了一条亮色带（与侧栏/会话卡片的裁切口径保持一致）
      className="bg-muted/55 relative z-30 flex h-12 w-full shrink-0 items-center overflow-hidden pl-2 select-none"
    >
      {/* 只放品牌图标：标题栏右端要给窗口三键留位，文字品牌留给侧栏/欢迎页 */}
      <div className="hidden min-[560px]:flex">
        <Logo collapsed />
      </div>
      <span
        aria-hidden
        className="bg-border/60 mx-1 hidden h-4 w-px shrink-0 min-[560px]:block"
      />
      <div className="flex shrink-0 items-center gap-0.5">
        {settingsOpen ? null : (
          <>
            <TooltipIconButton
              variant="ghost"
              size="icon"
              tooltip={t("chat.sidebar.expand")}
              side="bottom"
              onClick={onOpenMobileSidebar}
              className="size-8 min-[900px]:hidden"
            >
              <MenuIcon className="size-4" />
            </TooltipIconButton>
            <ThreadNavButtons />
          </>
        )}
        <TooltipIconButton
          variant="ghost"
          size="icon"
          tooltip={t("chat.sidebar.search")}
          side="bottom"
          onClick={onSearch}
          className="size-8"
        >
          <SearchIcon className="size-4" />
        </TooltipIconButton>
        {settingsOpen ? null : (
          <TooltipIconButton
            variant="ghost"
            size="icon"
            tooltip={sidebarCollapsed ? t("chat.sidebar.expand") : t("chat.sidebar.collapse")}
            side="bottom"
            onClick={onToggleSidebar}
            // <900 侧栏是抽屉，开合按钮没有可见效果，入口换成左边的汉堡
            className="size-8 max-[899px]:hidden"
          >
            <Panel2Icon className="size-4" />
          </TooltipIconButton>
        )}
      </div>

      {/* 菜单条：极窄窗先让位（导航/搜索/三键始终在），640px 起完整展示 */}
      <div
        role="group"
        aria-label={t("chat.menu.aria")}
        className="ml-1.5 hidden items-center gap-0.5 min-[640px]:flex"
      >
        {APP_MENUS.map((menu) => {
          // 设置态没有聊天侧栏：隐藏侧栏开合项，并收掉因此悬空的尾部分隔线
          const entries = menu.entries.filter(
            (entry) => !(settingsOpen && entry !== "separator" && entry.id === "toggleSidebar"),
          );
          while (entries[entries.length - 1] === "separator") entries.pop();
          return (
          <DropdownMenu key={menu.id}>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  className={cn(
                    "h-7 cursor-default rounded-md px-2.5 text-sm text-foreground/80",
                    "transition-colors duration-100 hover:bg-foreground/[0.06]",
                    "data-[popup-open]:bg-foreground/[0.08]",
                  )}
                />
              }
            >
              {t(menu.labelKey)}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              sideOffset={2}
              className="min-w-52"
              {...(menu.id === "edit" && { finalFocus: finishEdit })}
            >
              {entries.map((entry, index) =>
                entry === "separator" ? (
                  <DropdownMenuSeparator key={`sep-${index}`} />
                ) : (
                  <DropdownMenuItem
                    key={entry.id}
                    onClick={() => run(entry.id)}
                  >
                    <span>
                      {entry.id === "toggleSidebar" ? (
                        <>
                          <span className="min-[900px]:hidden">{t("chat.sidebar.expand")}</span>
                          <span className="hidden min-[900px]:inline">
                            {t(sidebarCollapsed ? "chat.sidebar.expand" : "chat.sidebar.collapse")}
                          </span>
                        </>
                      ) : t(entry.labelKey)}
                    </span>
                    {entry.binding || entry.shortcut ? (
                      <span className="text-muted-foreground ml-auto pl-8 text-xs tabular-nums">
                        {entry.binding ? formatShortcutParts(bindings[entry.binding], false).join("+") : entry.shortcut}
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                ),
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          );
        })}
      </div>

      <div className="min-w-2 flex-1" />
      {/* 内容顶栏的会话级按钮（终端/快速查看/面板）portal 到这里：
         新对话没有标题时内容顶栏整条收起，按钮仍在标题栏里，与原型一致 */}
      <div
        data-slot="titlebar-actions"
        className="flex h-full shrink-0 items-center gap-1"
      />
      <span
        aria-hidden
        data-titlebar-divider
        className="bg-border/60 mx-1.5 h-4 w-px shrink-0"
      />
      <WindowControls variant="inline" />
    </header>
  );
};

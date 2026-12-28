"use client";

import {
  ThreadList,
  ThreadListItems,
  ThreadListRoot,
} from "@/components/assistant-ui/elements/thread-list.aui";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { ThreadNavButtons } from "@/components/agent-thread/thread-nav-buttons";
import { MoveSessionDialogHost } from "@/components/agent-thread/move-session-dialog";
import { HandoffDialogHost } from "@/components/agent-thread/handoff-dialog";
import { ElasticRailHandle } from "@/components/agent-thread/elastic-rail-handle";
import { Button } from "@/components/ui/button";
import { ErrorBoundary } from "@/components/ui/error-boundary";
import dynamicImport from "next/dynamic";
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { isRemoteMode } from "@/lib/remote";
import { useRemoteGatewayRunning } from "@/lib/remote-status";
import { isMacPlatform, isDesktop, isWindowsPlatform } from "@/lib/desktop-env";
import { clearLastThread } from "@/lib/pi/pi-last-thread";
import { projectGroupKey } from "@/lib/pi/pi-projects";
import { restoreLastUsedWorkspace } from "@/lib/workspace/last-used";
import {
  finishNavApply,
  syncNavCurrent,
  useThreadNavState,
} from "@/lib/pi/pi-thread-nav-history";
import {
  formatShortcutParts,
  matchesShortcut,
  useShortcuts,
} from "@/lib/shortcuts";
import { useFluidHover } from "@/hooks/use-fluid-hover";
import { FluidHoverHighlight } from "@/components/fluid-hover-highlight";
import { FluidHoverRow } from "@/components/fluid-hover-row";
import { Logo } from "./header";
import { ThreadListPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import {
  BellIcon,
  ChartColumnIcon,
  MenuIcon,
  MonitorSmartphoneIcon,
  SearchIcon,
  SettingsIcon,
  SquarePen,
  LayoutGrid,
  CalendarCheck2,
} from "lucide-react";
import { inboxBadgeCount, useInboxCounts } from "@/lib/inbox/inbox-store";
import {
  toggleActivityView,
  useActivityView,
} from "@/lib/pi/pi-activity-view";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FC,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Kbd, KbdGroup } from "../ui/kbd";
import { useT } from "@/lib/i18n";
import { LibraryIcon } from "../icons/library-icons";
import { Panel2Icon } from "../icons/panel2-icons";
import { InboxIcon } from "../icons/inbox-icons";

// 搜索视图懒加载：它带行组件全家桶 + 一批 lucide 图标，不该进首屏 chunk
//（仓库既有范式同 SettingsPage）。首次 ⌘K 会多一次 chunk 拉取。
const GlobalSearchView = dynamicImport(
  () =>
    import("@/components/search/global-search-view").then(
      (m) => m.GlobalSearchView,
    ),
  { ssr: false },
);

/** 侧边栏宽度拖拽调节的持久化键（存 px 整数；无值 = 默认 16.25rem 栏宽，
 *  rem 基准跟随全局字号缩放，拖过之后按用户选定的 px 固定）与上下限 */
const RAIL_WIDTH_KEY = "ui.sidebar-width";
const RAIL_MIN_WIDTH = 260;
const RAIL_MAX_WIDTH = 420;

/** 活动视图开关按钮（对齐 Codex 侧栏铃铛 Activity view）：
 *  开启后蓝色圆角底高亮；不画未读/待办小圆点徽标，避免侧栏视觉打扰 */
const ActivityViewToggleButton: FC<{ className?: string }> = ({ className }) => {
  const t = useT();
  const view = useActivityView();
  const active = view.enabled;
  const label = active
    ? t("chat.activityView.disable")
    : t("chat.activityView.enable");
  return (
    <TooltipIconButton
      variant="ghost"
      size="icon"
      tooltip={label}
      aria-label={label}
      aria-pressed={active}
      side="bottom"
      onClick={() => toggleActivityView()}
      className={cn(
        "relative size-8 rounded-lg",
        active &&
          "bg-blue-500/15 text-blue-600 hover:bg-blue-500/20 dark:bg-blue-500/20 dark:text-blue-400 dark:hover:bg-blue-500/25",
        className,
      )}
    >
      <BellIcon className="size-4" />
    </TooltipIconButton>
  );
};

function SearchCrashReset({ onReset }: { onReset: () => void }) {
  const ref = useRef(onReset);
  ref.current = onReset;
  useEffect(() => {
    ref.current();
  }, []);
  return null;
}

type CloneThreadShellProps = {
  children: ReactNode;
  railClassName?: string | undefined;
  collapsed?: boolean | undefined;
  onCollapsedChange?: ((value: boolean) => void) | undefined;
  /** 全局搜索受控开合：宿主 Header 需要把输入行嵌进同一根顶栏 */
  searchOpen?: boolean | undefined;
  onSearchOpenChange?: ((value: boolean) => void) | undefined;
  mobileSidebarOpen?: boolean | undefined;
  onMobileSidebarOpenChange?: ((value: boolean) => void) | undefined;
  /** 受控菜单选中项：由外壳宿主据此切换主区视图（如 "automation"） */
  activeMenu?: string | undefined;
  onActiveMenuChange?: ((value: string) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  headerContent?: ReactNode | undefined;
  sheetTitle?: ReactNode | undefined;
};

export const CloneThreadShell: FC<CloneThreadShellProps> = ({
  children,
  railClassName,
  collapsed,
  onCollapsedChange,
  searchOpen: controlledSearchOpen,
  onSearchOpenChange,
  mobileSidebarOpen,
  onMobileSidebarOpenChange,
  activeMenu,
  onActiveMenuChange,
  onOpenSettings,
  headerContent,
  sheetTitle,
}) => {
  const t = useT();
  // 远程网关运行中：侧边栏远程入口用运行态绿色高亮，关闭即回落默认色
  const remoteRunning = useRemoteGatewayRunning();
  const [internalCollapsed, setInternalCollapsed] = useState(true);
  const [internalMobileOpen, setInternalMobileOpen] = useState(false);
  // 「新对话」是常驻入口而非可选中项，不参与高亮；初始无选中。
  // 受控时（宿主按选中项切换主区视图）内部不再持有，见 collapsed 同款模式。
  const [internalActiveMenu, setInternalActiveMenu] = useState<string>("");
  const menuControlled = activeMenu !== undefined;
  const currentMenu = activeMenu ?? internalActiveMenu;
  const setActiveMenu = (value: string) => {
    if (!menuControlled) setInternalActiveMenu(value);
    onActiveMenuChange?.(value);
  };
  // 红绿灯避让只在 macOS 桌面端（Electron）成立：isMacPlatform() 只看 UA，
  // 网页在 mac 浏览器里打开时同样为 true，但无窗口 chrome，必须走 Logo 分支
  // （与 base.tsx 的 mac 同口径）
  const macDesktop = isDesktop() && isMacPlatform();
  // Windows/Linux 自绘标题栏（macOS 保留系统标题栏 + 红绿灯）：标题栏里
  // 收拢导航/搜索/侧栏开合 + 应用菜单 + 窗口三键，侧栏自带的 h-15 头部让位
  const winDesktop = isDesktop() && !isMacPlatform();
  // 项目分组的展开状态提升到 shell：分区头的「展开全部/收起全部」按钮与
  // 列表共用；移动会话成功后据此自动展开目标组
  const [projOpenDirs, setProjOpenDirs] = useState<Set<string>>(
    () => new Set(),
  );
  // 会话移动成功：把目标目录的组展开。展开状态提升在 shell 层，与
  // 「展开全部」按钮共用
  useEffect(() => {
    const onMoved = (event: Event) => {
      const detail = (
        event as CustomEvent<{ cwd?: string; projectId?: string }>
      ).detail;
      if (!detail?.cwd) return;
      const key = projectGroupKey(detail.projectId, detail.cwd);
      setProjOpenDirs((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
    };
    window.addEventListener("pi:session-moved", onMoved as EventListener);
    return () =>
      window.removeEventListener("pi:session-moved", onMoved as EventListener);
  }, []);
  // 顶部固定菜单与「设置」按钮：与列表同款的 fluid hover。各自独立作用域
  // （与列表容器 padding 不同，高亮不跨容器滑动，进出时淡入淡出）。
  const menuListRef = useRef<HTMLDivElement>(null);
  const menuHover = useFluidHover(menuListRef);
  const settingsRef = useRef<HTMLDivElement>(null);
  // 底部操作栏恒为横向并排（设置 + 使用统计图标），拾取轴向用 "x"。
  // 默认的 "y" 只按纵轴判包含，并排两个按钮的 rect 在纵轴上同时"包含"
  // 指针，后注册的使用统计图标会抢走设置的高亮
  const settingsHover = useFluidHover(settingsRef, { axis: "x" });
  const mobileMenuRef = useRef<HTMLDivElement>(null);
  const mobileMenuHover = useFluidHover(mobileMenuRef);
  const mobileSettingsRef = useRef<HTMLDivElement>(null);
  const mobileSettingsHover = useFluidHover(mobileSettingsRef);

  const [internalSearchOpen, setInternalSearchOpen] = useState(false);
  const searchControlled = controlledSearchOpen !== undefined;
  const searchOpen = controlledSearchOpen ?? internalSearchOpen;
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const searchOpenRefCallback = useRef(onSearchOpenChange);
  searchOpenRefCallback.current = onSearchOpenChange;
  const setSearchOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const value = typeof next === "function" ? next(searchOpenRef.current) : next;
      if (!searchControlled) setInternalSearchOpen(value);
      searchOpenRefCallback.current?.(value);
    },
    [searchControlled],
  );
  const threadIds = useAuiState((s) => s.threads.threadIds);
  const aui = useAui();

  // 导航历史（浏览器式前进/后退，见 pi-thread-nav-history）：记录与执行都
  // 收在本组件——它是唯一同时持有 useAui 与受控 currentMenu 的单例宿主
  // （桌面 aside 与移动抽屉共用一次挂载，tracker 不会双份入栈）
  const navThreadId = useAuiState((s) => s.threads.mainThreadId);
  const navState = useThreadNavState();
  useEffect(() => {
    if (!navThreadId) return;
    syncNavCurrent({ threadId: navThreadId, menu: currentMenu });
  }, [navThreadId, currentMenu]);
  useEffect(() => {
    const pending = navState.pending;
    if (!navState.applying || !pending) return;
    // menu 同步先落；会话异步后落，成功由 tracker 的 id 追平上报解除
    // applying，失败（会话已删等）就地复位——目标条目放弃，栈不回滚
    setActiveMenu(pending.menu);
    if (pending.threadId === navThreadId) return;
    if (!threadIds.includes(pending.threadId)) {
      // 已删会话：switchToThread 对不在列表的 id 不抛错，而是拉空快照、
      // 被 RemoteThreadList 收编成幽灵「新对话」行（见 pi-client-base
      // deleteThread 注释）——直接放弃该条目，不切换
      finishNavApply();
      return;
    }
    try {
      Promise.resolve(aui.threads.switchToThread(pending.threadId)).catch(() =>
        finishNavApply(),
      );
    } catch {
      finishNavApply();
    }
    // 只随导航请求触发；setActiveMenu/aui/navThreadId 取当次渲染闭包值
  }, [navState.applySeq]);

  // 全局快捷键：绑定来自「设置 → 快捷键」，改动即时生效
  const { toggleSearch, newThread } = useShortcuts();
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (matchesShortcut(event, toggleSearch)) {
        event.preventDefault();
        setSearchOpen((open) => !open);
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [toggleSearch]);

  // 新对话：与侧边栏「新对话」按钮同走 aui.threads 开新会话
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (matchesShortcut(event, newThread)) {
        event.preventDefault();
        setSearchOpen(false);
        setActiveMenu("");
        // 动作驱动清"最近打开的会话"指针：刷新后不回旧会话（2026-09-22 修复）
        clearLastThread();
        // 新对话沿用最近选择的项目空间（没有/已失效则留空；与侧栏/命令面板同语义）
        void restoreLastUsedWorkspace().catch(() => {});
        void aui.threads.switchToNewThread();
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [aui, newThread]);

  const handleMenuClick = (item: (typeof menuItems)[number]) => {
    // 搜索是覆盖在主区之上的独立一页：任何侧栏导航都先退出搜索，否则覆盖层
    // 会一直盖住目标页（点了「自动化」看着还停在搜索页）
    setSearchOpen(false);
    // 「新对话」是常驻入口：点击即取消其他菜单项的选中态。本 onClick 与外层
    // ThreadListPrimitive.New 的框架切换是合成关系、两者都会跑；这里动作驱动
    // 清"最近打开的会话"指针，刷新后不再回旧会话（2026-09-22 修复）
    if (item.isNew) {
      setActiveMenu("");
      clearLastThread();
      // 新对话沿用最近选择的项目空间（与侧栏/快捷键入口同语义）
      void restoreLastUsedWorkspace().catch(() => {});
      return;
    }
    // 搜索入口在顶栏折叠按钮左侧（走命令面板），菜单项只保留视图切换
    setActiveMenu(item.id);
    // 菜单项切换的是主区页面：移动端抽屉里点完收起，让视图可见
    setMobileOpen(false);
  };

  // 弹窗式搜索盖在页面上层：后台切换会话/通知回焦不强制关掉它；
  // 打开搜索结果/点击导航时由对应入口显式 setSearchOpen(false) 关闭。

  // A controlled value means the caller renders the chrome that drives it, so
  // the shell omits its own toggle / trigger and forwards changes instead.
  const collapsedControlled = collapsed !== undefined;
  const mobileControlled = mobileSidebarOpen !== undefined;

  const mobileOpen = mobileSidebarOpen ?? internalMobileOpen;
  const sidebarCollapsed = collapsed ?? internalCollapsed;

  const setSidebarCollapsed = (value: boolean) => {
    if (!collapsedControlled) setInternalCollapsed(value);
    onCollapsedChange?.(value);
  };

  // —— 侧边栏宽度拖拽调节 ——
  // railW=null 时 aside/内容列走 var 的 fallback（rem 基准，未拖过 = 原样）。
  // 具体拖拽/弹簧/键盘/可见性都在 ElasticRailHandle 里；这里只负责已提交
  // 宽度的 React 状态与 localStorage。把手在 aside 外层、主区左缘，16px
  // 命中带跨在边框上，且不会压到侧栏右缘的 8px padding 按钮。
  const asideRef = useRef<HTMLElement>(null);
  // 内层内容列：宽度跟随把手逐帧变化（ElasticRailHandle 每帧写 width）。
  // 会话行里的 MarqueeTitle 在 is-resizing 期间直接跳过测量，松手后由
  // rail-resize-end 统一补测，因此跟手不会触发逐行「读布局 + setState」。
  const railInnerRef = useRef<HTMLDivElement>(null);
  const [railW, setRailW] = useState<number | null>(null);
  const railPanelId = useId();
  useEffect(() => {
    const n = Number(window.localStorage.getItem(RAIL_WIDTH_KEY));
    // 旧版本允许拖到 180px：恢复时按新下限钳制，而不是丢弃用户偏好
    if (Number.isFinite(n) && n > 0) {
      setRailW(
        Math.min(RAIL_MAX_WIDTH, Math.max(RAIL_MIN_WIDTH, Math.round(n))),
      );
    }
  }, []);
  const commitRailWidth = (width: number) => {
    const next = Math.min(
      RAIL_MAX_WIDTH,
      Math.max(RAIL_MIN_WIDTH, Math.round(width)),
    );
    setRailW(next);
    try {
      window.localStorage.setItem(RAIL_WIDTH_KEY, String(next));
    } catch {}
  };
  const resetRailWidth = () => {
    asideRef.current?.style.removeProperty("--rail-w");
    asideRef.current?.style.removeProperty("width");
    asideRef.current?.style.removeProperty("transition-duration");
    asideRef.current?.style.removeProperty("will-change");
    railInnerRef.current?.style.removeProperty("width");
    setRailW(null);
    try {
      window.localStorage.removeItem(RAIL_WIDTH_KEY);
    } catch {}
  };
  const setMobileOpen = (open: boolean) => {
    if (!mobileControlled) setInternalMobileOpen(open);
    onMobileSidebarOpenChange?.(open);
  };

  const isNavigationClick = (target: EventTarget | null) =>
    target instanceof Element &&
    !!target.closest(
      '[data-slot="aui_thread-list-item-trigger"], [data-slot="aui_thread-list-new"], [data-slot="aui_thread-list-project-new"]',
    );

  const closeMobileSidebarAfterNavigation = (
    event: MouseEvent<HTMLDivElement>,
  ) => {
    if (!isNavigationClick(event.target)) return;
    setMobileOpen(false);
    // 会话行/新对话是对话区元素：点回对话时清掉页面选中（如自动化）
    setActiveMenu("");
  };

  // 桌面侧：同样的委托挂在线列表面板（tasks 与 projects 两个 tab 共用），
  // 管理页占住主区时点任意会话即切回对话
  const clearMenuAfterNavigation = (event: MouseEvent<HTMLDivElement>) => {
    if (isNavigationClick(event.target)) setActiveMenu("");
  };

  const inboxCounts = useInboxCounts();
  const inboxBadge = inboxBadgeCount(inboxCounts);

  const menuItems = [
    {
      id: "new",
      label: t("chat.sidebar.newChat"),
      icon: SquarePen,
      isNew: true,
      // 与「设置 → 快捷键」的新对话绑定同源，改绑后键帽即时同步
      kbd: (
        <KbdGroup>
          {formatShortcutParts(newThread, isMacPlatform()).map((part, i) => (
            <Kbd key={`${part}-${i}`}>{part}</Kbd>
          ))}
        </KbdGroup>
      ),
    },
    {
      id: "inbox",
      label: t("inbox.sidebar"),
      icon: InboxIcon,
    },
    {
      id: "automation",
      label: t("chat.sidebar.automation"),
      icon: CalendarCheck2,
    },
    { id: "connector", label: t("chat.sidebar.connector"), icon: LayoutGrid },
    { id: "files", label: t("chat.sidebar.library"), icon: LibraryIcon },
    // 「远程」不再占导航席位：与设置/统计一起沉到侧栏底栏（见下）。远程网页端
    // 本来就不显示该入口（它自己就是远程会话），底栏的 isRemoteMode 守门已覆盖
  ];

  return (
    // bg-background
    <div className="relative flex h-full w-full flex-col overflow-hidden">
      {/* 标题栏之下：侧栏 + 主区横向两列（Win 的标题栏横跨整窗，mac/网页无） */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <aside
        ref={asideRef}
        id={railPanelId}
        aria-label={t("chat.sidebar.aria")}
        data-wallpaper-surface="rail"
        style={
          railW === null ? undefined : ({ "--rail-w": `${railW}px` } as CSSProperties)
        }
        className={cn(
          // 折叠动画 = aside 宽度（推挤主区）+ 内层整列 transform（内容平移
          // 出屏）。内层固定栏宽不参与重排：会话再多，行布局在动画期间完全
          // 静止，只有 aside 的盒宽和合成器上的 transform 在动。
          // 拖动中的可见宽度由 ElasticRailHandle 直接写内联 width；松手
          // 弹簧落定后提交 railW，再把内联值交还给类/变量以便折叠动画。
          "bg-surface relative hidden h-full shrink-0 flex-col overflow-hidden border-r min-[900px]:flex",
          "transition-[width] duration-300 ease-drawer motion-reduce:transition-none",
          railClassName,
          sidebarCollapsed ? "w-0" : "w-[var(--rail-w,18.25rem)]",
        )}
      >
        <div
          ref={railInnerRef}
          className={cn(
            "flex h-full w-[var(--rail-w,18.25rem)] shrink-0 flex-col",
            "transition-transform duration-300 ease-drawer motion-reduce:transition-none",
            sidebarCollapsed ? "-translate-x-full" : "translate-x-0",
          )}
        >
        {/* header */}
        <div
          data-drag-region={isDesktop() ? "deep" : undefined}
          className={cn(
            "flex h-15 shrink-0 items-center overflow-hidden px-2 gap-2",
            // Windows：导航/搜索/开合已收进标题栏，侧栏头部整条让位
            winDesktop && "hidden",
            // macOS 桌面端：内容靠右（左上为悬浮红绿灯位）；Windows/网页：Logo 靠左、操作靠右
            macDesktop ? "justify-end" : "justify-start",
            // 红绿灯在窗口顶部 48px 带内垂直居中（见主进程 window.ts
            // trafficLightPosition）：60px 顶栏补 12px 下内边距，内容行也落进
            // 同一条 48px 带——与主区 Header（h-12）同轴，红绿灯在展开/收起
            // 两种布局下都居中
            macDesktop && "pb-3",
          )}
        >
          {!collapsedControlled && (
            <TooltipIconButton
              variant="ghost"
              size="icon"
              tooltip={sidebarCollapsed ? t("chat.sidebar.expand") : t("chat.sidebar.collapse")}
              side="right"
              onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
              className="size-8"
            >
              <Panel2Icon className="size-4" />
            </TooltipIconButton>
          )}
          {(() => {
            // 导航（后退/前进）与搜索入口在折叠按钮左侧（折叠按钮经
            // headerContent 传入）。折叠时内容随整列平移出屏，无需卸载；
            // mac 桌面端的红绿灯避让（ml-18）由组内第一个元素（后退）承接
            const navButtons = (
              <ThreadNavButtons className={cn(macDesktop && "ml-18")} />
            );
            const searchButton = (
              <TooltipIconButton
                variant="ghost"
                size="icon"
                tooltip={t("chat.sidebar.search")}
                side="bottom"
                onClick={() => setSearchOpen(true)}
                className="size-8"
              >
                <SearchIcon className="size-4" />
              </TooltipIconButton>
            );
            const inner =
              headerContent !== undefined
                ? headerContent
                : !sidebarCollapsed && (
                    <span className="ml-2 truncate text-sm font-medium">
                      Chats
                    </span>
                  );
            if (macDesktop)
              return (
                <>
                  {navButtons}
                  {searchButton}
                  {inner}
                </>
              );
            // Windows/网页：Logo 靠左，导航与搜索、折叠按钮靠右（窗口控制在主 Header 右上角）
            return (
              <>
                {!sidebarCollapsed && <Logo />}
                <div className="ml-auto flex items-center gap-1">
                  {navButtons}
                  {searchButton}
                  {inner}
                </div>
              </>
            );
          })()}
        </div>

        {/* 固定的四个菜单项 */}
        <div className={cn("shrink-0 px-2 pt-0", winDesktop && "pt-2")}>
          <nav aria-label={t("chat.sidebar.aria")}>
          <div
            ref={menuListRef}
            className="relative flex flex-col gap-0.5"
            {...menuHover.handlers}
          >
            <FluidHoverHighlight hover={menuHover} className="rounded-md" />
            {menuItems.map((item, index) => {
              const Icon = item.icon;
              const button = (
                <Button
                  variant="ghost"
                  className={cn(
                    // hover 反馈交给 FluidHoverHighlight：压掉 ghost 变体
                    // 自带的 hover 底色，避免与高亮叠加
                    // 字重/颜色与底部「设置」同一套：导航项统一 normal +
                    // foreground/80（medium 在行密度高的侧栏里整体偏重），
                    // hover/选中由 hover:text-foreground 与选中分支推到全亮
                    "h-8 w-full text-sm justify-between gap-2 rounded-md px-2.5 font-normal text-foreground/80 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent group",
                    // 选中态与会话行一致用 bg-hover（而不是 bg-selected）：
                    // 窗口材质/透明窗口下 --selected 会变成一块偏实的灰，
                    // 与对话列表的选中观感不一致（同 thread-list 的选中口径）；
                    // 文字推到全亮——底色之外再给一层「当前在这」的信号，
                    // 未选中保持 /80
                    !item.isNew && !searchOpen && currentMenu === item.id
                      ? "bg-hover text-foreground"
                      : "text-foreground/80",
                    // 首行右侧挂活动筛选铃铛（顶栏已有搜索，不重复放放大镜）
                    item.isNew && "min-w-0 flex-1",
                  )}
                  onClick={() => handleMenuClick(item)}
                  aria-label={item.label}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Icon className="size-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </div>
                <div className="flex shrink-0 items-center gap-1">
                  {item.id === "inbox" && inboxBadge > 0 ? (
                    <span
                      className={cn(
                        "bg-primary text-primary-foreground inline-flex h-5 shrink-0 items-center justify-center rounded-full text-[11px] leading-none font-semibold tabular-nums",
                        // 一位/两位数字固定 20×20 正方形（去掉横向 padding 才严格等宽高）；
                        // 仅 99+ 时横向撑开为胶囊
                        inboxBadge > 99 ? "min-w-5 px-1.5" : "size-5",
                      )}
                    >
                      {inboxBadge > 99 ? "99+" : inboxBadge}
                    </span>
                  ) : null}
                  {item.kbd && !(item.isNew && !sidebarCollapsed) ? (
                    <div className="hidden group-hover:block">{item.kbd}</div>
                  ) : null}
                </div>
                </Button>
              );

              return (
                <FluidHoverRow
                  key={item.id}
                  registerItem={menuHover.registerItem}
                  index={index}
                >
                  {item.isNew ? (
                    // 正常 flex 并排：新对话按钮 flex-1 min-w-0 占剩余宽度，铃铛 shrink-0
                    // 固定尺寸兄弟节点。不用 absolute 叠放，侧栏任意宽度都不挤压、不变形。
                    // 铃铛 me-2（右外边距 8px）使其中心 x = 行宽 - 8 - 12 = 行宽 - 20，
                    // 与收件箱徽标中心 x = 行宽 - px-2.5(10) - 10 = 行宽 - 20 精确对齐。
                    <div className="flex w-full min-w-0 items-center">
                      <ThreadListPrimitive.New asChild>
                        {button}
                      </ThreadListPrimitive.New>
                      {!sidebarCollapsed ? (
                        <span
                          className="me-2 inline-flex shrink-0"
                          onClick={(e) => e.stopPropagation()}
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          <ActivityViewToggleButton className="size-6! shrink-0 rounded-md" />
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    button
                  )}
                </FluidHoverRow>
              );
            })}
          </div>
          </nav>
        </div>

        {/* 会话列表独立边界：列表崩了只塌这一块，菜单/设置按钮照常可用，
            用户仍能开新对话、切管理页（ErrorBoundary 里已自动上报） */}
        <ErrorBoundary label="会话列表">
          <ThreadListRoot
            onClick={clearMenuAfterNavigation}
            className={cn(
              // min-h-0：flex-1 子项默认 min-height:auto，列表内容长时会撑高
              // 整个 aside 列、把上方菜单顶出去——溢出滚动必须锁在本容器内。
              // 恒为整栏宽：折叠动画期间列表不参与重排（外层整列 transform 出屏）
              // w-full 跟随内层（内层才是宽度所有者）：拖拽期间内层宽度被冻结，
              // 列表就不会逐帧重排，行内 ResizeObserver 也不再每帧回调
              "relative min-h-0 w-full flex-1 overflow-y-auto p-3",
            )}
          >
            <ThreadListItems
              aria-hidden={sidebarCollapsed}
              inert={sidebarCollapsed}
              openDirs={projOpenDirs}
              onOpenDirsChange={setProjOpenDirs}
            />
          </ThreadListRoot>
        </ErrorBoundary>
        {/* 底部固定：设置 + 远程 + 使用统计（远程模式下整块隐藏：模型/技能/
            远程配置均为桌面专属）。远程与统计是图标按钮，activeMenu 驱动主区
            视图切换（与自动化页同机制），再次点击返回聊天；fluid hover 依次
            注册为 index 1（远程）、2（统计）*/}
        {!isRemoteMode() && (
          <div
            ref={settingsRef}
            className="relative flex shrink-0 items-center gap-0.5 p-2"
            {...settingsHover.handlers}
          >
            <FluidHoverHighlight hover={settingsHover} className="rounded-md" />
            <FluidHoverRow
              registerItem={settingsHover.registerItem}
              index={0}
              className="min-w-0 flex-1"
            >
              <Button
                variant="ghost"
                className={cn(
                  "h-8 w-full cursor-pointer justify-start gap-2 rounded-md px-2.5 text-sm font-normal text-foreground/80 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent",
                  currentMenu === "settings" && "bg-hover text-foreground",
                )}
                onClick={() => {
                  setSearchOpen(false);
                  onOpenSettings?.();
                }}
              >
                <SettingsIcon className="size-4 shrink-0" />
                <span className="whitespace-nowrap">{t("chat.sidebar.settings")}</span>
              </Button>
            </FluidHoverRow>
            <FluidHoverRow registerItem={settingsHover.registerItem} index={1}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("chat.sidebar.remote")}
                title={
                  remoteRunning
                    ? `${t("chat.sidebar.remote")} · ${t("remote.settings.statusRunning")}`
                    : t("chat.sidebar.remote")
                }
                className={cn(
                  "shrink-0 font-normal hover:bg-transparent dark:hover:bg-transparent",
                  remoteRunning
                    ? "text-emerald-600 hover:text-emerald-600 dark:text-emerald-400 dark:hover:text-emerald-400"
                    : "text-foreground/80 hover:text-foreground",
                  currentMenu === "remote" && "bg-hover",
                  currentMenu === "remote" && !remoteRunning && "text-foreground",
                )}
                onClick={() => setActiveMenu(currentMenu === "remote" ? "" : "remote")}
              >
                <MonitorSmartphoneIcon className="size-4 shrink-0" />
              </Button>
            </FluidHoverRow>
            <FluidHoverRow registerItem={settingsHover.registerItem} index={2}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("chat.sidebar.usageStats")}
                title={t("chat.sidebar.usageStats")}
                className={cn(
                  "shrink-0 font-normal text-foreground/80 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent",
                  currentMenu === "usage" && "bg-hover text-foreground",
                )}
                onClick={() => setActiveMenu(currentMenu === "usage" ? "" : "usage")}
              >
                <ChartColumnIcon className="size-4 shrink-0" />
              </Button>
            </FluidHoverRow>
          </div>
        )}
        </div>
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        {!mobileControlled && (
          <div className="absolute top-2 left-2 z-20 min-[900px]:hidden">
            <SheetTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="bg-background/70 size-8"
                >
                  <MenuIcon className="size-4" />
                  <span className="sr-only">Open chat history</span>
                </Button>
              }
            />
          </div>
        )}
        <SheetContent side="left" className="flex flex-col p-0">
          <SheetTitle className="flex h-12 shrink-0 items-center justify-between px-4 text-sm font-medium">
            <span>{sheetTitle ?? "Chats"}</span>
            <ActivityViewToggleButton className="mr-6" />
          </SheetTitle>

          {/* 移动端的四个菜单 */}
          <div className="shrink-0 px-4 pt-2">
            <nav aria-label={t("chat.sidebar.aria")}>
            <div
              ref={mobileMenuRef}
              className="relative flex flex-col gap-0.5"
              {...mobileMenuHover.handlers}
            >
              <FluidHoverHighlight
                hover={mobileMenuHover}
                className="rounded-md"
              />
              {menuItems.map((item, index) => {
                const Icon = item.icon;
                const button = (
                  <Button
                    variant="ghost"
                    className={cn(
                      "h-8 w-full justify-start gap-2 rounded-md px-2.5 text-sm font-normal text-foreground/80 hover:bg-transparent dark:hover:bg-transparent hover:text-foreground",
                      !item.isNew && !searchOpen && currentMenu === item.id && "bg-hover",
                    )}
                    onClick={() => handleMenuClick(item)}
                    aria-label={item.label}
                  >
                    <Icon className="size-4 shrink-0" />
                    <span className="whitespace-nowrap">{item.label}</span>
                    {item.id === "inbox" && inboxBadge > 0 ? (
                      <span
                        className={cn(
                          "bg-primary text-primary-foreground ml-auto inline-flex h-5 shrink-0 items-center justify-center rounded-full text-[11px] leading-none font-semibold tabular-nums",
                          inboxBadge > 99 ? "min-w-5 px-1.5" : "size-5",
                        )}
                      >
                        {inboxBadge > 99 ? "99+" : inboxBadge}
                      </span>
                    ) : null}
                  </Button>
                );

                return (
                  <FluidHoverRow
                    key={item.id}
                    registerItem={mobileMenuHover.registerItem}
                    index={index}
                  >
                    {item.isNew ? (
                      <ThreadListPrimitive.New asChild>
                        {button}
                      </ThreadListPrimitive.New>
                    ) : (
                      button
                    )}
                  </FluidHoverRow>
                );
              })}
            </div>
            </nav>
          </div>

          <ErrorBoundary label="会话列表">
            <div
              className="relative flex-1 overflow-y-auto p-3"
              onClick={closeMobileSidebarAfterNavigation}
            >
              <ThreadList
                openDirs={projOpenDirs}
                onOpenDirsChange={setProjOpenDirs}
              />
            </div>
          </ErrorBoundary>

          {/* 移动端底部固定：设置 + 远程（远程模式下隐藏） */}
          {!isRemoteMode() && (
            <div
              ref={mobileSettingsRef}
              className="relative shrink-0 border-t p-4"
              {...mobileSettingsHover.handlers}
            >
              <FluidHoverHighlight
                hover={mobileSettingsHover}
                className="rounded-md"
              />
              <FluidHoverRow
                registerItem={mobileSettingsHover.registerItem}
                index={0}
              >
                <Button
                  variant="ghost"
                  className="h-8 w-full justify-start gap-2 rounded-md px-2.5 text-sm font-normal text-foreground/80 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent"
                  onClick={() => {
                    setSearchOpen(false);
                    setMobileOpen(false);
                    onOpenSettings?.();
                  }}
                >
                  <SettingsIcon className="size-4 shrink-0" />
                  <span className="whitespace-nowrap">{t("chat.sidebar.settings")}</span>
                </Button>
              </FluidHoverRow>
              <FluidHoverRow
                registerItem={mobileSettingsHover.registerItem}
                index={1}
              >
                <Button
                  variant="ghost"
                  title={
                    remoteRunning
                      ? `${t("chat.sidebar.remote")} · ${t("remote.settings.statusRunning")}`
                      : t("chat.sidebar.remote")
                  }
                  className={cn(
                    "h-8 w-full justify-start gap-2 rounded-md px-2.5 text-sm font-normal hover:bg-transparent dark:hover:bg-transparent",
                    remoteRunning
                      ? "text-emerald-600 hover:text-emerald-600 dark:text-emerald-400 dark:hover:text-emerald-400"
                      : "text-foreground/80 hover:text-foreground",
                    currentMenu === "remote" && "bg-hover",
                    currentMenu === "remote" && !remoteRunning && "text-foreground",
                  )}
                  onClick={() => {
                    setSearchOpen(false);
                    setMobileOpen(false);
                    setActiveMenu(currentMenu === "remote" ? "" : "remote");
                  }}
                >
                  <MonitorSmartphoneIcon className="size-4 shrink-0" />
                  <span className="whitespace-nowrap">{t("chat.sidebar.remote")}</span>
                </Button>
              </FluidHoverRow>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* 移动会话对话框全局挂载一次：行菜单把请求投进模块级 store */}
      <MoveSessionDialogHost />
      {/* 交接至新对话：顶栏「更多」与侧边栏行菜单共用同一对话框 */}
      <HandoffDialogHost />

      {/* 全局搜索（⌘K / 侧边栏搜索按钮）：右侧主区**覆盖层**。
          children 必须保持挂载——早先实现是"用搜索视图替换 children"，
          替换会让主区里的 ResizablePanelGroup 卸载重挂；重挂时的初始尺寸
          会被 onResize 的"拖拽兜底"（!collapsed && !panelShown &&
          size>=MIN ⇒ 想展开）误判成用户手势，把用户关掉的面板重新打开
          （自动化页按 Esc 关搜索即复现）。覆盖层方案零卸载、零 resize 事件，
          侧栏仍在覆盖区之外保持可点。 */}
      <div
        className={cn(
          "relative min-w-0 flex-1",
          // mac：左缘投影（内容浮在侧栏上）；Windows/Linux 不画阴影
          isMacPlatform() &&
            !collapsed &&
            "md:shadow-[-6px_0_14px_-6px_rgba(0,0,0,0.04)] md:dark:shadow-[-6px_0_14px_-6px_rgba(0,0,0,0.20)]",
        )}
      >
        {/* 内容浮层。Windows 主内容卡片自带圆角描边：卡片只圆自己的
            背景，圆角缺口（卡片矩形角与圆弧之间）后面必须有一层和
            标题栏/侧栏同色的窗底，否则会露出 body 的 bg-background
            （白底）——看起来就是"圆角外还有一块方的"。窗口材质开启时
            bg-muted/55 同样是纱层，灰环过渡不变。 */}
        <div
          // 壁纸模式下这块灰底要让位给整窗壁纸底层（globals.css），否则
          // 会把内容区整片压灰；不开壁纸时它继续兜住圆角缺口。
          // winDesktop 下接管内容列的染色层：圆角缺口与卡片内部共用一层
          // 染色，缺口不会露出未染色的原图（看起来像一圈缝隙）
          data-content-backdrop
          // Windows 整窗底层直接画在 root 上，内容列这层负责罩染色膜；
          // 与会话卡同套区域名，CSS 才能按 chat/pages 目标决定是否铺壁纸。
          data-wallpaper-surface={winDesktop ? (activeMenu === "" ? "chat" : "pages") : undefined}
          className={cn(
            "relative h-full w-full overflow-hidden",
            isDesktop() && isWindowsPlatform() && "bg-surface",
          )}
        >
          {children}
          {/* 全局搜索弹窗：居中 Dialog 盖在当前页面之上，不替换主区、不收起右侧面板 */}
          <ErrorBoundary
            label="全局搜索"
            fallback={() => (
              // 崩了自动复位 open，避免 searchOpen 卡在 true 导致搜索入口永久失灵
              <SearchCrashReset onReset={() => setSearchOpen(false)} />
            )}
          >
            <GlobalSearchView
              open={searchOpen}
              onOpenChange={setSearchOpen}
              onNewThread={(restoreWorkspace = true) => {
                setSearchOpen(false);
                setActiveMenu("");
                clearLastThread();
                if (restoreWorkspace) void restoreLastUsedWorkspace().catch(() => {});
                void aui.threads.switchToNewThread();
              }}
            />
          </ErrorBoundary>
        </div>
        {!sidebarCollapsed && (
          <ElasticRailHandle
            asideRef={asideRef}
            innerRef={railInnerRef}
            minWidth={RAIL_MIN_WIDTH}
            maxWidth={RAIL_MAX_WIDTH}
            controlsId={railPanelId}
            onCommit={commitRailWidth}
            onReset={resetRailWidth}
          />
        )}
      </div>
      </div>
    </div>
  );
};

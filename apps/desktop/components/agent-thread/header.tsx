"use client";

import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { PiModelPicker } from "@/components/agent-thread/model-picker";
import { ThreadNavButtons } from "@/components/agent-thread/thread-nav-buttons";
import { cn } from "@/lib/utils";
import { isMacPlatform, isDesktop } from "@/lib/desktop-env";
import { WindowControls } from "@/components/window-controls";
import { useAui, useAuiState } from "@assistant-ui/react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowRightLeftIcon,
  ChevronDownIcon,
  CopyIcon,
  FolderInputIcon,
  FolderOpenIcon,
  GitBranchIcon,
  HashIcon,
  MailIcon,
  MailOpenIcon,
  MenuIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  ShareIcon,
  TrashIcon,
  WaypointsIcon,
} from "lucide-react";
import Image from "next/image";
import logo from "@/public/favicon/icon.png";
import { Button } from "@/components/ui/button";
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
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "@/components/ui/toast";
import { RenameTaskDialog } from "@/components/agent-thread/rename-task-dialog";
import { openHandoffDialog } from "@/components/agent-thread/handoff-dialog";
import { openMoveSessionDialog } from "@/components/agent-thread/move-session-dialog";
import { TerminalToggleButton } from "@/components/agent-thread/terminal-toggle-button";
import { HeaderTerminalActions } from "@/components/agent-thread/header-terminal-actions";
import { QuickViewToggleButton } from "@/components/agent-thread/quick-view-popover";
import {
  OpenWithButton,
  OpenWithMenuLoader,
  type OpenWithTargetResolver,
} from "@/components/files/open-with/open-with";
import { usePanelActivity } from "@/lib/panels/panel-activity";
import { taskWorkspaceDir, useTaskWorkspaceRoot } from "@/lib/workspace/task-workspace";
import { useThreadTodos } from "@/lib/pi/pi-todo";
import { useThreadTitle } from "@/lib/pi/pi-thread-titles";
import {
  pathBasename,
  useWorkspace,
  useWorkspaceProjectId,
} from "@/lib/workspace/workspace-store";
import { useProjectLabel } from "@/lib/projects/project-display-name";
import { useProjectEntityLabel } from "@/lib/pi/pi-projects";
import { openPanelTab } from "@/lib/panels/panel-tabs";
import {
  forkPiSession,
  piSessionCwdMap,
  piSessionIdForThread,
  piSessionWorktreeIdMap,
  useSessionPrefsVersion,
} from "@/lib/pi/pi-thread-adapter";
import { togglePinSession, useIsPinned } from "@/lib/pi/pi-pinned-sessions";
import {
  toggleSessionUnread,
  useIsThreadUnread,
} from "@/lib/pi/pi-unread-sessions";
import { usePendingInteractionKind } from "@/lib/pi/pi-interactions";
import { usePiSessionRunning } from "@/lib/pi/pi-running";
import { enterShareMode } from "@/lib/share/share-store";
import { WorkspaceGitBranchMenu } from "@/components/agent-thread/git-branch-menu";
import { ProjectFolderOpenIcon } from "@/components/icons/project-folder-icons";
import { useEffect, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { openExternal } from "@/lib/external-link";
import { FEEDBACK_ISSUES_URL } from "@/lib/feedback";
import GithubMono from "@lobehub/icons/es/Github/components/Mono";
import { useT } from "@/lib/i18n";
import { PanelIcon } from "../icons/panel-icons";
import { Panel2Icon } from "../icons/panel2-icons";

export const Logo: FC<{ collapsed?: boolean }> = ({ collapsed = false }) => {
  const t = useT();
  return (
    <div
      className={cn(
        "flex items-center text-sm font-medium",
        collapsed ? "size-8 shrink-0 justify-center" : "min-w-0 gap-2 px-2",
      )}
    >
      <Image
        src={logo}
        alt="Kova"
        className="size-5 shrink-0"
      />
      {!collapsed && (
        <span className="text-foreground/90 truncate">{t("chat.header.brand")}</span>
      )}
    </div>
  );
};

const ModelPicker: FC = () => {
  return <PiModelPicker />;
};

/**
 * 会话标题胶囊 + 弹出菜单（对齐 Codex 顶栏交互）。
 *
 * 标题本身就是菜单触发器：点击弹出当前会话的完整操作；拖拽区里的按钮必须
 * 标 data-drag-region="false"，否则 mousedown 会先被窗口拖动拦截。
 * 空会话（状态 new）没有可管理对象，重命名/归档/删除按可用性置灰。
 */
const ThreadHeaderMenu: FC = () => {
  const t = useT();
  const aui = useAui();
  // 只选 primitive 切片：旧写法 find() 返回条目对象，assistant-ui 每次
  // thread/extras 更新（流式每帧）都可能换引用，导致整个 Header 子树每帧重渲。
  const mainThreadId = useAuiState((s) => s.threads.mainThreadId);
  const mainThreadExists = useAuiState((s) => {
    const id = s.threads.mainThreadId;
    return s.threads.threadItems.some((item) => item.id === id);
  });
  const remoteId = useAuiState((s) => {
    const id = s.threads.mainThreadId;
    return s.threads.threadItems.find((item) => item.id === id)?.remoteId;
  });
  const snapshotTitle = useAuiState((s) => {
    const id = s.threads.mainThreadId;
    return s.threads.threadItems.find((item) => item.id === id)?.title;
  });
  const status = useAuiState((s) => {
    const id = s.threads.mainThreadId;
    return s.threads.threadItems.find((item) => item.id === id)?.status;
  });
  const traceSessionId = mainThreadExists
    ? piSessionIdForThread(mainThreadId)
    : undefined;
  // 与侧边栏会话行同口径：优先 remoteId，草稿态再回落 registry 里的会话 id
  const sessionId = remoteId ?? traceSessionId;
  useSessionPrefsVersion();
  const liveTitle = useThreadTitle(sessionId);
  const title = liveTitle ?? snapshotTitle;
  const isNew = status === "new";
  const archived = status === "archived";
  const canManage = mainThreadExists && !isNew;
  const pinned = useIsPinned(sessionId);
  const unread = useIsThreadUnread(sessionId);
  const pendingKind = usePendingInteractionKind(sessionId);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const runningExternally = usePiSessionRunning(sessionId);
  const running = isRunning || runningExternally;
  const worktreeId = sessionId
    ? piSessionWorktreeIdMap.get(sessionId)
    : undefined;
  const desktop = isDesktop();

  const [renameOpen, setRenameOpen] = useState(false);
  const [branching, setBranching] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (!mainThreadExists) return null;

  const displayTitle = title || t("common.newChat");

  const resolveSessionDir = async (
    id: string,
  ): Promise<{ cwd: string; path: string } | null> => {
    const cwd = piSessionCwdMap.get(id);
    if (cwd) return { cwd, path: "." };
    const base = await taskWorkspaceDir();
    return base ? { cwd: base, path: id } : null;
  };

  const resolveSessionDirTarget: OpenWithTargetResolver = async () => {
    if (!sessionId) return null;
    const dir = await resolveSessionDir(sessionId);
    if (!dir) {
      toast.add({
        title: t("chat.header.menu.resolveDirFailed"),
        type: "warning",
      });
      return null;
    }
    return { cwd: dir.cwd, path: dir.path, pathKind: "directory" };
  };

  const copySessionPath = async () => {
    if (!sessionId) return;
    const dir = await resolveSessionDir(sessionId);
    if (!dir) {
      toast.add({
        title: t("chat.header.menu.resolveDirFailed"),
        type: "warning",
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(
        dir.path === "." ? dir.cwd : `${dir.cwd}/${dir.path}`,
      );
      toast.add({ title: t("chat.header.menu.copiedPath"), type: "success" });
    } catch {
      toast.add({ title: t("chat.header.menu.copyFailed"), type: "warning" });
    }
  };

  const copySessionId = async () => {
    if (!sessionId) return;
    try {
      await navigator.clipboard.writeText(sessionId);
      toast.add({
        title: t("chat.header.menu.copiedSessionId"),
        type: "success",
      });
    } catch {
      toast.add({ title: t("chat.header.menu.copyFailed"), type: "warning" });
    }
  };

  const openTrace = () => {
    if (!traceSessionId) return;
    openPanelTab("loop", { sessionId: traceSessionId });
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  const branch = async () => {
    if (!sessionId || branching) return;
    setBranching(true);
    try {
      const newRemoteId = await forkPiSession(sessionId);
      await aui.threads.reload();
      await aui.threads.switchToThread(newRemoteId);
    } catch (err) {
      toast.add({
        title: t("chat.header.menu.branchFailed"),
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setBranching(false);
    }
  };

  const moveBlockedReason = running
    ? t("chat.header.menu.reasonRunning")
    : pendingKind
      ? t("chat.header.menu.reasonPending")
      : worktreeId
        ? t("chat.header.menu.reasonWorktree")
        : null;
  const moveLabel = moveBlockedReason
    ? t("chat.header.menu.moveBlocked", { reason: moveBlockedReason })
    : t("chat.header.menu.move");

  const askMove = () => {
    if (!sessionId || moveBlockedReason) return;
    openMoveSessionDialog(sessionId);
  };

  const toggleArchived = async () => {
    if (!mainThreadExists || !canManage) return;
    try {
      if (archived) {
        await (aui.threads
          .item({ id: mainThreadId })
          .unarchive() as unknown as Promise<void>);
      } else {
        await (aui.threads
          .item({ id: mainThreadId })
          .archive() as unknown as Promise<void>);
      }
    } catch (err) {
      toast.add({
        title: t(
          archived
            ? "chat.header.menu.unarchiveFailed"
            : "chat.header.menu.archiveFailed",
        ),
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    }
  };

  const confirmDelete = async () => {
    if (deleting || !mainThreadExists) return;
    setDeleting(true);
    try {
      // 删除当前会话时 core 会先自动切走；store client 的 delete 声明是
      // void，运行时返回 Promise（与侧边栏行删除同一链路）
      await (aui.threads
        .item({ id: mainThreadId })
        .delete() as unknown as Promise<void>);
    } catch (err) {
      toast.add({
        title: t("chat.header.menu.deleteFailed"),
        description: err instanceof Error ? err.message : String(err),
        type: "error",
      });
    } finally {
      setDeleting(false);
      setDeleteOpen(false);
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              data-drag-region="false"
              data-slot="thread-header-menu-trigger"
              aria-label={t("chat.header.menu.triggerAria", {
                title: displayTitle,
              })}
              className="h-8 max-w-[min(42vw,24rem)] min-w-0 shrink gap-1 rounded-full px-3 text-sm font-medium hover:bg-muted data-popup-open:bg-muted"
            />
          }
        >
          <span className="min-w-0 truncate">{displayTitle}</span>
          <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="bottom"
          sideOffset={6}
          className="w-64 rounded-xl p-1.5"
        >
          <DropdownMenuItem
            disabled={!sessionId}
            onClick={() => {
              if (sessionId) togglePinSession(sessionId);
            }}
            className="gap-2 rounded-md px-3 py-2"
          >
            {pinned ? (
              <PinOffIcon className="size-4" />
            ) : (
              <PinIcon className="size-4" />
            )}
            {t(pinned ? "chat.header.menu.unpin" : "chat.header.menu.pin")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!canManage}
            onClick={() => setRenameOpen(true)}
            className="gap-2 rounded-md px-3 py-2"
          >
            <PencilIcon className="size-4" />
            {t("chat.header.renameTask")}
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger
              disabled={!sessionId}
              className="gap-2 rounded-md px-3 py-2"
            >
              <CopyIcon className="size-4" />
              <span>{t("chat.header.menu.copy")}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-48 rounded-xl p-1">
              {desktop ? (
                <DropdownMenuItem
                  onClick={() => void copySessionPath()}
                  className="gap-2 rounded-md px-3 py-2"
                >
                  <CopyIcon className="size-4" />
                  {t("chat.header.menu.copyPath")}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem
                onClick={() => void copySessionId()}
                className="gap-2 rounded-md px-3 py-2"
              >
                <HashIcon className="size-4" />
                {t("chat.header.menu.copySessionId")}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            disabled={!sessionId}
            onClick={() => {
              if (sessionId) toggleSessionUnread(sessionId);
            }}
            className="gap-2 rounded-md px-3 py-2"
          >
            {unread ? (
              <MailOpenIcon className="size-4" />
            ) : (
              <MailIcon className="size-4" />
            )}
            {t(unread ? "chat.header.menu.markRead" : "chat.header.menu.markUnread")}
          </DropdownMenuItem>
          {desktop ? (
            <DropdownMenuItem
              disabled={!sessionId || moveBlockedReason != null}
              onClick={askMove}
              className="gap-2 rounded-md px-3 py-2"
            >
              <FolderInputIcon className="size-4" />
              {moveLabel}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            disabled={!sessionId || branching}
            onClick={() => void branch()}
            className="gap-2 rounded-md px-3 py-2"
          >
            <GitBranchIcon className="size-4" />
            {t("chat.header.menu.fork")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!sessionId || running || branching}
            onClick={() => {
              if (sessionId) openHandoffDialog(sessionId);
            }}
            className="gap-2 rounded-md px-3 py-2"
          >
            <ArrowRightLeftIcon className="size-4" />
            {t("chat.handoff.action")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {desktop ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger
                disabled={!sessionId}
                className="gap-2 rounded-md px-3 py-2"
              >
                <FolderOpenIcon className="size-4" />
                <span>{t("common.openWith.title")}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-64 rounded-xl p-1">
                <OpenWithMenuLoader
                  resolveTarget={resolveSessionDirTarget}
                  variant="dropdown"
                  disabled={!sessionId}
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          <DropdownMenuItem
            disabled={!traceSessionId}
            onClick={openTrace}
            className="gap-2 rounded-md px-3 py-2"
          >
            <WaypointsIcon className="size-4" />
            {t("chat.header.trace")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => enterShareMode()}
            className="gap-2 rounded-md px-3 py-2"
          >
            <ShareIcon className="size-4" />
            {t("chat.header.shareChat")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={!canManage}
            onClick={() => void toggleArchived()}
            className="gap-2 rounded-md px-3 py-2"
          >
            {archived ? (
              <ArchiveRestoreIcon className="size-4" />
            ) : (
              <ArchiveIcon className="size-4" />
            )}
            {t(archived ? "chat.header.menu.unarchive" : "chat.header.menu.archive")}
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            disabled={!canManage}
            onClick={() => setDeleteOpen(true)}
            className="gap-2 rounded-md px-3 py-2"
          >
            <TrashIcon className="size-4" />
            {t("chat.header.menu.delete")}
          </DropdownMenuItem>
          {/* 会话操作与全局反馈之间分一条线：GitHub Issues 不属于当前会话 */}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() => openExternal(FEEDBACK_ISSUES_URL)}
            className="gap-2 rounded-md px-3 py-2"
          >
            <GithubMono className="size-4" />
            {t("chat.header.githubIssues")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameTaskDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        currentTitle={title ?? ""}
        // store client 的 rename 声明是 void，运行时返回 Promise（可等待、可捕获失败）
        onRename={(nextTitle) =>
          aui.threads
            .item("main")
            .rename(nextTitle) as unknown as Promise<void>
        }
      />
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("chat.threadList.deleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("chat.threadList.deleteDesc", { title: displayTitle })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              size="default"
              onClick={() => setDeleteOpen(false)}
            >
              {t("common.action.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              size="default"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {t("common.action.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

/** Header 面板开关按钮：有在途活动才亮角标。
 *  形态对齐**侧边栏的折叠/展开按钮**（实报"不像侧边栏的折叠按钮"）：
 *  按钮本体不做位移动画，只做 150ms 快速淡出/淡入；开合过程的"腾位/收位"
 *  交给外层槽位的宽度过渡（300ms + 与面板开合同一条曲线），按钮被槽位
 *  裁切——和 Header 左侧那个侧栏展开槽完全镜像。
 *  空会话也常驻：新对话页上「终端 + 面板」两个按钮成对出现（只留一个
 *  终端按钮观感很突兀），点开由 base 的空会话旁路放行。 */
const PanelToggleButton: FC<{
  onToggle: () => void;
  shown: boolean;
  /** 面板当前展开：Win/Linux 下同一入口兼作收起，提示语随状态切换 */
  open?: boolean;
}> = ({ onToggle, shown, open = false }) => {
  const t = useT();
  const { runningCount } = usePanelActivity();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const snap = useThreadTodos(threadId ?? undefined);
  // 清单没有墓碑态了（TodoWrite 全量替换）：只剩未完成项算「有活」
  const hasUnfinishedPlan = snap.tasks.some((t) => t.status !== "completed");
  const badge = runningCount > 0 || hasUnfinishedPlan;

  return (
    <TooltipIconButton
      variant="ghost"
      size="icon"
      tooltip={
        open ? t("chat.header.collapsePanel") : t("chat.header.expandPanel")
      }
      side="bottom"
      onClick={onToggle}
      aria-hidden={!shown}
      tabIndex={shown ? undefined : -1}
      className={cn(
        // 与终端按钮同款：标题栏底色 = bg-surface，亮色下与 hover:bg-muted 同色，
        // 悬浮看不出反馈，改成前景色薄纱
        "relative size-8 shrink-0 transition-opacity duration-150 hover:bg-foreground/6!",
        shown ? "pointer-events-auto" : "pointer-events-none opacity-0",
      )}
    >
      <PanelIcon className="size-4" />
      {badge ? (
        <span
          aria-hidden="true"
          className="bg-primary absolute top-1 right-1 size-1.5 animate-pulse rounded-full"
        />
      ) : null}
    </TooltipIconButton>
  );
};

/** 面板开关槽：与左侧「侧栏展开槽」完全镜像——面板开合时槽位宽度
 *  0↔32 与面板动画同节拍（300ms + 同一条 cubic-bezier）收放，按钮本体
 *  只做 150ms 快速淡出/淡入、不做位移；槽位收起时用负 margin 抵消 Header
 *  的 gap，终端按钮随之滑到聊天列右缘（面板展开后它就在"原展开按钮"
 *  那一格），和侧栏展开时标题被推开的观感一致。
 *  Win/Linux 例外：开关常驻标题栏右上角，`contained` 恒假，同一按钮兼作
 *  展开/收起（面板顶栏不再出收起入口）。
 *  @param contained 面板在显示（含动画途中）：槽位收成 0
 *  @param open 面板当前展开：提示语切到「收起」 */
const PanelToggleSlot: FC<{
  onToggle: () => void;
  shown: boolean;
  contained: boolean;
  open?: boolean;
}> = ({ onToggle, shown, contained, open }) => (
  <div
    inert={contained}
    aria-hidden={contained}
    className={cn(
      "overflow-hidden transition-[width,margin] duration-300 ease-drawer",
      contained ? "-ml-1 w-0" : "w-8",
    )}
  >
    <PanelToggleButton onToggle={onToggle} shown={shown} open={open} />
  </div>
);

/** 标题旁的工作区 tag 胶囊（样式对齐 composer 的 WorkspacePill）：
 *  未选择文件夹（workspace 为 null）时整体不渲染；分支胶囊由
 *  WorkspaceGitBranchMenu 负责（编码模式 + 有仓库才出现，任务运行中禁用检出）。
 *  切换 workspace 仍走 composer 的胶囊入口 */
const WorkspaceBadge: FC<{ running: boolean }> = ({ running }) => {
  const workspace = useWorkspace();
  const workspaceLabel = useProjectLabel(workspace);
  const entityLabel = useProjectEntityLabel(useWorkspaceProjectId());
  if (!workspace) return null;

  return (
    <div className="flex min-w-0 shrink items-center gap-1.5 max-md:hidden">
      <span
        className="bg-muted text-muted-foreground inline-flex h-6 min-w-0 max-w-[12rem] items-center gap-1 rounded-full px-2 text-sm"
        title={workspace}
      >
        <ProjectFolderOpenIcon className="size-3 shrink-0" />
        <span className="truncate">
          {entityLabel ?? workspaceLabel ?? pathBasename(workspace)}
        </span>
      </span>
      <WorkspaceGitBranchMenu variant="header" disabled={running} />
    </div>
  );
};

/** 顶栏「打开方式」按钮：把**目录**交给文件管理器 / 已安装编辑器 / 终端打开，
 *  主按钮按上次选择、chevron 展开完整列表。
 *  目标目录两选一：选了项目目录 = 工作区根目录；全局会话（未选目录）= 任务
 *  产物目录（<appData>/task-workspace，启动时 ensureTaskWorkspaceRoot 已建好，
 *  agent 的产物就落在它下面），与面板/文件树同源，不用会话子目录是因为纯聊天
 *  会话那个目录还没落盘，reveal 会直接报 not-found。
 *  远程工作区由 OpenWithButton 自身退化为不显示（本机应用打不开远端路径）。 */
const WorkspaceOpenWithButton: FC = () => {
  const workspace = useWorkspace();
  const taskRoot = useTaskWorkspaceRoot();
  const dir = workspace ?? taskRoot?.root ?? null;
  if (!dir) return null;
  return (
    <OpenWithButton
      target={{ path: dir, pathKind: "directory" }}
      className="shrink-0"
    />
  );
};

export const Header: FC<{
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onOpenMobileSidebar: () => void;
  /** 是否在 Header 露出面板展开按钮：宽屏 = 面板视觉上完全收没
   *  （收起动画播完），窄屏浮层 = 面板关闭；由 base 计算好传入 */
  showPanelToggle?: boolean;
  onTogglePanel: () => void;
  /** 面板作为右列（含开合动画）：窗口控件浮层常驻在 Header，占位收没，
   *  让终端按钮随面板动画滑到聊天列右缘 */
  windowControlsCollapsed?: boolean;
  /** 面板当前在显示（含开合动画途中）：右侧「面板开关槽」随之收没，
   *  终端按钮停在聊天列右缘（原展开按钮那一格）——与左侧侧栏展开槽镜像 */
  panelShown?: boolean;
  /** session = 聊天会话顶栏（默认）；page = 整页管理视图（自动化/计划等）的
   *  纯窗口边框条：隐藏会话专属元素（标题/徽章/重命名/面板开关）且无分隔线，
   *  页面身份由视图自身的大标题承载 */
  variant?: "session" | "page";
  /** page 模式下要不要压一条下边框（资料库：注入的工具条与内容之间要分割线；
   *  其余整页视图保持无边框） */
  pageDivided?: boolean;
}> = ({
  sidebarCollapsed,
  onToggleSidebar,
  onOpenMobileSidebar,
  showPanelToggle = false,
  onTogglePanel,
  windowControlsCollapsed = false,
  panelShown = false,
  variant = "session",
  pageDivided = false,
}) => {
  const t = useT();
  const pageMode = variant === "page";
  // 桌面端自绘 titlebar：拖拽区所有桌面端生效；红绿灯让位仅 macOS。Windows
  // 的窗口三键/导航在自绘标题栏（windows-titlebar.tsx），本顶栏不再挂
  // WindowControls；网页端无窗口 chrome
  const desktop = isDesktop();
  const mac = desktop && isMacPlatform();
  // Windows/Linux：窗口三键与导航已在自绘标题栏里（components/shell/windows-titlebar），
  // 内容顶栏不再挂浮层三键，也不再重复折叠态导航
  const titlebarMode = desktop && !mac;
  // 主线程是否 new/不存在（空会话收起判定）：选 primitive，不返回条目对象
  const mainThreadMissingOrNew = useAuiState((s) => {
    const id = s.threads.mainThreadId;
    const item = s.threads.threadItems.find((t) => t.id === id);
    return item == null || item.status === "new";
  });
  // 尚无消息（标题未生成）时标题胶囊整体不显示，而非禁用
  const isEmptyThread = useAuiState((s) => s.thread.messages.length === 0);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  // Win 下会话级按钮（终端/快速查看/面板）portal 到标题栏右侧；空会话
  // 没有标题可显示，内容顶栏整条收起——避免标题栏下再叠一条空白 48px
  const [titlebarSlot, setTitlebarSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!titlebarMode) return;
    setTitlebarSlot(
      document.querySelector<HTMLElement>('[data-slot="titlebar-actions"]'),
    );
  }, [titlebarMode]);
  // 空会话（尚无落库线程 / 线程仍是 new）时整条收起。判「线程条目状态」而
  // 不判 messages.length：切换会话的瞬间消息快照会短暂为空，按消息数会让
  // 顶栏收放一次（48px 跳动）
  const collapseBar = titlebarMode && !pageMode && mainThreadMissingOrNew;
  // 会话级按钮簇（终端 + 快速查看 + 面板开关）：Win 下 portal 到标题栏，
  // 其余平台留在内容顶栏右端。整页视图里这组按钮隐藏。
  // Win/Linux：面板开关固定收在窗口标题栏右上角，展开/收起同一个入口，
  // 不随面板开合搬到面板顶栏（mac 保持「展开时入口移到面板顶栏」的现状）。
  const pinPanelToggle = titlebarMode;
  const actionsCluster = (
    <div
      className={cn(
        "flex shrink-0 items-center gap-1",
        !titlebarSlot && "ml-auto",
        // 标题栏（Win 自绘 chrome）里只给两个组合按钮补描边：「打开方式」与
        // 「终端快捷命令」是带底色的分段控件，压在淡灰 chrome 上需要一圈轮廓
        // 界定边界；终端 / 快速查看 / 面板开关是 ghost 图标按钮，保持无框。
        // 两者同构（ButtonGroup + outline 按钮），所以按组内 button 命中即可：
        // 只改描边颜色不动宽度，接缝那条左边框已由 ButtonGroup 去掉，
        // 整组读作一圈而不是两圈
        titlebarSlot &&
          "[&_[data-slot=button-group]>button]:border-border/70",
      )}
    >
      {pageMode ? null : (
        <>
          <WorkspaceOpenWithButton />
          <HeaderTerminalActions />
          <TerminalToggleButton />
          <QuickViewToggleButton />
          <PanelToggleSlot
            onToggle={onTogglePanel}
            shown={pinPanelToggle || showPanelToggle}
            contained={!pinPanelToggle && panelShown}
            open={panelShown}
          />
        </>
      )}
    </div>
  );
  return (
    <header
      data-drag-region={desktop ? "deep" : undefined}
      // Win 下页面里已经有自绘标题栏这个 banner 地标，内容顶栏只是页内工具条：
      // 去掉 landmark，避免出现两个 banner
      role={titlebarMode ? "none" : undefined}
      className={cn(
        // 左 padding 随折叠变化（macOS 红绿灯让位），与折叠按钮槽同节拍过渡，
        // 标题被连续挤开而不是瞬间跳位；时长/缓动必须与侧栏 width 收拢
        // 完全一致（300ms + 同一曲线），否则槽位先收没、侧栏按钮后到位，
        // 中间出现"按钮凭空消失"的空窗
        "flex h-12 shrink-0 items-center gap-2 transition-[padding] duration-300 ease-drawer",
        // 下边框：会话有内容时与正文分开（新对话顶栏空着，一条横线反而把
        // 空页劈成两截）；整页视图缺省不画，pageDivided 由页面按需声明
        // （资料库的注入式工具条要求一条分割线）。
        // 注意不能反过来写「条件真 → border-none」：那会让新对话/未声明的
        // 整页视图有线、会话/资料库反而没线（fb0a8aa 引入的反转）。
        (!pageMode && !isEmptyThread) || (pageMode && pageDivided)
          ? "border-b border-border/50"
          : undefined,
        "pr-4",
        sidebarCollapsed && mac ? "md:pl-24" : "pl-4",
        // Win 空会话：没有标题/操作可显示，整条收起（会话级按钮已 portal 到标题栏）
        collapseBar && "hidden",
      )}
    >
      <Button
        variant="ghost"
        size="icon"
        className={cn(
          "size-8 shrink-0 min-[900px]:hidden",
          // Win 的窄窗抽屉入口在标题栏里，避免顶上出现两个菜单键
          titlebarMode && "hidden",
        )}
        onClick={onOpenMobileSidebar}
      >
        <MenuIcon className="size-4" />
        <span className="sr-only">Toggle menu</span>
      </Button>
      {/* 折叠按钮槽：常驻挂载（展开时 inert 防聚焦），宽度 0↔104 与侧栏
          width 收拢同节拍（300ms + 同曲线）把标题等内容往右挤开；w-0 时负
          margin 抵消 header 的 gap-2，<md display:none 完全不占位。
          按钮本体不做位移动画——展开时按钮会被侧栏推着右移再裁掉，观感
          像闪到右边；只做 150ms 快速淡出（感知即"直接消失"），槽位空收
          由宽度过渡承担排版平滑。折叠态槽内是 [后退][前进][Show sidebar]：
          侧边栏收起后导航按钮在主区 Header 顶栏顶上（mac 红绿灯让位由
          md:pl-24 承接），展开后随槽位收没（侧边栏 header 里有同一对） */}
      <div
        inert={!sidebarCollapsed}
        aria-hidden={!sidebarCollapsed}
        className={cn(
          "overflow-hidden transition-[width,margin] duration-300 ease-drawer max-md:hidden",
          sidebarCollapsed ? "w-26" : "-ml-2 w-0",
          titlebarMode && "hidden",
        )}
      >
        <div className="flex items-center gap-1">
          <ThreadNavButtons />
          <TooltipIconButton
            variant="ghost"
            size="icon"
            tooltip={t("chat.header.expandSidebar")}
            side="bottom"
            onClick={onToggleSidebar}
            className={cn(
              "size-8 transition-opacity duration-150",
              !sidebarCollapsed && "pointer-events-none opacity-0",
            )}
          >
            <Panel2Icon className="size-4" />
          </TooltipIconButton>
        </div>
      </div>
      
      {/* 整页视图的页面工具条槽位：页面视图（资料库）经 portal 把自己的
          工具条注入这里——应用的窗口边框条与页面自己的工具条并成一层，
          不再出现两条 48px 叠着、上面那条全空的情况（page 模式下本行除了
          折叠槽本来就没有内容）。槽位是 flex-1 空 div，没人注入时零影响 */}
      {pageMode && (
        <div
          data-slot="page-header-actions"
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1",
          )}
        />
      )}
      {/* Windows 的三键在自绘标题栏里（排流内、贴窗口右缘），本顶栏不再
          预留 100px 让位；搜索输入可以铺到右缘 */}
      {/* 整页视图不属于任何会话：标题/徽章/重命名/面板开关都让位给页面自身；
          空会话（新对话）同样不显示标题——顶栏留着干净，等有消息了再出现 */}
      {pageMode || isEmptyThread ? null : <ThreadHeaderMenu />}
      {/* 所选工作区目录 + git 分支 tag（未选目录时不显示），位于标题胶囊右侧 */}
      {!pageMode && !isEmptyThread && (
        <WorkspaceBadge running={isRunning} />
      )}
      {/* 会话工作模式切换（编码/工作/设计）已挪到新对话欢迎页的问候语上方：
          新对话没有标题可看，顶栏空着一片，模式放在"开聊之前"更顺手。
          有消息之后本页不再有它的入口（需要时再定放哪） */}
      {/* 顶部右侧按钮簇（终端 + 快速查看 + 面板开关）：全部走 Header 流内，和左侧
          「侧栏展开槽」同一套开合手法——槽位宽度随面板动画收放，按钮本体
          只淡出淡入、不做位移。面板展开后槽位收没，终端按钮就停在聊天列
          右缘（分割线旁，即原「展开面板」按钮那一格）；面板收起时槽位
          重新展开，按钮簇恢复 [终端] [快速查看] [面板]。
          Win/Linux 例外：开关常驻标题栏右上角，槽位不随面板开合收没。
          */}
      {titlebarMode && !pageMode && titlebarSlot
        ? createPortal(actionsCluster, titlebarSlot)
        : actionsCluster}
      {/* 窗口控制浮层（mac 无；Windows/Linux 归标题栏，见 titlebarMode） */}
      {titlebarMode ? null : (
        <WindowControls right={16} collapsed={windowControlsCollapsed} />
      )}
    </header>
  );
};
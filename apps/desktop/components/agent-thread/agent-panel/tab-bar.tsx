"use client";

import { useId, useEffect, useRef, useState, type FC, type ReactNode } from "react";
import { motion, useReducedMotion, type Transition } from "framer-motion";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronDownIcon,
  MessageCircleIcon,
  MessageCirclePlusIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  closeAllPanelTabs,
  closeOtherPanelTabs,
  closePanelTab,
  closePanelTabsToLeft,
  closePanelTabsToRight,
  focusPluginPanel,
  openPanelTab,
  setActivePanelTab,
  updatePanelTab,
  type PanelTab,
} from "@/lib/panels/panel-tabs";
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
import {
  setThreadTitle,
  useThreadTitle,
} from "@/lib/pi/pi-thread-titles";
import { RenameTaskDialog } from "@/components/agent-thread/rename-task-dialog";
import { newTerminalTab } from "@/lib/shell";
import { isDesktop } from "@/lib/desktop-env";
import { useAuiState } from "@assistant-ui/react";
import {
  piSessionIdForThread,
  refreshSessionSummary,
  useSessionMessageCount,
  useSessionName,
} from "@/lib/pi/pi-thread-adapter";
import { useSideChatMessageCount } from "@/lib/side-chat/message-activity";
import type { PiSessionSummary } from "@/lib/pi/pi-bridge";
import {
  archiveAuxiliarySession,
  deleteAuxiliarySession,
  listAuxiliarySessions,
  openNewAuxiliarySession,
  promoteAuxiliarySession,
  renameAuxiliarySession,
  reopenAuxiliarySession,
  restoreAuxiliarySession,
} from "@/lib/side-chat/launch";
import { requestOpenSession } from "@/lib/pi/open-session";
import { pinSession } from "@/lib/pi/pi-pinned-sessions";
import { usePluginPanels } from "@/lib/plugins/plugin-panels";
import { useSubagentRun } from "@/lib/subagent/subagent-runs";
import { useSubagentAvatar } from "@/lib/subagent/subagents";
import { subagentAvatarRunState } from "@/lib/subagent/aora-avatars";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import {
  TAB_META,
  tabLabel,
  tabTitle,
  useVisiblePanelTabTypes,
} from "./tab-registry";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

// 与 ui/tabs 指示器同款的 no-overshoot spring（beui 参考曲线）。
const pillTransition: Transition = {
  type: "spring",
  stiffness: 170,
  damping: 30,
  mass: 1.2,
};

/**
 * 单个标签胶囊:图标 + 标题 + 关闭(悬停显现,激活常显)。
 * shell 标签与其余标签同形（终端图标 + 会话标题,OSC 上报实时跟随）;
 * 不再挂存活点——进程退出即自动关标签,死标签没有停留形态。
 * IDE 式操作(参考 IDEA/VS Code):右键弹标签菜单,中键直接关闭,
 * 右键时先激活该标签(菜单标题即指向被操作的标签)。
 * 激活底色/描边交给共享布局滑块（pillLayoutId）：切换标签时从旧胶囊
 * 滑过来。滑块绝对定位在胶囊内（inset-0），横向滚动时随胶囊一起走；
 * -z-10 + isolate 把层叠锁在胶囊内，图标/标题/关闭按钮照常浮在滑块上。
 */
/**
 * 子代理标签的图标：按委派 id 找到运行记录里的 agent 名，解析成头像（含按名
 * 默认脸）；记录未到/已过期时落回通用机器人图标，与其它标签的静态图标同形。
 */
const SubagentTabIcon: FC<{ delegationId: string | undefined }> = ({ delegationId }) => {
  const run = useSubagentRun(delegationId);
  const avatar = useSubagentAvatar(run?.agentName);
  return (
    <SubagentAvatar
      name={run?.agentName || "子智能体"}
      avatar={avatar}
      fallback="plain"
      className="size-4 shrink-0 rounded-full"
      iconClassName="size-4"
      characterState={subagentAvatarRunState(run)}
    />
  );
};

/**
 * 辅助会话的会话级动作：重命名 / 置顶到侧边栏 / 归档 / 永久删除。
 *
 * 标签右键菜单与面板右上「⋯」菜单共用。改名的真值是 sidecar 的
 * rename_session（写转录 session_info + 索引 title + 广播
 * session_info_changed）；本地实时标题表同步盖一份，标签不必等列表 reload。
 */
/**
 * 置顶到侧边栏失败的原因文案。sidecar 的两条业务拒绝（模型生成中 / 空会话）对用户
 * 是可预期的状态而非故障，翻成人话；其余错误原样透传便于排查。
 */
function promoteErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/is busy/i.test(message)) return "AI 正在回复，等这一轮结束后再置顶";
  if (/is empty/i.test(message)) return "还没有发过消息的辅助会话不能置顶";
  return message;
}

function useSideChatSessionActions(tab: PanelTab) {
  const t = useT();
  const childSessionId =
    tab.type === "side-chat" ? tab.childSessionId : undefined;
  const liveTitle = useThreadTitle(childSessionId);
  // 重启后实时标题表为空：会话摘要镜像（SideChatAvailability 拉的
  // session_summary / 列表 reload 写入）里还有 name，作为第二优先。
  // 用 useSessionName 按会话取快照：非 side-chat 的 tab 不因别的会话变化重渲。
  const summaryName = useSessionName(childSessionId);
  const fallbackTitle = tabTitle(tab, t);
  // 实时标题 / 会话摘要里的真实标题；「辅助会话」是旧的占位标题，不作为展示名
  const resolvedTitle =
    tab.type === "side-chat" && liveTitle && liveTitle !== "辅助会话"
      ? liveTitle
      : tab.type === "side-chat" &&
          summaryName &&
          summaryName !== "辅助会话"
        ? summaryName
        : undefined;
  // 自动标题/改名回流后写回标签持久化字段：重启时 tab.title 能先顶住，
  // 「所有标签」下拉（tabTitle）也读得到真实标题。
  useEffect(() => {
    if (!resolvedTitle || tab.title === resolvedTitle) return;
    updatePanelTab(tab.id, { title: resolvedTitle });
  }, [resolvedTitle, tab.id, tab.title]);
  const displayTitle = resolvedTitle || tab.title?.trim() || fallbackTitle;
  // 「置顶到侧边栏」只对有内容的会话开放：空会话提升后不进侧栏（主列表不收
  // 0 条消息的会话），sidecar 也会拒绝。两个读数取大——副屏发布的实时可见
  // 消息数（挂载过的标签才有）+ 摘要镜像的 messageCount（可能落后一轮）。
  const liveCount = useSideChatMessageCount(childSessionId);
  const mirrorCount = useSessionMessageCount(childSessionId);
  const canPromote =
    tab.type === "side-chat" && Math.max(liveCount ?? 0, mirrorCount ?? 0) > 0;
  // 菜单打开时校准镜像：没挂载过的标签（重启后恢复的后台标签）只有镜像可读
  const refreshOnMenuOpen = (open: boolean) => {
    if (open && childSessionId) void refreshSessionSummary(childSessionId);
  };
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // busy state 要等下一拍才生效：同 tick 连点两下用 ref 拦重复请求
  const busyRef = useRef(false);

  const rename = async (name: string) => {
    if (!childSessionId) return;
    await renameAuxiliarySession(childSessionId, name);
    setThreadTitle(childSessionId, name);
    updatePanelTab(tab.id, { title: name });
  };

  const archive = async () => {
    if (!childSessionId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await archiveAuxiliarySession(childSessionId);
      closePanelTab(tab.id);
    } catch (err) {
      toast.error({
        title: "归档辅助会话失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const promote = async () => {
    if (!childSessionId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await promoteAuxiliarySession(childSessionId);
      // 进侧栏的置顶区（已在置顶集合里则不动；想取消走会话行的图钉）
      pinSession(childSessionId);
      // 先关标签再切主视图：同一条会话只留一个输入区。只摘标签、不发
      // 「关闭即停」的 abort——挂起的审批/提问要原样带到主视图（abortRun 对
      // 空闲 run 也会把它们按拒绝/取消结算）
      closePanelTab(tab.id, { stopSideChat: false });
      requestOpenSession(childSessionId);
    } catch (err) {
      toast.error({
        title: "置顶到侧边栏失败",
        // 两个预期内的拒绝（生成中 / 空会话）给用户能读懂的话；其余透传原因
        description: promoteErrorMessage(err),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!childSessionId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await deleteAuxiliarySession(childSessionId);
      setDeleteOpen(false);
      closePanelTab(tab.id);
    } catch (err) {
      toast.error({
        title: "删除辅助会话失败",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const dialogs =
    tab.type === "side-chat" && childSessionId ? (
      <>
        <RenameTaskDialog
          open={renameOpen}
          onOpenChange={setRenameOpen}
          currentTitle={displayTitle}
          dialogTitle="重命名辅助会话"
          placeholder="输入辅助会话名称"
          onRename={rename}
        />
        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>永久删除辅助会话？</AlertDialogTitle>
              <AlertDialogDescription>
                将删除「{displayTitle}」的转录、轨迹与产物，无法恢复。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel
                size="default"
                disabled={busy}
                onClick={() => setDeleteOpen(false)}
              >
                取消
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                size="default"
                disabled={busy}
                onClick={() => void remove()}
              >
                永久删除
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    ) : null;

  return {
    displayTitle,
    renameOpen,
    setRenameOpen,
    deleteOpen,
    setDeleteOpen,
    busy,
    archive,
    promote,
    canPromote,
    refreshOnMenuOpen,
    dialogs,
  };
}

const TabChip: FC<{
  tab: PanelTab;
  active: boolean;
  index: number;
  count: number;
  pillLayoutId: string;
}> = ({ tab, active, index, count, pillLayoutId }) => {
  const actions = useSideChatSessionActions(tab);
  const meta = TAB_META[tab.type];
  const Icon = meta.icon;
  const reduce = useReducedMotion();
  return (
    <>
    <ContextMenu onOpenChange={actions.refreshOnMenuOpen}>
      <ContextMenuTrigger
        render={
          <div
            role="button"
            tabIndex={0}
            title={actions.displayTitle}
            onClick={() => setActivePanelTab(tab.id)}
            onContextMenu={() => setActivePanelTab(tab.id)}
            onMouseDown={(e) => {
              // 中键:关闭标签(浏览器会闪滚动指针,需 preventDefault)
              if (e.button === 1) {
                e.preventDefault();
                closePanelTab(tab.id);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") setActivePanelTab(tab.id);
            }}
            className={cn(
              "group relative isolate flex h-7 max-w-[150px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border  border-transparent px-2 text-xs outline-none transition-colors",
              active
                ? "text-foreground"
                : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            {active ? (
              // -inset-px：滑块铺满胶囊的 border-box（绝对定位子元素默认
              // 只到 padding-box，差的那圈正是描边宽度）。
              <motion.span
                layoutId={pillLayoutId}
                layout="position"
                initial={false}
                transition={reduce ? { duration: 0 } : pillTransition}
                className="border-border/30 bg-muted absolute -inset-px -z-10 rounded-md border"
              />
            ) : null}
            {tab.type === "subagent" ? (
              <SubagentTabIcon delegationId={tab.delegationId} />
            ) : (
              <Icon className="size-3.5 shrink-0" />
            )}
            {meta.badge ? (
              <span className="bg-muted text-muted-foreground shrink-0 rounded px-1 text-[0.625rem] font-medium leading-4">
                {meta.badge}
              </span>
            ) : null}
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                // 预览标签（文件树单击开出）用斜体标记临时态：下一次单击会
                // 原地替换它；双击/右键「在新标签页中打开」转常驻（VS Code 同款）
                tab.preview && "italic",
              )}
            >
              {actions.displayTitle}
            </span>
            <button
              type="button"
              aria-label="关闭标签"
              onClick={(e) => {
                e.stopPropagation();
                closePanelTab(tab.id);
              }}
              className={cn(
                "hover:bg-foreground/10 hover:text-foreground -mr-1 flex size-4 shrink-0 items-center justify-center rounded transition-opacity focus-visible:opacity-60",
                active ? "opacity-60" : "opacity-0 group-hover:opacity-60",
              )}
            >
              <XIcon className="size-3" />
            </button>
          </div>
        }
      />
      <ContextMenuContent className="min-w-44">
        {tab.type === "side-chat" && tab.childSessionId ? (
          <>
            <ContextMenuItem onClick={() => actions.setRenameOpen(true)}>
              <PencilIcon className="size-3.5" />
              重命名
            </ContextMenuItem>
            <ContextMenuItem
              disabled={actions.busy || !actions.canPromote}
              onClick={() => void actions.promote()}
            >
              <PinIcon className="size-3.5" />
              置顶到侧边栏
            </ContextMenuItem>
            <ContextMenuItem
              disabled={actions.busy}
              onClick={() => void actions.archive()}
            >
              <ArchiveIcon className="size-3.5" />
              归档聊天
            </ContextMenuItem>
            <ContextMenuItem
              variant="destructive"
              disabled={actions.busy}
              onClick={() => actions.setDeleteOpen(true)}
            >
              <TrashIcon className="size-3.5" />
              永久删除
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        <ContextMenuItem onClick={() => closePanelTab(tab.id)}>
          关闭当前
        </ContextMenuItem>
        <ContextMenuItem
          disabled={count <= 1}
          onClick={() => closeOtherPanelTabs(tab.id)}
        >
          关闭其他
        </ContextMenuItem>
        <ContextMenuItem
          disabled={index === 0}
          onClick={() => closePanelTabsToLeft(tab.id)}
        >
          关闭左侧
        </ContextMenuItem>
        <ContextMenuItem
          disabled={index === count - 1}
          onClick={() => closePanelTabsToRight(tab.id)}
        >
          关闭右侧
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => closeAllPanelTabs()}>
          关闭全部
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {actions.dialogs}
    </>
  );
};

/**
 * "+" 新标签菜单:内置标签页类型 + 插件面板贡献(常驻无文档面板的直达入口)。
 * TabBar 与空态顶栏共用——零标签时也有开标签/插件面板的入口。
 */
export const NewTabMenu: FC = () => {
  const t = useT();
  const types = useVisiblePanelTabTypes();
  const { panels } = usePluginPanels();
  // 辅助会话找回：当前父会话的隐藏子会话清单（标签被关掉后从这里重开）
  const mainThreadId = useAuiState((s) => s.threads.mainThreadId);
  const parentSessionId = mainThreadId
    ? piSessionIdForThread(mainThreadId)
    : undefined;
  const [sideChats, setSideChats] = useState<PiSessionSummary[]>([]);
  const activeSideChats = sideChats.filter((side) => !side.archived);
  const archivedSideChats = sideChats.filter((side) => side.archived);
  useEffect(() => {
    if (!parentSessionId) return;
    let alive = true;
    void listAuxiliarySessions(parentSessionId, { includeArchived: true })
      .then((list) => {
        if (alive) setSideChats(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [parentSessionId]);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open || !parentSessionId) return;
        void listAuxiliarySessions(parentSessionId, { includeArchived: true })
          .then((list) => setSideChats(list))
          .catch(() => {});
      }}
    >
      <DropdownMenuTrigger
        render={
          // 与标签胶囊同形（对齐 Codex 的「+ 新标签页」）：浅底圆角、图标+文案，
          // 而不是孤零零一个 + 图标——一排胶囊里它一眼就是"再开一个"
          <button
            type="button"
            aria-label="新标签"
            title="新标签"
            className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors"
          >
            <PlusIcon className="size-3.5 shrink-0" />
            <span className="whitespace-nowrap">新标签页</span>
          </button>
        }
      />
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuGroup>
          <DropdownMenuLabel>打开标签页</DropdownMenuLabel>
          {types.map((type) => {
            const meta = TAB_META[type];
            const Icon = meta.icon;
            return (
              <DropdownMenuItem
                key={type}
                // shell 一个标签=一个会话：直接拉起新终端（非复用单例）
                onClick={() =>
                  type === "shell" ? newTerminalTab() : openPanelTab(type)
                }
              >
                <Icon className="text-muted-foreground size-3.5 shrink-0" />
                <span>{tabLabel(type, t)}</span>
                {meta.badge ? (
                  <span className="bg-muted text-muted-foreground ml-auto shrink-0 rounded px-1 text-[0.625rem] font-medium leading-4">
                    {meta.badge}
                  </span>
                ) : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
        {/* 划词辅助会话：新建 + 找回（标签被关掉的隐藏子会话仍在此列） */}
        {parentSessionId ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>辅助会话</DropdownMenuLabel>
              <DropdownMenuItem
                onClick={() => void openNewAuxiliarySession(parentSessionId)}
              >
                <MessageCirclePlusIcon className="text-muted-foreground size-3.5 shrink-0" />
                <span>新建辅助会话</span>
              </DropdownMenuItem>
              {activeSideChats.map((side) => (
                <DropdownMenuItem
                  key={side.sessionId}
                  onClick={() =>
                    void reopenAuxiliarySession(parentSessionId, side.sessionId)
                  }
                >
                  <MessageCircleIcon className="text-muted-foreground size-3.5 shrink-0" />
                  <span className="truncate">
                    {side.name || "辅助会话"}
                  </span>
                  <span className="text-muted-foreground ml-auto shrink-0 pl-2 text-3xs">
                    {side.modified.slice(5, 16).replace("T", " ")}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            {archivedSideChats.length > 0 ? (
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-muted-foreground">
                  已归档
                </DropdownMenuLabel>
                {archivedSideChats.map((side) => (
                  <DropdownMenuItem
                    key={side.sessionId}
                    onClick={() => {
                      void restoreAuxiliarySession(
                        parentSessionId,
                        side.sessionId,
                      )
                        .then(() =>
                          setSideChats((prev) =>
                            prev.filter((s) => s.sessionId !== side.sessionId),
                          ),
                        )
                        .catch((err) =>
                          toast.error({
                            title: "恢复辅助会话失败",
                            description:
                              err instanceof Error
                                ? err.message
                                : String(err),
                          }),
                        );
                    }}
                  >
                    <ArchiveRestoreIcon className="text-muted-foreground size-3.5 shrink-0" />
                    <span className="text-muted-foreground truncate">
                      {side.name || "辅助会话"}
                    </span>
                    <span className="text-muted-foreground ml-auto shrink-0 pl-2 text-3xs">
                      恢复
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            ) : null}
          </>
        ) : null}
        {/* 已装插件的 UI 面板贡献：卸载插件条目即消失（opens 文档类面板从
            产物卡打开更顺手，这里给无文档的常驻面板一个直达入口） */}
        {panels.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>插件面板</DropdownMenuLabel>
              {panels.map((c) => (
                <DropdownMenuItem
                  key={`${c.pluginId}#${c.panel.id}`}
                  onClick={() => focusPluginPanel(c.pluginId, c.panel.id)}
                >
                  {c.panel.icon ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={c.panel.icon}
                      alt=""
                      className="size-3.5 shrink-0 rounded-sm object-contain"
                    />
                  ) : (
                    <PlusIcon className="text-muted-foreground size-3.5 shrink-0" />
                  )}
                  <span className="truncate">{c.panel.title}</span>
                  <span className="text-muted-foreground ml-auto truncate pl-2 text-2xs">
                    {c.pluginName}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/**
 * 面板顶栏的辅助会话操作菜单（与标签右键菜单同一套动作）。
 * 仅在当前激活标签是 side-chat 时渲染，位置对齐其它「⋯」面板动作。
 */
const SideChatTabMenu: FC<{ tab: PanelTab }> = ({ tab }) => {
  const actions = useSideChatSessionActions(tab);
  return (
    <>
      <DropdownMenu onOpenChange={actions.refreshOnMenuOpen}>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label="辅助会话操作"
              title="辅助会话操作"
              className="text-muted-foreground hover:bg-muted hover:text-foreground size-7 shrink-0 rounded-md"
            >
              <MoreHorizontalIcon className="mx-auto size-4" />
            </button>
          }
        />
        <DropdownMenuContent align="end" className="min-w-44">
          <DropdownMenuItem onClick={() => actions.setRenameOpen(true)}>
            <PencilIcon className="text-muted-foreground size-3.5 shrink-0" />
            重命名
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={actions.busy || !actions.canPromote}
            onClick={() => void actions.promote()}
          >
            <PinIcon className="text-muted-foreground size-3.5 shrink-0" />
            置顶到侧边栏
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={actions.busy}
            onClick={() => void actions.archive()}
          >
            <ArchiveIcon className="text-muted-foreground size-3.5 shrink-0" />
            归档聊天
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={actions.busy}
            onClick={() => actions.setDeleteOpen(true)}
          >
            <TrashIcon className="size-3.5 shrink-0" />
            永久删除
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {actions.dialogs}
    </>
  );
};

/**
 * 面板标签栏:左为标签总览下拉(溢出时快速跳转),
 * 中间横向滚动标签条,右为 "+" 新标签菜单,再往右是 actions 插槽
 * (收起按钮/停靠态的 Windows 三键,由 PanelShell 注入)。
 * 整条是 窗口拖拽区(TRAE 式全高分割下,面板顶栏贴着窗口顶缘)。
 */
export const TabBar: FC<{
  tabs: PanelTab[];
  activeId: string | null;
  /** 右缘动作（收起入口 + 窗口控件） */
  actions?: ReactNode;
}> = ({ tabs, activeId, actions }) => {
  const t = useT();
  const pillLayoutId = useId();
  const activeSideChat =
    tabs.find(
      (tab) =>
        tab.id === activeId &&
        tab.type === "side-chat" &&
        Boolean(tab.childSessionId),
    ) ?? null;
  return (
    <div
      data-drag-region={isDesktop() ? "deep" : undefined}
      className="flex h-12 shrink-0 items-center gap-1 border-b border-border/60 pr-4 pl-2"
    >
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label="所有标签"
              title="所有标签"
              className="text-muted-foreground hover:bg-muted hover:text-foreground size-7 shrink-0 rounded-md"
            >
              <ChevronDownIcon className="mx-auto size-4" />
            </button>
          }
        />
        <DropdownMenuContent align="start" className="min-w-44">
          <DropdownMenuGroup>
            <DropdownMenuLabel>打开的标签</DropdownMenuLabel>
            {tabs.length === 0 ? (
              <div className="text-muted-foreground px-2 py-1.5 text-xs">
                暂无标签
              </div>
            ) : (
              tabs.map((tab) => {
                const Icon = TAB_META[tab.type].icon;
                const badge = TAB_META[tab.type].badge;
                return (
                  <DropdownMenuItem
                    key={tab.id}
                    onClick={() => setActivePanelTab(tab.id)}
                  >
                    <Icon className="text-muted-foreground size-3.5 shrink-0" />
                    <span className="truncate">{tabTitle(tab, t)}</span>
                    {badge ? (
                      <span className="bg-muted text-muted-foreground ml-auto shrink-0 rounded px-1 text-[0.625rem] font-medium leading-4">
                        {badge}
                      </span>
                    ) : null}
                  </DropdownMenuItem>
                );
              })
            )}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* 标签条:溢出横向滚动。显式关掉拖拽区：根节点的 deep 会把 strip 上
          的 mousedown 劫持成窗口拖动（preventDefault + start_dragging），
          滚轮/触控板/拖拽平移全都失效 */}
      <div
        data-drag-region={isDesktop() ? "false" : undefined}
        className="scrollbar-hide flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        {tabs.map((t, i) => (
          <TabChip
            key={t.id}
            tab={t}
            active={t.id === activeId}
            index={i}
            count={tabs.length}
            pillLayoutId={pillLayoutId}
          />
        ))}
      </div>

      <NewTabMenu />

      {activeSideChat ? <SideChatTabMenu tab={activeSideChat} /> : null}

      {actions ? (
        <div className="flex shrink-0 items-center">{actions}</div>
      ) : null}
    </div>
  );
};

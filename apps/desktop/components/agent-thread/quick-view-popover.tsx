"use client";

import dynamic from "next/dynamic";
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  FileDiffIcon,
  FileIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitGraphIcon,
  ListTodoIcon,
  LoaderCircleIcon,
  MessageCircleIcon,
  MessageCirclePlusIcon,
  PackageIcon,
  PanelTopIcon,
  RotateCcwIcon,
  Settings2Icon,
  SquareIcon,
  SquareTerminalIcon,
  UnlinkIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { TodoPriorityDot } from "@/components/custom-ui/todo-list";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { isDesktop } from "@/lib/desktop-env";
import { closeQuickView, toggleQuickView, useQuickViewOpen } from "@/lib/quick-view";
import { groupArtifacts, taskDelegations, todoRows } from "@/lib/quick-view-model";
import { fetchTodoState, useThreadTodos } from "@/lib/pi/pi-todo";
import {
  fetchBgTasks,
  startBgTasksWatch,
  stopBgTask,
  useRunningBgTaskCount,
  useThreadBgTasks,
} from "@/lib/pi/pi-bg-tasks";
import { useIsAskMode } from "@/lib/pi/pi-session-mode";
import { useCurrentAppMode } from "@/lib/pi/pi-session-app-mode";
import { useWorkspace } from "@/lib/workspace/workspace-store";
import { useGitStatus } from "@/lib/git/git-status";
import { focusPanelTab } from "@/lib/panels/panel-tabs";
import {
  detachPiSessionWorktree,
  piSessionIdForThread,
  piSessionWorktreeMap,
  refreshSessionPrefs,
  useSessionPrefsVersion,
} from "@/lib/pi/pi-thread-adapter";
import { invoke } from "@/desktop-bridge/core";
import { refreshGitStatus } from "@/lib/git/git-status";
import { refreshFileTree } from "@/lib/workspace/file-tree";
import { requestSettingsSection } from "@/lib/connector-nav";
import { useT } from "@/lib/i18n";
import {
  listAuxiliarySessions,
  openNewAuxiliarySession,
  reopenAuxiliarySession,
} from "@/lib/side-chat/launch";
import type { PiSessionSummary } from "@/lib/pi/pi-bridge";
import { useThreadArtifacts } from "@/lib/panels/use-artifacts";
import { usePanelCwd } from "@/lib/workspace/use-panel-cwd";
import { formatBytes, openModeFor, toFileUrl, type MessageArtifact } from "@/lib/panels/artifacts";
import { resultText } from "@/lib/panels/panel-activity";
import { fsOpen, fsReveal } from "@/lib/workspace/fs";
import {
  openSubagentTab,
  parseDelegationIdFromResult,
  startSubagentRunsWatch,
  stopSubagent,
  subagentElapsedSeconds,
  useSubagentRunsByToolCalls,
  type SubagentRunState,
} from "@/lib/subagent/subagent-runs";
import { useSubagentAvatar } from "@/lib/subagent/subagents";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import {
  addCommitToComposer,
  GitGraphDialog,
} from "@/components/agent-thread/agent-panel/git-graph";

/**
 * 快速查看（Header 上的「扫一眼」入口）：不开右侧面板即可查看会话的
 * Git 状态、任务进度、交付物与子智能体委派。
 *
 * 形态是绝对定位的悬浮卡片（不是 Popover）：挂在聊天内容区右上、盖在正文
 * 上方，开合状态在 lib/quick-view（按 threadId 记录，切会话自动收起）；
 * 收起即整卡卸载——不订阅任何数据源、不拉水合，开卡才接上各分区自己的
 * store。各分区数据与右侧面板同源（todo/git/产物/子智能体四个 store 的
 * 只读消费），点击条目跳面板对应标签看细节，浮层自身不做写操作。
 */

/** 彩色文件图标（material-file-icons ~1.5MB）按需加载，别拉进首屏 chunk
 *  （与产物页签同一约定；浮层行更紧凑，兜底图标用小号线性文件图标） */
const FileTypeIcon = dynamic(
  () =>
    import("@/components/agent-thread/agent-panel/file-type-icon").then(
      (m) => m.FileTypeIcon,
    ),
  {
    ssr: false,
    loading: () => <FileIcon className="text-muted-foreground size-4 shrink-0" />,
  },
);

/** 委派终态中文短标签（与 tool-row.aui 的 DELEGATION_STATUS_LABEL 同款镜像；
 *  running 不显示文字，转圈即状态） */
const DELEGATION_STATUS_LABEL: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  truncated: "轮次超限",
  aborted: "已中止",
  stopped: "已停止",
  interrupted: "已中断",
};

/** 面板收起时唤起（与 header 的链路追踪入口同一手法） */
function openAgentPanel(): void {
  window.dispatchEvent(new Event("agent-panel:open"));
}

/* ------------------------------ Header 按钮 ------------------------------ */

/** 快速查看开关：开启时点亮底色（aria-pressed），与终端开关同一套开合反馈。
 *  新对话（无消息）不显示——空会话没有可查看的进度与产物 */
export const QuickViewToggleButton: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const isEmptyThread = useAuiState((s) => s.thread.messages.length === 0);
  useSessionPrefsVersion();
  const sessionId = threadId ? piSessionIdForThread(threadId) : undefined;
  // 空会话一般没有可查看的进度；但已绑定 Worktree 的任务即使还没发消息，
  // 也需要能打开快速面板查看执行位置或恢复目录。
  const hasWorktree = sessionId ? piSessionWorktreeMap.has(sessionId) : false;
  const open = useQuickViewOpen(threadId ?? undefined);
  const runningBg = useRunningBgTaskCount(threadId ?? undefined);
  // 徽标数据源：订阅拉起 + 切线程水合（失败静默，空清单是合法态）
  useEffect(() => {
    if (!threadId) return;
    startBgTasksWatch();
    fetchBgTasks(threadId);
  }, [threadId]);
  if (!threadId || (isEmptyThread && !hasWorktree)) return null;
  return (
    <TooltipIconButton
      variant="ghost"
      size="icon"
      tooltip="快速查看"
      side="bottom"
      aria-pressed={open}
      onClick={() => toggleQuickView(threadId)}
      className={cn("relative size-8 shrink-0", open && "bg-muted text-foreground")}
    >
      <PanelTopIcon className="size-4" />
      {runningBg > 0 ? (
        <span
          aria-label={`${runningBg} 个后台任务运行中`}
          className="bg-foreground text-background absolute -right-1 -top-1 grid min-w-3.5 place-items-center rounded-full px-1 text-3xs font-medium tabular-nums"
        >
          {runningBg}
        </span>
      ) : null}
    </TooltipIconButton>
  );
};

/* ------------------------------ 浮层卡片 ------------------------------ */

/** 悬浮滚动条容器：隐藏原生滚动条，自绘一条细浮条（rounded 4px），
 *  只有鼠标悬停整张卡片时淡入——与侧边栏「悬浮才显示」的观感一致。
 *  浮条只做指示、pointer-events-none（滚轮/触控板仍是主操作），
 *  位置/高度按 scrollTop/scrollHeight 实时折算，内容增删经
 *  MutationObserver 跟随（分区展开收起会改变滚动高度）。 */
const QuickViewScroller: FC<{
  /** 悬停由外层 group/qv 驱动（整卡 hover 才显浮条） */
  children: ReactNode;
}> = ({ children }) => {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ top: number; height: number } | null>(
    null,
  );
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const { scrollTop, scrollHeight, clientHeight } = el;
      if (scrollHeight <= clientHeight + 1) {
        setThumb((prev) => (prev === null ? prev : null));
        return;
      }
      const height = Math.max(24, (clientHeight * clientHeight) / scrollHeight);
      const top =
        (scrollTop / (scrollHeight - clientHeight)) *
        Math.max(0, clientHeight - height);
      setThumb((prev) =>
        prev && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.height - height) < 0.5
          ? prev
          : { top, height },
      );
    };
    const schedule = () => {
      if (!raf) raf = window.requestAnimationFrame(update);
    };
    update();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    // 分区展开/收起、行内容变化（如委派状态词）都改 scrollHeight，
    // 子树变更即重算（反馈环不会成环：只读几何、写的是浮条样式）
    const mo = new MutationObserver(schedule);
    // 除节点增删外还要观察 style：分区展开/收起是 framer-motion 逐帧写
    // height 的高度动画（不产生节点变更），不观察的话浮条会在动画期间
    // 停在上一次的位置，直到下一次滚动才跳到位。浮条本身在 el 之外，
    // 它自己的 style 更新不在观察范围内，不会形成反馈环。
    mo.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    return () => {
      el.removeEventListener("scroll", schedule);
      ro.disconnect();
      mo.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollerRef}
        // 滚动容器必须是 flex 子项（flex-1 + min-h-0）而不是 h-full：
        // max-height 钳制的卡片里，百分比高度对 flex 增长出的父高不解析，
        // h-full 会退化成内容高、把卡片撑出可视区（实测 564 > 384）。
        className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-x-hidden overflow-y-auto p-2.5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </div>
      <div
        aria-hidden="true"
        className="bg-muted-foreground/30 pointer-events-none absolute right-1 w-1.5 rounded-full opacity-0 transition-opacity duration-150 group-hover/qv:opacity-100"
        style={thumb ? { top: thumb.top, height: thumb.height } : { display: "none" }}
      />
    </div>
  );
};

/* ------------------------------ 辅助会话 ------------------------------ */

/**
 * 划词辅助会话的入口与找回：列出当前会话派生的隐藏子会话，点行重开成
 * 右侧面板标签；末行「新建」开一个无引用的空白副屏。开卡才拉清单
 * （与 todo 同款：浮层收起时不挂载、不发请求）。
 */
const SideChatsSection: FC<{ threadId: string }> = ({ threadId }) => {
  const parentSessionId = piSessionIdForThread(threadId);
  const [sides, setSides] = useState<PiSessionSummary[] | null>(null);
  useEffect(() => {
    if (!parentSessionId) return;
    let alive = true;
    void listAuxiliarySessions(parentSessionId)
      .then((list) => {
        if (alive) setSides(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [parentSessionId]);

  // 草稿线程（还没发过消息）没有副屏语境：整段让位
  if (!parentSessionId) return null;
  const total = sides?.length ?? 0;

  return (
    <QuickSection
      title="辅助会话"
      icon={MessageCircleIcon}
      trailing={total > 0 ? total : undefined}
      defaultOpen={false}
    >
      {sides === null ? (
        <SectionHint text="读取中…" />
      ) : (
        <>
          {total === 0 ? (
            <SectionHint text="划词正文选「辅助会话」创建；关掉的从这里找回" />
          ) : (
            <ul className="flex flex-col gap-0.5">
              {sides.map((side) => (
                <li key={side.sessionId}>
                  <button
                    type="button"
                    onClick={() => {
                      void reopenAuxiliarySession(parentSessionId, side.sessionId);
                    }}
                    className="hover:bg-muted/70 flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm transition-colors"
                    title={`${side.name || "辅助会话"}\n${side.modified}`}
                  >
                    <MessageCircleIcon className="text-muted-foreground size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">
                      {side.name || "辅助会话"}
                    </span>
                    <span className="text-muted-foreground shrink-0 text-[0.6875rem] tabular-nums">
                      {side.modified.slice(5, 16).replace("T", " ")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            onClick={() => {
              void openNewAuxiliarySession(parentSessionId);
            }}
            className="text-muted-foreground hover:bg-muted/70 hover:text-foreground mt-0.5 flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm transition-colors"
          >
            <MessageCirclePlusIcon className="size-4 shrink-0" />
            <span>新建辅助会话</span>
          </button>
        </>
      )}
    </QuickSection>
  );
};

export const QuickViewCard: FC<{ threadId: string | null }> = ({ threadId }) => {
  const open = useQuickViewOpen(threadId ?? undefined);
  const reduceMotion = useReducedMotion();
  // ESC 收起：浮层是临时视图，键盘逃逸与按钮同语义；不 preventDefault，
  // 别处（输入框等）对 ESC 的处理不受影响
  useEffect(() => {
    if (!open || !threadId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented)
        closeQuickView(threadId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, threadId]);

  if (!threadId) return null;
  const reduce = reduceMotion ?? false;
  return (
    <AnimatePresence>
      {open ? (
        <motion.aside
          key="quick-view"
          aria-label="快速查看"
          data-slot="quick-view-card"
          // group/qv：整卡悬停驱动自绘滚动条淡入（QuickViewScroller 里消费）
          className="group/qv bg-popover text-popover-foreground ring-foreground/10 absolute top-3 right-3 z-20 flex max-h-[min(64dvh,32rem)] w-[21rem] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border shadow-md"
          // 入场：自右缘滑入（贴右缘/挂在 header 按钮下方，滑入比缩放更贴锚点），
          // 伴随一点模糊消散；退场：原路快速滑出——「扫一眼」的临时视图不拖沓
          initial={
            reduce ? false : { opacity: 0, x: 18, filter: "blur(4px)" }
          }
          animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
          exit={
            reduce
              ? { opacity: 0, transition: { duration: 0 } }
              : {
                  opacity: 0,
                  x: 12,
                  filter: "blur(3px)",
                  transition: { duration: 0.13, ease: "easeIn" },
                }
          }
          transition={
            reduce
              ? { duration: 0 }
              : { type: "spring", stiffness: 480, damping: 44, mass: 0.7 }
          }
        >
          {/* 唯一滚动容器（分区不再各自滚）：一条悬浮浮条 + 本层兜底滚动，
              多分区展开时后续分区标题始终可达 */}
          <QuickViewScroller>
            <WorktreeSection threadId={threadId} />
            <GitSection />
            <TodoSection threadId={threadId} />
            <BgTasksSection threadId={threadId} />
            <ArtifactsSection />
            <SubagentsSection />
            <SideChatsSection threadId={threadId} />
          </QuickViewScroller>
        </motion.aside>
      ) : null}
    </AnimatePresence>
  );
};

/* ------------------------------ 分区壳 ------------------------------ */

/** 可折叠分区：图标块 + 标题 + 计数胶囊（展开/收起都显示）+ 内容。
 *  内容做成内嵌浅色块（产物行同款 bg-muted/40）：卡片里再分层，
 *  是 kova 自己的卡片流语言，而不是 E 那种一条到底的平板列表 */
const QuickSection: FC<{
  title: string;
  /** 分区图标：小圆角底块里的一枚线性图标 */
  icon: FC<{ className?: string }>;
  /** 标题右缘的计数胶囊（如 3/8、N 个运行） */
  trailing?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}> = ({ title, icon: Icon, trailing, defaultOpen = true, children }) => {
  const [open, setOpen] = useState(defaultOpen);
  const reduce = useReducedMotion() ?? false;
  return (
    <section className="min-w-0 flex-none">
      <button
        type="button"
        aria-expanded={open}
        data-slot="quick-section-trigger"
        onClick={() => setOpen((v) => !v)}
        className="group hover:bg-muted/40 flex h-9 w-full min-w-0 shrink-0 items-center gap-2 rounded-xl px-1.5 text-left transition-colors"
      >
        <span className="bg-muted/70 text-muted-foreground group-hover:text-foreground grid size-5.5 shrink-0 place-items-center rounded-lg transition-colors">
          <Icon className="size-3.5" />
        </span>
        <span className="text-foreground/85 group-hover:text-foreground truncate text-sm">
          {title}
        </span>
        {trailing != null ? (
          <span className="bg-muted/70 text-muted-foreground ml-auto shrink-0 rounded-full px-1.5 py-px text-[0.6875rem] leading-4 tabular-nums">
            {trailing}
          </span>
        ) : null}
        <ChevronDownIcon
          className={cn(
            "text-muted-foreground size-4 shrink-0 transition-transform duration-200",
            trailing == null && "ml-auto",
            !open && "-rotate-90",
          )}
        />
      </button>
      {/* 展开/收起：高度 + 透明度过渡（弹簧撑开、快速收拢），
          collapsed 视觉与面板折叠区一致 */}
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            key="content"
            data-slot="quick-section-content"
            initial={reduce ? false : { height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={
              reduce
                ? { duration: 0 }
                : {
                    height: { type: "spring", stiffness: 420, damping: 40 },
                    opacity: { duration: 0.16 },
                  }
            }
            className="overflow-hidden"
          >
            <div className="bg-muted/40 mt-1 rounded-xl p-1.5">{children}</div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </section>
  );
};

/** 分区内容的空态提示行（落在内嵌块里） */
const SectionHint: FC<{ text: string }> = ({ text }) => (
  <p className="text-muted-foreground px-1.5 py-1 text-sm">{text}</p>
);

/** 待办状态图标：与右侧面板计划清单（custom-ui/todo-list 的 TodoStatusIcon）
 *  同一套画法——完成 = 细环 + 勾（6% 淡底）；进行中 = 20% 淡底 + 68% 进度
 *  弧（面板里无显式进度时持续旋转，这里保持同款节奏）；待办 = 虚线环。
 *  纯静态 SVG（面板那份带 motion 编排，浮层不需要入场动画）。 */
const TodoStatusGlyph: FC<{ state: "done" | "active" | "pending" }> = ({
  state,
}) => {
  if (state === "done") {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0 overflow-visible"
      >
        <circle cx="12" cy="12" r="9" fill="currentColor" fillOpacity="0.06" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M7.5 12.25 10.5 15.25 16.75 8.75"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (state === "active") {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className="text-foreground size-4 shrink-0 animate-spin overflow-visible [animation-duration:1.1s]"
      >
        {/* 淡底盘 + 68% 进度弧（面板默认进度同值） */}
        <circle cx="12" cy="12" r="9" fill="currentColor" className="opacity-20" />
        <circle
          cx="12"
          cy="12"
          r="9"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          pathLength={1}
          strokeDasharray="0.68 1"
          transform="rotate(-90 12 12)"
        />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="text-muted-foreground size-4 shrink-0 overflow-visible"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray="2 3"
        strokeLinecap="round"
      />
    </svg>
  );
};

/* ------------------------------ Worktree ------------------------------ */

/**
 * 受管 Worktree 的会话状态：执行目录、分支/基线、查看改动、恢复与管理。
 * 放在快速面板而非输入框下方：它属于「当前任务在哪跑」的上下文信息，
 * 不是输入内容；开卡才订阅，收起即卸载。
 */
const WorktreeSection: FC<{ threadId: string }> = ({ threadId }) => {
  const t = useT();
  useSessionPrefsVersion();
  const sessionId = piSessionIdForThread(threadId);
  const worktree = sessionId ? piSessionWorktreeMap.get(sessionId) : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detachConfirm, setDetachConfirm] = useState(false);

  // 会话切换/恢复/管理页操作后刷新关联快照（收起时不挂载，不轮询）
  useEffect(() => {
    setError(null);
    setDetachConfirm(false);
    if (sessionId) void refreshSessionPrefs();
  }, [sessionId]);

  if (!isDesktop() || !worktree) return null;
  const unavailable = worktree.status !== "active";
  // exists 缺省（旧宿主）按未知处理：trashed 仍给恢复入口；missing 或明确
  // 不存在时不再展示一个必然失败的「恢复」按钮。
  const lost = worktree.status === "missing" || worktree.exists === false;
  const restorable = worktree.status === "trashed" && !lost;

  const restore = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke("worktree_restore", { id: worktree.id });
      await refreshSessionPrefs();
      refreshGitStatus(worktree.path);
      refreshFileTree(worktree.path);
      window.dispatchEvent(new Event("kova:worktrees-changed"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /** 解除绑定：两段点击确认；后端只允许 Worktree 不可用时执行。 */
  const detach = async () => {
    if (!sessionId) return;
    if (!detachConfirm) {
      setDetachConfirm(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const target = await detachPiSessionWorktree(sessionId);
      toast.add({ title: t("chat.worktree.detached"), type: "success" });
      if (target) {
        refreshGitStatus(target);
        refreshFileTree(target);
      }
      window.dispatchEvent(new Event("kova:worktrees-changed"));
      closeQuickView(threadId);
    } catch (err) {
      setDetachConfirm(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <QuickSection
      title="Worktree"
      icon={GitBranchIcon}
      trailing={unavailable ? t("chat.worktree.unavailableShort") : undefined}
    >
      <div className="flex flex-col gap-0.5">
        <div
          className="bg-background/70 mb-0.5 flex h-7 min-w-0 items-center gap-2 rounded-full px-2.5 text-sm"
          title={`${worktree.path}\n${t("chat.worktree.base")}: ${worktree.base}`}
        >
          <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {worktree.branch ?? worktree.base}
          </span>
          {unavailable ? (
            <span className="text-destructive shrink-0 text-[0.6875rem]">
              {t("chat.worktree.unavailableShort")}
            </span>
          ) : null}
        </div>
        <p
          className="text-muted-foreground px-2 pb-0.5 text-xs break-all"
          title={worktree.path}
        >
          {worktree.path}
        </p>
        {unavailable ? (
          <p className="text-destructive px-2 pb-0.5 text-xs">
            {lost ? t("chat.worktree.missing") : t("chat.worktree.unavailable")}
          </p>
        ) : null}
        {restorable ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void restore()}
            className="hover:bg-muted/70 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-foreground/90 transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {busy ? (
              <LoaderCircleIcon className="text-muted-foreground size-4 shrink-0 animate-spin" />
            ) : (
              <RotateCcwIcon className="text-muted-foreground size-4 shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate">
              {t("chat.worktree.restore")}
            </span>
          </button>
        ) : null}
        {unavailable ? (
          <button
            type="button"
            disabled={busy}
            title={t("chat.worktree.detachHint")}
            onClick={() => void detach()}
            className={cn(
              "hover:bg-muted/70 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60",
              detachConfirm ? "text-destructive" : "text-foreground/90",
            )}
          >
            {busy ? (
              <LoaderCircleIcon className="text-muted-foreground size-4 shrink-0 animate-spin" />
            ) : (
              <UnlinkIcon className="text-muted-foreground size-4 shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate">
              {detachConfirm
                ? t("chat.worktree.detachConfirm")
                : t("chat.worktree.detach")}
            </span>
          </button>
        ) : null}
        {!unavailable ? (
          <button
            type="button"
            onClick={() => {
              focusPanelTab("review", { cwd: worktree.path });
              openAgentPanel();
            }}
            className="hover:bg-muted/70 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-foreground/90 transition-colors hover:text-foreground"
          >
            <FileDiffIcon className="text-muted-foreground size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {t("chat.worktree.review")}
            </span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            closeQuickView(threadId);
            requestSettingsSection("worktrees");
          }}
          className="hover:bg-muted/70 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-foreground/90 transition-colors hover:text-foreground"
        >
          <Settings2Icon className="text-muted-foreground size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {t("chat.worktree.manage")}
          </span>
        </button>
        {error ? (
          <p role="alert" className="text-destructive px-2 py-1 text-xs">
            {error}
          </p>
        ) : null}
      </div>
    </QuickSection>
  );
};

/* ------------------------------ 环境信息 ------------------------------ */

/** Git 环境信息：分支行 + 三个入口（变更 / 提交或推送 / 变更图谱）。
 *  显隐与右侧 Git 面板入口同源：编码模式 + git 仓库 + 非问答档，否则整区
 *  隐藏（问答档不碰工程，同 tab-registry 的过滤口径） */
const GitSection: FC = () => {
  const workspace = useWorkspace();
  const { status } = useGitStatus(workspace);
  const appMode = useCurrentAppMode();
  const ask = useIsAskMode();
  const aui = useAui();
  const [graphOpen, setGraphOpen] = useState(false);

  if (appMode !== "code" || ask || !workspace || !status) return null;
  const dirty = status.dirty;

  const actions: {
    icon: FC<{ className?: string }>;
    label: string;
    onClick: () => void;
  }[] = [
    {
      icon: FileDiffIcon,
      label: "变更",
      onClick: () => {
        focusPanelTab("review");
        openAgentPanel();
      },
    },
    {
      icon: GitCommitHorizontalIcon,
      label: "提交或推送",
      onClick: () => {
        focusPanelTab("git");
        openAgentPanel();
      },
    },
    { icon: GitGraphIcon, label: "变更图谱", onClick: () => setGraphOpen(true) },
  ];

  return (
    <>
      <QuickSection
        title="环境信息"
        icon={GitBranchIcon}
        trailing={dirty > 0 ? dirty : undefined}
      >
        <div className="flex flex-col gap-0.5">
          {/* 分支胶囊（header 的 workspace 徽章同款语言）：底块里再嵌一枚
              背景色药丸，比裸行更像 kova 的 tag 体系 */}
          <div
            className="bg-background/70 mb-0.5 flex h-7 min-w-0 items-center gap-2 rounded-full px-2.5 text-sm"
            title={`${status.branch}${dirty > 0 ? ` · ${dirty} 个未提交变更` : ""}`}
          >
            <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{status.branch}</span>
            {dirty > 0 ? (
              <span className="bg-muted-foreground/15 rounded-full px-1.5 text-[0.6875rem] tabular-nums">
                {dirty}
              </span>
            ) : null}
          </div>
          {actions.map(({ icon: Icon, label, onClick }) => (
            <button
              key={label}
              type="button"
              onClick={onClick}
              className="hover:bg-muted/70 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm text-foreground/90 transition-colors hover:text-foreground"
            >
              <Icon className="text-muted-foreground size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
            </button>
          ))}
        </div>
      </QuickSection>
      {/* 图谱弹窗独立挂载（composer 同款）：不依赖右侧面板，浮层里直达 */}
      <GitGraphDialog
        cwd={workspace}
        branch={status.branch}
        open={graphOpen}
        onOpenChange={setGraphOpen}
        onAddToContext={(entry) => addCommitToComposer(aui, entry)}
      />
    </>
  );
};

/* ------------------------------ 进度 ------------------------------ */

/** 任务进度：任务清单快照渲染。状态图标与右侧面板计划清单同款（见
 *  TodoStatusGlyph）：细环勾 / 进度弧 / 虚线圈；行尾带优先级色点。
 *  点条目跳面板的计划标签。空清单保留分区（副标题提示） */
const TodoSection: FC<{ threadId: string }> = ({ threadId }) => {
  const snap = useThreadTodos(threadId);
  // 开卡水合（浮层收起时不挂载、不发请求）
  useEffect(() => {
    fetchTodoState(threadId);
  }, [threadId]);
  const rows = useMemo(() => todoRows(snap.tasks), [snap.tasks]);
  const doneCount = rows.filter((r) => r.state === "done").length;

  return (
    <QuickSection
      title="进度"
      icon={ListTodoIcon}
      trailing={rows.length > 0 ? `${doneCount}/${rows.length}` : undefined}
    >
      {rows.length === 0 ? (
        <SectionHint text="跟踪较长任务的进度" />
      ) : (
        <ul className="flex flex-col gap-0.5">
          {rows.map((row) => (
            <li key={row.id}>
              <button
                type="button"
                onClick={() => {
                  focusPanelTab("plan");
                  openAgentPanel();
                }}
                className="hover:bg-muted/70 flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm transition-colors"
                title={row.text}
              >
                <TodoStatusGlyph state={row.state} />
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    row.state === "done" && "text-muted-foreground line-through",
                  )}
                >
                  {row.text}
                </span>
                {/* 优先级色点与面板清单同款（见 custom-ui/todo-list） */}
                <TodoPriorityDot priority={row.priority} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </QuickSection>
  );
};

/* ------------------------------ 后台任务 ------------------------------ */

/** 后台任务状态图标：运行中 = 旋转弧（进度行同款节奏）；干净退出 = 勾；
 *  非零/未知退出 = 叉。纯静态 SVG，与 TodoStatusGlyph 同一套画法。 */
const BgTaskStatusGlyph: FC<{ running: boolean; exitCode: number | null }> = ({
  running,
  exitCode,
}) => {
  if (running) {
    return (
      <LoaderCircleIcon className="text-foreground size-4 shrink-0 animate-spin [animation-duration:1.1s]" />
    );
  }
  const ok = exitCode === null || exitCode === 0;
  return ok ? (
    <CheckIcon className="text-muted-foreground size-4 shrink-0" />
  ) : (
    <XIcon className="text-destructive size-4 shrink-0" />
  );
};

/**
 * 后台任务（bash runInBackground / 超时自动转后台）：事实源在宿主，sidecar
 * 记账后经 thread_event 推快照。运行中的行带「停止」按钮（浮层唯一的写操作，
 * 直发 stop_bg_task 杀进程组）；要看输出仍让模型跑 task_output。
 */
const BgTasksSection: FC<{ threadId: string }> = ({ threadId }) => {
  const tasks = useThreadBgTasks(threadId);
  // 停止在途的 taskId 集合：点击即转圈防重复点击；终态由 thread_event 推回
  // 后按钮随 running=false 消失，这里只负责失败时解除 pending。
  const [stopping, setStopping] = useState<ReadonlySet<number>>(() => new Set());
  // 开卡水合（浮层收起时不挂载、不发请求；徽标的订阅在按钮上常驻）
  useEffect(() => {
    startBgTasksWatch();
    fetchBgTasks(threadId);
  }, [threadId]);
  const running = tasks.filter((t) => t.running).length;

  const handleStop = (taskId: number) => {
    setStopping((prev) => new Set(prev).add(taskId));
    stopBgTask(threadId, taskId)
      .catch((error) => {
        // 归属拒绝/宿主忙等：透传真实原因（sidecar 已把错误写进应答）
        toast.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        setStopping((prev) => {
          const next = new Set(prev);
          next.delete(taskId);
          return next;
        });
      });
  };

  return (
    <QuickSection
      title="后台任务"
      icon={SquareTerminalIcon}
      trailing={tasks.length > 0 ? `${running}/${tasks.length}` : undefined}
    >
      {tasks.length === 0 ? (
        <SectionHint text="长时间运行的命令会转到后台继续跑" />
      ) : (
        <ul className="flex flex-col gap-0.5">
          {tasks.map((task) => (
            <li
              key={task.taskId}
              className="hover:bg-muted/70 flex min-h-8 items-center gap-2.5 rounded-lg px-2 py-1 text-sm"
              title={task.command}
            >
              <BgTaskStatusGlyph running={task.running} exitCode={task.exitCode} />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  !task.running && "text-muted-foreground",
                )}
              >
                {task.command || `后台任务 #${task.taskId}`}
              </span>
              <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                {task.running
                  ? "运行中"
                  : task.exitCode === null || task.exitCode === 0
                    ? "已结束"
                    : `退出 ${task.exitCode}`}
                <span className="ml-1 opacity-70">#{task.taskId}</span>
              </span>
              {task.running && (
                <TooltipIconButton
                  tooltip="停止任务"
                  side="top"
                  aria-label={`停止后台任务 #${task.taskId}`}
                  className="text-muted-foreground hover:text-foreground size-6 shrink-0"
                  disabled={stopping.has(task.taskId)}
                  onClick={() => handleStop(task.taskId)}
                >
                  {stopping.has(task.taskId) ? (
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                  ) : (
                    <SquareIcon className="size-3.5" />
                  )}
                </TooltipIconButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </QuickSection>
  );
};

/* ------------------------------ 交付物 ------------------------------ */

/** 会话交付文件：按「preview（可浏览器预览）」「workspace（其余）」分组，
 *  行点击复用产物页签的打开语义（预览标签 / 文件标签 / 系统打开） */
const ArtifactsSection: FC = () => {
  const messages = useAuiState((s) => s.thread.messages);
  const cwd = usePanelCwd();
  const { artifacts, settled } = useThreadArtifacts(messages, cwd);
  const groups = useMemo(
    () => groupArtifacts(artifacts, { canPreview: isDesktop() }),
    [artifacts],
  );
  // stat 未回来前不渲染（避免列表先闪一批再被替换——产物页签同款）
  if (!settled) return null;
  const total = groups.preview.length + groups.workspace.length;

  return (
    <QuickSection
      title="交付物"
      icon={PackageIcon}
      trailing={total > 0 ? total : undefined}
    >
      {total === 0 ? (
        <SectionHint text="agent 写出交付文件后会汇总在这里" />
      ) : (
        <div className="flex flex-col">
          {groups.preview.length > 0 ? (
            <ArtifactGroup label="preview" artifacts={groups.preview} cwd={cwd} />
          ) : null}
          {groups.workspace.length > 0 ? (
            <ArtifactGroup label="workspace" artifacts={groups.workspace} cwd={cwd} />
          ) : null}
        </div>
      )}
    </QuickSection>
  );
};

const ArtifactGroup: FC<{
  label: string;
  artifacts: MessageArtifact[];
  cwd: string | null;
}> = ({ label, artifacts, cwd }) => (
  <div className="pb-1">
    <div className="text-muted-foreground px-1.5 pt-1 pb-0.5 text-2xs">{label}</div>
    <ul>
      {artifacts.map((artifact) => (
        <ArtifactRowItem key={artifact.toolCallId} artifact={artifact} cwd={cwd} />
      ))}
    </ul>
  </div>
);

/** 行点击的打开语义（产物页签 ArtifactRow 的精简镜像）：
 *  browser → 预览标签；file → 磁盘实时优先、write 快照兜底；system → 系统打开 */
function openArtifact(artifact: MessageArtifact, cwd: string | null): void {
  const mode = artifact.openMode ?? openModeFor(artifact.path);
  const relPath = artifact.relPath ?? artifact.path;
  if (mode === "browser" && isDesktop() && cwd) {
    focusPanelTab("browser", { url: toFileUrl(cwd, relPath), title: artifact.base });
    openAgentPanel();
    return;
  }
  if (mode === "system" || (!cwd && artifact.relPath == null)) {
    void (async () => {
      const error = await fsOpen(cwd ?? "", artifact.path);
      if (error && cwd) await fsReveal(cwd, relPath);
    })();
    return;
  }
  if (cwd && artifact.relPath != null) {
    focusPanelTab("file", { cwd, path: artifact.relPath, title: artifact.base });
  } else if (
    artifact.source === "write" &&
    !artifact.toolCallId.startsWith("artifact:")
  ) {
    focusPanelTab("file", { focus: artifact.toolCallId, title: artifact.base });
  } else {
    void (async () => {
      const error = await fsOpen(cwd ?? "", artifact.path);
      if (error && cwd) await fsReveal(cwd, relPath);
    })();
    return;
  }
  openAgentPanel();
}

const ArtifactRowItem: FC<{ artifact: MessageArtifact; cwd: string | null }> = ({
  artifact,
  cwd,
}) => (
  <li>
    <button
      type="button"
      onClick={() => openArtifact(artifact, cwd)}
      className="hover:bg-muted/70 flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left text-sm transition-colors"
      title={artifact.path}
    >
      <FileTypeIcon path={artifact.path} className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{artifact.base}</span>
      <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
        {formatBytes(artifact.size)}
      </span>
    </button>
  </li>
);

/* ------------------------------ 子智能体 ------------------------------ */

/** Task 委派运行列表：默认收起，标题右缘计数胶囊显示运行数（无运行显
 *  委派总数）。行 = 图标 + 名称/描述 + 状态（运行中转圈计时 / 终态标签）。
 *  点击打开该委派的子智能体标签（openSubagentTab 自带唤起面板）。
 *  无委派整区隐藏 */
const SubagentsSection: FC = () => {
  const messages = useAuiState((s) => s.thread.messages);
  const running = useAuiState((s) => s.thread.isRunning);
  // 流式期间 messages 每个 token 换身份；委派列表用进入运行前的快照，
  // run 结束后再整体重算一次（与产物页签同一手法，避免逐 token 全量重扫）
  const scanRef = useRef(messages);
  useEffect(() => {
    if (!running) scanRef.current = messages;
  }, [messages, running]);
  const scanMessages = running ? scanRef.current : messages;
  const delegations = useMemo(() => taskDelegations(scanMessages), [scanMessages]);
  const toolCallIds = useMemo(
    () => delegations.map((row) => row.toolCallId),
    [delegations],
  );

  useEffect(() => {
    startSubagentRunsWatch();
  }, []);
  // 单次订阅取全部委派条目（run store 的活动广播驱动重渲：状态翻转/计时源）
  const runs = useSubagentRunsByToolCalls(toolCallIds);
  const runningCount = [...runs.values()].filter(
    (run) => run?.status === "running" && !run.expired,
  ).length;

  if (delegations.length === 0) return null;

  return (
    <QuickSection
      title="子智能体"
      icon={BotIcon}
      defaultOpen={false}
      trailing={runningCount > 0 ? runningCount : delegations.length}
    >
      <ul className="flex flex-col gap-0.5">
        {delegations.map((row) => (
          <SubagentRowItem
            key={row.toolCallId}
            row={row}
            run={runs.get(row.toolCallId)}
          />
        ))}
      </ul>
    </QuickSection>
  );
};

const SubagentRowItem: FC<{
  row: { toolCallId: string; agentName: string; description: string; result: unknown };
  run: SubagentRunState | undefined;
}> = ({ row, run }) => {
  const isRunning = run?.status === "running" && !run.expired;
  const avatar = useSubagentAvatar(row.agentName);
  // 行内停止（后台任务不用先打开面板）：sidecar stop_subagent 幂等
  const [stopping, setStopping] = useState(false);
  // 运行中每秒一拍刷新用时，条目结算后自动停（Task 工具行同款；
  // run store 的广播只按活动来，不按秒来）
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);
  // 历史重建（无绑定 chunk）：从结果文本兜底解析短 id（Task 行同款）
  const delegationId =
    run?.delegationId ?? parseDelegationIdFromResult(resultText(row.result) ?? "");
  const elapsed = isRunning && run ? subagentElapsedSeconds(run) : 0;

  let statusNode: ReactNode;
  if (run?.expired) {
    statusNode = <span className="text-muted-foreground text-xs">记录不可用</span>;
  } else if (isRunning) {
    statusNode = (
      <>
        <LoaderCircleIcon className="text-muted-foreground size-3 shrink-0 animate-spin" />
        {elapsed > 0 ? (
          <span className="text-muted-foreground text-xs tabular-nums">{elapsed}s</span>
        ) : null}
      </>
    );
  } else if (run) {
    const label = DELEGATION_STATUS_LABEL[run.status] ?? run.status;
    statusNode = (
      <span
        className={cn(
          "text-xs",
          run.status === "completed"
            ? "text-emerald-600 dark:text-emerald-400"
            : "text-muted-foreground",
        )}
      >
        {label}
        {run.completedAt && run.startedAt
          ? ` ${Math.max(0, Math.round((run.completedAt - run.startedAt) / 1000))}s`
          : ""}
      </span>
    );
  } else {
    statusNode = (
      <span className="text-muted-foreground text-xs">
        {delegationId ? "已结束" : "未启动"}
      </span>
    );
  }

  return (
    <li className="flex min-w-0 items-center gap-0.5">
      <button
        type="button"
        disabled={!delegationId}
        onClick={() => delegationId && openSubagentTab(delegationId, row.description || row.agentName)}
        className={cn(
          "flex min-h-8 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1 text-left text-sm transition-colors",
          delegationId && "hover:bg-muted/70 cursor-pointer",
        )}
      >
        <SubagentAvatar
          name={row.agentName || "委派"}
          avatar={avatar}
          fallback="plain"
          className="size-4 rounded-full"
          iconClassName="text-muted-foreground size-4"
        />
        <span className="min-w-0 flex-1 truncate">
          {row.agentName || "委派"}
          {row.description ? (
            <span className="text-muted-foreground"> · {row.description}</span>
          ) : null}
        </span>
        {statusNode}
      </button>
      {/* 行内停止：不用先打开子智能体面板；只对运行中的委派显示 */}
      {isRunning && delegationId ? (
        <button
          type="button"
          aria-label="停止子智能体"
          title={stopping ? "正在停止…" : "停止这个子智能体"}
          disabled={stopping}
          onClick={(event) => {
            event.stopPropagation();
            setStopping(true);
            stopSubagent(delegationId)
              .catch((error) => {
                toast.error(error instanceof Error ? error.message : String(error));
              })
              .finally(() => setStopping(false));
          }}
          className="text-muted-foreground hover:text-destructive focus-visible:ring-ring/40 inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
        >
          <SquareIcon className="size-3" />
        </button>
      ) : null}
    </li>
  );
};

/** memo：浮层开合只影响挂载与否，卡片内容在开启期间不随 Header 的其它
 *  状态变化重渲染（threadId 不变时 props 恒定） */
export default memo(QuickViewCard);

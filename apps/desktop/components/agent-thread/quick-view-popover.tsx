"use client";

import dynamic from "next/dynamic";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import {
  ChevronDownIcon,
  FileDiffIcon,
  FileIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitGraphIcon,
  LoaderCircleIcon,
  MessageCircleIcon,
  MessageCirclePlusIcon,
  PanelTopIcon,
  RotateCcwIcon,
  Settings2Icon,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { cn } from "@/lib/utils";
import { isDesktop } from "@/lib/desktop-env";
import { closeQuickView, toggleQuickView, useQuickViewOpen } from "@/lib/quick-view";
import { groupArtifacts } from "@/lib/quick-view-model";
import { useIsAskMode } from "@/lib/pi/pi-session-mode";
import { useCurrentAppMode } from "@/lib/pi/pi-session-app-mode";
import {
  useActiveGitRepo,
  useGitRepos,
  useRepoStats,
  useWorkspaceGitDirs,
} from "@/lib/git/git-repos";
import type { GitRepoRef } from "@/lib/git/git";
import { gitRepoDiffLines, type GitRepoDiffLines } from "@/lib/git/git";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { focusPanelTab } from "@/lib/panels/panel-tabs";
import {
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
import { fsOpen, fsReveal } from "@/lib/workspace/fs";
import { insertOrAppendDirective } from "@/components/agent-thread/cm-composer-input";
import { buildCommitDirective } from "@/lib/composer/commit-reference";

const GitGraphDialog = dynamic(
  () =>
    import("@/components/agent-thread/agent-panel/git-graph").then(
      (m) => m.GitGraphDialog,
    ),
  { ssr: false },
);
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * 快速查看（Header 上的「扫一眼」入口）：不开右侧面板即可查看会话的
 * Worktree、Git 状态、交付物与辅助会话。
 *
 * 形态是绝对定位的悬浮卡片（不是 Popover）：挂在聊天内容区右上、盖在正文
 * 上方，开合状态在 lib/quick-view（按 threadId 记录，切会话自动收起）；
 * 收起即整卡卸载——不订阅任何数据源、不拉水合，开卡才接上各分区自己的
 * store。各分区数据与右侧面板同源（git/产物等 store 的只读消费），点击
 * 条目跳面板对应标签看细节，浮层自身不做写操作。
 *
 * 2026-12 胶囊化：原「进度 / 后台任务 / 子智能体」三区迁往输入框上方的
 * 状态胶囊（task-capsules.tsx）——运行态离输入更近，快速查看留下的是
 * 「环境与产物」。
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

/** 面板收起时唤起（与 header 的链路追踪入口同一手法） */
function openAgentPanel(): void {
  window.dispatchEvent(new Event("agent-panel:open"));
}

/** 行按钮：与输入框上方胶囊菜单同一口径（list-row：h-8 / px-2 / 满色文字、
 *  hover/active 走 bg-hover / bg-active token）。分区内容直接铺在浮层上
 *  （不再套灰色内嵌块），hover 底色落在浮层白底上才够清楚。 */
const QV_ROW = cn(
  "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-sm text-foreground/90 transition-colors",
  "hover:bg-hover hover:text-foreground active:bg-active",
  "focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none",
  "disabled:cursor-not-allowed disabled:opacity-60",
);

/* ------------------------------ Header 按钮 ------------------------------ */

/** 快速查看开关：开启时点亮底色（aria-pressed），与终端开关同一套开合反馈。
 *  新对话（无消息）不显示——空会话没有可查看的进度与产物。
 *  （后台任务徽标已随 2026-12 胶囊化迁到输入框上方的「后台」胶囊） */
export const QuickViewToggleButton: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const isEmptyThread = useAuiState((s) => s.thread.messages.length === 0);
  useSessionPrefsVersion();
  const sessionId = threadId ? piSessionIdForThread(threadId) : undefined;
  // 空会话一般没有可查看的进度；但已绑定 Worktree 的任务即使还没发消息，
  // 也需要能打开快速面板查看执行位置或恢复目录。
  const hasWorktree = sessionId ? piSessionWorktreeMap.has(sessionId) : false;
  const open = useQuickViewOpen(threadId ?? undefined);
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
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          onClick={() => {
                            void reopenAuxiliarySession(parentSessionId, side.sessionId);
                          }}
                          className={QV_ROW}
                        >
                          <MessageCircleIcon className="text-muted-foreground size-4 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">
                            {side.name || "辅助会话"}
                          </span>
                          <span className="text-muted-foreground shrink-0 text-3xs tabular-nums">
                            {side.modified.slice(5, 16).replace("T", " ")}
                          </span>
                        </button>
                      }
                    />
                    <TooltipContent side="left" className="max-w-xs">
                      <p className="break-all">
                        {side.name || "辅助会话"}
                        <br />
                        {side.modified}
                      </p>
                    </TooltipContent>
                  </Tooltip>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            onClick={() => {
              void openNewAuxiliarySession(parentSessionId);
            }}
            className={cn(QV_ROW, "mt-0.5")}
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
          className="group/qv bg-popover text-popover-foreground border-border/60 absolute top-3 right-3 z-20 flex max-h-[min(64dvh,32rem)] w-[21rem] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl border shadow-lg"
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
              多分区展开时后续分区标题始终可达。
              （进度 / 后台任务 / 子智能体三区 2026-12 胶囊化迁往输入框上方，
              见 task-capsules.tsx） */}
          <QuickViewScroller>
            <WorktreeSection threadId={threadId} />
            <GitSection />
            <ArtifactsSection />
            <SideChatsSection threadId={threadId} />
          </QuickViewScroller>
        </motion.aside>
      ) : null}
    </AnimatePresence>
  );
};

/* ------------------------------ 分区壳 ------------------------------ */

/** 可折叠分区：标题 + 计数胶囊（展开/收起都显示）+ 内容。
 *  内容直接铺在浮层上（list-row 语言，行自带 hover 底色）——不再套一层
 *  灰底内嵌块：浮层本身已经是卡片，卡片里再套卡片会叠出第二种灰。
 *  标题行不带图标：分区只剩三四个，一行文字 + 箭头已经够辨识。 */
const QuickSection: FC<{
  title: string;
  /** 标题右缘的计数胶囊（如 3/8、N 个运行） */
  trailing?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}> = ({ title, trailing, defaultOpen = true, children }) => {
  const [open, setOpen] = useState(defaultOpen);
  const reduce = useReducedMotion() ?? false;
  return (
    <section className="min-w-0 flex-none">
      <button
        type="button"
        aria-expanded={open}
        data-slot="quick-section-trigger"
        onClick={() => setOpen((v) => !v)}
        className="group hover:bg-hover active:bg-active focus-visible:ring-2 focus-visible:ring-ring/40 flex h-9 w-full min-w-0 shrink-0 items-center gap-2 rounded-lg px-2 text-left transition-colors focus-visible:outline-none"
      >
        <span className="text-foreground/85 group-hover:text-foreground truncate text-sm">
          {title}
        </span>
        {trailing != null ? (
          <span className="bg-muted text-muted-foreground ml-auto shrink-0 rounded-full px-1.5 py-px text-3xs leading-4 tabular-nums">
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
            <div className="mt-0.5 flex flex-col gap-0.5 pb-1.5">{children}</div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </section>
  );
};

/** 分区内容的空态提示行（与行文字同一左缘） */
const SectionHint: FC<{ text: string }> = ({ text }) => (
  <p className="text-muted-foreground px-2 py-1.5 text-xs leading-relaxed">{text}</p>
);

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

  // 会话切换/恢复/管理页操作后刷新关联快照（收起时不挂载，不轮询）
  useEffect(() => {
    setError(null);
    if (sessionId) void refreshSessionPrefs();
  }, [sessionId]);

  if (!isDesktop() || !worktree) return null;
  const unavailable = worktree.status !== "active";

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

  return (
    <QuickSection
      title="Worktree"
      trailing={unavailable ? t("chat.worktree.unavailableShort") : undefined}
    >
      <div className="flex flex-col gap-0.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <div className="mb-0.5 flex h-8 min-w-0 items-center gap-2.5 px-2 text-sm">
                <GitBranchIcon className="text-muted-foreground size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">
                  {worktree.branch ?? worktree.base}
                </span>
                {unavailable ? (
                  <span className="text-destructive shrink-0 text-3xs">
                    {t("chat.worktree.unavailableShort")}
                  </span>
                ) : null}
              </div>
            }
          />
          <TooltipContent side="left" className="max-w-xs">
            <p className="break-all">
              {worktree.path}
              <br />
              {t("chat.worktree.base")}: {worktree.base}
            </p>
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <p className="text-muted-foreground px-2 pb-0.5 text-xs break-all" />
            }
          >
            {worktree.path}
          </TooltipTrigger>
          <TooltipContent side="left" className="max-w-sm">
            <p className="break-all">{worktree.path}</p>
          </TooltipContent>
        </Tooltip>
        {unavailable ? (
          <p className="text-destructive px-2 pb-0.5 text-xs">
            {t("chat.worktree.unavailable")}
          </p>
        ) : null}
        {worktree.status === "trashed" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void restore()}
            className={QV_ROW}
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
        {!unavailable ? (
          <button
            type="button"
            onClick={() => {
              focusPanelTab("review", { cwd: worktree.path });
              openAgentPanel();
            }}
            className={QV_ROW}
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
          className={QV_ROW}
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

/* --------------------------- 行级增删（懒加载） --------------------------- */

const DIFF_TTL_MS = 30_000;
const diffCache = new Map<string, { lines: GitRepoDiffLines; at: number }>();

/** 行右侧的 +N −N：只在**点击/选中该仓库**（enabled）时才请求——diff 比
 *  status 重，不该为每个仓库都跑，也不在扫过时触发；结果按 cwd 缓存 30s。 */
const RepoDiffLines: FC<{ cwd: string; enabled: boolean }> = ({
  cwd,
  enabled,
}) => {
  const [lines, setLines] = useState<GitRepoDiffLines | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const hit = diffCache.get(cwd);
    if (hit && Date.now() - hit.at < DIFF_TTL_MS) {
      setLines(hit.lines);
      return;
    }
    let alive = true;
    void gitRepoDiffLines(cwd).then((value) => {
      if (!alive) return;
      diffCache.set(cwd, { lines: value, at: Date.now() });
      setLines(value);
    });
    return () => {
      alive = false;
    };
  }, [cwd, enabled]);

  // +0 −0 没信息量（干净仓库）：整块不渲染，别在行尾挂两个零
  if (!lines || (lines.additions === 0 && lines.deletions === 0)) return null;
  return (
    <span className="shrink-0 text-3xs tabular-nums">
      <span className="text-success">+{lines.additions}</span>{" "}
      <span className="text-destructive">−{lines.deletions}</span>
    </span>
  );
};

/* ------------------------------ 环境信息 ------------------------------ */

/** 环境信息：会话涉及的**全部仓库**（项目文件夹 + 附加目录 + worktree）的
 *  分支列表。显隐与右侧 Git 面板入口同源：编码模式 + 非问答档，否则整区
 *  隐藏（问答档不碰工程，同 tab-registry 的过滤口径）。
 *
 *  多工作空间形态：列表固定最大高度、内部滚动；行悬停才浮出「⋯」，
 *  菜单往左展开（浮层贴在右缘，往左才有空间）。以前那三行常驻入口
 *  （变更 / 提交或推送 / 图谱）收进行菜单，面板里不再平铺重复动作。 */
/** 预取图谱弹窗 chunk（不执行组件，只拉取模块），点开 Git 图谱零延迟弹出 */
function prefetchGitGraphChunk(): void {
  void import("@/components/agent-thread/agent-panel/git-graph").catch(() => undefined);
}

const GitSection: FC = () => {
  useEffect(() => {
    prefetchGitGraphChunk();
  }, []);

  const appMode = useCurrentAppMode();
  const ask = useIsAskMode();
  const aui = useAui();
  const { dirs, preferredCwd, projectKey } = useWorkspaceGitDirs();
  const gitVisible = appMode === "code" && !ask;
  const { repos } = useGitRepos(gitVisible ? dirs : []);
  // 活跃仓库与 Header 分支胶囊、Git 面板共用一份选择：切行只换 Git 操作对象，
  // 不改会话 workspace
  const { active, setActive } = useActiveGitRepo({
    key: projectKey,
    preferredCwd,
    repos,
  });
  // 改动数懒加载（与面板同一个缓存），行右侧角标才有数
  const repoStats = useRepoStats(repos, repos.length > 0);
  // 分支操作：悬停行即浮出二级菜单（不设「⋯」按钮），移出后延时收起，
  // 留出鼠标从行移到菜单上的时间
  const [menuRepo, setMenuRepo] = useState<string | null>(null);
  const menuCloseTimer = useRef<number | null>(null);
  const cancelMenuClose = useCallback(() => {
    if (menuCloseTimer.current !== null) {
      window.clearTimeout(menuCloseTimer.current);
      menuCloseTimer.current = null;
    }
  }, []);
  const openMenuFor = useCallback(
    (root: string) => {
      cancelMenuClose();
      setMenuRepo(root);
    },
    [cancelMenuClose],
  );
  const scheduleMenuClose = useCallback(() => {
    cancelMenuClose();
    menuCloseTimer.current = window.setTimeout(() => setMenuRepo(null), 160);
  }, [cancelMenuClose]);
  useEffect(() => cancelMenuClose, [cancelMenuClose]);
  const [graphTarget, setGraphTarget] = useState<{
    cwd: string;
    branch: string;
  } | null>(null);

  if (!isDesktop() || !gitVisible || !active) return null;

  const statsOf = (repo: GitRepoRef) =>
    repoStats.get(repo.cwd) ??
    (repo.statsLoaded
      ? { dirty: repo.dirty, ahead: repo.ahead, behind: repo.behind }
      : null);
  const totalDirty = repos.reduce(
    (sum, repo) => sum + (statsOf(repo)?.dirty ?? 0),
    0,
  );

  return (
    <>
      <QuickSection
        title="环境信息"
        trailing={totalDirty > 0 ? totalDirty : undefined}
      >
        {/* 固定最大高度自己滚：仓库一多面板高度有界，下面的分区始终可达 */}
        <div className="max-h-36 overflow-y-auto overscroll-contain">
          <div className="flex flex-col gap-0.5">
            {repos.map((repo) => {
              const current = repo.root === active.root;
              const branch = repo.branch || "HEAD";
              return (
                <div
                  key={repo.root}
                  className="relative"
                  onMouseEnter={() => openMenuFor(repo.root)}
                  onMouseLeave={scheduleMenuClose}
                >
                  <button
                    type="button"
                    title={repo.root}
                    aria-pressed={current}
                    onClick={() => setActive(repo.root)}
                    className={cn(
                      QV_ROW,
                      menuRepo === repo.root && "bg-hover",
                      // 当前仓库只提一档文字色：不是多选，不打勾也不常驻底色
                      current && "text-foreground",
                    )}
                  >
                    <GitBranchIcon className="text-muted-foreground size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="text-muted-foreground">{repo.name}</span>
                      <span className="text-muted-foreground/60 mx-1">·</span>
                      {branch}
                    </span>
                    {/* 行级增删只跟「点开的那个仓库」：点击行 → 才为它跑一次 diff */}
                    <RepoDiffLines cwd={repo.cwd} enabled={current} />
                  </button>
                  {/* 隐藏锚点：钉在行首，二级菜单才有地方往「卡片左侧外面」展开
                      （锚点在行尾时会被卡片挡住，菜单只能盖住列表本身） */}
                  <DropdownMenu
                    open={menuRepo === repo.root}
                    // 非模态：模态菜单会把菜单外的区域隔离掉，行就失去 hover
                    // （背景消失、鼠标移向菜单时还会误触收起）
                    modal={false}
                    onOpenChange={(next) => {
                      if (!next) setMenuRepo(null);
                    }}
                  >
                    <DropdownMenuTrigger
                      // 锚点是个纯定位用的 span（不可交互），显式声明非原生按钮，
                      // 否则 Base UI 会警告「button 语义缺失」
                      nativeButton={false}
                      render={
                        <span
                          aria-hidden
                          className="pointer-events-none absolute inset-y-0 start-0 w-0"
                        />
                      }
                    />
                    <DropdownMenuContent
                      side="left"
                      align="start"
                      sideOffset={8}
                      className="w-44"
                      onMouseEnter={cancelMenuClose}
                      onMouseLeave={scheduleMenuClose}
                    >
                      <DropdownMenuItem
                        onClick={() => {
                          setMenuRepo(null);
                          setActive(repo.root);
                          focusPanelTab("review", { cwd: repo.cwd });
                          openAgentPanel();
                        }}
                      >
                        <FileDiffIcon className="size-4" />
                        变更
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => {
                          setMenuRepo(null);
                          setActive(repo.root);
                          focusPanelTab("git", { cwd: repo.cwd });
                          openAgentPanel();
                        }}
                      >
                        <GitCommitHorizontalIcon className="size-4" />
                        提交或推送
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => {
                          setMenuRepo(null);
                          setGraphTarget({ cwd: repo.cwd, branch });
                        }}
                      >
                        <GitGraphIcon className="size-4" />
                        变更图谱
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              );
            })}
          </div>
        </div>
      </QuickSection>
      {/* 图谱弹窗独立挂载（composer 同款）：不依赖右侧面板，浮层里直达 */}
      <GitGraphDialog
        cwd={graphTarget?.cwd ?? active.cwd}
        branch={graphTarget?.branch ?? (active.branch || "HEAD")}
        open={graphTarget !== null}
        onOpenChange={(next) => {
          if (!next) setGraphTarget(null);
        }}
        onAddToContext={(entry) =>
              insertOrAppendDirective(
                aui,
                buildCommitDirective({
                  hash: entry.hash,
                  subject: entry.subject,
                  author: entry.author,
                  time: entry.time,
                }),
              )}
      />
    </>
  );
};

/* ------------------------------ 交付物 ------------------------------ */

/** 最近一轮的交付文件（不跨轮累计）：按「preview（可浏览器预览）」
 *  「workspace（其余）」分组，行点击复用产物页签的打开语义 */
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
      trailing={total > 0 ? total : undefined}
    >
      {total === 0 ? (
        <SectionHint text="最近一轮写出的交付文件会显示在这里" />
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
    <div className="text-muted-foreground px-2 pt-1 pb-0.5 text-2xs">{label}</div>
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
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={() => openArtifact(artifact, cwd)}
            className={QV_ROW}
          >
            <FileTypeIcon path={artifact.path} className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{artifact.base}</span>
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {formatBytes(artifact.size)}
            </span>
          </button>
        }
      />
      <TooltipContent side="left" className="max-w-sm">
        <p className="break-all">{artifact.path}</p>
      </TooltipContent>
    </Tooltip>
  </li>
);

/** memo：浮层开合只影响挂载与否，卡片内容在开启期间不随 Header 的其它
 *  状态变化重渲染（threadId 不变时 props 恒定） */
export default memo(QuickViewCard);

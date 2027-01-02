"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FC,
} from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  ChevronRightIcon,
  CopyIcon,
  FolderOpenIcon,
  Loader2Icon,
  SquareArrowOutUpRightIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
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
import { OpenWithMenuItems } from "@/components/files/open-with/open-with";
import { toast } from "@/components/ui/toast";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { useFoldToggleGuard } from "@/hooks/use-fold-toggle-guard";
import { FOLD_ANIMATION_MS, FOLD_EASE } from "@/lib/motion/fold";
import {
  gitCheckpointDiff,
  type GitDiffFile,
  type GitDiffResult,
} from "@/lib/git/git";
import { refreshGitStatus } from "@/lib/git/git-status";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import {
  packTurnSlot,
  parseTurnSlot,
  turnAnchorUserId,
} from "@/lib/panels/message-turns";
import { focusPanelTab, openOrFocusFileTab } from "@/lib/panels/panel-tabs";
import {
  checkpointEntryKey,
  checkpointHasSessionEdits,
  checkpointScopePaths,
  isAnchorlessCheckpointEntry,
  markRunCheckpointRewound,
  useRunCheckpoints,
  type CheckpointEntry,
} from "@/lib/pi/pi-checkpoints";
import {
  fetchTurnEdits,
  turnEditKey,
  undoTurnEdit,
  type TurnEdit,
  type TurnEditMap,
} from "@/lib/pi/pi-edits";
import { buildRewindPlan, type RewindPlan } from "@/lib/pi/rewind-plan";
import {
  FileRewindDialog,
} from "@/components/agent-thread/file-rewind-dialog";
// 直接引子模块：git-files 桶文件顶部静态 import 了 ChangesPanel（整块 diff 编辑器
// 依赖图），从桶里只拿 splitPath/StatusLetter 会把 diff 编辑器拖进首屏消息链。
import { splitPath, StatusLetter } from "@/components/agent-thread/agent-panel/git-file-status";
import { FileTypeIcon } from "@/components/agent-thread/agent-panel/file-type-icon";
import { cn } from "@/lib/utils";

/** checkpoint 行状态 → git 字母徽标的可读说明（字母本身与 git 视图同口径） */
const FILE_STATUS_TITLE: Record<string, string> = {
  A: "新增",
  U: "未跟踪",
  "?": "未跟踪",
  M: "修改",
  D: "删除",
  R: "重命名",
  C: "复制",
};
const fileStatusTitle = (status: string): string =>
  FILE_STATUS_TITLE[status] ?? status;
/** sidecar 所有权层的状态只有 added/modified，映射成 git 习惯的 A/M。
 *  用全量 Record 固化：未来新增状态会先触发类型错误，而不是静默落成 M。 */
const EDIT_STATUS_LETTER: Record<TurnEdit["status"], string> = {
  added: "A",
  modified: "M",
};
const editStatusLetter = (status: TurnEdit["status"]): string =>
  EDIT_STATUS_LETTER[status];

/** 会话正在运行时的撤销禁用提示（与弹窗「撤销文件」按钮共用同一句） */
const REWIND_LOCKED_HINT = "会话正在运行或有待处理的请求，完成后可撤销";

/**
 * 检查点卡（文件变更摘要）：和产物卡一样按轮渲染——每轮改了文件就在该轮消息体内
 * 钉一张，汇总"本回合改动了多少"，可展开逐文件列表（审查 / 打开），撤销走预检弹窗。
 * 数据源是条目所有权层（checkpoint/store.ts）：before/after 字节快照，非 git 工作
 * 目录同样可展示、可回滚——不依赖影子仓库。
 * 撤销是破坏性操作：先在弹窗里预检分类（可安全撤销 / 不能安全撤销 / 已忽略），
 * 全部可撤销才放行；单个文件逐个回滚，每个都带「磁盘现值仍等于该轮 after」校验，
 * 用户事后手改过的文件会被拒绝，绝不部分覆盖。
 */

/** 加载本卡片的逐文件 diff（仅 git 快照卡有；非 git 卡的行来自所有权层）。 */
function loadCheckpointDiff(cp: CheckpointEntry): Promise<GitDiffResult | null> {
  if (!cp.hash) return Promise.resolve(null);
  if (cp.version !== 2 || !cp.afterHash || cp.degraded) {
    return Promise.resolve(null);
  }
  const paths = cardScopePaths(cp);
  if (paths.length === 0) {
    return Promise.resolve({ files: [], truncated: false });
  }
  return gitCheckpointDiff(cp.cwd, cp.hash, {
    paths,
    toHash: cp.afterHash,
  }).catch(() => null);
}

/** 本卡在 base→after 快照上可见的文件作用域（规则见 pi-checkpoints.ts） */
function cardScopePaths(cp: CheckpointEntry): string[] {
  return checkpointScopePaths(cp);
}

/** 展开列表的一行（所有权记录优先；老条目回退到 git 快照 diff 行） */
type ChangeRow = {
  key: string;
  rel: string;
  /** 项目附加根（绝对路径）；缺省 = 会话主根 */
  root?: string;
  status: string;
  added: number;
  removed: number;
  binary?: boolean;
  edit?: TurnEdit;
};

/** 逐文件「打开」分段按钮：主按钮直接在右侧面板打开；下箭头单独弹出菜单
 *  （打开方式子菜单 + 复制相对路径）。形态与顶栏终端动作、打开方式按钮同构
 *  （ButtonGroup + outline 按钮）。 */
const CheckpointOpenMenu: FC<{
  cwd: string;
  rel: string;
  onOpenPanel: () => void;
}> = ({ cwd, rel, onOpenPanel }) => {
  const copyRelativePath = async () => {
    try {
      await navigator.clipboard.writeText(rel);
      toast.add({ title: "已复制相对路径", type: "success" });
    } catch {
      toast.add({ title: "复制失败", type: "warning" });
    }
  };
  return (
    <ButtonGroup orientation="horizontal" className="h-7 shrink-0">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 border px-3 text-ui"
        onClick={onOpenPanel}
        title="在面板中打开"
      >
        <SquareArrowOutUpRightIcon className="size-4" />
        打开
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="outline"
              className="border-border/60 bg-background hover:bg-muted/60 h-7 w-7 px-0 text-ui"
              aria-label="更多打开方式"
              title="更多打开方式"
            />
          }
        >
          <ChevronRightIcon className="text-muted-foreground size-3.5 rotate-90" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4} className="w-72">
          {/* 二级菜单：打开方式（文件管理器 + 已安装编辑器），避免一级菜单
              被编辑器列表撑成一长条 */}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderOpenIcon className="size-4" />
              打开方式
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-72">
              <OpenWithMenuItems
                target={{ cwd, path: rel, pathKind: "file" }}
                variant="dropdown"
              />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => void copyRelativePath()}>
            <CopyIcon className="size-4" />
            复制相对路径
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
};

/** 展开区的逐文件行：状态徽标 + 路径 + 行数统计 + 审查 / 打开 */
const ChangeRowItem: FC<{
  row: ChangeRow;
  cwd: string;
  /** 审查入口是否可用（快照卡或所有权审查均可） */
  canReview: boolean;
  onReview: () => void;
}> = ({ row, cwd, canReview, onReview }) => {
  const { dir, base } = splitPath(row.rel);
  const openInPanel = () => {
    openOrFocusFileTab(cwd, row.rel, base);
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  return (
    <div className="group/row hover:bg-muted/60 flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors">
      <span className="inline-grid w-4 shrink-0 place-items-center">
        <StatusLetter
          status={row.status}
          title={fileStatusTitle(row.status)}
        />
      </span>
      <FileTypeIcon path={row.rel} />
      <span
        className="text-foreground/90 min-w-0 shrink truncate text-sm font-medium"
        title={row.root ? `${row.root}/${row.rel}` : row.rel}
      >
        {base}
      </span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate">
        {row.root ? (
          <span className="bg-muted mr-1 rounded px-1 text-2xs leading-4">
            {row.root.split(/[\\/]/).filter(Boolean).at(-1) ?? row.root}
          </span>
        ) : null}
        {dir}
      </span>
      {row.binary ? (
        <span className="text-muted-foreground shrink-0 text-xs">二进制</span>
      ) : row.added > 0 || row.removed > 0 ? (
        <span className="shrink-0 text-xs font-medium tabular-nums">
          {row.added > 0 ? (
            <span className="text-emerald-600 dark:text-emerald-400">+{row.added}</span>
          ) : null}
          {row.added > 0 && row.removed > 0 ? " " : null}
          {row.removed > 0 ? (
            <span className="text-rose-600 dark:text-rose-400">-{row.removed}</span>
          ) : null}
        </span>
      ) : null}
      <span className="ml-1 flex shrink-0 items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="border-border/60 bg-background hover:bg-muted/60 h-7 gap-1.5 rounded-lg border px-3 text-ui"
          disabled={!canReview}
          onClick={onReview}
          title="审查"
        >
          审查
        </Button>
        <CheckpointOpenMenu cwd={cwd} rel={row.rel} onOpenPanel={openInPanel} />
      </span>
    </div>
  );
};

/** 单张检查点卡：一条结算条目对应一轮 */
const CheckpointCardEntry: FC<{ entry: CheckpointEntry; threadId: string }> = ({
  entry: cp,
  threadId,
}) => {
  const [expanded, setExpanded] = useState(false);
  /** 所有权层记录（非 git 卡与 git 卡的共同主数据源） */
  const [edits, setEdits] = useState<TurnEditMap>(new Map());
  /** git 快照 diff 行（老条目没有所有权记录时的兜底展示） */
  const [snapshotFiles, setSnapshotFiles] = useState<GitDiffFile[] | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [plan, setPlan] = useState<RewindPlan | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const running = useAuiState((s) => s.thread.isRunning);

  /** 卡片可见/审查的归属文件清单（本会话 write/edit 证据路径） */
  const scopePaths = useMemo(() => cardScopePaths(cp), [cp]);
  /** 已整轮撤销：卡片保留显示「已撤销」，撤销按钮禁用 */
  const rewound = cp.rewound === true;
  /** git 快照审查可用（base → after 两端静态快照） */
  const canReviewSnapshot =
    cp.version === 2 &&
    !!cp.hash &&
    !!cp.afterHash &&
    !cp.degraded &&
    scopePaths.length > 0;
  /** 非 git 卡：有 turnId 就能读所有权层的原文对做审查 */
  const canReviewOwnership = !canReviewSnapshot && !!cp.turnId && !cp.hash;
  const canReviewAny = canReviewSnapshot || canReviewOwnership;
  /** 没有 turnId 的老条目无法按段取记录，撤销入口不出现 */
  const canUndo = !!cp.turnId && (cp.files > 0 || scopePaths.length > 0);

  /** 是否已完成过一次加载：无所有权记录（老条目）时也避免重复拉取 */
  const loadedRef = useRef(false);
  /** 展开/预检共用：拉所有权记录 + git 快照行 */
  const loadAll = useCallback(
    async (force = false) => {
      if (!force && (filesLoading || loadedRef.current)) return;
      setFilesLoading(true);
      try {
        const [ed, diff] = await Promise.all([
          cp.turnId
            ? fetchTurnEdits(threadId, cp.cwd, cp.turnId, cp.turnIds)
            : Promise.resolve(new Map<string, TurnEdit>() as TurnEditMap),
          loadCheckpointDiff(cp),
        ]);
        setEdits(ed);
        setSnapshotFiles(diff ? diff.files : null);
        loadedRef.current = true;
      } catch {
        setEdits(new Map());
        setSnapshotFiles(null);
      } finally {
        setFilesLoading(false);
      }
    },
    [cp, filesLoading, threadId],
  );

  useEffect(() => {
    if (expanded) void loadAll();
  }, [expanded, loadAll]);

  /** 行数据：所有权记录优先（含项目附加根），老条目回退 git 快照 diff */
  const rows = useMemo<ChangeRow[]>(() => {
    if (edits.size > 0) {
      return [...edits.values()]
        .map((edit) => ({
          key: turnEditKey(edit.primary === false ? edit.root : undefined, edit.rel),
          rel: edit.rel,
          ...(edit.primary === false ? { root: edit.root } : {}),
          status: editStatusLetter(edit.status),
          added: edit.additions,
          removed: edit.deletions,
          edit,
        }))
        .sort(
          (left, right) =>
            (left.root ?? "").localeCompare(right.root ?? "") ||
            left.rel.localeCompare(right.rel),
        );
    }
    return (snapshotFiles ?? []).map((file) => ({
      key: file.path,
      rel: file.path,
      status: file.status,
      added: file.added,
      removed: file.removed,
      binary: file.binary,
    }));
  }, [edits, snapshotFiles]);

  /** 折叠滚动由共享 Collapsible 统一登记给协调器，组件自己只管动画与节流 */
  const panelRef = useRef<HTMLDivElement>(null);
  const allowToggle = useFoldToggleGuard(FOLD_ANIMATION_MS);
  const toggleExpanded = () => {
    if (!allowToggle()) return;
    setExpanded((v) => !v);
  };
  const prevExpanded = useRef(expanded);
  useLayoutEffect(() => {
    if (prevExpanded.current === expanded) return;
    prevExpanded.current = expanded;
    allowToggle.mark();
  }, [expanded, allowToggle]);

  /** 逐文件审查：git 快照卡定向到 base→after 差分的某文件；非 git 卡走所有权原文对 */
  const reviewFile = (row: ChangeRow) => {
    if (canReviewSnapshot) {
      focusPanelTab("review", {
        cwd: cp.cwd,
        checkpoint: cp.hash,
        ...(cp.afterHash && !cp.degraded
          ? { checkpointToHash: cp.afterHash }
          : {}),
        ...(scopePaths.length > 0 ? { checkpointPaths: scopePaths } : {}),
        focus: row.rel,
        title: undefined,
        // 复用同一个审查标签时清掉上次的所有权模式上下文（显式 undefined 覆盖旧值）
        turnId: undefined,
        turnIds: undefined,
      });
    } else if (cp.turnId) {
      // 所有权层的 manifest 按会话 cwd 记账：附加根文件也必须带会话 cwd 查询，
      // 目标根由记录自身的 root 决定（审查视图内按 edit.root 取 diff）。
      focusPanelTab("review", {
        cwd: cp.cwd,
        turnId: cp.turnId,
        ...(cp.turnIds ? { turnIds: cp.turnIds } : {}),
        checkpointPaths: [row.rel],
        checkpoint: undefined,
        checkpointToHash: undefined,
        focus: row.rel,
        title: undefined,
      });
    }
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  /** 打开撤销预检弹窗：先拉最新记录算三类清单 */
  const openRewind = async () => {
    if (!cp.turnId || rewound) return;
    setDialogOpen(true);
    setError(null);
    setPlan(null);
    setPlanLoading(true);
    try {
      const ed = await fetchTurnEdits(threadId, cp.cwd, cp.turnId, cp.turnIds);
      setEdits(ed);
      // 卡片归属清单里没有所有权记录的路径（老条目/异常）按「缺少 checkpoint」计入不能撤销
      const recorded = new Set(
        [...ed.values()].map((edit) => `${edit.primary === false ? edit.root : ""}\u0000${edit.rel}`),
      );
      const expected = scopePaths
        .filter((rel) => !recorded.has(`\u0000${rel}`))
        .map((rel) => ({ rel }));
      setPlan(buildRewindPlan([...ed.values()], expected));
    } catch {
      setError("文件撤销请求失败，请稍后再试。");
    } finally {
      setPlanLoading(false);
    }
  };

  /** 确认撤销：逐个回滚可安全撤销的文件，任一失败即中止（不继续写其余文件） */
  const applyRewind = async () => {
    if (!plan?.canApply || applying || !cp.turnId) return;
    setApplying(true);
    setError(null);
    let failed = false;
    for (const file of plan.safeFiles) {
      const res = await undoTurnEdit(
        threadId,
        cp.cwd,
        cp.turnId,
        file.rel,
        file.root,
        cp.turnIds,
      );
      if (!res.ok) {
        failed = true;
        break;
      }
    }
    setApplying(false);
    if (failed) {
      setError("文件撤销请求失败，请稍后再试。");
      // 磁盘可能已部分回退：刷新记录，卡片行随之更新
      void loadAll(true);
      return;
    }
    // 整轮撤销成功：打标记而不是删卡（历史轮次的卡不能凭空消失）
    markRunCheckpointRewound(threadId, {
      hash: cp.hash,
      afterHash: cp.afterHash,
      anchorMessageId: cp.anchorMessageId,
      anchorIndex: cp.anchorIndex,
    });
    refreshGitStatus(cp.cwd);
    setDialogOpen(false);
    void loadAll(true);
  };

  // 老条目可能没写 files（或统计只含附加根），有归属路径时以清单条数为准
  const headerCount = Math.max(cp.files, scopePaths.length);
  const headerLabel = `${headerCount} 个文件已更改`;
  const undoDisabled = running || rewound;
  const undoTitle = running
    ? REWIND_LOCKED_HINT
    : rewound
      ? "已撤销"
      : "撤销本轮改动";

  return (
    <div
      data-slot="aui_message-checkpoint"
      className={cn("animate-in fade-in-0 duration-200")}
    >
      <div className="bg-card border-border/60 rounded-xl border text-ui">
        {/* 整行头部即折叠开关：与文件变更摘要面板同构，右侧只有「撤销」一个操作 */}
        <div
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          aria-label={expanded ? "收起已更改文件" : "展开已更改文件"}
          className={cn(
            "flex h-10 cursor-pointer items-center gap-x-2 px-2 transition-colors",
            "hover:bg-muted/60 active:bg-muted/80 focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none",
            expanded ? "rounded-t-xl rounded-b-none" : "rounded-xl",
          )}
          onClick={toggleExpanded}
          onMouseEnter={() => void loadAll()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleExpanded();
            }
          }}
        >
          <ChevronRightIcon
            className={cn(
              "text-muted-foreground size-3.5 shrink-0 transition-transform",
              FOLD_EASE,
              expanded && "rotate-90",
            )}
            style={{ transitionDuration: `${FOLD_ANIMATION_MS}ms` }}
          />
          <span className="text-foreground shrink-0 text-sm font-medium">
            {headerLabel}
          </span>
          <span className="shrink-0 text-xs font-medium tabular-nums">
            {cp.added > 0 ? (
              <span className="text-emerald-600 dark:text-emerald-400">+{cp.added}</span>
            ) : null}
            {cp.added > 0 && cp.removed > 0 ? " " : null}
            {cp.removed > 0 ? (
              <span className="text-rose-600 dark:text-rose-400">-{cp.removed}</span>
            ) : null}
          </span>
          {rewound ? (
            <span className="bg-muted text-muted-foreground shrink-0 rounded-sm px-1.5 py-0.5 text-2xs">
              已撤销
            </span>
          ) : null}
          {cp.shared ? (
            <span
              className="text-muted-foreground shrink-0 text-2xs"
              title="同一工作区有另一个会话在同时运行：整轮 diff 无法区分归属，这里只显示本会话编辑过的文件；整轮撤销已禁用，可用逐文件回滚。"
            >
              并发会话
            </span>
          ) : null}

          <span
            className="ml-auto flex shrink-0 items-center gap-1.5 pr-1"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {canUndo ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-ui"
                disabled={undoDisabled || applying}
                title={undoTitle}
                onClick={() => void openRewind()}
              >
                {applying ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <Undo2Icon className="size-3.5" />
                )}
                撤销
              </Button>
            ) : null}
          </span>
        </div>

        {/* 展开/收起动画：高度走共享 Collapsible 关键帧，内层只做 fade */}
        <Collapsible
          ref={panelRef}
          open={expanded}
          style={{
            ["--animation-duration" as string]: `${FOLD_ANIMATION_MS}ms`,
          }}
        >
          <CollapsibleContent
            className={cn(
              "group/cp-content overflow-hidden outline-none",
              FOLD_EASE,
              "motion-reduce:animate-none",
            )}
          >
            <div
              className={cn(
                FOLD_EASE,
                "motion-reduce:animate-none",
                "group-data-open/cp-content:animate-in",
                "group-data-closed/cp-content:animate-out",
                "group-data-open/cp-content:fade-in-0",
                "group-data-closed/cp-content:fade-out-0",
                "group-data-open/cp-content:animation-duration-(--animation-duration)",
                "group-data-closed/cp-content:animation-duration-(--animation-duration)",
              )}
            >
              <div className="border-border/60 border-t px-1.5 py-1.5">
                {filesLoading ? (
                  <div className="text-muted-foreground flex items-center gap-1.5 px-2 py-1.5">
                    <Loader2Icon className="size-3.5 animate-spin" />
                    正在检查可撤销文件…
                  </div>
                ) : rows.length === 0 ? (
                  <div className="text-muted-foreground px-2 py-1.5">
                    暂时无法预览这份 Diff。
                  </div>
                ) : (
                  <div className="flex flex-col gap-0.5">
                    {rows.map((row) => (
                      <ChangeRowItem
                        key={row.key}
                        row={row}
                        cwd={row.root ?? cp.cwd}
                        canReview={canReviewAny}
                        onReview={() => reviewFile(row)}
                      />
                    ))}
                  </div>
                )}
                {error && !dialogOpen ? (
                  <div className="text-destructive flex items-start gap-1.5 border-t border-border/60 px-2 pt-1.5 leading-relaxed">
                    <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                    {error}
                  </div>
                ) : null}
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>

      <FileRewindDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next && applying) return;
          setDialogOpen(next);
        }}
        plan={plan}
        loading={planLoading}
        applying={applying}
        error={error}
        applyLocked={running}
        onApply={() => void applyRewind()}
      />
    </div>
  );
};

/**
 * 消息内挂载：渲染在 assistant-message.tsx 的产物卡之后、操作栏之上——
 * 卡片属于本轮消息本体。命中判定：当前消息是本轮末条 assistant 消息，
 * 且本轮由 user 消息触发（锚点=该 user 消息下标）。
 * 挂轮末而不是「首条 assistant 回复」：折叠轮（Codex 风格）里轮中过程消息整体不挂载，
 * 挂首条会随过程一起被收起，撤销入口就没了。
 */
export const MessageCheckpoint: FC = () => {
  // 会话键归一：mainThreadId 对新建线程是草稿 id，检查点条目按 sessionId 记账
  const threadId = useMainSessionId();
  const entries = useRunCheckpoints(threadId ?? undefined);
  // 选择器只回 "packed\u0000anchorUserId"（引用稳定）。非轮末/非 assistant 为
  // 空串；running 不在 selector 拦——running 轮是否渲染由下方「本轮是否已有
  // 检查点条目」判定。
  const anchorGate = useAuiState((s) => {
    if (s.message.role !== "assistant") return "";
    const packed = packTurnSlot(s.thread.messages, String(s.message.id));
    const slot = parseTurnSlot(packed);
    if (!slot || !slot.isTurnEnd) return "";
    return `${packed}\u0000${turnAnchorUserId(s.thread.messages, slot)}`;
  });
  const { slot, anchorUserId } = useMemo(() => {
    if (!anchorGate) return { slot: null, anchorUserId: "" };
    const sep = anchorGate.lastIndexOf("\u0000");
    return {
      slot: parseTurnSlot(anchorGate.slice(0, sep)),
      anchorUserId: anchorGate.slice(sep + 1),
    };
  }, [anchorGate]);
  const anchorUserIndex = slot?.anchorUserIndex ?? -1;
  if (!threadId || !slot || anchorUserIndex < 0) return null;
  // 锚点匹配：稳定 id（pi-msg:<seq>）优先，跨 compaction/截断等列表变化不漂移；
  // 任一侧没有 id（老条目/未落盘行）回落渲染下标
  const mine = entries.filter(
    (e) =>
      checkpointHasSessionEdits(e) &&
      (anchorUserId && e.anchorMessageId
        ? e.anchorMessageId === anchorUserId
        : e.anchorIndex === anchorUserIndex),
  );
  if (mine.length === 0) return null;
  if (
    slot.turnRunning &&
    !(anchorUserId && mine.some((e) => e.anchorMessageId === anchorUserId))
  ) {
    return null;
  }
  return (
    <div className="mt-2 flex flex-col gap-2 my-3">
      {mine.map((e) => (
        <CheckpointCardEntry key={checkpointEntryKey(e)} entry={e} threadId={threadId} />
      ))}
    </div>
  );
};

/** 兜底尾：锚点未知的条目（刷新重挂后补结算等）渲染在消息列表末尾。
 *  注意排除「有 anchorMessageId 的条目」：settle 走轻量 meta 路径时
 *  anchorIndex 恒为 null、身份全靠稳定消息 id（pi-msg:<seq>），它们由
 *  MessageCheckpoint 按 id 精确挂到对应轮——只按 anchorIndex === null 判断
 *  会把所有现代条目都当成孤儿再渲染一遍：同一张卡在消息下方重复出现，
 *  旧轮次的卡也全堆到列表末尾。 */
export const CheckpointTail: FC = () => {
  // 会话键归一：mainThreadId 对新建线程是草稿 id，检查点条目按 sessionId 记账
  const threadId = useMainSessionId();
  const entries = useRunCheckpoints(threadId ?? undefined);
  // 轮次仍在跑（Question 挂起/委派收敛）时不渲染：与 MessageCheckpoint 同口径，
  // 防止运行中把兜底卡顶到流尾
  const isRunning = useAuiState((s) => s.thread.isRunning);
  if (!threadId || isRunning) return null;
  const orphans = entries.filter(
    (e) => isAnchorlessCheckpointEntry(e) && checkpointHasSessionEdits(e),
  );
  if (orphans.length === 0) return null;
  return (
    <div className="mx-auto mt-2 flex w-full max-w-(--thread-max-width) flex-col gap-2 px-2">
      {orphans.map((e) => (
        <CheckpointCardEntry key={checkpointEntryKey(e)} entry={e} threadId={threadId} />
      ))}
    </div>
  );
};

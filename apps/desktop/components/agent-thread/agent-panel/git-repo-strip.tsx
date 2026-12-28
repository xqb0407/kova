"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FC,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  GitBranchIcon,
} from "lucide-react";
import type { GitRepoRef } from "@/lib/git/git";
import { useRepoStats } from "@/lib/git/git-repos";
import { cn } from "@/lib/utils";

/**
 * Git 面板顶部的仓库列表：多仓库项目 / 多仓库工作区的切换入口。
 *
 * 设计口径（与原型对齐）：
 * - 每个仓库一行：名称 + 分支 + 改动数 + 领先/落后；当前仓库高亮 + 勾选；
 * - 列表头显示仓库数与项目总改动数，可折叠；折叠后只留当前仓库名；
 * - 单仓库不渲染（面板顶栏直接显示仓库名，不占一行）；
 * - 这里只负责「看 + 切换」，提交/暂存/图谱由下方 GitView 跟随当前仓库；
 * - 列表高度可拖（分隔线在列表与 GitView 之间）：多仓库（20+）时默认
 *   132px 太挤，拖大后一屏看全。双击复位，记忆到 localStorage——交互与
 *   git-view 图形区高度拖拽同款。
 */

/** 仓库列表可拖高度的记忆键（与 git-view 图形高度同款） */
const REPO_STRIP_HEIGHT_KEY = "git-repo-strip-height";
/** 未拖过时的默认高度上限：列表头之外约 3.5 行 */
const STRIP_LIST_DEFAULT_MAX = 132;
/** 拖拽/键盘调高的下限：一行 28 + 余量 */
const STRIP_LIST_MIN_HEIGHT = 48;

export const GitRepoStrip: FC<{
  repos: readonly GitRepoRef[];
  activeRoot: string;
  onSelect: (root: string) => void;
}> = ({ repos, activeRoot, onSelect }) => {
  const [open, setOpen] = useState(true);
  // 列表高度：null = 默认 max-h（132px）；拖动/键盘调高后落成像素并记忆
  const [listHeight, setListHeight] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const listHeightRef = useRef<number | null>(null);
  const dragRef = useRef<{
    startY: number;
    startHeight: number;
    maxHeight: number;
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 单仓库不渲染列表，也不必为一行去拉摘要。
  const stats = useRepoStats(repos, repos.length > 1);

  const applyListHeight = useCallback((h: number | null) => {
    listHeightRef.current = h;
    setListHeight(h);
  }, []);

  const persistListHeight = useCallback((h: number | null) => {
    try {
      if (h === null) localStorage.removeItem(REPO_STRIP_HEIGHT_KEY);
      else localStorage.setItem(REPO_STRIP_HEIGHT_KEY, String(Math.round(h)));
    } catch {
      // localStorage 不可用：本次会话内仍可拖，只是不记忆
    }
  }, []);

  // 恢复上次高度（首帧用默认高度，避免水合不一致）
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(REPO_STRIP_HEIGHT_KEY));
      if (Number.isFinite(saved) && saved >= STRIP_LIST_MIN_HEIGHT) {
        applyListHeight(saved);
      }
    } catch {
      /* ignore */
    }
  }, [applyListHeight]);

  // 单仓库不渲染列表，也不必为一行去拉摘要。
  // 注意：上面的 hooks 必须先于本 early return——仓库数从 1 变多时 hook 数量
  // 不能变（rules of hooks）。
  if (repos.length <= 1) return null;

  const statOf = (repo: GitRepoRef) =>
    stats.get(repo.cwd) ??
    (repo.statsLoaded
      ? { dirty: repo.dirty, ahead: repo.ahead, behind: repo.behind }
      : null);
  let totalDirty = 0;
  let statsPending = false;
  for (const repo of repos) {
    const stat = statOf(repo);
    if (stat) totalDirty += stat.dirty;
    else statsPending = true;
  }
  const totalLabel = statsPending
    ? "统计中…"
    : totalDirty > 0
      ? `共 ${totalDirty} 个更改`
      : "全部干净";
  const active = repos.find((repo) => repo.root === activeRoot) ?? repos[0];

  /** 列表最大高度：面板高的 60%，且给下方 GitView 至少留 160px */
  const maxListHeight = () => {
    const rootRect = rootRef.current?.parentElement?.getBoundingClientRect();
    if (!rootRect) return 320;
    return Math.max(
      STRIP_LIST_MIN_HEIGHT,
      Math.min(rootRect.height * 0.6, rootRect.height - 160),
    );
  };

  const beginStripResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!open || !listRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startY: e.clientY,
      startHeight: listRef.current.getBoundingClientRect().height,
      maxHeight: maxListHeight(),
    };
    setResizing(true);
  };

  const moveStripResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    // 列表在上方：往下拖 = 变高；夹在下限与面板可用空间之间
    applyListHeight(
      Math.min(
        drag.maxHeight,
        Math.max(
          STRIP_LIST_MIN_HEIGHT,
          drag.startHeight + (e.clientY - drag.startY),
        ),
      ),
    );
  };

  const endStripResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setResizing(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* 指针已释放 */
    }
    persistListHeight(listHeightRef.current);
  };

  const resetStripHeight = () => {
    applyListHeight(null);
    persistListHeight(null);
  };

  const onStripResizeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const current =
      listHeightRef.current ??
      listRef.current?.getBoundingClientRect().height ??
      STRIP_LIST_DEFAULT_MAX;
    const delta = e.key === "ArrowDown" ? 16 : -16;
    applyListHeight(
      Math.min(
        maxListHeight(),
        Math.max(STRIP_LIST_MIN_HEIGHT, current + delta),
      ),
    );
    persistListHeight(listHeightRef.current);
  };

  return (
    <div
      ref={rootRef}
      className={cn(
        "border-border/60 shrink-0",
        !open && "border-b",
        resizing && "cursor-row-resize select-none",
      )}
    >
      <div className="flex h-7 items-center gap-1 px-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="hover:bg-muted/50 flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-start text-sm transition-colors"
        >
          <ChevronDownIcon
            className={cn(
              "text-muted-foreground size-3.5 shrink-0 transition-transform",
              !open && "-rotate-90",
            )}
          />
          <span className="text-muted-foreground font-mono text-2xs tracking-wider uppercase">
            仓库
          </span>
          <span className="text-muted-foreground text-2xs tabular-nums">
            {repos.length}
          </span>
          {!open ? (
            <span className="text-foreground/85 max-w-[8rem] truncate text-sm">
              {active?.name ?? ""}
            </span>
          ) : null}
        </button>
        <span className="text-muted-foreground ml-auto shrink-0 text-2xs tabular-nums">
          {totalLabel}
        </span>
      </div>

      {open ? (
        <div
          ref={listRef}
          className={cn(
            "overflow-y-auto px-1 pb-1.5",
            listHeight === null && "max-h-[132px]",
          )}
          style={listHeight !== null ? { height: listHeight } : undefined}
        >
          {repos.map((repo) => {
            const current = repo.root === activeRoot;
            const branch = repo.branch || "HEAD";
            const stat = statOf(repo);
            return (
              <button
                key={repo.root}
                type="button"
                title={`${repo.name}\n${repo.root}`}
                aria-current={current ? "true" : undefined}
                onClick={() => onSelect(repo.root)}
                className={cn(
                  "flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-start text-sm transition-colors",
                  current
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <GitBranchIcon className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{repo.name}</span>
                <span className="inline-flex max-w-[6rem] shrink-0 items-center gap-0.5 text-2xs">
                  <GitBranchIcon className="size-2.5 shrink-0" />
                  <span className="truncate">{branch}</span>
                </span>
                {stat && stat.dirty > 0 ? (
                  <span className="bg-muted-foreground/15 shrink-0 rounded-full px-1 text-2xs tabular-nums">
                    {stat.dirty}
                  </span>
                ) : null}
                {stat && stat.ahead > 0 ? (
                  <span
                    title={`领先上游 ${stat.ahead} 个提交`}
                    className="inline-flex shrink-0 items-center gap-0.5 text-2xs"
                  >
                    <ArrowUpIcon className="size-2.5" />
                    {stat.ahead}
                  </span>
                ) : null}
                {stat && stat.behind > 0 ? (
                  <span
                    title={`落后上游 ${stat.behind} 个提交`}
                    className="inline-flex shrink-0 items-center gap-0.5 text-2xs"
                  >
                    <ArrowDownIcon className="size-2.5" />
                    {stat.behind}
                  </span>
                ) : null}
                <CheckIcon
                  className={cn(
                    "size-3 shrink-0",
                    current ? "text-primary opacity-100" : "opacity-0",
                  )}
                />
              </button>
            );
          })}
        </div>
      ) : null}

      {/* 列表下缘拖拽条：上下拖动调高（双击复位），聚焦后 ↑↓ 也能调。
          手柄自身的 1px 线充当分隔线，展开态不再叠加 border-b。 */}
      {open ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整仓库列表高度"
          tabIndex={0}
          title="拖动调整仓库列表高度（双击复位）"
          onPointerDown={beginStripResize}
          onPointerMove={moveStripResize}
          onPointerUp={endStripResize}
          onPointerCancel={endStripResize}
          onLostPointerCapture={endStripResize}
          onDoubleClick={resetStripHeight}
          onKeyDown={onStripResizeKeyDown}
          className="group/handle relative flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center outline-none"
        >
          <div className="bg-border/60 pointer-events-none h-px w-full transition-colors group-hover/handle:bg-foreground/30 group-active/handle:bg-foreground/45 group-focus-visible/handle:bg-foreground/45" />
        </div>
      ) : null}
    </div>
  );
};

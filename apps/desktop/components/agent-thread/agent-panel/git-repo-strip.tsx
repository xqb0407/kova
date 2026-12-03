"use client";

import { useState, type FC } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  FolderGit2Icon,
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
 * - 这里只负责「看 + 切换」，提交/暂存/图谱由下方 GitView 跟随当前仓库。
 */
export const GitRepoStrip: FC<{
  repos: readonly GitRepoRef[];
  activeRoot: string;
  onSelect: (root: string) => void;
}> = ({ repos, activeRoot, onSelect }) => {
  const [open, setOpen] = useState(true);
  // 单仓库不渲染列表，也不必为一行去拉摘要。
  const stats = useRepoStats(repos, repos.length > 1);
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

  return (
    <div className="border-border/60 shrink-0 border-b">
      <div className="flex h-7 items-center gap-1 px-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="hover:bg-muted/50 flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-start text-xs transition-colors"
        >
          <ChevronDownIcon
            className={cn(
              "text-muted-foreground size-3.5 shrink-0 transition-transform",
              !open && "-rotate-90",
            )}
          />
          <span className="text-muted-foreground/70 font-mono text-2xs tracking-wider uppercase">
            仓库
          </span>
          <span className="text-muted-foreground text-2xs tabular-nums">
            {repos.length}
          </span>
          {!open ? (
            <span className="text-foreground/85 max-w-[8rem] truncate text-xs">
              {active?.name ?? ""}
            </span>
          ) : null}
        </button>
        <span className="text-muted-foreground/60 ml-auto shrink-0 text-2xs tabular-nums">
          {totalLabel}
        </span>
      </div>

      {open ? (
        <div className="max-h-[132px] overflow-y-auto px-1 pb-1.5">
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
                  "flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-start text-xs transition-colors",
                  current
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <FolderGit2Icon className="size-3.5 shrink-0" />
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
                    className="inline-flex shrink-0 items-center gap-0.5 text-2xs tabular-nums"
                  >
                    <ArrowUpIcon className="size-2.5" />
                    {stat.ahead}
                  </span>
                ) : null}
                {stat && stat.behind > 0 ? (
                  <span
                    title={`落后上游 ${stat.behind} 个提交`}
                    className="inline-flex shrink-0 items-center gap-0.5 text-2xs tabular-nums"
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
    </div>
  );
};

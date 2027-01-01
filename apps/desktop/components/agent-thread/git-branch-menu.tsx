"use client";

import { useEffect, useMemo, useState, type ComponentProps, type FC } from "react";
import dynamic from "next/dynamic";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GitGraphIcon,
  PlusIcon,
} from "lucide-react";
import { useAui } from "@assistant-ui/react";
import { Button } from "@/components/ui/button";
import { TruncateWithTooltip } from "@/components/ui/truncate-with-tooltip";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { isDesktop } from "@/lib/desktop-env";
import { useCurrentAppMode } from "@/lib/pi/pi-session-app-mode";
import { useIsAskMode } from "@/lib/pi/pi-session-mode";
import { useT } from "@/lib/i18n";
import {
  gitBranches,
  gitCheckout,
  type GitBranches,
  type GitGraphEntry,
  type GitRepoRef,
} from "@/lib/git/git";
import { refreshGitStatus, useGitStatus } from "@/lib/git/git-status";
import {
  refreshGitRepoScans,
  useActiveGitRepo,
  useGitRepos,
  useRepoStats,
  useWorkspaceGitDirs,
} from "@/lib/git/git-repos";
import {
  isCheckoutConflict,
  isWorktreeConflict,
  repoFromStatus,
  upstreamHint,
} from "@/lib/git/repo-model";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { insertOrAppendDirective } from "@/components/agent-thread/cm-composer-input";
import { buildCommitDirective } from "@/lib/composer/commit-reference";

// 图谱弹窗只在用户点开时加载，避免把 git-graph 模块拉进首屏消息链
const GitGraphDialog = dynamic(
  () => import("./agent-panel/git-graph").then((m) => m.GitGraphDialog),
  { ssr: false },
) as FC<ComponentProps<typeof import("./agent-panel/git-graph").GitGraphDialog>>;

/**
 * 工作区 Git 分支胶囊（Header 常驻 / composer 空会话底栏共用）。
 *
 * - 多仓库项目：菜单顶部先列仓库（名称/分支/改动数），选仓库不关菜单，
 *   下方分支列表原地切换；单仓库项目不显示仓库段。
 * - 分支列表：搜索、当前勾选 + 脏文件数、上游、创建并检出、Git 图谱。
 * - disabled（当前任务运行中）只禁用检出/建分支，仓库浏览与图谱仍可用。
 * - 检出成功统一刷新 git-status 与仓库摘要；git-changed 事件也会兜底。
 */
export const WorkspaceGitBranchMenu: FC<{
  variant: "header" | "composer";
  disabled?: boolean;
}> = ({ variant, disabled = false }) => {
  const t = useT();
  const aui = useAui();
  const appMode = useCurrentAppMode();
  // 问答档只读（与 Git 标签的 !ask 门控同源）：分支胶囊整块不渲染/不扫描。
  const ask = useIsAskMode();
  const { dirs, preferredCwd, projectKey } = useWorkspaceGitDirs();
  const gitVisible = appMode === "code" && !ask;
  // 非编码档/问答档不扫仓库：胶囊整块不渲染，没必要为隐藏的 Git UI 起 status。
  const { repos } = useGitRepos(gitVisible ? dirs : []);
  // 扫描未回/失败但 workspace 自身是仓库：用完整 status 合成一个仓库，
  // 胶囊先显示，扫描回来后再无缝换成仓库列表（与 Git 面板的兜底同口径）。
  const fallbackStatus = useGitStatus(
    gitVisible && repos.length === 0 ? preferredCwd : null,
  );
  const fallbackRepo = useMemo<GitRepoRef | null>(() => {
    if (repos.length > 0) return null;
    const status = fallbackStatus.status;
    if (!preferredCwd || !status) return null;
    return repoFromStatus(preferredCwd, status);
  }, [repos.length, preferredCwd, fallbackStatus.status]);
  const repoList = fallbackRepo ? [fallbackRepo] : repos;
  const { active, setActive } = useActiveGitRepo({
    key: projectKey,
    preferredCwd,
    repos: repoList,
  });
  const { status } = useGitStatus(active?.cwd ?? null);

  const [open, setOpen] = useState(false);
  // undefined = 读取中；null = 读取失败/仓库不可用；对象 = 已加载
  const [branches, setBranches] = useState<GitBranches | null | undefined>(
    undefined,
  );
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 图谱弹窗：菜单收起后再开，避免菜单关闭把焦点抢回触发器
  const [graphOpen, setGraphOpen] = useState(false);
  const [graphPending, setGraphPending] = useState(false);
  // 菜单打开且确实有仓库段时才补摘要；单仓库的触发按钮用完整 status。
  const repoStats = useRepoStats(repos, open && repos.length > 1);

  const activeCwd = active?.cwd ?? null;

  // 打开 / 切仓库时拉分支列表；菜单低频操作，惰性加载即可。
  // 菜单展开时预取图谱弹窗 chunk：用户点「Git 图谱」时模块已就绪，
  // 避免 dynamic 懒加载首次点击先渲染 null（看起来没反应）再延迟弹出。
  useEffect(() => {
    if (open) {
      void import("./agent-panel/git-graph").catch(() => undefined);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !activeCwd) return;
    let alive = true;
    setBranches(undefined);
    gitBranches(activeCwd)
      .then((value) => {
        if (alive) setBranches(value);
      })
      .catch(() => {
        if (alive) setBranches(null);
      });
    return () => {
      alive = false;
    };
  }, [open, activeCwd]);

  const branch = status?.branch || active?.branch || "HEAD";
  const dirty = status?.dirty ?? active?.dirty ?? 0;

  const close = () => {
    setOpen(false);
    setCreating(false);
    setQuery("");
    setNewName("");
    setError(null);
  };

  const checkout = async (target: string, create: boolean) => {
    if (!active || disabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      await gitCheckout(active.cwd, target, create);
      setCreating(false);
      setNewName("");
      // 写命令成功会由主进程回推 git-changed；这里主动刷一次让胶囊即时更新。
      refreshGitStatus(active.cwd);
      refreshGitRepoScans(dirs);
      close();
    } catch (err) {
      const raw = String(err);
      setError(
        isCheckoutConflict(raw)
          ? t("chat.composer.checkoutDirtyConflict")
          : isWorktreeConflict(raw)
            ? t("chat.composer.checkoutWorktreeConflict")
            : t("chat.composer.switchFailed", { error: raw }),
      );
    } finally {
      setBusy(false);
    }
  };

  const openGraph = () => {
    setGraphPending(true);
    close();
  };

  const addCommitToContext = (entry: GitGraphEntry) =>
    insertOrAppendDirective(
      aui,
      buildCommitDirective({
        hash: entry.hash,
        subject: entry.subject,
        author: entry.author,
        time: entry.time,
      }),
    );

  const q = query.trim().toLowerCase();
  const branchList = branches?.branches ?? [];
  const filtered = q
    ? branchList.filter((candidate) =>
        candidate.name.toLowerCase().includes(q),
      )
    : branchList;

  if (!isDesktop() || !gitVisible || !active) return null;

  const triggerButton =
    variant === "header" ? (
      <button
        type="button"
        aria-label={t("chat.composer.branch")}
        className="bg-muted text-muted-foreground hover:bg-muted/80 inline-flex h-6 max-w-[12rem] shrink-0 items-center gap-1 rounded-full px-2 text-sm transition-colors"
      >
        <GitBranchIcon className="size-3 shrink-0" />
        <span className="truncate">{branch}</span>
        {dirty > 0 ? (
          <span className="bg-muted-foreground/15 rounded-full px-1 text-xs tabular-nums">
            {dirty}
          </span>
        ) : null}
        <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" />
      </button>
    ) : (
      <button
        type="button"
        data-slot="aui-composer-branch"
        aria-label={t("chat.composer.branch")}
        className={cn(
          "bg-muted/50 hover:bg-foreground/[0.04] hover:text-foreground inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2.5 text-sm transition-colors",
        )}
      >
        <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="max-w-[10rem] truncate">{branch}</span>
        {dirty > 0 ? (
          <span className="bg-muted-foreground/15 shrink-0 rounded-lg px-1.5 text-xs leading-4 tabular-nums">
            {dirty}
          </span>
        ) : null}
        <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" />
      </button>
    );

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else close();
      }}
      // 菜单完全收起（含焦点归还）后再开图谱弹窗，否则菜单关闭会把焦点抢回触发器
      onOpenChangeComplete={(next) => {
        if (!next && graphPending) {
          setGraphPending(false);
          setGraphOpen(true);
        }
      }}
    >
      <Tooltip>
        <DropdownMenuTrigger
          render={<TooltipTrigger render={triggerButton} />}
        />
        <TooltipContent side="bottom">
          <p>
            {active.name}
            <br />
            {branch}
          </p>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        side={variant === "composer" ? "top" : "bottom"}
        className="w-80 p-0"
      >
        <div className="p-1.5">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("chat.composer.searchBranches")}
            className="h-8 text-sm"
          />
        </div>
        <DropdownMenuSeparator className="mt-0" />

        {repos.length > 1 ? (
          <>
            <DropdownMenuGroup className="p-1.5">
              <DropdownMenuLabel>
                {t("chat.composer.repoLabel")}
              </DropdownMenuLabel>
              {/* 固定高度自己滚：仓库多时菜单高度有界，分支段始终可达 */}
              <div className="max-h-[min(40vh,16rem)] overflow-y-auto overscroll-contain">
              {repos.map((repo) => {
                const stat =
                  repoStats.get(repo.cwd) ??
                  (repo.statsLoaded
                    ? {
                        dirty: repo.dirty,
                        ahead: repo.ahead,
                        behind: repo.behind,
                      }
                    : null);
                return (
                  <DropdownMenuItem
                    key={repo.root}
                    closeOnClick={false}
                    onClick={() => {
                      setActive(repo.root);
                      setQuery("");
                      setError(null);
                    }}
                  >
                    <FolderGit2Icon className="text-muted-foreground size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{repo.name}</span>
                    <span className="text-muted-foreground max-w-[6rem] shrink-0 truncate text-xs">
                      {repo.branch || "HEAD"}
                    </span>
                    {stat && stat.dirty > 0 ? (
                      <span className="bg-muted-foreground/15 shrink-0 rounded-full px-1 text-2xs tabular-nums">
                        {stat.dirty}
                      </span>
                    ) : null}
                    {repo.root === active.root ? (
                      <CheckIcon className="size-3.5 shrink-0" />
                    ) : null}
                  </DropdownMenuItem>
                );
              })}
              </div>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        ) : null}

        <DropdownMenuGroup className="p-1.5">
          <DropdownMenuLabel>
            {t("chat.composer.branchLabel")}
          </DropdownMenuLabel>
          {disabled ? (
            <div className="px-2 pb-1 text-xs text-amber-600 dark:text-amber-400">
              {t("chat.composer.checkoutDisabledRunning")}
            </div>
          ) : null}
          {/* 固定高度的分支列表自己滚：底部「创建并检出 / 图谱」始终可见 */}
          <div className="max-h-[min(60vh,22rem)] overflow-y-auto overscroll-contain">
            {branches === undefined ? (
              <div className="text-muted-foreground px-2 py-2 text-xs">
                {t("chat.worktree.loading")}
              </div>
            ) : branches === null ? (
              <div className="text-destructive px-2 py-2 text-xs">
                {t("chat.worktree.branchFailed")}
              </div>
            ) : filtered.length === 0 ? (
              <div className="text-muted-foreground px-2 py-2 text-xs">
                {branchList.length === 0
                  ? t("chat.composer.noBranches")
                  : t("chat.composer.noBranchMatch")}
              </div>
            ) : (
              filtered.map((candidate) => {
                // 默认上游（origin/同名分支）不显示：每行都挂一条几乎相同的
                // 长串只是噪音，还会挤掉分支名（见 upstreamHint）
                const upstream = upstreamHint(
                  candidate.name,
                  candidate.upstream,
                );
                return (
                  <DropdownMenuItem
                    key={candidate.name}
                    disabled={disabled || busy}
                    // 当前分支只拦点击、不用 disabled：disabled 会挂
                    // pointer-events-none，长名字截断后悬停不出浮层
                    aria-disabled={candidate.current}
                    onClick={() => {
                      if (!candidate.current) void checkout(candidate.name, false);
                    }}
                    className={cn(
                      "items-start",
                      candidate.current && "opacity-60",
                    )}
                  >
                    <GitBranchIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      {/* 单行省略 + 悬停浮层看全文（自绘浮层，见
                          ui/truncate-with-tooltip：菜单里嵌套 Tooltip 不弹） */}
                      <TruncateWithTooltip
                        text={candidate.name}
                        className="text-sm"
                      />
                      {candidate.current && dirty > 0 ? (
                        <span className="text-muted-foreground block truncate text-xs">
                          {t("chat.composer.dirtyFiles", { count: dirty })}
                        </span>
                      ) : null}
                    </span>
                    {upstream ? (
                      <span className="text-muted-foreground max-w-[40%] min-w-0 shrink truncate text-2xs">
                        {upstream}
                      </span>
                    ) : null}
                    {candidate.current ? (
                      <CheckIcon className="mt-1 size-3.5 shrink-0" />
                    ) : null}
                  </DropdownMenuItem>
                );
              })
            )}
          </div>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />
        <div className="p-1.5">
          {creating ? (
            <div className="flex items-center gap-1.5 px-1 py-1">
              <Input
                autoFocus
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder={t("chat.composer.newBranchPlaceholder")}
                className="h-7 text-sm"
                onKeyDown={(event) => {
                  // IME 组合中回车是确认候选词，不是建分支
                  if (
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  ) {
                    return;
                  }
                  if (event.key === "Enter" && newName.trim()) {
                    void checkout(newName.trim(), true);
                  }
                  if (event.key === "Escape") {
                    setCreating(false);
                    setNewName("");
                  }
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 px-2 text-xs"
                disabled={disabled || busy || !newName.trim()}
                onClick={() => void checkout(newName.trim(), true)}
              >
                {t("chat.composer.checkout")}
              </Button>
            </div>
          ) : (
            <DropdownMenuItem
              // 点开后菜单要留在原地（就地切到分支名输入行）
              closeOnClick={false}
              disabled={disabled || busy}
              onClick={() => {
                setCreating(true);
                setError(null);
              }}
            >
              <PlusIcon className="text-muted-foreground size-3.5 shrink-0" />
              {t("chat.composer.createAndCheckout")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={openGraph}>
            <GitGraphIcon className="text-muted-foreground size-3.5 shrink-0" />
            {t("chat.composer.gitGraph")}
          </DropdownMenuItem>
          {error ? (
            <div className="text-destructive px-2.5 py-1.5 text-xs leading-relaxed">
              {error}
            </div>
          ) : null}
        </div>
      </DropdownMenuContent>

      <GitGraphDialog
        cwd={active.cwd}
        branch={branch}
        open={graphOpen}
        onOpenChange={setGraphOpen}
        onAddToContext={addCommitToContext}
      />
    </DropdownMenu>
  );
};

"use client";

import { useEffect, useState, type FC } from "react";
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
import { useT } from "@/lib/i18n";
import {
  gitBranches,
  gitCheckout,
  type GitBranches,
  type GitGraphEntry,
} from "@/lib/git/git";
import { refreshGitStatus, useGitStatus } from "@/lib/git/git-status";
import {
  refreshGitRepoScans,
  useActiveGitRepo,
  useGitRepos,
  useWorkspaceGitDirs,
} from "@/lib/git/git-repos";
import { isCheckoutConflict, isWorktreeConflict } from "@/lib/git/repo-model";
import {
  addCommitToComposer,
  GitGraphDialog,
} from "./agent-panel/git-graph";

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
  const { dirs, preferredCwd, projectKey } = useWorkspaceGitDirs();
  // 非编码档不扫仓库：胶囊整块不渲染，没必要为隐藏的 Git UI 起 status。
  const { repos } = useGitRepos(appMode === "code" ? dirs : []);
  const { active, setActive } = useActiveGitRepo({
    key: projectKey,
    preferredCwd,
    repos,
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

  const activeCwd = active?.cwd ?? null;

  // 打开 / 切仓库时拉分支列表；菜单低频操作，惰性加载即可。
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
    addCommitToComposer(aui, entry);

  const q = query.trim().toLowerCase();
  const branchList = branches?.branches ?? [];
  const filtered = q
    ? branchList.filter((candidate) =>
        candidate.name.toLowerCase().includes(q),
      )
    : branchList;

  if (!isDesktop() || appMode !== "code" || !active) return null;

  const trigger =
    variant === "header" ? (
      <button
        type="button"
        title={`${active.name}\n${branch}`}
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
        <ChevronDownIcon className="text-muted-foreground/60 size-3 shrink-0" />
      </button>
    ) : (
      <button
        type="button"
        data-slot="aui-composer-branch"
        title={`${active.name}\n${branch}`}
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
      <DropdownMenuTrigger render={trigger} />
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
              {repos.map((repo) => (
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
                  {repo.dirty > 0 ? (
                    <span className="bg-muted-foreground/15 shrink-0 rounded-full px-1 text-2xs tabular-nums">
                      {repo.dirty}
                    </span>
                  ) : null}
                  <CheckIcon
                    className={cn(
                      "size-3.5 shrink-0",
                      repo.root === active.root
                        ? "opacity-100"
                        : "opacity-0",
                    )}
                  />
                </DropdownMenuItem>
              ))}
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
          <div className="max-h-56 overflow-y-auto">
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
              filtered.map((candidate) => (
                <DropdownMenuItem
                  key={candidate.name}
                  disabled={disabled || busy || candidate.current}
                  onClick={() => void checkout(candidate.name, false)}
                  className="items-start"
                >
                  <GitBranchIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">
                      {candidate.name}
                    </span>
                    {candidate.current && dirty > 0 ? (
                      <span className="text-muted-foreground block truncate text-xs">
                        {t("chat.composer.dirtyFiles", { count: dirty })}
                      </span>
                    ) : null}
                  </span>
                  {candidate.upstream ? (
                    <span className="text-muted-foreground max-w-[6rem] shrink-0 truncate text-2xs">
                      {candidate.upstream}
                    </span>
                  ) : null}
                  {candidate.current ? (
                    <CheckIcon className="mt-1 size-3.5 shrink-0" />
                  ) : null}
                </DropdownMenuItem>
              ))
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

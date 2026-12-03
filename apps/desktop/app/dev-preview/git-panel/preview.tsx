"use client";

import { useEffect, useMemo, useState, type FC } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  AtSignIcon,
  CheckIcon,
  ChevronDownIcon,
  FolderGit2Icon,
  FolderIcon,
  GitBranchIcon,
  GitGraphIcon,
  InfoIcon,
  MinusIcon,
  MoonIcon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  PanelRightOpenIcon,
  PaperclipIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Settings2Icon,
  SparklesIcon,
  SquarePenIcon,
  SquareTerminalIcon,
  SunIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Segmented } from "@/components/custom-ui/segmented";
import { FileTypeIcon } from "@/components/agent-thread/agent-panel/file-type-icon";
import { toast } from "@/components/ui/toast";
import {
  getUiPrefs,
  initUiPrefs,
  setUiPref,
} from "@/lib/settings/ui-prefs";
import { cn } from "@/lib/utils";

/* ------------------------------- mock 数据 ------------------------------- */

type Scenario = "single" | "project-multi" | "folder-multi";
type ChatState = "empty" | "chat";
type ChangeStatus = "M" | "A" | "D";

type MockRepo = {
  /** 稳定的仓库 id（真实实现里是 rev-parse --show-toplevel） */
  root: string;
  name: string;
  branch: string;
  /** 未提交文件数 */
  dirty: number;
  /** 其中已暂存的数量 */
  staged: number;
  ahead: number;
  behind: number;
  branches: string[];
};

type MockProject = {
  id: string;
  name: string;
  /** 项目徽章配色（完整字面量，Tailwind 才能扫到） */
  color: string;
  repos: MockRepo[];
};

const mkRepo = (
  name: string,
  branch: string,
  dirty = 0,
  staged = 0,
  ahead = 0,
  behind = 0,
  branches: string[] = [],
): MockRepo => ({
  root: `/Users/kova/Projects/${name}`,
  name,
  branch,
  dirty,
  staged,
  ahead,
  behind,
  branches: [branch, ...branches.filter((candidate) => candidate !== branch)],
});

const PROJECTS: MockProject[] = [
  {
    id: "kova",
    name: "kova-electron",
    color: "bg-orange-500/15 text-orange-600 dark:text-orange-400",
    repos: [
      mkRepo("kova-electron", "main", 3, 1, 2, 1, [
        "dev",
        "feat/git-repo-switcher",
        "fix/composer-branch",
      ]),
    ],
  },
  {
    id: "docs",
    name: "kova-docs",
    color: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
    repos: [mkRepo("kova-docs", "docs/v2", 1, 0, 0, 0, ["main", "docs/api"])],
  },
  {
    id: "workspace",
    name: "workspace",
    color: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
    repos: [mkRepo("workspace", "main", 0, 0, 0, 0, ["main"])],
  },
  {
    id: "marketing",
    name: "marketing-site",
    color: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
    repos: [
      mkRepo("marketing-site", "main", 2, 0, 0, 0, [
        "main",
        "feat/landing-v2",
      ]),
    ],
  },
  {
    id: "infra",
    name: "infra-tools",
    color: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
    repos: [
      mkRepo("infra-tools", "feat/k8s", 0, 0, 0, 0, ["main", "feat/k8s"]),
      mkRepo("infra-charts", "main", 1, 0, 0, 0, ["main"]),
    ],
  },
  {
    id: "playground",
    name: "playground",
    color: "bg-rose-500/15 text-rose-600 dark:text-rose-400",
    repos: [mkRepo("playground", "main", 0, 0, 0, 0, ["main"])],
  },
];

/** 场景 2：一个项目实体挂了三个代码仓库（主目录 + 附加目录） */
const KOVA_MULTI_REPOS: MockRepo[] = [
  mkRepo("kova-electron", "main", 5, 2, 2, 1, [
    "dev",
    "feat/git-repo-switcher",
    "fix/composer-branch",
    "release/1.3",
  ]),
  mkRepo("kova-docs", "docs/v2", 2, 0, 0, 0, ["main", "docs/api"]),
  mkRepo("kova-shared-ui", "feat/tokens", 0, 0, 0, 0, [
    "main",
    "feat/tokens",
  ]),
];

/** 场景 3：workspace 本身不是仓库，下面挂四个子仓库 */
const WORKSPACE_REPOS: MockRepo[] = [
  mkRepo("web-app", "main", 3, 1, 1, 0, ["dev", "feat/git-panel"]),
  mkRepo("api-server", "dev", 4, 0, 0, 2, ["main", "dev", "fix/queue"]),
  mkRepo("worker", "fix/queue", 0, 0, 0, 0, ["main", "fix/queue"]),
  mkRepo("infra", "main", 1, 0, 0, 0, ["main", "feat/k8s"]),
];

const FILE_POOL = [
  "apps/desktop/components/agent-thread/git-branch-menu.tsx",
  "apps/desktop/lib/git/git-repos.ts",
  "apps/desktop/components/agent-thread/header.tsx",
  "apps/desktop/components/assistant-ui/elements/thread-list.aui.tsx",
  "apps/electron/main/git.ts",
  "apps/desktop/lib/i18n/locales/zh/chat.ts",
  "apps/desktop/components/agent-thread/agent-panel/git-view.tsx",
  "README.md",
];
const FILE_STATUS: ChangeStatus[] = ["A", "M", "M", "D", "M", "M"];

const GRAPH_ROWS = [
  {
    hash: "a1b2c3d",
    subject: "feat(git): 多仓库发现与切换器",
    ref: "main",
    tone: "text-primary",
  },
  {
    hash: "9e8d7c6",
    subject: "fix(header): 分支胶囊常驻",
    ref: null,
    tone: "text-violet-500",
  },
  {
    hash: "5f4e3d2",
    subject: "docs: 多仓库工作区说明",
    ref: "origin/main",
    tone: "text-emerald-500",
  },
  {
    hash: "1c2b3a4",
    subject: "refactor(composer): 抽出分支菜单",
    ref: null,
    tone: "text-amber-500",
  },
  {
    hash: "8d7c6b5",
    subject: "chore: bump version 1.2.12",
    ref: null,
    tone: "text-sky-500",
  },
  {
    hash: "3a4b5c6",
    subject: "feat(panel): repo switcher",
    ref: null,
    tone: "text-rose-500",
  },
];

const SCENARIO_OPTIONS: { value: Scenario; label: string }[] = [
  { value: "single", label: "单仓库" },
  { value: "project-multi", label: "项目多仓库" },
  { value: "folder-multi", label: "父目录多子仓库" },
];

const CHAT_OPTIONS: { value: ChatState; label: string }[] = [
  { value: "empty", label: "空会话" },
  { value: "chat", label: "已有对话" },
];

function reposForProject(
  project: MockProject,
  scenario: Scenario,
): MockRepo[] {
  if (project.id === "kova" && scenario === "project-multi") {
    return KOVA_MULTI_REPOS;
  }
  if (project.id === "workspace" && scenario === "folder-multi") {
    return WORKSPACE_REPOS;
  }
  return project.repos;
}

function splitPath(path: string): { dir: string; base: string } {
  const index = path.lastIndexOf("/");
  return index < 0
    ? { dir: "", base: path }
    : { dir: path.slice(0, index), base: path.slice(index + 1) };
}

/* ------------------------------- 小组件 ------------------------------- */

const STATUS_LETTER: Record<ChangeStatus, string> = {
  A: "text-emerald-600 dark:text-emerald-400",
  M: "text-amber-600 dark:text-amber-400",
  D: "text-rose-600 dark:text-rose-400",
};

const StatusLetter: FC<{ status: ChangeStatus }> = ({ status }) => (
  <span
    className={cn(
      "shrink-0 text-xs font-semibold",
      STATUS_LETTER[status] ?? "text-muted-foreground",
    )}
  >
    {status}
  </span>
);

const ProjectRow: FC<{
  project: MockProject;
  active: boolean;
  onClick: () => void;
}> = ({ project, active, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    title={project.name}
    className={cn(
      "group/proj flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-start text-sm transition-colors",
      active
        ? "bg-accent text-accent-foreground"
        : "text-foreground/85 hover:bg-muted/60",
    )}
  >
    <span
      className={cn(
        "grid size-5 shrink-0 place-items-center rounded-md text-3xs font-bold",
        project.color,
      )}
    >
      {project.name.slice(0, 1).toUpperCase()}
    </span>
    <span className="min-w-0 flex-1 truncate">{project.name}</span>
  </button>
);

const Sidebar: FC<{
  projects: MockProject[];
  activeProjectId: string;
  onSelectProject: (id: string) => void;
}> = ({ projects, activeProjectId, onSelectProject }) => (
  <aside className="border-border/60 bg-background flex w-64 shrink-0 flex-col border-r">
    <div className="flex h-12 items-center gap-2 px-3">
      <span className="bg-foreground text-background grid size-6 place-items-center rounded-lg text-xs font-bold">
        K
      </span>
      <span className="text-sm font-semibold">Kova</span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground ml-auto"
        title="收起侧栏"
      >
        <PanelLeftIcon className="size-3.5" />
      </Button>
    </div>

    <div className="px-2.5">
      <div className="bg-muted/60 text-muted-foreground flex h-7 items-center gap-1.5 rounded-md px-2 text-xs">
        <SearchIcon className="size-3.5 shrink-0" />
        搜索任务
      </div>
    </div>

    <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pt-2">
      <div className="text-muted-foreground/60 px-1 pb-1 font-mono text-2xs tracking-wider uppercase">
        任务
      </div>
      <div className="text-foreground/80 flex h-8 items-center gap-2 rounded-lg px-2 text-sm">
        <span className="grid size-3.5 shrink-0 place-items-center">
          <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
        </span>
        <span className="min-w-0 flex-1 truncate">重构 Git 面板</span>
        <span className="text-muted-foreground text-2xs">运行中</span>
      </div>
      <div className="text-foreground/70 hover:bg-muted/60 flex h-8 items-center gap-2 rounded-lg px-2 text-sm transition-colors">
        <SquarePenIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">修复分支切换</span>
        <span className="text-muted-foreground text-2xs">2 天前</span>
      </div>

      <div className="text-muted-foreground/60 flex items-center justify-between px-1 pt-3 pb-1">
        <span className="font-mono text-2xs tracking-wider uppercase">项目</span>
        <span className="text-2xs tabular-nums">{projects.length}</span>
      </div>
      <div className="flex flex-col gap-0.5">
        {projects.map((project) => (
          <ProjectRow
            key={project.id}
            project={project}
            active={project.id === activeProjectId}
            onClick={() => onSelectProject(project.id)}
          />
        ))}
      </div>
    </div>

    <div className="border-border/60 border-t p-2.5">
      <button
        type="button"
        className="text-muted-foreground hover:bg-muted flex h-8 w-full items-center gap-2 rounded-lg px-2 text-sm transition-colors"
      >
        <Settings2Icon className="size-3.5" />
        设置
      </button>
    </div>
  </aside>
);

/* ------------------------------ 分支菜单 ------------------------------ */

const BranchMenu: FC<{
  variant: "header" | "composer" | "panel";
  repos: MockRepo[];
  activeRepo: MockRepo;
  activeBranch: string;
  dirty: number;
  running: boolean;
  showRepos: boolean;
  branchOf: (repo: MockRepo) => string;
  onSelectRepo: (root: string) => void;
  onSelectBranch: (branch: string) => void;
  onCreate: () => void;
  onGraph: () => void;
}> = ({
  variant,
  repos,
  activeRepo,
  activeBranch,
  dirty,
  running,
  showRepos,
  branchOf,
  onSelectRepo,
  onSelectBranch,
  onCreate,
  onGraph,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const branches = useMemo(
    () => [...new Set([activeBranch, ...activeRepo.branches])],
    [activeBranch, activeRepo.branches],
  );
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? branches.filter((branch) => branch.toLowerCase().includes(needle))
    : branches;

  const trigger =
    variant === "header" ? (
      <button
        type="button"
        title={`${activeRepo.name}\n${activeBranch}`}
        aria-label="Git 分支"
        className="bg-muted text-muted-foreground hover:bg-muted/80 inline-flex h-6 max-w-[12rem] shrink-0 items-center gap-1 rounded-full px-2 text-sm transition-colors"
      >
        <GitBranchIcon className="size-3 shrink-0" />
        <span className="truncate">{activeBranch || "HEAD"}</span>
        {dirty > 0 ? (
          <span className="bg-muted-foreground/15 rounded-full px-1 text-xs tabular-nums">
            {dirty}
          </span>
        ) : null}
        <ChevronDownIcon className="text-muted-foreground/60 size-3 shrink-0" />
      </button>
    ) : variant === "composer" ? (
      <button
        type="button"
        title={`${activeRepo.name}\n${activeBranch}`}
        aria-label="Git 分支"
        className="bg-muted/50 hover:bg-foreground/[0.04] inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2.5 text-sm transition-colors"
      >
        <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="max-w-[10rem] truncate">{activeBranch || "HEAD"}</span>
        {dirty > 0 ? (
          <span className="bg-muted-foreground/15 shrink-0 rounded-lg px-1.5 text-xs leading-4 tabular-nums">
            {dirty}
          </span>
        ) : null}
        <ChevronDownIcon className="text-muted-foreground size-3 shrink-0" />
      </button>
    ) : (
      <button
        type="button"
        title={`${activeRepo.name}\n${activeBranch}`}
        aria-label="切换分支"
        className="hover:bg-muted text-foreground/90 flex min-w-0 max-w-[8rem] items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium transition-colors"
      >
        <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate">{activeBranch || "HEAD"}</span>
        <ChevronDownIcon className="text-muted-foreground/60 size-3 shrink-0" />
      </button>
    );

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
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
            placeholder="搜索分支"
            className="h-8 text-sm"
          />
        </div>
        <DropdownMenuSeparator className="mt-0" />

        {showRepos && repos.length > 1 ? (
          <>
            <DropdownMenuGroup className="p-1.5">
              <DropdownMenuLabel>仓库</DropdownMenuLabel>
              {repos.map((repo) => (
                <DropdownMenuItem
                  key={repo.root}
                  closeOnClick={false}
                  onClick={() => {
                    onSelectRepo(repo.root);
                    setQuery("");
                  }}
                >
                  <FolderGit2Icon className="text-muted-foreground size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{repo.name}</span>
                  <span className="text-muted-foreground max-w-[6rem] shrink-0 truncate text-xs">
                    {branchOf(repo)}
                  </span>
                  <CheckIcon
                    className={cn(
                      "size-3.5 shrink-0",
                      repo.root === activeRepo.root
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
          <DropdownMenuLabel>分支</DropdownMenuLabel>
          {running ? (
            <div className="px-2 pb-1 text-xs text-amber-600 dark:text-amber-400">
              任务运行中，检出已禁用
            </div>
          ) : null}
          <div className="max-h-56 overflow-y-auto">
            {filtered.length === 0 ? (
              <div className="text-muted-foreground px-2 py-2 text-xs">
                无匹配分支
              </div>
            ) : (
              filtered.map((branch) => {
                const current = branch === activeBranch;
                return (
                  <DropdownMenuItem
                    key={branch}
                    disabled={running || current}
                    onClick={() => onSelectBranch(branch)}
                    className="items-start"
                  >
                    <GitBranchIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{branch}</span>
                      {current && dirty > 0 ? (
                        <span className="text-muted-foreground block truncate text-xs">
                          未提交的更改：{dirty} 个文件
                        </span>
                      ) : null}
                    </span>
                    {current ? (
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
          <DropdownMenuItem disabled={running} onClick={onCreate}>
            <PlusIcon className="text-muted-foreground size-3.5 shrink-0" />
            创建并检出新分支…
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onGraph}>
            <GitGraphIcon className="text-muted-foreground size-3.5 shrink-0" />
            Git 图谱
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/* ------------------------------ 应用顶栏 ------------------------------ */

const AppHeader: FC<{
  project: MockProject;
  repos: MockRepo[];
  activeRepo: MockRepo;
  activeBranch: string;
  dirty: number;
  running: boolean;
  branchOf: (repo: MockRepo) => string;
  onSelectRepo: (root: string) => void;
  onSelectBranch: (branch: string) => void;
  onCreate: () => void;
  onGraph: () => void;
}> = ({
  project,
  repos,
  activeRepo,
  activeBranch,
  dirty,
  running,
  branchOf,
  onSelectRepo,
  onSelectBranch,
  onCreate,
  onGraph,
}) => (
  <header className="border-border/50 flex h-12 shrink-0 items-center gap-2 border-b px-3">
    <Button
      variant="ghost"
      size="icon-xs"
      className="text-muted-foreground"
      title="侧栏"
    >
      <PanelLeftIcon className="size-3.5" />
    </Button>
    <span className="min-w-0 truncate text-sm font-medium">
      Git 多项目与仓库切换
    </span>

    <div className="ml-2 flex min-w-0 shrink items-center gap-1.5">
      <span className="bg-muted text-muted-foreground inline-flex h-6 max-w-[12rem] min-w-0 items-center gap-1 rounded-full px-2 text-sm">
        <FolderIcon className="size-3 shrink-0" />
        <span className="truncate">{project.name}</span>
      </span>
      <BranchMenu
        variant="header"
        repos={repos}
        activeRepo={activeRepo}
        activeBranch={activeBranch}
        dirty={dirty}
        running={running}
        showRepos={repos.length > 1}
        branchOf={branchOf}
        onSelectRepo={onSelectRepo}
        onSelectBranch={onSelectBranch}
        onCreate={onCreate}
        onGraph={onGraph}
      />
    </div>

    <div className="ml-auto flex shrink-0 items-center gap-1">
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground"
        title="终端"
      >
        <SquareTerminalIcon className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground"
        title="面板"
      >
        <PanelRightOpenIcon className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground"
        title="更多"
      >
        <MoreHorizontalIcon className="size-3.5" />
      </Button>
    </div>
  </header>
);

/* ------------------------------ Git 面板 ------------------------------ */

type MockFile = {
  path: string;
  status: ChangeStatus;
  defaultStaged: boolean;
};

const ChangeRow: FC<{
  file: MockFile;
  staged: boolean;
  onToggle: () => void;
  onOpen: () => void;
}> = ({ file, staged, onToggle, onOpen }) => {
  const { dir, base } = splitPath(file.path);
  return (
    <div
      role="button"
      tabIndex={0}
      title={`${file.path}\n点击查看 diff（原型）`}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className="group hover:bg-muted/60 focus-visible:bg-muted/60 flex h-7 cursor-pointer items-center gap-1.5 rounded-xs pr-1.5 pl-4 outline-none transition-colors"
    >
      <FileTypeIcon path={file.path} />
      <span className="text-foreground/90 max-w-[58%] min-w-0 shrink-0 truncate text-ui">
        {base}
      </span>
      {dir ? (
        <span className="text-muted-foreground/55 min-w-0 flex-1 truncate text-xs">
          {dir}
        </span>
      ) : (
        <span className="flex-1" />
      )}
      <button
        type="button"
        title={staged ? "取消暂存" : "暂存更改"}
        aria-label={staged ? `取消暂存 ${file.path}` : `暂存 ${file.path}`}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        className="text-muted-foreground hover:text-foreground hover:bg-foreground/10 focus-visible:bg-foreground/10 grid size-5 shrink-0 place-items-center rounded opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"
      >
        {staged ? (
          <MinusIcon className="size-3.5" />
        ) : (
          <PlusIcon className="size-3.5" />
        )}
      </button>
      <StatusLetter status={file.status} />
    </div>
  );
};

const ChangeSection: FC<{
  title: string;
  files: MockFile[];
  staged: boolean;
  open: boolean;
  onToggleOpen: () => void;
  onStageAll: () => void;
  onToggleFile: (file: MockFile) => void;
  onOpenFile: (file: MockFile) => void;
}> = ({
  title,
  files,
  staged,
  open,
  onToggleOpen,
  onStageAll,
  onToggleFile,
  onOpenFile,
}) => {
  const GroupActionIcon = staged ? MinusIcon : PlusIcon;
  const groupAction = staged ? "全部取消暂存" : "全部暂存";
  return (
    <section className="flex flex-col">
      <div className="flex h-8 items-center">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggleOpen}
          className="hover:bg-muted/50 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left transition-colors"
        >
          <ChevronDownIcon
            className={cn(
              "text-muted-foreground size-3.5 shrink-0 transition-transform",
              !open && "-rotate-90",
            )}
          />
          <span className="text-foreground/85 min-w-0 truncate text-ui font-semibold">
            {title}
          </span>
          <span className="text-muted-foreground bg-muted/70 shrink-0 rounded-full px-1.5 text-3xs leading-4 font-medium tabular-nums">
            {files.length}
          </span>
        </button>
        <button
          type="button"
          title={groupAction}
          aria-label={groupAction}
          disabled={files.length === 0}
          onClick={onStageAll}
          className="text-muted-foreground hover:text-foreground hover:bg-muted/70 grid size-6 shrink-0 place-items-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-40"
        >
          <GroupActionIcon className="size-3.5" />
        </button>
      </div>
      {open ? (
        files.length === 0 ? (
          <div className="text-muted-foreground px-2 pb-1 pl-7 text-xs">
            没有更改
          </div>
        ) : (
          <div className="flex flex-col">
            {files.map((file) => (
              <ChangeRow
                key={file.path}
                file={file}
                staged={staged}
                onToggle={() => onToggleFile(file)}
                onOpen={() => onOpenFile(file)}
              />
            ))}
          </div>
        )
      ) : null}
    </section>
  );
};

const GitPanel: FC<{
  project: MockProject;
  repos: MockRepo[];
  activeRepo: MockRepo;
  activeBranch: string;
  running: boolean;
  branchOf: (repo: MockRepo) => string;
  onSelectRepo: (root: string) => void;
  onSelectBranch: (branch: string) => void;
  onCreate: () => void;
  onGraph: () => void;
}> = ({
  project,
  repos,
  activeRepo,
  activeBranch,
  running,
  branchOf,
  onSelectRepo,
  onSelectBranch,
  onCreate,
  onGraph,
}) => {
  const [stagedOpen, setStagedOpen] = useState(true);
  const [changesOpen, setChangesOpen] = useState(true);
  const [graphOpen, setGraphOpen] = useState(true);
  const [repoListOpen, setRepoListOpen] = useState(true);
  const [message, setMessage] = useState("");
  const [stagedOverrides, setStagedOverrides] = useState<Record<string, boolean>>(
    {},
  );

  const files = useMemo<MockFile[]>(() => {
    const count = Math.min(activeRepo.dirty, FILE_POOL.length);
    return FILE_POOL.slice(0, count).map((path, index) => ({
      path,
      status: FILE_STATUS[index % FILE_STATUS.length],
      defaultStaged: index < Math.min(activeRepo.staged, count),
    }));
  }, [activeRepo]);

  const isStaged = (file: MockFile) =>
    stagedOverrides[`${activeRepo.root}:${file.path}`] ?? file.defaultStaged;
  const stagedFiles = files.filter(isStaged);
  const unstagedFiles = files.filter((file) => !isStaged(file));
  const dirty = files.length;
  const totalDirty = repos.reduce((sum, repo) => sum + repo.dirty, 0);

  const setFileStaged = (file: MockFile, on: boolean) => {
    setStagedOverrides((prev) => ({
      ...prev,
      [`${activeRepo.root}:${file.path}`]: on,
    }));
    toast.success({
      title: on ? "原型：已暂存" : "原型：已取消暂存",
      description: splitPath(file.path).base,
    });
  };

  const setAllStaged = (on: boolean) => {
    const next = { ...stagedOverrides };
    for (const file of files) {
      next[`${activeRepo.root}:${file.path}`] = on;
    }
    setStagedOverrides(next);
    toast.info({
      title: on ? "原型：已全部暂存" : "原型：已全部取消暂存",
      description: `${files.length} 个文件 · ${activeRepo.name}`,
    });
  };

  const commit = () => {
    if (!message.trim()) return;
    const count = stagedFiles.length || files.length;
    setMessage("");
    toast.success({
      title: "原型：提交成功",
      description: `${count} 个文件 · ${activeBranch}（未执行真实 git）`,
    });
  };

  return (
    <aside className="border-border/60 bg-background flex w-[420px] shrink-0 flex-col border-l">
      <div className="border-border/60 flex h-9 shrink-0 items-center gap-1.5 border-b px-2">
        <GitBranchIcon className="text-muted-foreground size-3.5" />
        <span className="text-sm font-medium">Git</span>
        <span className="text-muted-foreground/60 max-w-[10rem] truncate text-xs">
          {project.name}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground ml-auto"
          title="关闭面板"
        >
          <XIcon className="size-3" />
        </Button>
      </div>

      {repos.length > 1 ? (
        <div className="border-border/60 shrink-0 border-b">
          <div className="flex h-7 items-center gap-1 px-2">
            <button
              type="button"
              aria-expanded={repoListOpen}
              onClick={() => setRepoListOpen((open) => !open)}
              className="hover:bg-muted/50 flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-start text-xs transition-colors"
            >
              <ChevronDownIcon
                className={cn(
                  "text-muted-foreground size-3.5 shrink-0 transition-transform",
                  !repoListOpen && "-rotate-90",
                )}
              />
              <span className="text-muted-foreground/70 font-mono text-2xs tracking-wider uppercase">
                仓库
              </span>
              <span className="text-muted-foreground text-2xs tabular-nums">
                {repos.length}
              </span>
              {!repoListOpen ? (
                <span className="text-foreground/85 max-w-[8rem] truncate text-xs">
                  {activeRepo.name}
                </span>
              ) : null}
            </button>
            <span className="text-muted-foreground/60 ml-auto shrink-0 text-2xs tabular-nums">
              {totalDirty > 0 ? `共 ${totalDirty} 个更改` : "全部干净"}
            </span>
          </div>
          {repoListOpen ? (
            <div className="max-h-[132px] overflow-y-auto px-1 pb-1.5">
              {repos.map((repo) => {
                const current = repo.root === activeRepo.root;
                const branch = branchOf(repo);
                return (
                  <button
                    key={repo.root}
                    type="button"
                    title={`${repo.name}\n${repo.root}`}
                    onClick={() => onSelectRepo(repo.root)}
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
                    {repo.dirty > 0 ? (
                      <span className="bg-muted-foreground/15 shrink-0 rounded-full px-1 text-2xs tabular-nums">
                        {repo.dirty}
                      </span>
                    ) : null}
                    {repo.ahead > 0 ? (
                      <span className="shrink-0 text-2xs tabular-nums">
                        ↑{repo.ahead}
                      </span>
                    ) : null}
                    {repo.behind > 0 ? (
                      <span className="shrink-0 text-2xs tabular-nums">
                        ↓{repo.behind}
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
      ) : null}

      <div className="border-border/60 flex h-9 shrink-0 items-center gap-1 border-b px-2">
        {repos.length === 1 ? (
          <span
            className="text-muted-foreground flex min-w-0 max-w-[8.5rem] items-center gap-1 px-1.5 text-xs"
            title={activeRepo.root}
          >
            <FolderGit2Icon className="size-3.5 shrink-0" />
            <span className="truncate">{activeRepo.name}</span>
          </span>
        ) : null}
        <BranchMenu
          variant="panel"
          repos={repos}
          activeRepo={activeRepo}
          activeBranch={activeBranch}
          dirty={dirty}
          running={running}
          showRepos={false}
          branchOf={branchOf}
          onSelectRepo={onSelectRepo}
          onSelectBranch={onSelectBranch}
          onCreate={onCreate}
          onGraph={onGraph}
        />
        {activeRepo.ahead > 0 ? (
          <span
            title={`领先上游 ${activeRepo.ahead} 个提交`}
            className="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 text-xs tabular-nums"
          >
            <ArrowUpIcon className="size-3" />
            {activeRepo.ahead}
          </span>
        ) : null}
        {activeRepo.behind > 0 ? (
          <span
            title={`落后上游 ${activeRepo.behind} 个提交`}
            className="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 text-xs tabular-nums"
          >
            <ArrowDownIcon className="size-3" />
            {activeRepo.behind}
          </span>
        ) : null}
        <span className="text-muted-foreground/70 ml-auto min-w-0 truncate pl-2 text-xs tabular-nums">
          {dirty > 0 ? `${dirty} 个更改` : "工作区干净"}
        </span>
        <button
          type="button"
          aria-label="刷新"
          title="刷新（原型）"
          onClick={() =>
            toast.info({
              title: "原型：刷新",
              description: `${activeRepo.name} 的仓库与状态会一起重拉`,
            })
          }
          className="text-muted-foreground hover:bg-muted hover:text-foreground grid size-6 shrink-0 place-items-center rounded-md transition-colors"
        >
          <RefreshCwIcon className="size-3.5" />
        </button>
      </div>

      <div className="flex shrink-0 flex-col gap-2 px-2 pt-2.5 pb-2">
        <div className="bg-card/40 focus-within:border-ring/40 overflow-hidden rounded-xl border border-border/70 transition-colors">
          <Textarea
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder={`提交信息（⌘/Ctrl+↵ 在 "${activeBranch || "HEAD"}" 提交）`}
            rows={3}
            className="min-h-[68px] resize-none border-0 bg-transparent px-3 py-2 text-ui shadow-none focus-visible:bg-transparent focus-visible:ring-0"
          />
          <div className="border-border/50 flex items-stretch gap-1 border-t p-1.5">
            <Button
              type="button"
              size="sm"
              className="h-7 min-w-0 flex-1 gap-1.5 text-xs"
              disabled={!message.trim() || files.length === 0}
              onClick={commit}
            >
              <CheckIcon className="size-3.5" />
              <span className="truncate">
                {stagedFiles.length > 0
                  ? `提交 (${stagedFiles.length})`
                  : `全部提交${files.length > 0 ? ` (${files.length})` : ""}`}
              </span>
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              className="h-7 w-6 shrink-0"
              title="更多提交操作"
            >
              <ChevronDownIcon className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        <div className="flex flex-col gap-0.5">
          {stagedFiles.length > 0 ? (
            <ChangeSection
              title="暂存的更改"
              files={stagedFiles}
              staged
              open={stagedOpen}
              onToggleOpen={() => setStagedOpen((open) => !open)}
              onStageAll={() => setAllStaged(false)}
              onToggleFile={(file) => setFileStaged(file, false)}
              onOpenFile={() =>
                toast.info("原型：打开审查标签查看 diff")
              }
            />
          ) : null}
          <ChangeSection
            title="更改"
            files={unstagedFiles}
            staged={false}
            open={changesOpen}
            onToggleOpen={() => setChangesOpen((open) => !open)}
            onStageAll={() => setAllStaged(true)}
            onToggleFile={(file) => setFileStaged(file, true)}
            onOpenFile={() => toast.info("原型：打开审查标签查看 diff")}
          />
        </div>
      </div>

      <div
        role="separator"
        aria-orientation="horizontal"
        title="原型：拖动调整图形高度"
        className="group/handle flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center"
      >
        <div className="bg-border/60 group-hover/handle:bg-foreground/30 h-px w-full transition-colors" />
      </div>

      <section
        className={cn(
          "flex shrink-0 flex-col overflow-hidden",
          graphOpen ? "h-[218px]" : "h-8 border-t border-border/60",
        )}
      >
        <div className="flex h-8 shrink-0 items-center px-2">
          <button
            type="button"
            aria-expanded={graphOpen}
            onClick={() => setGraphOpen((open) => !open)}
            className="hover:bg-muted/50 flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left transition-colors"
          >
            <ChevronDownIcon
              className={cn(
                "text-muted-foreground size-3.5 shrink-0 transition-transform",
                !graphOpen && "-rotate-90",
              )}
            />
            <GitGraphIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="text-foreground/85 min-w-0 truncate text-ui font-semibold">
              图形
            </span>
          </button>
          <span className="text-muted-foreground/70 max-w-[9rem] shrink-0 truncate px-1.5 text-xs">
            {activeBranch || "HEAD"}
          </span>
        </div>
        {graphOpen ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            <div className="flex flex-col">
              {GRAPH_ROWS.map((row, index) => {
                const ref = index === 0 ? activeBranch : row.ref;
                return (
                  <div
                    key={row.hash}
                    className="hover:bg-muted/50 flex h-7 items-center gap-1.5 rounded-md px-1.5"
                  >
                    <svg
                      width="30"
                      height="20"
                      viewBox="0 0 30 20"
                      className="shrink-0"
                      aria-hidden
                    >
                      <line
                        x1="8"
                        y1="0"
                        x2="8"
                        y2="20"
                        className="stroke-border"
                        strokeWidth="1.5"
                      />
                      {index === 1 ? (
                        <path
                          d="M8 10 C 16 10, 16 18, 24 18"
                          fill="none"
                          className="stroke-border"
                          strokeWidth="1.5"
                        />
                      ) : null}
                      <circle
                        cx="8"
                        cy="10"
                        r="3"
                        fill="currentColor"
                        className={row.tone}
                      />
                    </svg>
                    <span className="text-muted-foreground shrink-0 font-mono text-2xs">
                      {row.hash}
                    </span>
                    <span className="text-foreground/85 min-w-0 flex-1 truncate text-xs">
                      {row.subject}
                    </span>
                    {ref ? (
                      <span className="shrink-0 rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400">
                        {ref}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </section>
    </aside>
  );
};

/* -------------------------------- 中间区 -------------------------------- */

const ChatMessages: FC = () => (
  <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
    <div className="flex justify-end">
      <div className="bg-primary text-primary-foreground max-w-[82%] rounded-2xl rounded-br-md px-4 py-2.5 text-sm leading-6">
        帮我把 Git 面板改成支持多项目 / 多仓库切换，分支胶囊也要能直接切。
      </div>
    </div>
    <div className="flex gap-3">
      <span className="bg-primary/10 text-primary grid size-7 shrink-0 place-items-center rounded-lg text-xs font-bold">
        K
      </span>
      <div className="min-w-0 text-sm leading-6">
        <p>
          可以。先把“仓库”从目录里抽出来，再让三处共用同一份仓库状态：
        </p>
        <ul className="text-muted-foreground mt-2 list-disc space-y-1 pl-5">
          <li>侧栏项目卡保持干净，只负责项目切换；</li>
          <li>Header 分支胶囊常驻，菜单里先选仓库、再选分支；</li>
          <li>
            Git 面板顶部直接列出项目全部仓库，点一行切换；提交 / 暂存 /
            图谱都跟着当前仓库走。
          </li>
        </ul>
        <p className="text-muted-foreground mt-2">
          下面是可交互原型：切换顶部的场景和会话状态看看。
        </p>
      </div>
    </div>
  </div>
);

const EmptyWelcome: FC = () => (
  <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-2">
    <span className="bg-primary/10 text-primary grid size-12 place-items-center rounded-2xl">
      <SparklesIcon className="size-6" />
    </span>
    <h1 className="text-2xl font-semibold tracking-tight">下午好，Kova</h1>
    <p className="text-muted-foreground text-sm">今天想处理哪个项目？</p>
    <div className="mt-1 flex flex-wrap justify-center gap-2">
      {[
        "梳理多仓库分支",
        "看看哪里还没提交",
        "切到 feat/git-repo-switcher",
      ].map((label) => (
        <button
          key={label}
          type="button"
          className="bg-muted/70 hover:bg-muted text-muted-foreground hover:text-foreground rounded-full px-3 py-1.5 text-xs transition-colors"
        >
          {label}
        </button>
      ))}
    </div>
  </div>
);

const Composer: FC<{
  chatState: ChatState;
  project: MockProject;
  repos: MockRepo[];
  activeRepo: MockRepo;
  activeBranch: string;
  dirty: number;
  running: boolean;
  branchOf: (repo: MockRepo) => string;
  onSelectRepo: (root: string) => void;
  onSelectBranch: (branch: string) => void;
  onCreate: () => void;
  onGraph: () => void;
}> = ({
  chatState,
  project,
  repos,
  activeRepo,
  activeBranch,
  dirty,
  running,
  branchOf,
  onSelectRepo,
  onSelectBranch,
  onCreate,
  onGraph,
}) => (
  <div className="mx-auto w-full max-w-2xl">
    <div className="bg-card border-border/70 overflow-hidden rounded-2xl border shadow-sm">
      <Textarea
        placeholder="输入任务指令 @引用智能体或资料库文件，/打开指令菜单"
        rows={2}
        className="min-h-[64px] resize-none border-0 bg-transparent px-3.5 py-3 text-sm shadow-none focus-visible:bg-transparent focus-visible:ring-0"
      />
      <div className="flex items-center gap-1 px-2 pb-2">
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title="添加附件"
        >
          <PaperclipIcon className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title="引用"
        >
          <AtSignIcon className="size-3.5" />
        </Button>
        <span className="text-muted-foreground text-xs">Claude Sonnet</span>
        <Button
          size="icon-sm"
          className="ml-auto"
          title="发送"
          onClick={() => toast.info("原型：发送消息")}
        >
          <ArrowUpIcon className="size-4" />
        </Button>
      </div>

      {chatState === "empty" ? (
        <div className="bg-muted flex items-center gap-1 px-4 pt-3.5 pb-2">
          <span className="text-foreground/90 inline-flex h-6 items-center gap-2 pr-1 text-sm">
            <FolderIcon className="text-muted-foreground size-3.5" />
            {project.name}
          </span>
          <BranchMenu
            variant="composer"
            repos={repos}
            activeRepo={activeRepo}
            activeBranch={activeBranch}
            dirty={dirty}
            running={running}
            showRepos={repos.length > 1}
            branchOf={branchOf}
            onSelectRepo={onSelectRepo}
            onSelectBranch={onSelectBranch}
            onCreate={onCreate}
            onGraph={onGraph}
          />
        </div>
      ) : null}
    </div>
    <p className="text-muted-foreground/60 mt-2 text-center text-2xs">
      原型交互 · 切换项目 / 仓库 / 分支只改 mock 状态，不执行真实 Git 命令
    </p>
  </div>
);

/* -------------------------------- 主组件 -------------------------------- */

const DEV_TOOLBAR_NOTE =
  "原型交互 · 切换项目/仓库/分支只改 mock 状态，不执行真实 Git 命令";

export function GitPanelPreview() {
  const [scenario, setScenario] = useState<Scenario>("project-multi");
  const [chatState, setChatState] = useState<ChatState>("chat");
  const [running, setRunning] = useState(false);
  const [dark, setDark] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState("kova");
  const [activeRepoRoot, setActiveRepoRoot] = useState<string | null>(null);
  const [branchOverrides, setBranchOverrides] = useState<
    Record<string, string>
  >({});

  useEffect(() => {
    // 走应用自己的主题链路：直接 toggle .dark 会被 <html> 上的主题令牌
    // inline style 覆盖。离开原型页时还原进入时的主题偏好，避免一次预览
    // 把全局外观永久改掉。
    initUiPrefs();
    setDark(document.documentElement.classList.contains("dark"));
    const initialTheme = getUiPrefs().theme;
    return () => {
      setUiPref("theme", initialTheme);
    };
  }, []);

  const reposByProject = useMemo(() => {
    const map = new Map<string, MockRepo[]>();
    for (const project of PROJECTS) {
      map.set(project.id, reposForProject(project, scenario));
    }
    return map;
  }, [scenario]);

  const activeProject =
    PROJECTS.find((project) => project.id === activeProjectId) ?? PROJECTS[0];
  const repos = reposByProject.get(activeProject.id) ?? activeProject.repos;
  const activeRepo =
    repos.find((repo) => repo.root === activeRepoRoot) ?? repos[0];
  const branchOf = (repo: MockRepo) =>
    branchOverrides[repo.root] ?? repo.branch;
  const activeBranch = branchOf(activeRepo);
  const dirty = Math.min(activeRepo.dirty, FILE_POOL.length);

  const selectScenario = (next: Scenario) => {
    setScenario(next);
    setActiveProjectId(next === "folder-multi" ? "workspace" : "kova");
    setActiveRepoRoot(null);
  };

  const selectProject = (id: string) => {
    setActiveProjectId(id);
    setActiveRepoRoot(null);
  };

  const selectBranch = (branch: string) => {
    if (running) return;
    setBranchOverrides((prev) => ({ ...prev, [activeRepo.root]: branch }));
    toast.success({
      title: `原型：已切换到 ${branch}`,
      description: `${activeRepo.name} · 未执行真实 git checkout`,
    });
  };

  const toggleDark = () => {
    const next = !dark;
    setDark(next);
    setUiPref("theme", next ? "dark" : "light");
  };

  const previewProps = {
    repos,
    activeRepo,
    activeBranch,
    dirty,
    running,
    branchOf,
    onSelectRepo: (root: string) => setActiveRepoRoot(root),
    onSelectBranch: selectBranch,
    onCreate: () =>
      toast.info({
        title: "原型：新建分支",
        description: "正式实现里会内联输入分支名并检出",
      }),
    onGraph: () =>
      toast.info({
        title: "原型：Git 图谱",
        description: "正式实现里复用现有 GitGraphDialog",
      }),
  };

  return (
    <div className="bg-background text-foreground flex h-dvh flex-col overflow-hidden">
      <div className="border-border/60 bg-background/95 flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2 backdrop-blur">
        <span className="bg-foreground text-background rounded px-1.5 py-0.5 font-mono text-2xs font-semibold tracking-wider uppercase">
          Dev
        </span>
        <span className="text-sm font-semibold">多项目 Git 面板</span>
        <span className="bg-border/60 mx-1 h-4 w-px" />
        <span className="text-muted-foreground text-xs">场景</span>
        <Segmented
          value={scenario}
          options={SCENARIO_OPTIONS}
          onChange={selectScenario}
          ariaLabel="预览场景"
        />
        <span className="text-muted-foreground ml-2 text-xs">会话</span>
        <Segmented
          value={chatState}
          options={CHAT_OPTIONS}
          onChange={setChatState}
          ariaLabel="会话状态"
        />
        <button
          type="button"
          onClick={() => setRunning((value) => !value)}
          title="切换任务运行状态：运行中会禁用分支检出"
          className={cn(
            "ml-1 inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors",
            running
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
              : "border-border/70 bg-muted/50 text-muted-foreground hover:text-foreground",
          )}
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              running ? "animate-pulse bg-emerald-500" : "bg-muted-foreground/40",
            )}
          />
          {running ? "运行中" : "空闲"}
        </button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          onClick={toggleDark}
          title={dark ? "切到浅色" : "切到深色"}
        >
          {dark ? (
            <SunIcon className="size-3.5" />
          ) : (
            <MoonIcon className="size-3.5" />
          )}
        </Button>
        <span className="text-muted-foreground/70 flex w-full items-center gap-1 text-xs">
          <InfoIcon className="size-3.5 shrink-0" />
          {DEV_TOOLBAR_NOTE}
        </span>
      </div>

      <div className="flex min-h-0 flex-1">
        <Sidebar
          projects={PROJECTS}
          activeProjectId={activeProject.id}
          onSelectProject={selectProject}
        />

        <main className="flex min-w-0 flex-1 flex-col">
          {chatState === "chat" ? (
            <AppHeader project={activeProject} {...previewProps} />
          ) : null}
          {chatState === "chat" ? (
            <>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
                <ChatMessages />
              </div>
              <div className="shrink-0 px-6 pb-5">
                <Composer
                  chatState={chatState}
                  project={activeProject}
                  {...previewProps}
                />
              </div>
            </>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <EmptyWelcome />
              <div className="shrink-0 px-6 pb-5">
                <Composer
                  chatState={chatState}
                  project={activeProject}
                  {...previewProps}
                />
              </div>
            </div>
          )}
        </main>

        <GitPanel project={activeProject} {...previewProps} />
      </div>
    </div>
  );
}

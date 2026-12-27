"use client";

import { useAui, useAuiState } from "@assistant-ui/react";
import {
  CheckIcon,
  ChevronDownIcon,
  PlusIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import { useState, type FC } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFilter,
  DropdownMenuItem,
  DropdownMenuList,
  DropdownMenuSearchInput,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MenuHint } from "@/components/ui/menu-hint";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { WorkspaceCreateDialog } from "@/components/agent-thread/workspace-create-dialog";
import { WorktreeControl } from "@/components/agent-thread/worktree-control";
import { WorkspaceGitBranchMenu } from "@/components/agent-thread/git-branch-menu";
import {
  ProjectFolderClosedIcon,
  ProjectFolderOpenIcon,
} from "@/components/icons/project-folder-icons";
import { cn } from "@/lib/utils";
import { isDesktop } from "@/lib/desktop-env";
import { useT } from "@/lib/i18n";
import {
  projectLabelFor,
  useProjectLabel,
} from "@/lib/projects/project-display-name";
import {
  projectDisplayName,
  projectHasPath,
  projectPrimaryPath,
  sameProjectPath,
  useProjectEntityLabel,
  useProjectRegistry,
  type ProjectRecord,
} from "@/lib/pi/pi-projects";
import {
  forgetWorkspace,
  pathBasename,
  setWorkspace,
  useWorkspace,
  useWorkspaceProjectId,
  useWorkspaceSource,
} from "@/lib/workspace/workspace-store";
import {
  isRemoteWorkspace,
  isWslRemoteProject,
  useRemoteProjects,
} from "@/lib/workspace/remote-projects";
import { useWorktreeDraft } from "@/lib/workspace/worktree-draft";
import { FOLD_DURATION_STYLE, FOLD_EASE } from "@/lib/motion/fold";

/** Codex 风格 workspace 胶囊：显示当前工作目录。
 *  点击弹出最近选择列表（最多 5 个）+ 添加按钮；悬浮显示 × 取消选中。
 *  仅空会话（尚未产生消息）时显示——产品决策（2026-09-27）：对话历史里
 *  模型引用的绝对路径按当时的目录烘焙，有消息后中途换/清目录极易把项目
 *  对话换跑偏，故不提供入口（换目录请开新对话），只读展示交给
 *  WorkspaceSessionPill。sidecar 的 set_session_cwd 命令与前端换绑通道保留，
 *  若日后要放开只需去掉此门控。
 *  × 必须与菜单触发按钮**同级**：base-ui 的 Menu 在 mousedown 即打开，
 *  嵌在触发按钮里的 × 靠 click 冒泡 stopPropagation 拦不住，点"清除"
 *  会先弹出最近列表、极易误点原目录把它选回去。 */
const WorkspacePill: FC = () => {
  const t = useT();
  const aui = useAui();
  const workspace = useWorkspace();
  const workspaceSource = useWorkspaceSource();
  const workspaceLabel = useProjectLabel(workspace);
  // 胶囊标签：项目实体名优先（附加目录里的会话 cwd 不是 primary，
  // 只按 cwd 查 localStorage 会显示成子目录名）
  const workspaceProjectId = useWorkspaceProjectId();
  const entityLabel = useProjectEntityLabel(workspaceProjectId);
  const registryProjects = useProjectRegistry();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [query, setQuery] = useState("");
  // 远程项目显式入口：本地工作区只列项目主目录，远程项目按名单列
  const { projects: remoteProjects } = useRemoteProjects();
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);

  if (!isDesktop() || hasMessages) return null;

  // 列出全部工作区（项目主目录），不再是"最近用过的最多 5 条"：
  // 搜索框在下方菜单里对名称/路径做过滤，项目再多也能直接定位。
  // 已从侧栏移除的项目不再出现在选择器里；但当前正在用的项目要保留一行，
  // 否则胶囊会退回成裸目录、无法识别自己属于哪个工作区。
  const activeProjects = registryProjects.filter(
    (project) =>
      !project.archived &&
      (!project.hiddenFromSidebar || project.id === workspaceProjectId),
  );
  const findProjectForDir = (dir: string) => {
    const byPrimary = activeProjects.find((project) =>
      sameProjectPath(projectPrimaryPath(project), dir),
    );
    if (byPrimary) return byPrimary;
    const hits = activeProjects.filter((project) =>
      projectHasPath(project, dir),
    );
    return hits.length === 1 ? hits[0] : undefined;
  };
  const entryFor = (
    dir: string,
    projectOverride?: ProjectRecord,
  ): {
    key: string;
    path: string;
    projectId?: string;
    label: string;
    hint: string;
  } => {
    const project = projectOverride ?? findProjectForDir(dir);
    const isPrimary = project
      ? sameProjectPath(projectPrimaryPath(project), dir)
      : false;
    return {
      key: `${project?.id ?? "dir"}:${dir}`,
      path: dir,
      ...(project ? { projectId: project.id } : {}),
      // 附加目录：显示目录自己的名字，右侧标所属项目；主目录：显示项目名，
      // 右侧标父目录/文件夹。避免两条历史都显示成同一个项目名。
      label: project
        ? isPrimary
          ? projectDisplayName(project)
          : pathBasename(dir)
        : projectLabelFor(dir),
      hint:
        project && !isPrimary
          ? projectDisplayName(project)
          : dir.split(/[\\/]/u).filter(Boolean).slice(-2).join("/"),
    };
  };
  // 全部工作区 = 每个项目的主目录一行（附加目录归在同一项目下，不单列）
  const workspaceEntries = activeProjects.map((project) =>
    entryFor(projectPrimaryPath(project), project),
  );
  // 当前工作区可能来自会话同步或历史目录（不属于任何项目）：补在顶部，
  // 保证菜单里有勾选行
  if (
    workspace &&
    !workspaceEntries.some((entry) => sameProjectPath(entry.path, workspace))
  ) {
    const currentProject = workspaceProjectId
      ? activeProjects.find((project) => project.id === workspaceProjectId)
      : undefined;
    workspaceEntries.unshift(entryFor(workspace, currentProject));
  }
  const needle = query.trim().toLocaleLowerCase();
  const matchesQuery = (label: string, path: string): boolean =>
    !needle ||
    label.toLocaleLowerCase().includes(needle) ||
    path.toLocaleLowerCase().includes(needle);
  const visibleWorkspaces = workspaceEntries.filter((entry) =>
    matchesQuery(entry.label, entry.path),
  );
  // 远程项目并入同一列表：远程行带 SSH 徽标，不再单独分组（顶部独立分组
  // 会把搜索框顶到中间，且「远程/本地」两段清单重复渲染同一个项目名）。
  const visibleRemoteProjects = remoteProjects.filter((project) =>
    matchesQuery(project.name, project.remotePath),
  );
  const currentRemoteProject = workspace
    ? remoteProjects.find((project) =>
        sameProjectPath(project.remotePath, workspace),
      )
    : undefined;

  const clear = () => {
    // 胶囊 × 是用户显式的「不要这个工作区了」：连「下次新对话自动恢复」的
    // lastUsed 一起清（clearWorkspace 只作用于当前会话，恢复失败留空也走它）
    forgetWorkspace();
  };

  const add = () => {
    setOpen(false);
    setCreateOpen(true);
  };

  // 可搜索菜单：搜索框与列表走 Base UI 的 filterable menu（与模型选择器同款）。
  // Provider 必须包在 Menu.Root 外层才生效——菜单进「虚拟焦点」模式后 typeahead
  // 自动让位给输入框，字符键不会再被浮层的 typeahead preventDefault 吃掉
  // （手写 Input + 普通菜单的表现就是「打字没反应」）。过滤仍由下面自己算：
  // 本地工作区与远程项目是两份清单，故 filter={null} 只借它的输入/键盘管理。
  return (
    <DropdownMenuFilter value={query} onValueChange={setQuery} filter={null}>
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
      >
      {/* 胶囊视觉在外层容器；主按钮（弹最近列表）与 ×（清除）为同级按钮。
          hover 时 × 直接顶到文件夹图标的位置（图标让位、文字不动），不把叉
          吊在名字后面：目录名长短不一时叉会跟着名字飘，还容易被读成名字的
          一部分；钉在图标格上位置恒定，也顺手把「这是可清除的目录」落在同一处 */}
      <div
        data-slot="aui-composer-workspace"
        className={cn(
          // 灰底栏里不再套自己的胶囊底：整条 footer 就是底，这里只是一行
          // 「图标 + 目录名」的点击区，hover 用极淡的前景叠加
          "group/pill relative inline-flex h-6 items-center rounded-md pl-1.5 pr-1 text-sm text-foreground/90 transition-colors",
          "hover:bg-foreground/[0.04]",
        )}
      >
        <Tooltip>
          <DropdownMenuTrigger
            render={
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={t("chat.composer.pickWorkspace")}
                    className="inline-flex h-full items-center gap-2 rounded-l-lg pl-0 hover:text-foreground"
                  >
                    {workspace ? (
                      <ProjectFolderOpenIcon className="size-3.5 shrink-0 group-hover/pill:invisible" />
                    ) : (
                      <ProjectFolderClosedIcon className="size-3.5 shrink-0" />
                    )}
                    <span className="truncate">
                      {workspace
                        ? (entityLabel ?? workspaceLabel ?? pathBasename(workspace))
                        : t("chat.composer.pickDirectory")}
                    </span>
                    {workspace && isRemoteWorkspace(workspace) && (
                      <span
                        data-slot="aui-composer-workspace-remote"
                        className="rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400"
                      >
                        {currentRemoteProject &&
                        isWslRemoteProject(currentRemoteProject)
                          ? "WSL"
                          : t("chat.composer.remote")}
                      </span>
                    )}
                    {workspace && workspaceSource === "session" && (
                      <span
                        data-slot="aui-composer-workspace-following"
                        className="rounded bg-muted px-1 text-2xs text-muted-foreground"
                      >
                        {t("chat.composer.follow")}
                      </span>
                    )}
                  </button>
                }
              />
            }
          />
          <TooltipContent side="top">
            <p className="break-all">
              {workspace ? (
                workspaceSource === "session" ? (
                  <>
                    {workspace}
                    <br />
                    {t("chat.composer.workspaceFollow")}
                  </>
                ) : (
                  workspace
                )
              ) : (
                t("chat.composer.pickWorkspace")
              )}
            </p>
          </TooltipContent>
        </Tooltip>
        {/* × 占住文件夹图标那一格（参考设计：浅灰圆形徽标 + 灰叉）：绝对定位
            在图标中心，图标只做 visibility 隐藏，行内宽度不变，悬停时文字不跳。
            平时不接指针，免得看不见的叉吃掉「点图标打开最近目录」的那一下 */}
        {workspace && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={t("chat.composer.clearWorkspace")}
                  onClick={clear}
                  className="bg-muted-foreground/15 text-muted-foreground hover:bg-muted-foreground/25 hover:text-foreground pointer-events-none absolute left-1 top-1/2 z-10 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full opacity-0 transition-[opacity,background-color,color] duration-150 ease-out group-hover/pill:pointer-events-auto group-hover/pill:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              }
            />
            <TooltipContent side="top">
              <p>{t("chat.composer.clearWorkspaceTitle")}</p>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
      <DropdownMenuContent align="start" sideOffset={0} className="w-[21rem] p-0">
        {/* 搜索行与列表同底色、无独立卡片：搜索框只做 4% 前景色的浅底，
            不再用 Input 的默认灰底 + 聚焦转纯白（那会在浮层上浮出一块白卡，
            与「平面 + 色阶分层」割裂） */}
        <div className="px-1.5 pt-1.5 pb-1">
          <DropdownMenuSearchInput
            placeholder={t("chat.composer.search")}
            aria-label={t("chat.composer.search")}
          />
        </div>
        <DropdownMenuList className="max-h-60 overflow-y-auto overscroll-contain px-1 pb-1">
            {visibleWorkspaces.length > 0 || visibleRemoteProjects.length > 0 ? (
              visibleWorkspaces.map((entry) => {
                const active = sameProjectPath(entry.path, workspace ?? "");
                return (
                  <DropdownMenuItem
                    key={entry.key}
                    // base-ui 条目只认 onClick（无 Radix 的 onSelect），选中后保持
                    // 菜单展开要靠 closeOnClick=false——工作空间是多选式速切，收起反打断
                    closeOnClick={false}
                    onClick={() =>
                      setWorkspace(
                        entry.path,
                        "user",
                        entry.projectId ?? null,
                      )
                    }
                    // 用普通菜单项而不是 CheckboxItem：后者给右侧勾选标记固定
                    // 预留 pr-8，没勾时右侧永远空一块。这里把当前项的勾画在
                    // 文字前，路径列自然铺满。
                    className="gap-2 pe-2"
                  >
                    {active ? (
                      <CheckIcon className="text-primary size-3.5 shrink-0" />
                    ) : (
                      <ProjectFolderOpenIcon className="text-muted-foreground size-3.5 shrink-0" />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {entry.label}
                    </span>
                    <span className="text-muted-foreground max-w-40 min-w-0 shrink-0 truncate text-end font-mono text-3xs">
                      {entry.hint}
                    </span>
                    <MenuHint text={entry.path} />
                  </DropdownMenuItem>
                );
              })
            ) : visibleRemoteProjects.length === 0 ? (
              <div className="text-muted-foreground px-2 py-3 text-center text-xs">
                {t("chat.composer.noHistory")}
              </div>
            ) : null}
            {/* 远程项目并入同一列表（顶部不再单列「远程项目」分组）：远程行用
            Server 图标 + SSH 徽标区分，语义与本地项目一致（点击切工作区）。
            右侧列远端路径，与本地行的父目录提示同列对齐。 */}
            {visibleRemoteProjects.map((project) => {
              const active = sameProjectPath(project.remotePath, workspace ?? "");
              return (
                <DropdownMenuItem
                  key={project.id}
                  closeOnClick={false}
                  onClick={() => setWorkspace(project.remotePath)}
                  className="gap-2 pe-2"
                >
                  {active ? (
                    <CheckIcon className="text-primary size-3.5 shrink-0" />
                  ) : (
                    <ServerIcon className="size-3.5 shrink-0 text-emerald-600" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  <span className="rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400">
                    {isWslRemoteProject(project)
                      ? "WSL"
                      : t("chat.composer.remote")}
                  </span>
                  <span className="text-muted-foreground max-w-40 min-w-0 shrink-0 truncate text-end font-mono text-3xs">
                    {project.remotePath}
                  </span>
                  <MenuHint text={project.remotePath} />
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuList>
         <DropdownMenuSeparator  />
       <div className="px-1 pb-1">
         {workspace && (
          <DropdownMenuItem onClick={clear}>
            <XIcon className="text-muted-foreground size-3.5 shrink-0" />
            {t("chat.composer.deselect")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={add}>
          <PlusIcon className="text-muted-foreground size-3.5 shrink-0" />
          {t("chat.composer.newWorkspace")}
        </DropdownMenuItem>
       </div>
      </DropdownMenuContent>
      <WorkspaceCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        // 主目录被占用时的快捷入口：切到占用工作空间后立即开新对话
        //（createThread 会带 projectId，sidecar 侧同时唤回移除/归档的项目）
        onOpenExistingProject={() => {
          void aui.threads.switchToNewThread();
        }}
      />
      </DropdownMenu>
    </DropdownMenuFilter>
  );
};

/**
 * 有消息对话的只读工作目录胶囊（产品决策 2026-09-27）：对话开始后不提供
 * 换/清目录入口（见上方 WorkspacePill 注释），但仍需看到"这个对话在哪个
 * 目录跑"。视觉与 WorkspacePill 同一套：灰底栏里一行「图标 + 目录名」，
 * 不再套自己的白底/描边胶囊；点击像滑盖一样向下展开完整路径
 * （monospace 代码块质感小盒），再点收起。纯展示，无其他操作；
 * 未选目录（会话跑在任务工作区）时不显示。
 */
const WorkspaceSessionPill: FC = () => {
  const workspace = useWorkspace();
  const workspaceSource = useWorkspaceSource();
  const workspaceLabel = useProjectLabel(workspace);
  const workspaceProjectId = useWorkspaceProjectId();
  const entityLabel = useProjectEntityLabel(workspaceProjectId);
  const { projects: remoteProjects } = useRemoteProjects();
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const [expanded, setExpanded] = useState(false);
  const currentRemoteProject = workspace
    ? remoteProjects.find((project) =>
        sameProjectPath(project.remotePath, workspace),
      )
    : undefined;

  if (!isDesktop() || !hasMessages || !workspace) return null;

  return (
    <div
      data-slot="aui-composer-workspace-session"
      className="min-w-0 max-w-[16rem] self-start"
      style={FOLD_DURATION_STYLE}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className={cn(
                "text-foreground/90 hover:bg-foreground/5 hover:text-foreground",
                "inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5",
                "rounded-lg pl-0 pr-1 text-sm transition-colors",
              )}
            >
              <ProjectFolderOpenIcon className="size-3.5 shrink-0" />
              <span className="truncate">
                {entityLabel ?? workspaceLabel ?? pathBasename(workspace)}
              </span>
              {isRemoteWorkspace(workspace) && (
                <span className="rounded bg-emerald-500/10 px-1 text-2xs text-emerald-600 dark:text-emerald-400">
                  {currentRemoteProject &&
                  isWslRemoteProject(currentRemoteProject)
                    ? "WSL"
                    : "远程"}
                </span>
              )}
              {workspaceSource === "session" && (
                <span className="rounded bg-muted px-1 text-2xs text-muted-foreground">
                  跟随
                </span>
              )}
              <ChevronDownIcon
                className={cn(
                  "size-3 shrink-0 transition-transform duration-(--animation-duration)",
                  FOLD_EASE,
                  !expanded && "-rotate-90",
                )}
              />
            </button>
          }
        />
        <TooltipContent side="top">
          <p className="break-all">{workspace}</p>
        </TooltipContent>
      </Tooltip>
      {/* 滑盖：向下展开完整路径（grid 行高 0fr↔1fr 过渡） */}
      <div
        className={cn(
          "grid transition-[grid-template-rows] duration-(--animation-duration)",
          FOLD_EASE,
          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="overflow-hidden">
          <div className="bg-background/70 text-muted-foreground border-border/40 mt-1 break-all rounded-md border px-2.5 py-1.5 font-mono text-xs">
            {workspace}
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * 底栏分支胶囊：只在新会话的空态出现（开聊后底栏整条让位）。
 * 菜单本体与 Header 常驻胶囊共用 WorkspaceGitBranchMenu；worktree 草稿时
 * 让位给 WorktreeControl。
 */
const ComposerBranchMenu: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const worktreeDraft = useWorktreeDraft(threadId);
  // 与目录胶囊、WorktreeControl 同口径：开聊后底栏整条让位。少了这个门控
  // 时，只有分支胶囊还挂在灰底栏里，对话页底部仍能切分支（回归见 558b56e5）。
  // 分支切换仍有 Header 常驻胶囊入口，不受影响。
  if (hasMessages || worktreeDraft) return null;
  return <WorkspaceGitBranchMenu variant="composer" />;
};

/**
 * 输入卡下方的「工作目录 / 分支」灰带。
 *
 * 卡片正下方的一条同宽浅灰带（参考设计：白输入卡 + 灰底「选择文件夹」条），
 * 下缘跟卡片同圆角。灰带顶端用 -mt-5 垫进卡片底部 20px，卡片 z-10 盖在上面，
 * 卡片下圆角缺口里透出的是灰带；pt-7 里除这 20px 外再留 8px 空隙，目录行
 * 不贴着卡片底边。谁在哪个目录里跑是这一轮的运行上下文、不是输入内容，
 * 所以仍挂在卡片外面，只是视觉上贴成一张卡的下沿。empty:hidden：两个胶囊
 * 都让位时（已有消息 / 网页端）整条连高度一起消失，不给 composer 留幽灵空隙。
 * 目录与分支只在开聊前的空会话显示。
 */
export const ComposerWorkspaceFooter: FC = () => {
  return (
    <div
      data-slot="aui-composer-footer"
      className={cn(
        "empty:hidden relative -mt-5 flex w-full items-center gap-1",
        "rounded-b-(--composer-radius) bg-muted px-4 pt-7 pb-2",
        "transition-colors",
      )}
    >
      <WorkspacePill />
      <WorktreeControl />
      <ComposerBranchMenu />
      {/* 开聊后底栏整条让位（WorkspaceSessionPill 只作备用实现保留） */}
      {/* <WorkspaceSessionPill /> */}
    </div>
  );
};

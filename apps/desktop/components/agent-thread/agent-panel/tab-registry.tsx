"use client";

import { useEffect, useMemo, useRef, useState, type FC } from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  ActivityIcon,
  BotIcon,
  FileCodeIcon,
  FileTextIcon,
  FolderTreeIcon,
  GitBranchIcon,
  GlobeIcon,
  ImageIcon,
  Loader2Icon,
  LayoutPanelTopIcon,
  MessageCircleIcon,
  MonitorIcon,
  PackageIcon,
  PlugIcon,
  SquareTerminalIcon,
  UsersIcon,
  WaypointsIcon,
} from "lucide-react";
import { usePanelActivity } from "@/lib/panels/panel-activity";
import { useThreadTodos } from "@/lib/pi/pi-todo";
import { useWorkspace } from "@/lib/workspace/workspace-store";
import { useIsRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { useGitStatus } from "@/lib/git/git-status";
import {
  refreshGitRepoScans,
  useActiveGitRepo,
  useGitRepos,
  useWorkspaceGitDirs,
} from "@/lib/git/git-repos";
import type { GitRepoRef } from "@/lib/git/git";
import { repoForCwd, repoFromStatus } from "@/lib/git/repo-model";
import { useCurrentAppMode } from "@/lib/pi/pi-session-app-mode";
import { useIsAskMode } from "@/lib/pi/pi-session-mode";
import {
  useComputerConfigHydrated,
  useComputerUseEnabled,
} from "@/lib/settings/computer-use-config";
import { isDesktop } from "@/lib/desktop-env";
import { useT, type TFunc } from "@/lib/i18n";
import type { PanelTab, PanelTabType } from "@/lib/panels/panel-tabs";
import { ActivityView } from "./activity-view";
import { FilesSection } from "./files-section";
import { GitReview } from "./git-files";
import { GitView } from "./git-view";
import { GitRepoStrip } from "./git-repo-strip";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ShellTab } from "./shell-tab";
import { FileTab } from "./file-view";
import { FileTreeTab } from "./file-tree-tab";
import { SubagentTab } from "./subagent-tab";
import { TeamTab } from "./team-tab";
import { LoopTab } from "./loop-tab";
import { ArtifactsTab } from "./artifacts-tab";
import { PluginPanelHost } from "./plugin-panel-host";
import { McpAppTab } from "./mcp-app-tab";
import { SideChatTab } from "./side-chat-tab";
import { ComputerTab } from "./computer-view";
import { ZoomableImage } from "./image-viewer";
import { TabEmpty } from "./tab-empty";
import { OwnershipTurnReview } from "./ownership-review";
import { blobUrlFor } from "@/lib/pi/image-blob-url";

/**
 * 标签类型注册表:标题/图标/视图组件的单一事实源,
 * tab-bar 的 "+" 菜单与空态卡片网格都从这里派生。
 */
export const PANEL_TAB_TYPES: readonly PanelTabType[] = [
  "activity",
  "review",
  "artifacts",
  "explorer",
  "shell",
  "browser",
  "git",
  "team",
  "computer",
];

/**
 * 可打开的标签类型:git 标签仅在工作目录是 git 仓库且本会话工作模式为编码时出现
 * (静默降级,不报错;工作模式下 Git 管理整体隐藏,见顶栏模式切换器);
 * 文件树与真终端标签仅桌面端(web 端无本地 FS / 无 PTY,数据源整个不存在)。
 * 远程项目的文件树暂不支持（远端目录口径与本地不一致,入口整体收掉）,
 * 与 docs/remote-ssh-projects.md 的「远程隐藏本地面板」一致。
 */
/**
 * Git 管理是否可用（空态卡片网格 / "+" 菜单 / 自动关闭三处共用）：
 * visible = 编码模式、非问答、非远程，且 workspace 是仓库或发现任意仓库；
 * loading = 还不能判定「这个会话没有仓库」（扫描未回/失败、项目注册表未就绪）。
 * 自动关闭逻辑要等它落定，避免切会话/启动瞬间把已恢复的 Git 标签误关掉；
 * 卡片网格也据此保留卡片，而不是先隐藏再随扫描结果跳回来。
 */
export function useGitPanelAvailability(): {
  visible: boolean;
  loading: boolean;
} {
  const workspace = useWorkspace();
  const appMode = useCurrentAppMode();
  const ask = useIsAskMode();
  const remote = useIsRemoteWorkspace(workspace);
  const base = appMode === "code" && !ask && !remote;
  const { status } = useGitStatus(base ? workspace : null);
  const { dirs, ready } = useWorkspaceGitDirs();
  const { repos, loading, failed } = useGitRepos(base ? dirs : []);
  // 一个目录都没扫（无 workspace 的纯任务会话）：直接判「没有仓库」是对的，
  // 不要把卡片挂上去。web 端没有本地 git 数据源（probe 恒空、扫描恒空），
  // 旧行为就是隐藏，这里不改。
  const undecided =
    base &&
    isDesktop() &&
    !status &&
    repos.length === 0 &&
    dirs.length > 0 &&
    (!ready || loading || failed);
  return {
    visible: base && (!!status || repos.length > 0),
    loading: undecided,
  };
}

/**
 * 电脑控制面板是否可用（空态卡片网格 / "+" 菜单 / 自动关闭三处共用）：
 * 总开关没开时整块入口不出现；配置还没水合时卡片先不显示（默认关），
 * 但自动关闭要等 hydrated，避免启动瞬间把已启用用户恢复出来的标签误关。
 */
export function useComputerPanelAvailability(): {
  visible: boolean;
  hydrated: boolean;
} {
  const enabled = useComputerUseEnabled();
  const hydrated = useComputerConfigHydrated();
  const ask = useIsAskMode();
  // 电脑控制只有桌面宿主才有系统窗口；问答档也不操作用户桌面
  return { visible: isDesktop() && !ask && enabled, hydrated };
}

export function useVisiblePanelTabTypes(): PanelTabType[] {
  const workspace = useWorkspace();
  // 问答档是只读的：终端和 Git 面板在这里没有可回滚的对象，显隐与 code 档的
  // Git 隐藏同源（同一个"这一档不碰工程"的判断）
  const ask = useIsAskMode();
  const remote = useIsRemoteWorkspace(workspace);
  // Git 与「自动关闭已打开的 Git 标签」共用同一份可用性：两处各写一遍条件
  // 迟早漂移（卡片隐藏但自动关闭用的还是旧口径）。扫描未回/失败时不能判定
  // 「没有仓库」——此时卡片要留着，否则切会话瞬间 Git 会从网格里消失、
  // 再随扫描结果跳回来（多文件夹/多仓库项目尤其明显）。
  const git = useGitPanelAvailability();
  const computer = useComputerPanelAvailability();
  return PANEL_TAB_TYPES.filter((t) => {
    if (t === "explorer") return isDesktop() && !remote;
    if (t === "shell") return isDesktop() && !ask;
    if (t === "computer") return computer.visible;
    if (t === "git") return git.visible || git.loading;
    // 团队面板：桌面宿主才有受管 worktree（remote/ask 不隐藏——快照只读）
    if (t === "team") return isDesktop();
    return true;
  });
}

export const TAB_META: Record<
  PanelTabType,
  {
    label: string;
    description: string;
    icon: FC<{ className?: string }>;
    /** 已迁 i18n 的文案 key；没写的标签仍用上面的中文常量 */
    labelKey?: string;
    descriptionKey?: string;
    /** 标签旁的小徽标（目前只有电脑控制是 Beta） */
    badge?: string;
  }
> = {
  activity: {
    label: "活动",
    description: "计划、文件变更与终端的汇总动态",
    icon: ActivityIcon,
  },
  review: {
    label: "审查",
    description: "文件变更与行级 diff",
    icon: FileCodeIcon,
  },
  artifacts: {
    label: "产物",
    description: "会话生成的网页、文档等交付文件，随时重新打开预览",
    icon: PackageIcon,
  },
  file: {
    label: "文件",
    description: "读取结果回看",
    icon: FileTextIcon,
  },
  image: {
    label: "图片",
    description: "用户消息里的图片预览（点击消息图片唤起）",
    icon: ImageIcon,
  },
  explorer: {
    label: "文件树",
    description: "浏览当前工作目录（无工作区时为会话任务目录），点击实时预览",
    icon: FolderTreeIcon,
  },
  shell: {
    label: "终端",
    description: "PowerShell / bash 交互式会话（可多开，一标签一会话）",
    icon: SquareTerminalIcon,
  },
  browser: {
    label: "浏览器",
    description: "打开网页或本地预览",
    icon: GlobeIcon,
  },
  git: {
    label: "Git",
    description: "暂存、提交与分支",
    icon: GitBranchIcon,
  },
  subagent: {
    label: "子智能体",
    description: "Task 委派的运行过程",
    icon: BotIcon,
  },
  team: {
    label: "团队",
    labelKey: "chat.team.tabLabel",
    description: "Agent 团队：成员、任务板与验收合并状态",
    descriptionKey: "chat.team.tabDescription",
    icon: UsersIcon,
  },
  loop: {
    label: "链路追踪",
    description: "按时间线看 span 瀑布、耗时与回放，也可切到迭代视图",
    icon: WaypointsIcon,
  },
  plugin: {
    label: "插件面板",
    description: "已安装插件贡献的界面（实际标题为面板声明名）",
    icon: LayoutPanelTopIcon,
  },
  "mcp-app": {
    label: "MCP App",
    description: "MCP 工具提供的交互界面（从工具行打开）",
    icon: PlugIcon,
  },
  "side-chat": {
    label: "辅助会话",
    description: "划词派生出的隐藏子会话，与主会话并排提问",
    icon: MessageCircleIcon,
  },
  computer: {
    label: "电脑",
    description: "把本机某个窗口的实时画面投到面板里（默认只读，需先在设置里开启）",
    icon: MonitorIcon,
    // 只有 Windows 前台档能真操作，macOS 的注入通道还没接——先标 Beta
    badge: "Beta",
  },
};

/** 标签标题文案：有 i18n key 的走当前语言，其余标签仍留中文常量 */
export function tabLabel(type: PanelTabType, t: TFunc): string {
  const meta = TAB_META[type];
  return meta.labelKey ? t(meta.labelKey) : meta.label;
}

/** 标签说明文案（key 优先，中文常量兜底） */
export function tabDescription(type: PanelTabType, t: TFunc): string {
  const meta = TAB_META[type];
  return meta.descriptionKey ? t(meta.descriptionKey) : meta.description;
}

export function tabTitle(tab: PanelTab, t: TFunc): string {
  if (tab.type === "side-chat") {
    return (
      tab.title?.trim() ||
      (tab.ordinal ? `辅助会话 ${tab.ordinal}` : "辅助会话")
    );
  }
  return tab.title ?? tabLabel(tab.type, t);
}

const ReviewTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  // 数据源切换(git 集成 M1):workspace 是 git 仓库 → 真 `git diff HEAD`
  // (bash/编辑器造成的改动同样可见);非仓库或 git 缺失 → 回退旧的
  // 工具流水派生视图,网页端行为不变。
  // tab.checkpoint = 检查点卡片「审查」定向打开：cwd 取检查点自身的,
  // diff 显示"本回合改动 vs 运行前快照",而非整个工作区。
  const workspace = useWorkspace();
  const { dirs, projectKey, preferredCwd } = useWorkspaceGitDirs();
  const { repos } = useGitRepos(dirs);
  const { files } = usePanelActivity();
  const scrollerRef = useRef<HTMLDivElement>(null);
  // 跳转来源仓库优先：Git 面板行带选中仓库根；worktree 快看带 worktree 路径；
  // 消息工具行不带 cwd（focus 是绝对路径，多仓库分支按包含关系收敛仓库）。
  const jumpCwd = tab.cwd ?? workspace;
  const { status } = useGitStatus(jumpCwd);
  // tab.focus = 工具行「编辑/写入」定位进来的文件路径（git 视图按仓库
  // 相对路径匹配，派生视图按完整路径匹配）
  // 非 git 工作目录的检查点卡「审查」：实现见 OwnershipTurnReview（读所有权层快照）
  if (!status && tab.turnId && tab.cwd) {
    return <OwnershipTurnReview tab={tab} />;
  }
  if (jumpCwd && status)
    return (
      <GitReview
        cwd={jumpCwd}
        repoRoot={repoForCwd(repos, jumpCwd)?.root}
        checkpoint={tab.checkpoint}
        checkpointToHash={tab.checkpointToHash}
        checkpointPaths={tab.checkpointPaths}
        focusPath={tab.focus}
      />
    );
  // 多仓库容器（workspace/跳转 cwd 非 git 仓库但两层发现扫到子仓库）：按仓库
  // 审查——真实 git diff 覆盖所有改动来源（agent/手动/git 命令），不再限于
  // 工具流水派生视图（那只认 agent write/edit 碰过的文件）。目标仓库从跳转
  // 来源/focus 路径收敛（见 MultiRepoReview），手动切换仍与 Git 标签共享。
  if (!tab.checkpoint && repos.length > 0)
    return (
      <MultiRepoReview
        repos={repos}
        focusPath={tab.focus}
        preferredRoot={tab.cwd ?? undefined}
      />
    );
  if (files.length === 0)
    return <TabEmpty icon={FileCodeIcon} text="agent 改动文件后,这里会列出可展开的 diff" />;
  // 滚动容器自身不带内边距，p-3 放进随内容滚动的内层：
  // 容器带 pt 时那 12px 会永远隔在吸顶头与滚动口上沿（见 git-view 同款注释）
  return (
    <div ref={scrollerRef} className="h-full overflow-y-auto">
      <div className="p-3">
        <FilesSection
          groups={files}
          focusPath={tab.focus}
          scrollRoot={scrollerRef}
        />
      </div>
    </div>
  );
};

/** 路径归一（分隔符统一、去尾斜杠）：包含关系判定用 */
function normRepoPath(p: string): string {
  return p.replace(/[\\/]+/g, "/").replace(/\/$/, "");
}

/** 多仓库审查：目标仓库从跳转来源收敛（跳转 cwd 精确匹配 > focus 绝对路径
 *  包含 > 共享选中），手动切换写入本地覆盖并同步 Git 标签的共享选中。 */
const MultiRepoReview: FC<{
  repos: GitRepoRef[];
  focusPath?: string;
  preferredRoot?: string;
}> = ({ repos, focusPath, preferredRoot }) => {
  const { projectKey, preferredCwd } = useWorkspaceGitDirs();
  const { active: shared, setActive } = useActiveGitRepo({
    key: projectKey,
    preferredCwd,
    repos,
  });
  // 手动切换的本地覆盖：换定位（focusPath 变化）时清掉，重新按跳转来源收敛
  const [override, setOverride] = useState<string | null>(null);
  useEffect(() => {
    setOverride(null);
  }, [focusPath]);

  const target = useMemo(() => {
    const byRoot = (candidate: string) =>
      repos.find((r) => r.root === candidate);
    if (override) {
      const hit = byRoot(override);
      if (hit) return hit;
    }
    if (preferredRoot) {
      const hit = byRoot(preferredRoot);
      if (hit) return hit;
    }
    if (focusPath && (focusPath.includes("/") || focusPath.includes("\\"))) {
      const f = normRepoPath(focusPath);
      const hit = repos.find((r) => f.startsWith(`${normRepoPath(r.root)}/`));
      if (hit) return hit;
    }
    return shared ?? null;
  }, [repos, override, preferredRoot, focusPath, shared]);

  if (!target)
    return <TabEmpty icon={FileCodeIcon} text="读取 Git 仓库失败，请稍后重试" />;

  return (
    <GitReview
      cwd={target.cwd}
      repoRoot={target.root}
      focusPath={focusPath}
      headerSlot={
        <Select
          value={target.root}
          onValueChange={(v) => {
            if (!v) return;
            setOverride(v);
            setActive(v);
          }}
        >
          <SelectTrigger
            size="sm"
            className="w-auto min-w-[120px] max-w-[16rem] gap-1.5 border-border/60 px-2 text-ui shadow-none"
          >
            {/* Base UI 的 SelectValue 默认回显原始 value，显式渲染仓库名 */}
            <SelectValue>{target.name}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {repos.map((repo) => (
              <SelectItem key={repo.root} value={repo.root}>
                {repo.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
    />
  );
};

const GitTab: FC = () => {
  const workspace = useWorkspace();
  const appMode = useCurrentAppMode();
  const ask = useIsAskMode();
  const gitVisible = appMode === "code" && !ask;
  const { dirs, preferredCwd, projectKey } = useWorkspaceGitDirs();
  const { repos, loading: reposLoading, missing: reposMissing, failed: reposFailed } =
    useGitRepos(gitVisible ? dirs : []);
  // 非编码/问答档不拉完整 status（标签/胶囊都已隐藏）。
  const workspaceGit = useGitStatus(gitVisible ? workspace : null);

  // 扫描未回/失败但 workspace 自身是仓库：退回合成单仓库，保持旧行为。
  const gitRepos = useMemo<GitRepoRef[]>(() => {
    if (repos.length > 0) return repos;
    const status = workspaceGit.status;
    if (!workspace || !status) return [];
    return [repoFromStatus(workspace, status)];
  }, [repos, workspace, workspaceGit.status]);

  const { active, setActive } = useActiveGitRepo({
    key: projectKey,
    preferredCwd,
    repos: gitRepos,
  });
  const activeGit = useGitStatus(gitVisible ? (active?.cwd ?? null) : null);
  // 只要发现任意仓库，workspace 自身缺失就不再是阻断态（项目主目录没了但
  // 附加目录还有仓库时，面板应该照常可用）。
  const missing =
    gitRepos.length > 0
      ? null
      : reposMissing ?? workspaceGit.missing ?? activeGit.missing;

  // 活动标签先渲染一帧时（面板层的自动关闭 effect 还没来得及跑）也绝不让
  // 面板还能检出/提交：非编码/问答档一律只读空态。
  if (!gitVisible)
    return (
      <TabEmpty
        icon={GitBranchIcon}
        text="当前模式不开放 Git 管理（切回编码模式后可用）"
      />
    );

  // 首拉在途优先于 missing：多目录里一个目录缺失、另一个还在扫时，先转圈，
  // 避免先闪一句"工作目录不存在"再出现仓库。
  if (reposLoading && gitRepos.length === 0)
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
        <Loader2Icon className="size-3.5 animate-spin" />
        读取 Git 状态…
      </div>
    );
  // 目录没了和"不是仓库"分开说：后者是正常选择，前者需要用户处理
  if (missing === "cwd")
    return (
      <TabEmpty
        icon={GitBranchIcon}
        text="会话绑定的工作目录不存在（可能已被移动或删除）"
      />
    );
  if (missing === "workspace")
    return (
      <TabEmpty
        icon={GitBranchIcon}
        text="当前 workspace 目录不存在，请重新选择目录"
      />
    );
  // 当前仓库的完整 status 首拉在途：先展示加载态
  if (active && activeGit.loading && !activeGit.status)
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-xs">
        <Loader2Icon className="size-3.5 animate-spin" />
        读取 Git 状态…
      </div>
    );
  // 扫描失败且没有 status 兜底：别把一次 IPC/进程失败说成「不是仓库」
  if (reposFailed && gitRepos.length === 0)
    return (
      <TabEmpty
        icon={GitBranchIcon}
        text="读取 Git 仓库失败，请稍后重试"
      />
    );
  if (!active)
    return (
      <TabEmpty
        icon={GitBranchIcon}
        text="当前工作目录不是 git 仓库,或系统未安装 git"
      />
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <GitRepoStrip
        repos={gitRepos}
        activeRoot={active.root}
        onSelect={setActive}
      />
      <div className="min-h-0 flex-1">
        <GitView
          key={active.root}
          cwd={active.cwd}
          repoName={active.name}
          showRepoName={gitRepos.length === 1}
          onRefreshRepos={() => refreshGitRepoScans(dirs)}
        />
      </div>
    </div>
  );
};

/** 图片标签：用户消息里的图片在本面板内预览（与文件标签共用同一看图器）。
 *  data URL 先转 Blob URL 再挂到 img 上：base64 不驻留 DOM（同消息流口径） */
const ImageTab: FC<{ tab: PanelTab }> = ({ tab }) => {
  const src = useMemo(() => (tab.url ? blobUrlFor(tab.url) : null), [tab.url]);
  if (!src)
    return <TabEmpty icon={ImageIcon} text="图片不可用（会话中未保留该图片）" />;
  return <ZoomableImage src={src} alt={tab.title ?? "图片"} />;
};

/** 按标签类型路由到视图;外层以 tab.id 作 key 重挂载,组件内状态即标签私有 */
export const TabContentView: FC<{ tab: PanelTab }> = ({ tab }) => {
  switch (tab.type) {
    case "activity":
      // bash 工具行定位进活动页的终端小节（展开+滚动到位）
      return <ActivityView focus={tab.focus} />;
    case "review":
      return <ReviewTab tab={tab} />;
    case "artifacts":
      return <ArtifactsTab />;
    case "file":
      return <FileTab tab={tab} />;
    case "image":
      // 消息图片点击唤起（同类型复用，不改动标签集合）
      return <ImageTab tab={tab} />;
    case "explorer":
      return <FileTreeTab />;
    case "shell":
      // 一个标签 = 一个会话（tab.sessionId 绑定 lib/shell store 里的会话）
      return <ShellTab tab={tab} />;
    case "git":
      return <GitTab />;
    case "browser":
      // 浏览器不在本注册表渲染：面板层有常驻的浏览器 pane（agent-panel/index.tsx
      // 直接挂 BrowserView，切标签只隐藏不卸载，保住 <webview> 的页面状态）。
      // 这里留空不返回内容——从别的路径渲染会挂出第二个 webview 争抢 guest。
      return null;
    case "subagent":
      // 一个委派一个 tab（delegationId 绑定 lib/subagent-runs store 条目）
      return <SubagentTab tab={tab} />;
    case "team":
      // 团队盘面（当前会话的 team_snapshot；+ 菜单 / /team 命令唤起）
      return <TeamTab />;
    case "loop":
      // 链路追踪：瀑布/迭代双视图，tab.sessionId 绑定 sidecar 会话（header「更多」唤起）
      return <LoopTab tab={tab} />;
    case "plugin":
      // UI 插件面板：blob iframe + kova-ui-plugin/1 桥（tab.pluginId/panelId 定位）
      return <PluginPanelHost tab={tab} />;
    case "mcp-app":
      // MCP App：与弹窗共用宿主，iframe 撑满面板（tab.mcpApp 是工具结果快照）
      return <McpAppTab tab={tab} />;
    case "side-chat":
      // 划词辅助会话：嵌套 runtime + 独立 composer（tab.parentSessionId/childSessionId）
      return <SideChatTab tab={tab} />;
    case "computer":
      // 电脑控制（M1 只读投屏）：tab.rootId 绑定 desktopCapturer 窗口
      return <ComputerTab tab={tab} />;
    default:
      return null;
  }
};

"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type ReactNode,
} from "react";
import {
  ArrowUpIcon,
  AtSignIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  BugIcon,
  CalendarCheck2Icon,
  CalendarClockIcon,
  ChartColumnIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  Clock3Icon,
  FolderIcon,
  GitBranchIcon,
  InboxIcon,
  LayoutGridIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  MonitorSmartphoneIcon,
  MoonIcon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  PanelRightOpenIcon,
  PaperclipIcon,
  PencilLineIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  SparklesIcon,
  SquarePenIcon,
  SquareTerminalIcon,
  SunIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Segmented } from "@/components/custom-ui/segmented";
import { toast } from "@/components/ui/toast";
import {
  getUiPrefs,
  initUiPrefs,
  setUiPref,
} from "@/lib/settings/ui-prefs";
import { cn } from "@/lib/utils";
import {
  AGENTS,
  HABIT_OUTCOME_LABEL,
  PROJECTS,
  STATUS_LABEL,
  type AgentStatus,
  type ChatBlock,
  type DispatchSession,
  type Habit,
  type MemoryFact,
  type MockAgent,
  type MockProject,
  type PreviewView,
} from "./mock";

/* ------------------------------- 常量与小件 ------------------------------- */

const SCENARIO_OPTIONS: { value: AgentStatus; label: string }[] = [
  { value: "working", label: "工作中" },
  { value: "idle", label: "空闲" },
  { value: "needs-you", label: "待确认" },
];

const STATUS_STYLE: Record<AgentStatus, string> = {
  working:
    "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  idle: "border-border/70 bg-muted/50 text-muted-foreground",
  "needs-you":
    "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
};

const STATUS_DOT: Record<AgentStatus, string> = {
  working: "bg-emerald-500",
  idle: "bg-muted-foreground/40",
  "needs-you": "bg-amber-500",
};

const HABIT_TONE: Record<string, string> = {
  posted:
    "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  quiet: "border-border/70 bg-muted/50 text-muted-foreground",
  failed:
    "border-destructive/25 bg-destructive/10 text-destructive dark:text-destructive",
  never: "border-border/70 bg-muted/50 text-muted-foreground",
};

const SectionLabel: FC<{ children: ReactNode; className?: string }> = ({
  children,
  className,
}) => (
  <div
    className={cn(
      "text-muted-foreground/70 font-mono text-2xs tracking-wider uppercase",
      className,
    )}
  >
    {children}
  </div>
);

const StatusDot: FC<{ status: AgentStatus; pulse?: boolean }> = ({
  status,
  pulse,
}) => (
  <span
    className={cn(
      "size-1.5 shrink-0 rounded-full",
      STATUS_DOT[status],
      pulse && status === "working" && "animate-pulse",
    )}
  />
);

const StatusPill: FC<{ status: AgentStatus; className?: string }> = ({
  status,
  className,
}) => (
  <span
    className={cn(
      "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs font-medium",
      STATUS_STYLE[status],
      className,
    )}
  >
    <StatusDot status={status} pulse />
    {STATUS_LABEL[status]}
  </span>
);

const AgentAvatar: FC<{
  agent: MockAgent;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}> = ({ agent, size = "md", className }) => (
  <span
    aria-hidden
    className={cn(
      "grid shrink-0 place-items-center rounded-xl ring-1",
      agent.tone.avatar,
      agent.tone.ring,
      size === "xs" && "size-5 rounded-md text-xs",
      size === "sm" && "size-7 text-sm",
      size === "md" && "size-8 text-base",
      size === "lg" && "size-11 text-xl",
      className,
    )}
  >
    {agent.emoji}
  </span>
);

const ProjectBadge: FC<{ project: MockProject; compact?: boolean }> = ({
  project,
  compact,
}) => (
  <span
    title={project.name}
    className={cn(
      "inline-flex max-w-[10rem] shrink-0 items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs text-foreground/80",
      compact && "px-1.5",
    )}
  >
    <span
      className={cn(
        "grid size-4 shrink-0 place-items-center rounded text-3xs font-bold",
        project.color,
      )}
    >
      {project.initial}
    </span>
    {!compact && <span className="truncate">{project.name}</span>}
  </span>
);

/* -------------------------------- 侧栏 -------------------------------- */

const TrafficLights: FC = () => (
  <div aria-hidden className="flex items-center gap-1.5 px-1">
    <span className="size-3 rounded-full bg-[#ff5f57]" />
    <span className="size-3 rounded-full bg-[#febc2e]" />
    <span className="size-3 rounded-full bg-[#28c840]" />
  </div>
);

const ProjectChip: FC<{ project: MockProject }> = ({ project }) => (
  <span
    title={project.name}
    className="border-border/60 bg-muted/50 text-foreground/80 inline-flex h-6 max-w-[11rem] shrink-0 items-center gap-1 rounded-full border px-2 text-xs"
  >
    <FolderIcon className="text-muted-foreground size-3 shrink-0" />
    <span className="truncate">{project.name}</span>
  </span>
);

const NAV_ITEMS: { id: string; label: string; icon: FC<{ className?: string }>; kbd?: string }[] = [
  { id: "new", label: "新对话", icon: SquarePenIcon, kbd: "⌘N" },
  { id: "inbox", label: "收件箱", icon: InboxIcon },
  { id: "automation", label: "自动化", icon: CalendarCheck2Icon },
  { id: "connector", label: "插件 / 专家 / 技能", icon: LayoutGridIcon },
  { id: "files", label: "资料库", icon: BookOpenIcon },
];

const MOCK_TASKS = [
  { id: "task-1", title: "重构 Git 面板", meta: "6 分钟前", running: true },
  { id: "task-2", title: "修复分支切换", meta: "2 小时前" },
  { id: "task-3", title: "e2e flaky 复现", meta: "3 小时前" },
  { id: "task-4", title: "发布说明草稿", meta: "昨天" },
  { id: "task-5", title: "整理依赖清单", meta: "昨天" },
  { id: "task-6", title: "CI 通知接入", meta: "3 天前" },
];

const AgentRow: FC<{
  agent: MockAgent;
  active: boolean;
  status: AgentStatus;
  onClick: () => void;
}> = ({ agent, active, status, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    title={`${agent.name} · ${STATUS_LABEL[status]}`}
    className={cn(
      "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-start text-sm transition-colors",
      active
        ? "bg-foreground/[0.06] text-foreground"
        : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground",
    )}
  >
    <AgentAvatar agent={agent} size="xs" />
    <span className="min-w-0 flex-1 truncate">{agent.name}</span>
    {status === "needs-you" ? (
      <span className="bg-amber-500/15 text-amber-700 dark:text-amber-400 rounded px-1 font-mono text-3xs">
        1
      </span>
    ) : null}
    <StatusDot status={status} pulse />
  </button>
);

type SidebarScope = "agents" | "tasks" | "projects";

const SIDEBAR_SCOPES: {
  value: SidebarScope;
  label: string;
  icon: FC<{ className?: string }>;
}[] = [
  { value: "agents", label: "智能体", icon: BotIcon },
  { value: "tasks", label: "任务", icon: MessageSquareIcon },
  { value: "projects", label: "项目", icon: FolderIcon },
];

const ScopeTabs: FC<{
  scope: SidebarScope;
  onChange: (scope: SidebarScope) => void;
}> = ({ scope, onChange }) => (
  <div
    role="tablist"
    aria-label="侧栏列表切换"
    className="border-border/60 bg-muted/30 mb-1 flex items-center gap-0.5 rounded-lg border p-0.5"
  >
    {SIDEBAR_SCOPES.map((item) => {
      const Icon = item.icon;
      const active = item.value === scope;
      return (
        <button
          key={item.value}
          type="button"
          role="tab"
          aria-selected={active}
          onClick={() => onChange(item.value)}
          className={cn(
            "flex h-7 flex-1 items-center justify-center gap-1 rounded-md text-xs font-medium transition-colors",
            active
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Icon className="size-3.5 shrink-0" />
          {item.label}
        </button>
      );
    })}
  </div>
);

const Sidebar: FC<{
  agents: MockAgent[];
  activeId: string;
  statusOf: (agent: MockAgent) => AgentStatus;
  onSelectAgent: (id: string) => void;
  onSelectProject: (name: string) => void;
  onCreateAgent: () => void;
  onOpenSettings: () => void;
  activeAgent: MockAgent;
}> = ({
  agents,
  activeId,
  statusOf,
  onSelectAgent,
  onSelectProject,
  onCreateAgent,
  onOpenSettings,
  activeAgent,
}) => {
  const [scope, setScope] = useState<SidebarScope>("agents");

  useEffect(() => {
    // ?scope=tasks|projects|agents：方便截图 / 分享具体列表
    const params = new URLSearchParams(window.location.search);
    const next = params.get("scope");
    if (next === "agents" || next === "tasks" || next === "projects") {
      setScope(next);
    }
  }, []);

  return (
    <aside className="border-border/60 bg-muted/55 hidden w-[18.25rem] shrink-0 flex-col overflow-hidden border-r min-[900px]:flex">
      <div className="flex h-12 shrink-0 items-center gap-1 px-2">
        <TrafficLights />
        <div className="ml-auto flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title="后退"
            onClick={() => toast.info("原型：后退")}
          >
            <ChevronLeftIcon className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title="前进"
            onClick={() => toast.info("原型：前进")}
          >
            <ChevronRightIcon className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title="搜索"
            onClick={() => toast.info("原型：全局搜索")}
          >
            <SearchIcon className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            title="收起侧栏"
            onClick={() => toast.info("原型：侧栏收起")}
          >
            <PanelLeftIcon className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="shrink-0 px-2">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => toast.info(`原型：打开「${item.label}」`)}
              className="text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground group flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-sm font-medium transition-colors"
            >
              <Icon className="size-4 shrink-0" />
              <span className="truncate">{item.label}</span>
              {item.kbd ? (
                <span className="text-muted-foreground/50 ml-auto font-mono text-2xs">
                  {item.kbd}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2">
        <ScopeTabs scope={scope} onChange={setScope} />

        {scope === "agents" ? (
          <div className="flex flex-col gap-0.5">
            {agents.map((agent) => (
              <AgentRow
                key={agent.id}
                agent={agent}
                active={agent.id === activeId}
                status={statusOf(agent)}
                onClick={() => onSelectAgent(agent.id)}
              />
            ))}
            <button
              type="button"
              onClick={onCreateAgent}
              className="text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground mt-0.5 flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-sm transition-colors"
            >
              <PlusIcon className="size-3.5 shrink-0" />
              新建智能体
            </button>
          </div>
        ) : scope === "tasks" ? (
          <div className="flex flex-col gap-0.5">
            {MOCK_TASKS.map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={() => toast.info(`原型：打开任务「${task.title}」`)}
                className="text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-start text-sm transition-colors"
              >
                <span className="grid size-4 shrink-0 place-items-center">
                  {task.running ? (
                    <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
                  ) : (
                    <MessageSquareIcon className="size-3.5" />
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate">{task.title}</span>
                <span className="text-muted-foreground/50 shrink-0 text-2xs">
                  {task.meta}
                </span>
              </button>
            ))}
            <button
              type="button"
              onClick={() => toast.info("原型：查看更多任务")}
              className="text-muted-foreground/60 hover:bg-foreground/[0.04] hover:text-foreground mt-0.5 flex h-8 w-full items-center rounded-md px-2.5 text-sm transition-colors"
            >
              查看更多（34）
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {Object.values(PROJECTS).map((project) => {
              const authorized = activeAgent.projects.some(
                (item) => item.id === project.id,
              );
              return (
                <button
                  key={project.id}
                  type="button"
                  onClick={() => onSelectProject(project.name)}
                  title={
                    authorized
                      ? `${project.name} · 已在 ${activeAgent.name} 的范围内`
                      : `${project.name} · 未加入 ${activeAgent.name} 的范围内`
                  }
                  className="text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-start text-sm transition-colors"
                >
                  <FolderIcon className="size-4 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  {authorized ? (
                    <CheckIcon className="text-muted-foreground/50 size-3 shrink-0" />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 p-2">
        <Button
          variant="ghost"
          className="text-muted-foreground h-8 flex-1 justify-start gap-2 rounded-md px-2.5 text-sm font-normal"
          onClick={onOpenSettings}
        >
          <Settings2Icon className="size-4" />
          设置
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title="远程"
          onClick={() => toast.info("原型：远程")}
        >
          <MonitorSmartphoneIcon className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title="使用统计"
          onClick={() => toast.info("原型：使用统计")}
        >
          <ChartColumnIcon className="size-4" />
        </Button>
      </div>
    </aside>
  );
};

/* -------------------------------- 顶部 -------------------------------- */

const DevDock: FC<{
  open: boolean;
  scenario: AgentStatus;
  dark: boolean;
  onToggle: () => void;
  onScenario: (value: AgentStatus) => void;
  onToggleDark: () => void;
}> = ({ open, scenario, dark, onToggle, onScenario, onToggleDark }) => (
  <div className="pointer-events-none fixed right-3 bottom-3 z-50 flex flex-col items-end gap-2">
    {open ? (
      <div className="border-border/70 bg-background/95 pointer-events-auto w-64 rounded-xl border p-3 shadow-lg backdrop-blur">
        <div className="flex items-center gap-2">
          <span className="bg-foreground text-background rounded px-1.5 py-0.5 font-mono text-2xs font-semibold tracking-wider uppercase">
            Dev
          </span>
          <span className="text-xs font-medium">常驻智能体</span>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground ml-auto"
            onClick={onToggle}
            title="收起"
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
        <div className="text-muted-foreground mt-3 text-2xs">预览状态</div>
        <div
          role="group"
          aria-label="预览状态"
          className="border-border/60 bg-muted/40 mt-1 flex items-center gap-0.5 rounded-md border p-0.5"
        >
          {SCENARIO_OPTIONS.map((option) => {
            const active = option.value === scenario;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => onScenario(option.value)}
                className={cn(
                  "h-6 flex-1 rounded px-2 text-xs transition-colors",
                  active
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <div className="mt-3 flex items-center justify-between">
          <span className="text-muted-foreground text-2xs">外观</span>
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground"
            onClick={onToggleDark}
            title={dark ? "切到浅色" : "切到深色"}
          >
            {dark ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
          </Button>
        </div>
        <p className="text-muted-foreground/60 mt-2 border-t border-border/50 pt-2 text-2xs leading-4">
          mock 数据，不调用 sidecar。状态只影响预览，不改变真实会话。
        </p>
      </div>
    ) : null}
    <Button
      variant="outline"
      size="xs"
      className="pointer-events-auto bg-background/90 shadow-sm backdrop-blur"
      onClick={onToggle}
      title="预览控制"
    >
      <BugIcon className="size-3.5" />
      Dev
    </Button>
  </div>
);

const AgentHeader: FC<{
  agent: MockAgent;
  status: AgentStatus;
  overviewOpen: boolean;
  onOpenSettings: () => void;
  onToggleOverview: () => void;
}> = ({ agent, status, overviewOpen, onOpenSettings, onToggleOverview }) => (
  <header className="border-border/50 flex h-12 shrink-0 items-center gap-2 border-b px-4">
    <AgentAvatar agent={agent} size="xs" />
    <h1 className="min-w-0 truncate text-sm font-medium">{agent.name}</h1>
    <span className="text-muted-foreground/50 text-xs">·</span>
    <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1.5 text-xs">
      <StatusDot status={status} pulse />
      {STATUS_LABEL[status]}
    </span>
    <div className="hidden items-center gap-1 sm:flex">
      {agent.projects.map((project) => (
        <ProjectChip key={project.id} project={project} />
      ))}
      <span className="border-border/60 bg-muted/50 text-muted-foreground inline-flex h-6 shrink-0 items-center gap-1 rounded-full border px-2 text-xs">
        <GitBranchIcon className="size-3" />
        main
      </span>
    </div>
    <Button
      variant="ghost"
      size="icon-xs"
      className="text-muted-foreground"
      title="更多"
      onClick={onOpenSettings}
    >
      <MoreHorizontalIcon className="size-3.5" />
    </Button>
    <div className="ml-auto flex shrink-0 items-center gap-0.5">
      <Button
        variant="ghost"
        size="icon-xs"
        className="text-muted-foreground"
        title="终端"
        onClick={() => toast.info("原型：终端")}
      >
        <SquareTerminalIcon className="size-3.5" />
      </Button>
      <Button
        variant={overviewOpen ? "secondary" : "ghost"}
        size="icon-xs"
        className="text-muted-foreground"
        title={overviewOpen ? "收起智能体概览" : "打开智能体概览"}
        onClick={onToggleOverview}
      >
        <PanelRightOpenIcon className="size-3.5" />
      </Button>
    </div>
  </header>
);

/** 智能体自己的页签：和顶部 Dev 工具栏的预览控件分开，语义上属于产品 UI。 */
const AgentTabs: FC<{
  agent: MockAgent;
  view: PreviewView;
  onChange: (view: PreviewView) => void;
}> = ({ agent, view, onChange }) => {
  const tabs: { value: PreviewView; label: string; icon: FC<{ className?: string }>; count?: number }[] = [
    { value: "chat", label: "对话", icon: MessageSquareIcon },
    { value: "memory", label: "记忆", icon: BrainIcon, count: agent.memoryFacts.length },
    { value: "habits", label: "习惯", icon: CalendarClockIcon, count: agent.habits.length },
    { value: "settings", label: "设置", icon: Settings2Icon },
  ];

  return (
    <div className="border-border/60 flex h-11 shrink-0 items-stretch overflow-x-auto border-b px-4">
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const active = tab.value === view;
        return (
          <button
            key={tab.value}
            type="button"
            onClick={() => onChange(tab.value)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative -mb-px flex h-11 shrink-0 items-center gap-1.5 border-b-2 px-3 text-xs transition-colors",
              active
                ? "border-foreground text-foreground"
                : "text-muted-foreground hover:text-foreground border-transparent",
            )}
          >
            <Icon className="size-3.5" />
            {tab.label}
            {tab.count !== undefined ? (
              <span
                className={cn(
                  "rounded px-1 font-mono text-3xs tabular-nums",
                  active
                    ? "bg-muted text-muted-foreground"
                    : "bg-muted/60 text-muted-foreground/70",
                )}
              >
                {tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
      <span className="text-muted-foreground/50 ml-auto hidden shrink-0 items-center pl-3 text-2xs lg:flex">
        常驻体自己的视图
      </span>
    </div>
  );
};

/* ------------------------------- 对话块 ------------------------------- */

const AssistantLine: FC<{ children: ReactNode }> = ({ children }) => (
  <div className="text-[15px] leading-6">{children}</div>
);

const DispatchCard: FC<{
  block: Extract<ChatBlock, { kind: "dispatch" }>;
  scenario: AgentStatus;
  onOpen: (session: DispatchSession) => void;
}> = ({ block, scenario, onOpen }) => {
  const sessions = block.sessions.map((session) =>
    scenario === "idle" && session.status === "running"
      ? { ...session, status: "done" as const, meta: "完成 · 5m 02s" }
      : session,
  );
  const done = sessions.filter((session) => session.status === "done").length;

  return (
    <div className="border-border/70 bg-card overflow-hidden rounded-xl border">
      <div className="border-border/60 flex items-center gap-2 border-b px-4 py-2.5">
        <ZapIcon className="text-primary size-3.5 shrink-0" />
        <span className="text-sm font-medium">{block.title}</span>
        <span className="text-muted-foreground ml-auto font-mono text-2xs tabular-nums">
          {done}/{sessions.length} 完成
        </span>
      </div>
      <div className="divide-border/50 divide-y">
        {sessions.map((session) => (
          <div key={session.id} className="flex items-center gap-3 px-4 py-2.5">
            <span className="grid size-6 shrink-0 place-items-center">
              {session.status === "running" ? (
                <LoaderCircleIcon className="text-primary size-3.5 animate-spin" />
              ) : session.status === "done" ? (
                <CircleCheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <CircleAlertIcon className="text-destructive size-3.5" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{session.title}</p>
              <p className="text-muted-foreground truncate text-xs">
                {session.project} · {session.detail}
              </p>
            </div>
            <span
              className={cn(
                "hidden shrink-0 font-mono text-2xs sm:inline",
                session.status === "running"
                  ? "text-primary"
                  : "text-muted-foreground",
              )}
            >
              {session.meta}
            </span>
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              onClick={() => onOpen(session)}
            >
              打开
            </Button>
          </div>
        ))}
      </div>
      {block.note ? (
        <p className="text-muted-foreground border-border/60 border-t px-4 py-2 text-xs">
          {block.note}
        </p>
      ) : null}
    </div>
  );
};

const HabitPost: FC<{ block: Extract<ChatBlock, { kind: "habit" }> }> = ({
  block,
}) => (
  <div
    className={cn(
      "rounded-xl border p-4",
      block.outcome === "quiet"
        ? "border-border/60 bg-muted/30"
        : "border-border/70 bg-muted/40",
    )}
  >
    <div className="flex items-center gap-2">
      <SparklesIcon className="text-muted-foreground size-3.5 shrink-0" />
      <span className="text-muted-foreground text-xs">
        习惯 · {block.name}
      </span>
      <span className="text-muted-foreground/60 ml-auto font-mono text-2xs">
        {block.at}
      </span>
      {block.outcome === "quiet" ? (
        <span className="border-border/70 text-muted-foreground rounded-full border px-1.5 text-3xs">
          静默
        </span>
      ) : null}
    </div>
    <p
      className={cn(
        "mt-2 text-sm leading-6",
        block.outcome === "quiet" && "text-muted-foreground",
      )}
    >
      {block.text}
    </p>
  </div>
);

const CompletionCard: FC<{
  block: Extract<ChatBlock, { kind: "completion" }>;
  onOpen: () => void;
}> = ({ block, onOpen }) => (
  <div className="border-border/70 bg-card rounded-xl border p-4">
    <div className="flex items-center gap-2">
      {block.status === "done" ? (
        <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <CircleAlertIcon className="text-destructive size-4 shrink-0" />
      )}
      <span className="text-sm font-medium">会话完成 · {block.title}</span>
      <span className="text-muted-foreground ml-auto font-mono text-2xs">
        {block.duration}
      </span>
    </div>
    <p className="text-muted-foreground mt-2 text-sm leading-6">{block.text}</p>
    <div className="mt-3 flex items-center gap-2">
      <Button variant="outline" size="xs" onClick={onOpen}>
        查看结果
      </Button>
      <span className="text-muted-foreground/60 text-2xs">
        报告已回到这个常驻会话
      </span>
    </div>
  </div>
);

const ArtifactCard: FC<{
  block: Extract<ChatBlock, { kind: "artifact" }>;
  onOpen: () => void;
}> = ({ block, onOpen }) => (
  <button
    type="button"
    onClick={onOpen}
    className="border-border/70 bg-card hover:bg-muted/30 flex w-full items-start gap-3 rounded-xl border p-4 text-start transition-colors"
  >
    <span className="bg-muted text-muted-foreground grid size-8 shrink-0 place-items-center rounded-lg">
      <MessageSquareIcon className="size-4" />
    </span>
    <span className="min-w-0 flex-1">
      <span className="flex items-center gap-2">
        <span className="truncate text-sm font-medium">{block.title}</span>
        <span className="text-muted-foreground/60 ml-auto font-mono text-2xs">
          {block.meta}
        </span>
      </span>
      <span className="text-muted-foreground mt-1 block text-sm leading-6">
        {block.text}
      </span>
    </span>
    <ChevronRightIcon className="text-muted-foreground/60 mt-1 size-4 shrink-0" />
  </button>
);

const ApprovalCard: FC<{
  block: Extract<ChatBlock, { kind: "approval" }>;
  onDecide: (decision: "allow" | "deny") => void;
}> = ({ block, onDecide }) => (
  <div className="border-amber-500/30 bg-amber-500/5 rounded-xl border p-4 dark:bg-amber-500/10">
    <div className="flex items-center gap-2">
      <CircleAlertIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <span className="text-sm font-medium">需要你确认</span>
      <span className="text-muted-foreground/60 ml-auto font-mono text-2xs">
        {block.detail}
      </span>
    </div>
    <p className="mt-2 text-sm font-medium">{block.title}</p>
    <p className="text-muted-foreground mt-1 text-sm leading-6">{block.text}</p>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <Button size="xs" onClick={() => onDecide("allow")}>
        允许一次
      </Button>
      <Button variant="outline" size="xs" onClick={() => onDecide("deny")}>
        拒绝
      </Button>
      <Button variant="ghost" size="xs" onClick={() => onDecide("deny")}>
        先看看
      </Button>
    </div>
  </div>
);

const ChatView: FC<{
  agent: MockAgent;
  blocks: ChatBlock[];
  scenario: AgentStatus;
  onOpenSession: (session: DispatchSession) => void;
  onOpenArtifact: () => void;
  onDecide: (decision: "allow" | "deny") => void;
}> = ({ agent, blocks, scenario, onOpenSession, onOpenArtifact, onDecide }) => (
  <div className="mx-auto w-full max-w-[52.5rem] px-4 pt-4">
    <div className="flex flex-col gap-6">
      {blocks.map((block) => {
        if (block.kind === "approval" && scenario !== "needs-you")
          return null;
        switch (block.kind) {
          case "user":
            return (
              <div key={block.id} className="flex justify-end">
                <div className="bg-muted text-foreground max-w-[82%] rounded-xl rounded-br-sm px-4 py-2 text-[15px] leading-6">
                  {block.text}
                </div>
              </div>
            );
          case "assistant":
            return (
              <AssistantLine key={block.id}>
                <p>{block.text}</p>
                {block.bullets ? (
                  <ul className="text-muted-foreground mt-2 list-disc space-y-1 pl-5">
                    {block.bullets.map((bullet) => (
                      <li key={bullet}>{bullet}</li>
                    ))}
                  </ul>
                ) : null}
              </AssistantLine>
            );
          case "dispatch":
            return (
              <DispatchCard
                key={block.id}
                block={block}
                scenario={scenario}
                onOpen={onOpenSession}
              />
            );
          case "habit":
            return <HabitPost key={block.id} block={block} />;
          case "completion":
            return (
              <CompletionCard
                key={block.id}
                block={block}
                onOpen={() => onOpenSession({
                  id: block.id,
                  title: block.title,
                  project: agent.projects[0]?.name ?? "workspace",
                  status: block.status === "done" ? "done" : "failed",
                  meta: block.duration,
                  detail: "常驻会话的结果卡",
                })}
              />
            );
          case "artifact":
            return (
              <ArtifactCard
                key={block.id}
                block={block}
                onOpen={onOpenArtifact}
              />
            );
          case "approval":
            return (
              <ApprovalCard
                key={block.id}
                block={block}
                onDecide={onDecide}
              />
            );
          default:
            return null;
        }
      })}
    </div>
  </div>
);

const Composer: FC<{
  agent: MockAgent;
  draft: string;
  onDraft: (value: string) => void;
  onSend: () => void;
}> = ({ agent, draft, onDraft, onSend }) => (
  <div className="mx-auto w-full max-w-[52.5rem] px-2">
    <div className="border-border bg-background overflow-hidden rounded-xl border p-2 shadow-[0_0_8px_rgb(0_0_0/0.05)]">
      <Textarea
        value={draft}
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            onSend();
          }
        }}
        placeholder={`给 ${agent.name} 发消息…  @ 引用项目，/ 打开习惯`}
        rows={2}
        className="min-h-14 resize-none border-0 bg-transparent px-2 py-1 text-[15px] leading-6 shadow-none focus-visible:bg-transparent focus-visible:ring-0"
      />
      <div className="flex items-center gap-1.5 px-1 pb-0.5">
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          title="添加文件"
          onClick={() => toast.info("原型：添加文件")}
        >
          <PlusIcon className="size-3.5" />
        </Button>
        <span className="text-muted-foreground inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs">
          <PencilLineIcon className="size-3.5" />
          自动编辑
        </span>
        <span className="bg-border/60 mx-0.5 h-4 w-px" />
        <span className="text-muted-foreground inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs">
          <AtSignIcon className="size-3.5" />
          引用
        </span>
        <button
          type="button"
          onClick={() => toast.info("原型：切换模型")}
          className="text-muted-foreground hover:text-foreground ml-auto inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs transition-colors"
        >
          {agent.model}
          <ChevronDownIcon className="size-3" />
        </button>
        <Button
          size="icon-sm"
          className="size-7 rounded-full"
          title="发送"
          onClick={onSend}
        >
          <ArrowUpIcon className="size-4" />
        </Button>
      </div>
    </div>
  </div>
);

/* -------------------------------- 记忆 -------------------------------- */

const MemoryView: FC<{
  agent: MockAgent;
  query: string;
  filter: "all" | "active" | "struck";
  onQuery: (value: string) => void;
  onFilter: (value: "all" | "active" | "struck") => void;
  onAdd: () => void;
}> = ({ agent, query, filter, onQuery, onFilter, onAdd }) => {
  const needle = query.trim().toLowerCase();
  const facts = useMemo(
    () =>
      agent.memoryFacts.filter((fact) => {
        if (filter === "active" && fact.struck) return false;
        if (filter === "struck" && !fact.struck) return false;
        if (!needle) return true;
        return (
          fact.text.toLowerCase().includes(needle) ||
          fact.tags.some((tag) => tag.toLowerCase().includes(needle)) ||
          fact.date.includes(needle)
        );
      }),
    [agent.memoryFacts, filter, needle],
  );

  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">记忆</h2>
          <p className="text-muted-foreground mt-1 text-sm">
            条目化事实，只注入前 200 行 / 24KB；主题笔记按需检索。
          </p>
        </div>
        <Button size="sm" onClick={onAdd}>
          <PlusIcon className="size-3.5" />
          新增条目
        </Button>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <SearchIcon className="text-muted-foreground absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
          <Input
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder="搜索事实、标签或日期"
            className="h-8 pl-8 text-sm"
          />
        </div>
        <Segmented
          value={filter}
          options={[
            { value: "all", label: "全部" },
            { value: "active", label: "有效" },
            { value: "struck", label: "已取代" },
          ]}
          onChange={onFilter}
          ariaLabel="记忆筛选"
        />
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <section className="border-border/70 bg-card overflow-hidden rounded-xl border">
          {facts.length ? (
            facts.map((fact) => (
              <MemoryRow key={fact.id} fact={fact} />
            ))
          ) : (
            <div className="text-muted-foreground grid place-items-center px-6 py-16 text-sm">
              没有匹配的记忆。
            </div>
          )}
        </section>

        <aside className="space-y-4">
          <div className="border-border/70 bg-card rounded-xl border p-4">
            <div className="flex items-center justify-between">
              <SectionLabel>注入预算</SectionLabel>
              <span className="text-muted-foreground font-mono text-2xs">
                42%
              </span>
            </div>
            <div className="bg-muted mt-3 h-1.5 overflow-hidden rounded-full">
              <div className="bg-primary h-full w-[42%] rounded-full" />
            </div>
            <p className="text-muted-foreground mt-2 text-xs leading-5">
              6 条事实 / 4 个主题文件。超出预算的旧条目会搬到 archive，只参与检索。
            </p>
          </div>

          <div className="border-border/70 bg-card rounded-xl border p-4">
            <div className="flex items-center justify-between">
              <SectionLabel>主题文件</SectionLabel>
              <span className="text-muted-foreground font-mono text-2xs">
                {agent.memoryTopics.length}
              </span>
            </div>
            <div className="mt-2 flex flex-col">
              {agent.memoryTopics.map((topic) => (
                <button
                  key={topic.name}
                  type="button"
                  onClick={() => toast.info(`原型：打开主题「${topic.name}」`)}
                  className="hover:bg-muted/60 -mx-1 flex items-center gap-2 rounded-md px-1 py-1.5 text-start transition-colors"
                >
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {topic.name}
                  </span>
                  <span className="text-muted-foreground/60 shrink-0 font-mono text-2xs">
                    {topic.lines} 行
                  </span>
                  <ChevronRightIcon className="text-muted-foreground/40 size-3 shrink-0" />
                </button>
              ))}
            </div>
          </div>

          <p className="text-muted-foreground/60 px-1 text-2xs leading-5">
            记忆只经 `agent_memory_*` 写入；直接编辑记忆文件会被工具门控拒绝。
          </p>
        </aside>
      </div>
    </div>
  );
};

const MemoryRow: FC<{ fact: MemoryFact }> = ({ fact }) => (
  <div className="border-border/60 flex gap-3 border-b px-4 py-3 last:border-b-0">
    <span className="text-muted-foreground/70 w-[5.5rem] shrink-0 pt-0.5 font-mono text-2xs">
      {fact.date}
    </span>
    <div className="min-w-0 flex-1">
      <p
        className={cn(
          "text-sm leading-6",
          fact.struck && "text-muted-foreground line-through",
        )}
      >
        {fact.text}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {fact.tags.map((tag) => (
          <span
            key={tag}
            className="border-border/60 bg-muted/40 text-muted-foreground rounded-full border px-1.5 text-3xs"
          >
            {tag}
          </span>
        ))}
        {fact.until ? (
          <span className="text-amber-700 dark:text-amber-400 rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 text-3xs">
            至 {fact.until}
          </span>
        ) : null}
        {fact.struck ? (
          <span className="text-muted-foreground/60 text-3xs">已被取代</span>
        ) : null}
      </div>
    </div>
  </div>
);

/* -------------------------------- 习惯 -------------------------------- */

const HabitRow: FC<{
  habit: Habit;
  enabled: boolean;
  onToggle: () => void;
  onRun: () => void;
}> = ({ habit, enabled, onToggle, onRun }) => (
  <div className="border-border/70 bg-card rounded-xl border p-4">
    <div className="flex items-start gap-3">
      <span
        className={cn(
          "mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg",
          habit.outcome === "failed"
            ? "bg-destructive/10 text-destructive"
            : "bg-muted text-muted-foreground",
        )}
      >
        <CalendarClockIcon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-medium">{habit.name}</h3>
          <span
            className={cn(
              "rounded-full border px-1.5 text-3xs",
              HABIT_TONE[habit.outcome],
            )}
          >
            {HABIT_OUTCOME_LABEL[habit.outcome]}
          </span>
          {!enabled ? (
            <span className="text-muted-foreground/60 text-3xs">已停用</span>
          ) : null}
        </div>
        <p className="text-muted-foreground mt-1 text-xs">
          {habit.schedule} · 上次 {habit.last} · 下次 {habit.next}
        </p>
        {habit.error ? (
          <p className="text-destructive mt-1.5 text-xs">{habit.error}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          variant="ghost"
          size="xs"
          className="text-muted-foreground"
          onClick={onRun}
        >
          <PlayIcon className="size-3" />
          运行
        </Button>
        <Switch checked={enabled} onCheckedChange={onToggle} size="sm" />
      </div>
    </div>
  </div>
);

const HabitsView: FC<{
  agent: MockAgent;
  enabledOf: (habit: Habit) => boolean;
  onToggle: (habit: Habit) => void;
  onRun: (habit: Habit) => void;
  onCreate: () => void;
}> = ({ agent, enabledOf, onToggle, onRun, onCreate }) => {
  const today = agent.habits.filter((habit) => habit.enabled).slice(0, 4);
  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">习惯</h2>
          <p className="text-muted-foreground mt-1 text-sm">
            到点在隐藏会话里跑；只有值得说的才回到这个聊天。
          </p>
        </div>
        <Button size="sm" onClick={onCreate}>
          <PlusIcon className="size-3.5" />
          新增习惯
        </Button>
      </div>

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="space-y-3">
          {agent.habits.map((habit) => (
            <HabitRow
              key={habit.id}
              habit={habit}
              enabled={enabledOf(habit)}
              onToggle={() => onToggle(habit)}
              onRun={() => onRun(habit)}
            />
          ))}
        </div>

        <aside className="space-y-4">
          <div className="border-border/70 bg-card rounded-xl border p-4">
            <SectionLabel>今天</SectionLabel>
            <div className="mt-3 space-y-3">
              {today.map((habit) => (
                <div key={habit.id} className="flex gap-2.5">
                  <span className="text-muted-foreground/60 w-9 shrink-0 pt-0.5 font-mono text-2xs">
                    {habit.schedule.includes("08:00")
                      ? "08:00"
                      : habit.schedule.includes("09:30")
                        ? "09:30"
                        : "—"}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs">{habit.name}</span>
                    <span className="text-muted-foreground/60 block truncate text-2xs">
                      {HABIT_OUTCOME_LABEL[habit.outcome]} · {habit.last}
                    </span>
                  </span>
                </div>
              ))}
              {!today.length ? (
                <p className="text-muted-foreground text-xs">
                  今天没有启用的习惯。
                </p>
              ) : null}
            </div>
          </div>

          <div className="border-border/70 bg-muted/30 rounded-xl border p-4">
            <div className="flex items-center gap-2">
              <Clock3Icon className="text-muted-foreground size-3.5" />
              <SectionLabel>运行规则</SectionLabel>
            </div>
            <p className="text-muted-foreground mt-2 text-xs leading-5">
              默认只读；要写工作区需在设置里显式提档。错过超过 2 小时不补跑；
              同一习惯同时只跑一次。
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
};

/* -------------------------------- 设置 -------------------------------- */

const SettingCard: FC<{ title: string; children: ReactNode; className?: string }> = ({
  title,
  children,
  className,
}) => (
  <section
    className={cn("border-border/70 bg-card rounded-xl border p-4", className)}
  >
    <SectionLabel>{title}</SectionLabel>
    <div className="mt-3">{children}</div>
  </section>
);

const SettingsView: FC<{
  agent: MockAgent;
  onSave: () => void;
  onProject: () => void;
  onArchive: () => void;
}> = ({ agent, onSave, onProject, onArchive }) => (
  <div className="mx-auto w-full max-w-4xl px-6 py-6">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 className="text-base font-semibold">智能体设置</h2>
        <p className="text-muted-foreground mt-1 text-sm">
          身份、项目范围和权限都在这里；SOUL 也可由 agent 在明确要求时自改。
        </p>
      </div>
      <Button size="sm" onClick={onSave}>
        <CheckIcon className="size-3.5" />
        保存
      </Button>
    </div>

    <div className="mt-5 grid gap-5 lg:grid-cols-2">
      <div className="space-y-4">
        <SettingCard title="身份">
          <div className="flex items-start gap-3">
            <AgentAvatar agent={agent} size="lg" />
            <div className="min-w-0 flex-1 space-y-2">
              <Input
                key={`${agent.id}-name`}
                defaultValue={agent.name}
                aria-label="智能体名字"
                className="h-8 text-sm"
              />
              <Textarea
                key={`${agent.id}-tagline`}
                defaultValue={agent.tagline}
                rows={2}
                aria-label="智能体描述"
                className="min-h-[52px] resize-none text-sm"
              />
            </div>
          </div>
        </SettingCard>

        <SettingCard title="项目范围">
          <div className="flex flex-col gap-1">
            {agent.projects.map((project) => (
              <div
                key={project.id}
                className="hover:bg-muted/40 flex items-center gap-2 rounded-lg px-1.5 py-1.5"
              >
                <ProjectBadge project={project} />
                <span className="text-muted-foreground/60 ml-auto font-mono text-2xs">
                  可读可写
                </span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground"
                  title="移除项目"
                  onClick={() => toast.info(`原型：移除 ${project.name}`)}
                >
                  <XIcon className="size-3" />
                </Button>
              </div>
            ))}
            <button
              type="button"
              onClick={onProject}
              className="text-muted-foreground hover:bg-muted/60 hover:text-foreground mt-1 flex h-8 items-center gap-2 rounded-lg px-2 text-xs transition-colors"
            >
              <PlusIcon className="size-3.5" />
              添加项目
            </button>
          </div>
        </SettingCard>

        <SettingCard title="模型与权限">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm">默认模型</span>
              <span className="text-muted-foreground rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs">
                {agent.model}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm">习惯权限</span>
              <span className="text-muted-foreground rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs">
                只读
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm">派发并发</span>
              <span className="text-muted-foreground font-mono text-xs">4 个会话</span>
            </div>
            <p className="text-muted-foreground/60 text-2xs leading-5">
              agent 不能自行把习惯提到“完全”；提档需要你在这里操作。
            </p>
          </div>
        </SettingCard>
      </div>

      <div className="space-y-4">
        <SettingCard title="SOUL.md">
          <Textarea
            key={`${agent.id}-soul`}
            defaultValue={agent.soul}
            rows={12}
            aria-label="SOUL.md"
            className="min-h-[240px] resize-y font-mono text-xs leading-5"
          />
          <div className="text-muted-foreground/60 mt-2 flex items-center gap-2 text-2xs">
            <span className="font-mono">sha256:7c1e…9a2</span>
            <span>·</span>
            <span>只在明确要求时由 agent 走 CAS 修改</span>
          </div>
        </SettingCard>

        <SettingCard title="身份文件">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">MEMORY.md</span>
              <span className="text-muted-foreground/60 font-mono">42%</span>
            </div>
            <div className="bg-muted h-1.5 overflow-hidden rounded-full">
              <div className="bg-primary h-full w-[42%] rounded-full" />
            </div>
            <div className="text-muted-foreground/60 flex items-center justify-between pt-1 text-2xs">
              <span>habits.json</span>
              <span>{agent.habits.length} 条</span>
            </div>
            <div className="text-muted-foreground/60 flex items-center justify-between text-2xs">
              <span>state.json</span>
              <span>sessionId 已绑定</span>
            </div>
          </div>
        </SettingCard>

        <SettingCard title="危险区">
          <p className="text-muted-foreground text-xs leading-5">
            删除会先停掉习惯与派发，再归档常驻会话；记忆目录保留，需要单独清理。
          </p>
          <div className="mt-3 flex gap-2">
            <Button variant="outline" size="xs" onClick={onArchive}>
              归档会话
            </Button>
            <Button variant="destructive" size="xs" onClick={onArchive}>
              删除智能体
            </Button>
          </div>
        </SettingCard>
      </div>
    </div>
  </div>
);

/* ------------------------------- 右侧概览 ------------------------------- */

const Stat: FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="bg-muted/30 rounded-lg px-2.5 py-2">
    <div className="text-foreground font-mono text-sm tabular-nums">{value}</div>
    <div className="text-muted-foreground/60 mt-0.5 text-2xs">{label}</div>
  </div>
);

const ActivityIcon: FC<{ kind: MockAgent["activityList"][number]["kind"] }> = ({
  kind,
}) => {
  const className = "size-3.5 shrink-0";
  switch (kind) {
    case "dispatch":
      return <ZapIcon className={cn(className, "text-primary")} />;
    case "habit":
      return <CalendarClockIcon className={className} />;
    case "memory":
      return <BrainIcon className={className} />;
    default:
      return <MessageSquareIcon className={className} />;
  }
};

const OverviewPanel: FC<{
  agent: MockAgent;
  status: AgentStatus;
  activity: string;
  onOpenMemory: () => void;
  onOpenHabits: () => void;
  onRunHabit: (habit: Habit) => void;
}> = ({ agent, status, activity, onOpenMemory, onOpenHabits, onRunHabit }) => {
  const next = agent.habits.find((habit) => habit.enabled);
  return (
    <aside className="border-border/60 hidden w-80 shrink-0 flex-col border-l xl:flex">
      <div className="flex h-12 shrink-0 items-center gap-2 px-4">
        <SectionLabel>概览</SectionLabel>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground ml-auto"
          title="更多"
          onClick={() => toast.info("原型：概览菜单")}
        >
          <MoreHorizontalIcon className="size-3.5" />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        <div className="border-border/70 bg-card rounded-xl border p-4">
          <div className="flex items-center gap-2">
            <StatusPill status={status} />
            <span className="text-muted-foreground ml-auto font-mono text-2xs">
              {agent.lastActive}
            </span>
          </div>
          <p className="text-foreground/85 mt-2.5 text-sm leading-6">
            {activity}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Stat label="记忆" value={`${agent.memoryFacts.length} 条`} />
            <Stat label="习惯" value={`${agent.habits.length} 个`} />
          </div>
        </div>

        <div className="mt-5 flex items-center justify-between">
          <SectionLabel>项目范围</SectionLabel>
          <span className="text-muted-foreground/60 font-mono text-2xs">
            {agent.projects.length}
          </span>
        </div>
        <div className="mt-2 flex flex-col gap-1">
          {agent.projects.map((project) => (
            <button
              key={project.id}
              type="button"
              onClick={() => toast.info(`原型：查看 ${project.name}`)}
              className="hover:bg-muted/60 flex items-center gap-2 rounded-lg px-1.5 py-1.5 text-start transition-colors"
            >
              <ProjectBadge project={project} />
              <span className="text-muted-foreground/60 ml-auto text-3xs">
                已授权
              </span>
            </button>
          ))}
        </div>

        <div className="mt-5 flex items-center justify-between">
          <SectionLabel>最近活动</SectionLabel>
          <span className="text-muted-foreground/60 font-mono text-2xs">
            {agent.activityList.length}
          </span>
        </div>
        <div className="mt-2 flex flex-col">
          {agent.activityList.map((item) => (
            <div
              key={item.id}
              className="border-border/50 flex items-center gap-2 border-b py-2 last:border-b-0"
            >
              <ActivityIcon kind={item.kind} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs">{item.title}</span>
                <span className="text-muted-foreground/60 block truncate text-2xs">
                  {item.meta}
                </span>
              </span>
            </div>
          ))}
        </div>

        <div className="mt-5 flex items-center justify-between">
          <SectionLabel>记忆摘要</SectionLabel>
          <button
            type="button"
            onClick={onOpenMemory}
            className="text-muted-foreground hover:text-foreground text-2xs"
          >
            查看全部
          </button>
        </div>
        <div className="mt-2 space-y-2">
          {agent.memoryFacts.slice(0, 3).map((fact) => (
            <div
              key={fact.id}
              className="border-border/50 border-b pb-2 last:border-b-0 last:pb-0"
            >
              <p className="line-clamp-2 text-xs leading-5">{fact.text}</p>
              <p className="text-muted-foreground/60 mt-1 font-mono text-3xs">
                {fact.date} · {fact.tags.join(" / ")}
              </p>
            </div>
          ))}
        </div>

        <div className="mt-5 flex items-center justify-between">
          <SectionLabel>下一个习惯</SectionLabel>
          <button
            type="button"
            onClick={onOpenHabits}
            className="text-muted-foreground hover:text-foreground text-2xs"
          >
            管理
          </button>
        </div>
        {next ? (
          <div className="border-border/70 bg-muted/30 mt-2 rounded-lg border p-3">
            <div className="flex items-center gap-2">
              <CalendarClockIcon className="text-muted-foreground size-3.5" />
              <span className="min-w-0 flex-1 truncate text-xs">{next.name}</span>
              <span className="text-muted-foreground/60 font-mono text-2xs">
                {next.next}
              </span>
            </div>
            <div className="mt-2 flex items-center justify-between">
              <span className="text-muted-foreground/60 text-2xs">
                {HABIT_OUTCOME_LABEL[next.outcome]} · {next.last}
              </span>
              <Button variant="ghost" size="xs" onClick={() => onRunHabit(next)}>
                <PlayIcon className="size-3" />
                运行
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-muted-foreground mt-2 text-xs">没有启用的习惯。</p>
        )}
      </div>
    </aside>
  );
};

/* -------------------------------- 主组件 -------------------------------- */

export function ResidentAgentPreview() {
  const [agentId, setAgentId] = useState(AGENTS[0].id);
  const [scenario, setScenario] = useState<AgentStatus>(AGENTS[0].status);
  const [view, setView] = useState<PreviewView>("chat");
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [devOpen, setDevOpen] = useState(false);
  const [dark, setDark] = useState(false);
  const [draft, setDraft] = useState("");
  const [extraBlocks, setExtraBlocks] = useState<Record<string, ChatBlock[]>>(
    {},
  );
  const [habitOverrides, setHabitOverrides] = useState<Record<string, boolean>>(
    {},
  );
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memoryFilter, setMemoryFilter] = useState<"all" | "active" | "struck">(
    "all",
  );
  const scrollRef = useRef<HTMLDivElement>(null);

  const active = AGENTS.find((agent) => agent.id === agentId) ?? AGENTS[0];
  const extra = extraBlocks[active.id] ?? [];
  const blocks = [...active.blocks, ...extra];
  const statusOf = (agent: MockAgent) =>
    agent.id === active.id ? scenario : agent.status;
  const activity =
    scenario === "idle"
      ? "空闲"
      : scenario === "needs-you"
        ? active.activity
        : active.status === "working"
          ? active.activity
          : "正在处理当前任务";

  useEffect(() => {
    // 和应用自己的主题链路一致；离开时还原，避免一次预览改掉全局外观。
    initUiPrefs();
    setDark(document.documentElement.classList.contains("dark"));
    const initialTheme = getUiPrefs().theme;
    return () => {
      setUiPref("theme", initialTheme);
    };
  }, []);

  useEffect(() => {
    // 方便截图 / 分享具体视图：?agent=research-bot&view=memory&state=needs-you
    const params = new URLSearchParams(window.location.search);
    const agent = params.get("agent");
    if (agent && AGENTS.some((item) => item.id === agent)) {
      setAgentId(agent);
    }
    const nextView = params.get("view");
    if (
      nextView === "chat" ||
      nextView === "memory" ||
      nextView === "habits" ||
      nextView === "settings"
    ) {
      setView(nextView);
    }
    const nextState = params.get("state");
    if (
      nextState === "working" ||
      nextState === "idle" ||
      nextState === "needs-you"
    ) {
      setScenario(nextState);
    }
    if (params.get("panel") === "1") {
      setOverviewOpen(true);
    }
    if (params.get("dev") === "1") {
      setDevOpen(true);
    }
  }, []);

  useEffect(() => {
    if (view !== "chat") return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view, blocks.length]);

  const selectAgent = (id: string) => {
    const next = AGENTS.find((agent) => agent.id === id);
    if (!next) return;
    setAgentId(id);
    setScenario(next.status);
    setDraft("");
    toast.info(`原型：切换到「${next.name}」`);
  };

  const send = () => {
    const text = draft.trim();
    if (!text) {
      toast.info("先写点什么，再发送");
      return;
    }
    const id = `local-${Date.now()}`;
    const project = active.projects[0]?.name ?? "workspace";
    const next: ChatBlock[] = [
      { id: `${id}-u`, kind: "user", text },
      {
        id: `${id}-a`,
        kind: "assistant",
        text: "收到。我先确认范围，再开一个项目会话去查；有结果我回这里。",
      },
      {
        id: `${id}-d`,
        kind: "dispatch",
        title: "已启动 1 个会话",
        note: "完成后我会把结论带回来；你也可以直接打开那个会话旁观。",
        sessions: [
          {
            id: `${id}-s`,
            title: text.length > 24 ? `${text.slice(0, 24)}…` : text,
            project,
            status: "running",
            meta: "刚刚启动",
            detail: `${active.model} · ${project}`,
          },
        ],
      },
    ];
    setExtraBlocks((prev) => ({
      ...prev,
      [active.id]: [...(prev[active.id] ?? []), ...next],
    }));
    setDraft("");
    setScenario("working");
    setView("chat");
    toast.success("原型：已启动一个项目会话");
  };

  const isHabitOn = (habit: Habit) =>
    habitOverrides[habit.id] ?? habit.enabled;

  const toggleHabit = (habit: Habit) => {
    const next = !isHabitOn(habit);
    setHabitOverrides((prev) => ({ ...prev, [habit.id]: next }));
    toast.info(`原型：${next ? "启用" : "停用"}「${habit.name}」`);
  };

  const runHabit = (habit: Habit) => {
    const id = `habit-${Date.now()}`;
    setExtraBlocks((prev) => ({
      ...prev,
      [active.id]: [
        ...(prev[active.id] ?? []),
        {
          id,
          kind: "habit",
          name: habit.name,
          at: "刚刚",
          outcome: "posted",
          text: `「${habit.name}」的原型运行结果：没有发现需要改动的事，留了一条记忆。`,
        },
      ],
    }));
    setScenario("working");
    setView("chat");
    toast.success(`原型：已触发「${habit.name}」`);
  };

  const openSettings = () => setView("settings");

  return (
    <div className="bg-background text-foreground flex h-dvh overflow-hidden">
      <Sidebar
        agents={AGENTS}
        activeId={active.id}
        statusOf={statusOf}
        onSelectAgent={selectAgent}
        onSelectProject={(name) =>
          toast.info(`原型：${name} 是项目会话，不属于常驻体`)
        }
        onCreateAgent={() => toast.info("原型：打开新建智能体")}
        onOpenSettings={openSettings}
        activeAgent={active}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        <AgentHeader
          agent={active}
          status={scenario}
          overviewOpen={overviewOpen}
          onOpenSettings={openSettings}
          onToggleOverview={() => setOverviewOpen((value) => !value)}
        />
        <AgentTabs agent={active} view={view} onChange={setView} />

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {view === "chat" ? (
            <ChatView
              agent={active}
              blocks={blocks}
              scenario={scenario}
              onOpenSession={(session) =>
                toast.info(`原型：打开会话「${session.title}」`)
              }
              onOpenArtifact={() => toast.info("原型：打开研究笔记")}
              onDecide={(decision) =>
                toast.info(
                  decision === "allow" ? "原型：已允许一次" : "原型：已拒绝",
                )
              }
            />
          ) : view === "memory" ? (
            <MemoryView
              agent={active}
              query={memoryQuery}
              filter={memoryFilter}
              onQuery={setMemoryQuery}
              onFilter={setMemoryFilter}
              onAdd={() => toast.info("原型：新增记忆条目")}
            />
          ) : view === "habits" ? (
            <HabitsView
              agent={active}
              enabledOf={isHabitOn}
              onToggle={toggleHabit}
              onRun={runHabit}
              onCreate={() => toast.info("原型：新增习惯")}
            />
          ) : (
            <SettingsView
              agent={active}
              onSave={() => toast.success("原型：设置已保存")}
              onProject={() => toast.info("原型：添加项目")}
              onArchive={() => toast.info("原型：归档 / 删除需要二次确认")}
            />
          )}
        </div>

        {view === "chat" ? (
          <div className="shrink-0 px-2 pt-2 pb-4">
            <Composer
              agent={active}
              draft={draft}
              onDraft={setDraft}
              onSend={send}
            />
          </div>
        ) : null}
      </main>

      {overviewOpen ? (
        <OverviewPanel
          agent={active}
          status={scenario}
          activity={activity}
          onOpenMemory={() => setView("memory")}
          onOpenHabits={() => setView("habits")}
          onRunHabit={runHabit}
        />
      ) : null}

      <DevDock
        open={devOpen}
        scenario={scenario}
        dark={dark}
        onToggle={() => setDevOpen((value) => !value)}
        onScenario={setScenario}
        onToggleDark={() => {
          const next = !dark;
          setDark(next);
          setUiPref("theme", next ? "dark" : "light");
        }}
      />
    </div>
  );
}

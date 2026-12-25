"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type FC,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useAui } from "@assistant-ui/react";
import type {
  InboxExternalChecks,
  InboxExternalDetail,
  InboxFilter,
  InboxItem,
} from "pi-protocol";
import {
  AlertCircleIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  BotIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  FilterIcon,
  InboxIcon,
  ListChecksIcon,
  Loader2Icon,
  MailCheckIcon,
  MailIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  TargetIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
  type LucideIcon,
  MousePointer2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { EmptyState } from "@/components/ui/empty-state";
import { InboxEmptyArt } from "@/components/ui/empty-illustrations";
import { Segmented } from "@/components/custom-ui/segmented";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  PROVIDER_META,
  ProviderMark,
} from "@/components/custom-ui/provider-glyph";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import { toast } from "@/components/ui/toast";
import { requestSettingsSection } from "@/lib/connector-nav";
import { openExternal } from "@/lib/external-link";
import {
  initInboxConnectors,
  syncInboxConnector,
  useInboxConnectors,
} from "@/lib/inbox/connectors";
import { relativeTime } from "@/lib/inbox/format";
import {
  markSentAgentPending,
  recordSentAgentThread,
} from "@/lib/inbox/sent-agent";
import {
  requestOpenInboxItem,
  subscribeOpenInboxItem,
} from "@/lib/inbox/inbox-events";
import {
  buildInboxAgentContext,
  buildInboxChip,
  saveInboxAgentContext,
} from "@/lib/composer/inbox-reference";
import {
  archivableItemIdsOfGroup,
  archivableItemIdsOfGroups,
  groupInboxItems,
  itemIdsOfGroups,
  unreadItemIdsOfGroup,
  type InboxGroup,
  type InboxViewTab,
} from "@/lib/inbox/inbox-groups";
import {
  ensureInboxLoaded,
  inboxBadgeCount,
  inboxSnoozedUnreadCount,
  loadInboxDetail,
  loadMoreInbox,
  markAllInboxRead,
  refreshInboxWithSources,
  runInboxAction,
  setInboxFilter,
  updateInboxItems,
  useInbox,
} from "@/lib/inbox/inbox-store";
import {
  buildInboxFilter,
  countActiveAdvancedFilters,
  DEFAULT_INBOX_ADVANCED,
  DEFAULT_SOURCE_ADVANCED,
  inboxFilterKey,
  LOCAL_KINDS,
  matchesAdvancedFilters,
  type InboxAdvancedFilters,
  type SourceAdvancedFilters,
} from "@/lib/inbox/inbox-filters";
import { requestOpenChat } from "@/lib/pi/open-chat";
import { requestOpenSession } from "@/lib/pi/open-session";
import {
  projectDisplayName,
  projectPrimaryPath,
  useProjectRegistry,
  type ProjectRecord,
} from "@/lib/pi/pi-projects";
import {
  piSessionProjectIdMap,
  useSessionPrefsVersion,
} from "@/lib/pi/pi-thread-adapter";
import { useThreadItems } from "@/lib/thread-list/thread-items";
import { setWorkspace } from "@/lib/workspace/workspace-store";
import { subagentAvatarState } from "@/lib/subagent/aora-avatars";
import { useSubagentAvatar } from "@/lib/subagent/subagents";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { snoozeUntil, type SnoozePreset } from "@/lib/inbox/snooze";
import {
  ExternalIssueDetail,
  type SendToAgentMode,
} from "./external-issue-detail";
import { LocalItemDetail } from "./local-item-detail";
import { Tooltip } from "../ui/tooltip-adapter";
import { TooltipTrigger } from "../ui/tooltip";
import { InboxTaskIcon } from "../icons/inbox-task-icons";

/**
 * 收件箱：Linear 式 issue inbox。
 *
 * 左栏 = 来源 Tab + 队列（每个 Issue/任务一行，选中即读）；右栏 = 详情阅读窗。
 * 外部来源的正文/评论按需从 provider 拉取（主进程有 Token），不在 journal 里。
 * 本地 agent 事件（审批/提问/自动化/子代理/后台任务）复用 InboxDetailPanel。
 */

const VIEW_TABS = ["attention", "history", "archived"] as const;
/** 稳定的空数组：避免 scope 切换时每次渲染新建 [] 触发选择/焦点 effect */
const NO_GROUPS: InboxGroup[] = [];

const KIND_ICONS: Record<InboxItem["kind"], LucideIcon> = {
  approval: ShieldCheckIcon,
  question: MessageSquareIcon,
  goal: TargetIcon,
  automation: ZapIcon,
  subagent: BotIcon,
  background_task: TerminalIcon,
  task: ListChecksIcon,
  external: InboxIcon,
};

/** 子代理行图标：与聊天侧共用头像值与按名默认的 Aora 角色。 */
const SubagentRowGlyph: FC<{ item: InboxItem }> = ({ item }) => {
  const agentName =
    typeof item.meta?.agentName === "string" ? item.meta.agentName : "";
  const avatar = useSubagentAvatar(agentName);
  const status =
    typeof item.meta?.status === "string" ? item.meta.status : item.outcome;
  return (
    <SubagentAvatar
      name={agentName || "子智能体"}
      avatar={avatar}
      className="size-6 rounded-full"
      iconClassName="size-6"
      characterState={subagentAvatarState(status)}
    />
  );
};

const InboxRowGlyph: FC<{ item: InboxItem }> = ({ item }) => {
  if (item.kind === "external") {
    return (
      <ProviderMark
        provider={item.external?.provider ?? ""}
        className="size-3.5"
      />
    );
  }
  if (item.kind === "subagent") return <SubagentRowGlyph item={item} />;
  const Icon = KIND_ICONS[item.kind] ?? InboxIcon;
  return <Icon className="size-3.5" />;
};

type SourceTab = {
  id: string;
  label: string;
  provider?: string;
  /** lucide 图标或自绘 SVG 都可：这里只按 className 尺寸渲染 */
  icon?: ComponentType<{ className?: string }>;
};

const TYPE_KEYS: Record<string, string> = {
  issue: "issue",
  pull_request: "pullRequest",
  merge_request: "mergeRequest",
  ticket: "ticket",
  discussion: "discussion",
  release: "release",
  commit: "commit",
};

function externalTypeLabel(
  type: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  if (!type) return "";
  const key = TYPE_KEYS[type];
  if (!key) return type;
  const full = `inbox.issue.types.${key}`;
  const text = t(full);
  return text === full ? type : text;
}

function externalReasonLabel(
  item: InboxItem,
  t: ReturnType<typeof useT>,
): string | undefined {
  const reason = item.external?.reason ??
    (typeof item.meta?.reason === "string" ? item.meta.reason : undefined);
  if (!reason) return undefined;
  const full = `inbox.reasons.${reason}`;
  const text = t(full);
  return text === full ? reason : text;
}

function groupLabel(group: InboxGroup, t: ReturnType<typeof useT>): string {
  if (group.label === "task") return t("inbox.row.task");
  return t(`inbox.event.${group.label}`);
}

/** 行首来源线：外部事项给「类型 · 编号」，本地事件给事件类型。 */
function topLineOf(group: InboxGroup, t: ReturnType<typeof useT>): string {
  const item = group.latest;
  if (item.kind === "external") {
    return [
      externalTypeLabel(item.external?.type, t) ||
        PROVIDER_META[item.external?.provider ?? ""]?.label,
      item.external?.key,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
  }
  return groupLabel(group, t);
}

/** 行末辅助线：外部事项给触发原因/来源，本地事件给最新结果摘要。 */
function bottomLineOf(group: InboxGroup, t: ReturnType<typeof useT>): string {
  const item = group.latest;
  const updates =
    group.items.length > 1
      ? t("inbox.issue.updates", { count: group.items.length })
      : undefined;
  if (item.kind === "external") {
    return [
      externalReasonLabel(item, t),
      item.external?.sourceName,
      updates,
    ]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
  }
  return [updates, item.summary]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
}

/** 二级筛选菜单入口：右侧显示当前选中值，不用逐项展开确认 */
const FilterSubTrigger: FC<{ label: string; value: string }> = ({
  label,
  value,
}) => (
  <DropdownMenuSubTrigger className="gap-2">
    <span className="min-w-0 flex-1 truncate">{label}</span>
    <span className="text-muted-foreground max-w-24 shrink-0 truncate text-2xs">
      {value}
    </span>
  </DropdownMenuSubTrigger>
);

const FilterChoice: FC<{
  label: string;
  value: string;
}> = ({ label, value }) => (
  <DropdownMenuRadioItem
    value={value}
    // 多条件筛选：选中后保持面板展开，避免每改一项都要重新点开
    closeOnClick={false}
    className="justify-between"
  >
    <Tooltip
      side="right"
      content={label}
      children={
        <span className="w-full text-ellipsis line-clamp-1 text-nowrap">
          {label}
        </span>
      }
    ></Tooltip>
  </DropdownMenuRadioItem>
);

function emptyCopy(
  tab: InboxViewTab,
  t: ReturnType<typeof useT>,
  filtered: boolean,
): { title: string; description: string } {
  if (filtered) {
    return {
      title: t("inbox.empty.searchTitle"),
      description: t("inbox.empty.searchDescription"),
    };
  }
  if (tab === "archived") {
    return {
      title: t("inbox.empty.archivedTitle"),
      description: t("inbox.empty.archivedDescription"),
    };
  }
  if (tab === "history") {
    return {
      title: t("inbox.empty.historyTitle"),
      description: t("inbox.empty.historyDescription"),
    };
  }
  return {
    title: t("inbox.empty.attentionTitle"),
    description: t("inbox.empty.attentionDescription"),
  };
}

/**
 * 「交给 Agent」的输入：一枚收件箱事项芯片 + 一行指令。
 * 标题/链接/正文/评论在点击时固化进上下文快照（inbox-reference），发送时展开成
 * 隐藏块——composer 里不再糊一整段 issue 文本。
 */
function buildAgentHandoff(
  item: InboxItem,
  detail: InboxExternalDetail | null,
  mode: SendToAgentMode,
  t: ReturnType<typeof useT>,
  checks?: InboxExternalChecks,
): string {
  const provider =
    PROVIDER_META[item.external?.provider ?? ""]?.label ??
    item.external?.provider ??
    t("inbox.event.external");
  const type =
    externalTypeLabel(item.external?.type, t) || t("inbox.event.external");
  const ctx = buildInboxAgentContext({
    itemId: item.id,
    providerLabel: provider,
    typeLabel: type,
    key: item.external?.key ?? item.sourceId,
    title: detail?.title ?? item.title,
    url: detail?.url ?? item.external?.url ?? item.deepLink?.url,
    status: detail?.state ?? item.external?.status,
    assignee: detail?.assignee,
    body: detail?.body ?? item.summary,
    comments: detail?.comments,
  });
  saveInboxAgentContext(ctx);
  const chip = buildInboxChip(ctx);
  const instruction =
    mode === "repair"
      ? "下面是这个 PR/MR 当前失败的检查项。请先定位失败原因并给出修复方案；确认前不要改文件。"
      : "请先阅读上面的上下文，复述你对它的理解并给出处理方案；确认前不要改文件。";
  const checksText = checks
    ? `\n\n失败的检查项：\n${formatChecksForPrompt(checks)}`
    : "";
  return `${chip}\n\n${instruction}${checksText}`;
}

/** checks 面板交给 Agent 时的正文：只带失败项 + 截断输出，避免整页日志进模型 */
function formatChecksForPrompt(checks: InboxExternalChecks): string {
  const failed = checks.checks.filter((check) => check.state === "fail");
  const rows = (failed.length > 0 ? failed : checks.checks).slice(0, 10);
  return rows
    .map((check, index) => {
      const workflow = check.workflow ? `（${check.workflow}）` : "";
      const description = check.description?.trim();
      const output = check.output?.trim();
      return [
        `${index + 1}. ${check.name}${workflow} — ${check.state}`,
        description ? `   说明：${description.slice(0, 600)}` : "",
        output ? `   输出：${output.slice(0, 1_200)}` : "",
        check.detailsUrl ? `   链接：${check.detailsUrl}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

export const InboxView: FC = () => {
  const t = useT();
  const snap = useInbox();
  const aui = useAui();
  const threadItems = useThreadItems();
  const connectorView = useInboxConnectors();

  /** 手动刷新先触发外部来源真拉（GitHub/GitLab/Jira/Linear），再重读投影：
   *  只重读本地投影的话，上游新事项要等主进程下一轮轮询（默认 120s）。
   *  spinner 至少转 ~600ms：接口快时一闪而过，按钮看起来像没反应。 */
  const [manualSpin, setManualSpin] = useState(false);
  const manualSpinTimer = useRef<number | null>(null);
  const spinRefresh = useCallback(() => {
    setManualSpin(true);
    if (manualSpinTimer.current) window.clearTimeout(manualSpinTimer.current);
    void refreshInboxWithSources().finally(() => {
      manualSpinTimer.current = window.setTimeout(
        () => setManualSpin(false),
        600,
      );
    });
  }, []);
  useEffect(
    () => () => {
      if (manualSpinTimer.current) window.clearTimeout(manualSpinTimer.current);
    },
    [],
  );
  const refreshing = snap.loading || manualSpin;

  const [sourceId, setSourceId] = useState("all");
  const [viewTab, setViewTab] = useState<InboxViewTab>("attention");
  const [query, setQuery] = useState(snap.filter.query ?? "");
  const [filterOpen, setFilterOpen] = useState(false);
  const [advanced, setAdvanced] = useState<InboxAdvancedFilters>({
    ...DEFAULT_INBOX_ADVANCED,
  });
  /** 项目筛选的本地搜索词：项目多时不用在一长串单选里翻 */
  const [projectQuery, setProjectQuery] = useState("");
  /** 团队/仓库筛选的本地搜索词 */
  const [teamQuery, setTeamQuery] = useState("");
  /** 按来源缓存除时间外的筛选条件，切换来源时存一份、取一份 */
  const advancedBySourceRef = useRef(new Map<string, SourceAdvancedFilters>());
  const projects = useProjectRegistry();
  /** 会话列表快照版本：项目/会话映射回填后重算项目筛选 */
  const sessionPrefsVersion = useSessionPrefsVersion();
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);
  /** 「待关注」里点开即标已读：刚点开的那一组先钉在列表原位。否则刷新后
   *  这一行连同右栏一起消失，页面变空，只能再切到历史里找回来 */
  const [pinnedGroup, setPinnedGroup] = useState<{
    key: string;
    index: number;
    group: InboxGroup;
  } | null>(null);
  /** 键盘 roving tabindex：只有当前行是 Tab 停靠点，↑/↓ 在行间移动 */
  const [focusGroupKey, setFocusGroupKey] = useState<string | null>(null);
  /** 行被已读/归档移除时，焦点需要落到新的第一行，而不是掉到 body */
  const listHasFocusRef = useRef(false);
  /** 多选批量：选择模式下点击行只切换选中，不打开详情、不标已读 */
  const [selectMode, setSelectMode] = useState(false);
  /** 选中集合存的是行 key（一个会话/任务/外部事项 = 一行） */
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  /** 批量读写进行中：禁用动作按钮，避免双击重复提交 */
  const [batchBusy, setBatchBusy] = useState(false);
  const [sending, setSending] = useState(false);
  /** 横幅「重试同步」进行中：逐个重推失败来源，避免等退避 */
  const [retryingBroken, setRetryingBroken] = useState(false);
  /** 整页视图的顶栏槽位：把收件箱 header 并进应用 48px 窗口边框条 */
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  /** 系统通知点击直达：等数据到了再选中这条事项（inbox:open 可能早于列表加载） */
  const [pendingOpenItemId, setPendingOpenItemId] = useState<string | null>(
    null,
  );
  const [deleteRequest, setDeleteRequest] = useState<{
    items: InboxItem[];
    label?: string;
  } | null>(null);
  const initialFilterApplied = useRef(false);
  const detailScrollRef = useRef<HTMLElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  /** 上次自动续拉时的可见行数：客户端筛选可能把整页滤掉，行数不涨就停止空转 */
  const autoLoadVisibleRef = useRef<number | null>(null);

  const sourceTabs = useMemo<SourceTab[]>(() => {
    const tabs: SourceTab[] = [
      { id: "all", label: t("inbox.issue.sources.all"), icon: MousePointer2 },
      { id: "task", label: t("inbox.issue.sources.task"), icon: InboxTaskIcon },
    ];
    const seen = new Set<string>();
    for (const connector of connectorView.connectors) {
      if (seen.has(connector.provider)) continue;
      seen.add(connector.provider);
      tabs.push({
        id: connector.provider,
        label: PROVIDER_META[connector.provider]?.label ?? connector.provider,
        provider: connector.provider,
      });
    }
    return tabs;
  }, [connectorView.connectors, t]);

  /** 项目下所有已知会话 id：审批/提问等条目没有 projectId，服务端按会话兜底匹配 */
  const projectSessionIdsFor = (projectId: string): string[] | undefined => {
    if (projectId === "all" || projectId === "none") return undefined;
    const ids: string[] = [];
    for (const [sessionId, pid] of piSessionProjectIdMap) {
      if (pid === projectId) ids.push(sessionId);
    }
    return ids;
  };
  const allProjectSessionIds = (): string[] => [...piSessionProjectIdMap.keys()];

  /**
   * 当前项目筛选依赖的会话集合指纹。会话列表晚于收件箱到达时，映射会补全；
   * 这里据此重发一次 list_inbox，避免一直用旧的（可能为空的）会话集合。
   */
  const projectSessionKey = useMemo(() => {
    if (advanced.project === "all") return "";
    if (advanced.project === "none") {
      return `none:${[...piSessionProjectIdMap.keys()].sort().join(",")}`;
    }
    const ids: string[] = [];
    for (const [sessionId, projectId] of piSessionProjectIdMap) {
      if (projectId === advanced.project) ids.push(sessionId);
    }
    return `${advanced.project}:${ids.sort().join(",")}`;
  }, [advanced.project, sessionPrefsVersion, threadItems]);

  const buildFilter = (
    nextSource = sourceId,
    nextTab = viewTab,
    nextQuery = query,
    nextAdvanced = advanced,
  ): InboxFilter => {
    const source = sourceTabs.find((tab) => tab.id === nextSource);
    const projectActive =
      nextAdvanced.project !== "all" && nextAdvanced.project !== "none";
    return buildInboxFilter({
      tab: nextTab,
      query: nextQuery,
      provider: source?.provider,
      localOnly: nextSource === "task",
      advanced: nextAdvanced,
      projectSessionIds: projectActive
        ? projectSessionIdsFor(nextAdvanced.project)
        : undefined,
      projectExcludeSessionIds:
        nextAdvanced.project === "none" ? allProjectSessionIds() : undefined,
    });
  };

  /** 切换来源：先存下当前来源的筛选，再取出目标来源上次的条件（时间全局保留） */
  const switchAdvancedForSource = (nextSource: string): InboxAdvancedFilters => {
    const { time, ...sourceScoped } = advanced;
    advancedBySourceRef.current.set(sourceId, sourceScoped);
    const restored = advancedBySourceRef.current.get(nextSource);
    return { ...(restored ?? DEFAULT_SOURCE_ADVANCED), time };
  };

  /** 高级筛选统一入口：立即下发服务端（分页/空页问题不在前端兜底），并清空选中 */
  const applyAdvanced = (next: InboxAdvancedFilters) => {
    setAdvanced(next);
    setSelectedGroupKey(null);
    setFocusGroupKey(null);
    void setInboxFilter(buildFilter(sourceId, viewTab, query, next));
  };

  // 连接器被移除/禁用后，当前选中的来源 tab 可能已经不存在：回落到「全部」，
  // 否则筛选会停在已消失的 provider 上，列表会一直等不到数据。
  useEffect(() => {
    if (sourceId === "all" || sourceId === "task") return;
    if (sourceTabs.some((tab) => tab.id === sourceId)) return;
    const nextAdvanced = switchAdvancedForSource("all");
    setSourceId("all");
    setSelectedGroupKey(null);
    setProjectQuery("");
    setTeamQuery("");
    setAdvanced(nextAdvanced);
    void setInboxFilter(buildFilter("all", viewTab, query, nextAdvanced));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId, sourceTabs, viewTab, query]);

  const sessionTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of threadItems) {
      if (item.remoteId && item.title) map.set(item.remoteId, item.title);
    }
    return map;
  }, [threadItems]);

  const knownSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of threadItems) {
      if (item.remoteId) ids.add(item.remoteId);
      if (item.id) ids.add(item.id);
    }
    return ids;
  }, [threadItems]);

  /**
   * 团队/仓库候选：按 provider 累积，避免应用筛选后当前页没有该团队导致选项
   * 消失，也避免把 GitHub 的仓库混进 Jira 的团队列表。
   */
  const teamsByProviderRef = useRef(new Map<string, Set<string>>());
  const currentProvider = sourceTabs.find((tab) => tab.id === sourceId)?.provider;
  const teams = useMemo(() => {
    for (const item of snap.items) {
      if (item.kind !== "external") continue;
      const provider =
        item.external?.provider ||
        (typeof item.meta?.provider === "string" ? item.meta.provider : "");
      const team = item.external?.sourceName;
      if (!provider || !team) continue;
      const set = teamsByProviderRef.current.get(provider) ?? new Set<string>();
      set.add(team);
      teamsByProviderRef.current.set(provider, set);
    }
    const set = currentProvider
      ? teamsByProviderRef.current.get(currentProvider)
      : undefined;
    return set ? [...set].sort((a, b) => a.localeCompare(b)) : [];
  }, [snap.items, currentProvider]);

  /** 项目筛选候选：项目多时列表很长，菜单里带搜索框 */
  const projectChoices = useMemo(
    () =>
      projects
        .filter((project) => !project.archived)
        .map((project) => ({
          id: project.id,
          label: projectDisplayName(project),
          hint: projectPrimaryPath(project),
        }))
        .sort((a, b) => a.label.localeCompare(b.label, "zh")),
    [projects],
  );
  const visibleProjectChoices = useMemo(() => {
    const base = [
      { id: "all", label: t("inbox.filterMenu.allProjects"), hint: "" },
      { id: "none", label: t("inbox.filterMenu.noProject"), hint: "" },
      ...projectChoices,
    ];
    const needle = projectQuery.trim().toLocaleLowerCase();
    if (!needle) return base;
    return base.filter(
      (choice) =>
        choice.label.toLocaleLowerCase().includes(needle) ||
        choice.hint.toLocaleLowerCase().includes(needle),
    );
  }, [projectChoices, projectQuery, t]);
  const visibleTeams = useMemo(() => {
    const needle = teamQuery.trim().toLocaleLowerCase();
    if (!needle) return teams;
    return teams.filter((team) => team.toLocaleLowerCase().includes(needle));
  }, [teams, teamQuery]);

  const activeAdvancedCount = countActiveAdvancedFilters(advanced, viewTab);
  /** 视图已挪到左栏顶部的分段切换里，筛选图标只提示额外筛选条件 */
  const filterActive = activeAdvancedCount > 0;
  const filterButtonLabel = filterActive
    ? t("inbox.filterMenu.active", { count: activeAdvancedCount })
    : t("inbox.filterMenu.title");

  /** 服务端已按同一条件过滤；这里保留客户端兜底，兼容不支持新字段的旧 sidecar */
  const filteredItems = useMemo(() => {
    const projectSessionIds =
      advanced.project === "none"
        ? allProjectSessionIds()
        : projectSessionIdsFor(advanced.project);
    return snap.items.filter((item) =>
      matchesAdvancedFilters(item, advanced, undefined, projectSessionIds),
    );
    // 会话列表快照变化时重新读取会话→项目映射
  }, [snap.items, advanced, sessionPrefsVersion, threadItems]);

  const groups = useMemo(
    () => groupInboxItems(filteredItems, { tab: viewTab, sessionTitles }),
    [filteredItems, viewTab, sessionTitles],
  );
  /**
   * 切换来源/Tab/搜索时 store 会先清空 items 再拉取。上一份分组只在
   * 「同一个筛选条件」的刷新中复用，避免切完 Tab 还挂着上一个列表的
   * 内容（看起来像旧数据闪了一下才消失）；跨筛选切换宁可短暂留白/加载态。
   * 搜索词不放进 scope：输入过程中列表保持原样，防抖发出请求后才进入加载。
   */
  const listScope = `${viewTab}\u0000${sourceId}\u0000${advanced.time}\u0000${
    advanced.status
  }\u0000${advanced.team}\u0000${advanced.project}\u0000${advanced.kind}\u0000${
    advanced.externalKind
  }\u0000${advanced.includeSnoozed ? 1 : 0}\u0000${projectSessionKey}`;
  // 切换来源/Tab 后回到列表顶部：沿用上一份列表的滚动位置会让新列表
  // 一开始就停在半截，看起来像旧内容还没退干净。
  useLayoutEffect(() => {
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [listScope]);
  const expectedFilter = buildFilter(sourceId, viewTab, query);
  // 搜索词单独防抖：输入过程中不要把列表判成「筛选切换中」，否则会整块置灰。
  const listScopeSettled =
    inboxFilterKey({ ...snap.filter, query: "" }) ===
    inboxFilterKey({ ...expectedFilter, query: "" });

  // 会话→项目映射回填后，用最新的会话集合重发一次项目筛选
  useEffect(() => {
    if (!projectSessionKey) return;
    const nextFilter = buildFilter();
    if (
      inboxFilterKey({ ...snap.filter, query: "" }) ===
      inboxFilterKey({ ...nextFilter, query: "" })
    ) {
      return;
    }
    void setInboxFilter(nextFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectSessionKey]);
  const lastGroupsRef = useRef<{
    scope: string;
    groups: InboxGroup[];
  }>({ scope: "", groups: [] });
  /** 当前 UI 的筛选还没同步到 store（或首次加载）：此时 groups 可能还是上一份筛选的数据 */
  const filterTransitioning =
    !listScopeSettled || (!snap.loaded && !snap.error);
  /** 当前列表在等数据：筛选切换后会清空 items；同筛选刷新则保留 items */
  const awaitingData =
    filterTransitioning || (snap.loading && groups.length === 0);
  useEffect(() => {
    if (!filterTransitioning && !snap.loading && groups.length > 0) {
      lastGroupsRef.current = { scope: listScope, groups };
    }
  }, [groups, filterTransitioning, snap.loading, listScope]);
  const cachedGroups = lastGroupsRef.current;
  const baseVisibleGroups = awaitingData
    ? cachedGroups.scope === listScope
      ? cachedGroups.groups
      : NO_GROUPS
    : groups;
  /**
   * 刚点开的那一组被标已读后，会从「待关注」的服务端结果里消失（attention =
   * requiresAction || 未读）。把它按点击时的位置补回可见列表，右栏选择才不会
   * 跟着落空；用户换选其它行或切换 Tab 时自动放开（见下面的清理 effect）。
   */
  const visibleGroups = useMemo(() => {
    if (!pinnedGroup || viewTab !== "attention") return baseVisibleGroups;
    if (pinnedGroup.key !== selectedGroupKey) return baseVisibleGroups;
    if (baseVisibleGroups.some((group) => group.key === pinnedGroup.key)) {
      return baseVisibleGroups;
    }
    const at = Math.min(pinnedGroup.index, baseVisibleGroups.length);
    return [
      ...baseVisibleGroups.slice(0, at),
      pinnedGroup.group,
      ...baseVisibleGroups.slice(at),
    ];
  }, [baseVisibleGroups, pinnedGroup, selectedGroupKey, viewTab]);

  /** 多选：把选中的行展开成条目 id，批量动作与计数共用同一口径 */
  const selectedGroups = useMemo(
    () =>
      visibleGroups.filter((group) => selectedKeys.has(group.key)),
    [visibleGroups, selectedKeys],
  );
  const selectedCount = selectedGroups.length;
  const allVisibleSelected =
    visibleGroups.length > 0 && selectedCount === visibleGroups.length;
  const selectedUnreadIds = itemIdsOfGroups(
    selectedGroups,
    (item) => !item.readAt,
  );
  const selectedReadIds = itemIdsOfGroups(selectedGroups, (item) =>
    Boolean(item.readAt),
  );
  const selectedArchiveIds = archivableItemIdsOfGroups(selectedGroups, true);
  const selectedUnarchiveIds = archivableItemIdsOfGroups(
    selectedGroups,
    false,
  );
  const selectedDeletableCount = selectedGroups.reduce(
    (count, group) =>
      count + group.items.filter((item) => item.state !== "open").length,
    0,
  );

  // 切换 Tab/来源/筛选后，选中集合不再对应当前列表
  useEffect(() => {
    setSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
  }, [listScope]);

  // 归档/标已读让行离场后，把已消失的行从选中集合里剔掉
  useEffect(() => {
    const keys = new Set(visibleGroups.map((group) => group.key));
    setSelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (keys.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleGroups]);

  const awaitingGroups = awaitingData && visibleGroups.length === 0;
  /** 同筛选的列表重拉：保留旧行但置灰，避免列表闪空 */
  const showingCachedGroups = awaitingData && visibleGroups.length > 0;

  // 换选到别的行、切 Tab（或筛选把选中清空）时释放钉住的旧行
  useEffect(() => {
    if (!pinnedGroup) return;
    if (viewTab !== "attention" || selectedGroupKey !== pinnedGroup.key) {
      setPinnedGroup(null);
    }
  }, [pinnedGroup, selectedGroupKey, viewTab]);

  // 列表接近底部时自动续拉下一页（每页 50 条，游标由 store 维护）。
  // 筛选已下发服务端，正常情况下每页都有内容；仍保留「可见行数不增长就停」
  // 的护栏，兼容旧 sidecar（不认识新筛选字段时只返回未过滤分页）。
  useEffect(() => {
    autoLoadVisibleRef.current = null;
  }, [listScope]);
  useEffect(() => {
    const root = listScrollRef.current;
    const target = loadMoreRef.current;
    if (!root || !target || !snap.nextCursor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        const last = autoLoadVisibleRef.current;
        if (last !== null && visibleGroups.length <= last) return;
        autoLoadVisibleRef.current = visibleGroups.length;
        void loadMoreInbox();
      },
      { root, rootMargin: "0px 0px 240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [snap.nextCursor, snap.loading, visibleGroups.length]);

  /** 骨架屏只用于首次加载：sidecar 列表查询通常几十毫秒，直接挂骨架会在
   *  切换来源/Tab 时闪一帧，看起来像页面抖了一下。已有数据后的切换不再
   *  展示骨架，最多在真的等了一会儿后给一个轻量加载提示。 */
  const loadingWithoutGroups = snap.loading && visibleGroups.length === 0;
  const [showLoading, setShowLoading] = useState(false);
  useEffect(() => {
    if (!loadingWithoutGroups) {
      setShowLoading(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoading(true), 200);
    return () => window.clearTimeout(timer);
  }, [loadingWithoutGroups]);

  // 选中项/焦点都跟随**当前可见**的行，而不是底层 groups：切换来源/Tab 时
  // groups 可能还残留上一份数据，跟随它会让右栏闪一下上一个条目。
  const selectedGroup =
    visibleGroups.find((group) => group.key === selectedGroupKey) ?? null;
  // 一组（同一会话/任务）只展示最新事件；组内历史事件不再做二次切换列表，
  // 避免点击更新行时整块详情重挂载、内容跳动
  const selectedItem = selectedGroup?.latest ?? null;
  const readOnly = viewTab === "history" || viewTab === "archived";

  /**
   * 阅读中的一组先钉在列表原位：标已读后它会离开「待关注」，但用户正在看，
   * 不该连行带详情一起消失。这里顺手把展示用的副本标成已读，圆点立即清掉。
   */
  const pinGroupWhileReading = (group: InboxGroup) => {
    if (viewTab !== "attention") return;
    const readAt = new Date().toISOString();
    const items = group.items.map((item) =>
      item.readAt ? item : { ...item, readAt },
    );
    const latest =
      items.find((item) => item.id === group.latest.id) ?? group.latest;
    const index = visibleGroups.findIndex((entry) => entry.key === group.key);
    setPinnedGroup({
      key: group.key,
      index: index >= 0 ? index : 0,
      group: { ...group, items, latest, hasUnread: false },
    });
  };

  /**
   * 显式动作（归档/稍后/删除/结算）落到正在阅读的那一行时放开钉住，让这一行
   * 按动作结果正常离场；动作作用在别的行上则不影响正在阅读的那一行。
   */
  const releasePinnedGroup = (itemIds: readonly string[]) => {
    if (!pinnedGroup) return;
    if (pinnedGroup.group.items.some((item) => itemIds.includes(item.id))) {
      setPinnedGroup(null);
    }
  };

  /**
   * 打开聚合行 = 看过这个任务的更新：把组内未读一起标已读。
   * 列表只展示每组最新一条，较早的未读事件没有单独入口；只标最新一条会让
   * 圆点永远清不掉（用户只能归档或「全部标为已读」）。requiresAction 的条目
   * 即使已读仍留在待关注，不会把等你决定的事藏掉。
   * 「已归档」Tab 也适用：未读就归档的条目同样有圆点，查看后应当清掉。
   */
  const markGroupRead = (group: InboxGroup) => {
    const ids = unreadItemIdsOfGroup(group);
    if (ids.length === 0) return;
    if (group.key === selectedGroupKey) pinGroupWhileReading(group);
    void updateInboxItems(ids, { read: true }).catch(() => {});
  };

  // 只使用当前事项自己的详情，避免切换时先闪一下上一条的详情
  const selectedItemDetail =
    selectedItem && snap.detailItemId === selectedItem.id ? snap.detail : null;
  const selectedItemDetailLoading =
    selectedItem !== null &&
    selectedItem.kind !== "external" &&
    (snap.detailLoading || snap.detailItemId !== selectedItem.id);
  const selectedItemDetailError =
    selectedItem && snap.detailItemId === selectedItem.id
      ? snap.detailError
      : null;

  useEffect(() => {
    void initInboxConnectors();
  }, []);

  useEffect(() => {
    setHeaderSlot(
      document.querySelector<HTMLElement>('[data-slot="page-header-actions"]'),
    );
  }, []);

  useEffect(() => {
    if (initialFilterApplied.current) return;
    initialFilterApplied.current = true;
    void setInboxFilter({ tab: "attention" });
    void ensureInboxLoaded();
  }, []);

  // 系统通知点击 → 打开对应事项：切回待关注、清掉筛选并重新拉取，
  // 否则在历史/归档 Tab 下点击通知会等不到条目数据。
  useEffect(
    () =>
      subscribeOpenInboxItem((itemId) => {
        setViewTab("attention");
        setQuery("");
        setSourceId("all");
        advancedBySourceRef.current.clear();
        setAdvanced({ ...DEFAULT_INBOX_ADVANCED });
        setPendingOpenItemId(itemId);
        void setInboxFilter({ tab: "attention" });
      }),
    [],
  );

  useEffect(() => {
    if (!pendingOpenItemId) return;
    const item = snap.items.find((entry) => entry.id === pendingOpenItemId);
    if (!item) return;
    // 系统通知点击 = 用户主动查看该条目：和点击聚合行一样结算整组未读，
    // 避免组内其他未读把圆点继续挂在列表上。
    const group = groups.find((candidate) =>
      candidate.items.some((entry) => entry.id === item.id),
    );
    if (group) {
      setSelectedGroupKey(group.key);
      pinGroupWhileReading(group);
      const ids = unreadItemIdsOfGroup(group);
      if (ids.length > 0) {
        void updateInboxItems(ids, { read: true }).catch(() => {});
      }
    } else {
      // 当前筛选/分页里看不到所属组：至少清掉通知对应的这一条
      const fallback = groupInboxItems([item], {
        tab: "attention",
        sessionTitles,
      })[0];
      if (fallback) {
        setSelectedGroupKey(fallback.key);
        pinGroupWhileReading(fallback);
      }
      if (!item.readAt) {
        void updateInboxItems([item.id], { read: true }).catch(() => {});
      }
    }
    setPendingOpenItemId(null);
  }, [pendingOpenItemId, snap.items, sessionTitles, groups]);

  // query 只在输入防抖后下发；source/tab 由点击立即下发。
  // deps 必须带 sourceId/viewTab：否则输入后 300ms 内切换来源/Tab，旧定时器
  // 会用旧闭包把 filter 改回上一来源，UI 与列表数据不一致。
  useEffect(() => {
    const next = query.trim();
    if ((snap.filter.query ?? "") === next) return;
    const timer = setTimeout(() => {
      void setInboxFilter(buildFilter(sourceId, viewTab, query));
    }, 300);
    return () => clearTimeout(timer);
    // advanced 必须参与：输入防抖期间切换筛选时，旧定时器不能把筛选条件写回去
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, sourceId, viewTab, advanced]);

  // 一级页不默认选中首行：没有用户动作时就停在列表页；只有正在阅读的行
  // 确实消失（归档/删除/换筛选）时才退回列表。
  useEffect(() => {
    if (!selectedGroupKey) return;
    if (visibleGroups.some((group) => group.key === selectedGroupKey)) return;
    setSelectedGroupKey(null);
  }, [visibleGroups, selectedGroupKey]);

  // 选中变化时把 Tab 停靠点同步到该行；分组刷新后原停靠点不存在则回到首行
  useEffect(() => {
    if (selectedGroupKey) setFocusGroupKey(selectedGroupKey);
  }, [selectedGroupKey]);
  useEffect(() => {
    if (
      !focusGroupKey ||
      !visibleGroups.some((group) => group.key === focusGroupKey)
    ) {
      setFocusGroupKey(visibleGroups[0]?.key ?? null);
    }
  }, [visibleGroups, focusGroupKey]);

  // 已读/归档让当前行消失后，焦点会掉到 body；把它接回新的第一行
  useEffect(() => {
    if (!listHasFocusRef.current) return;
    const list = listScrollRef.current;
    if (!list) return;
    const active = document.activeElement;
    if (active && active !== document.body && list.contains(active)) return;
    const key = selectedGroupKey ?? focusGroupKey ?? visibleGroups[0]?.key;
    if (!key) return;
    listHasFocusRef.current = false;
    requestAnimationFrame(() => {
      const buttons =
        list.querySelectorAll<HTMLButtonElement>("[data-inbox-group]");
      for (const button of buttons) {
        if (button.dataset.inboxGroup !== key) continue;
        button.focus();
        break;
      }
    });
  }, [visibleGroups, selectedGroupKey, focusGroupKey]);

  useEffect(() => {
    if (!selectedItem || selectedItem.kind === "external") return;
    if (snap.detailItemId === selectedItem.id) return;
    void loadInboxDetail(selectedItem.id).catch(() => {});
  }, [selectedItem?.id, selectedItem?.kind]);

  // 注意：不要在这里对 selectedItem 做「选中即已读」。自动选中首行不是用户
  // 动作，会把打开页面当成已读；行点击、打开会话、通知打开会显式结算。

  // 切换事项时右栏回到顶部，避免沿用上一条的滚动位置导致页面跳动
  useLayoutEffect(() => {
    detailScrollRef.current?.scrollTo({ top: 0 });
  }, [selectedItem?.id]);

  const changeSource = (next: string) => {
    if (next === sourceId) return;
    // 各来源的筛选条件分别记住：切回来时恢复上次的条件，而不是被清空
    const nextAdvanced = switchAdvancedForSource(next);
    setSourceId(next);
    setSelectedGroupKey(null);
    setProjectQuery("");
    setTeamQuery("");
    setAdvanced(nextAdvanced);
    void setInboxFilter(buildFilter(next, viewTab, query, nextAdvanced));
  };

  const changeViewTab = (next: InboxViewTab) => {
    if (next === viewTab) return;
    setViewTab(next);
    setSelectedGroupKey(null);
    void setInboxFilter(buildFilter(sourceId, next, query));
  };

  const openSession = (sessionId: string | undefined) => {
    if (!sessionId) {
      toast.info(t("inbox.error.noSession"));
      return;
    }
    if (knownSessionIds.size > 0 && !knownSessionIds.has(sessionId)) {
      toast.info(t("inbox.error.noSession"));
      return;
    }
    requestOpenSession(sessionId, { unarchive: false });
  };

  /** 阅读窗里的「打开会话」也是查看：先清组内未读再跳转 */
  const openItemSession = (item: InboxItem) => {
    if (selectedGroup?.items.some((entry) => entry.id === item.id)) {
      markGroupRead(selectedGroup);
    }
    openSession(item.deepLink?.sessionId ?? item.sessionId);
  };

  /** 外部详情里的「打开链接 / 交给 Agent」等显式查看动作 */
  const handleMarkRead = (item: InboxItem) => {
    if (selectedGroup?.items.some((entry) => entry.id === item.id)) {
      markGroupRead(selectedGroup);
      return;
    }
    if (!item.readAt) {
      void updateInboxItems([item.id], { read: true }).catch(() => {});
    }
  };

  const showError = (error: unknown) => {
    const raw = error instanceof Error ? error.message : String(error);
    // 服务端错误是英文内部文案；常见用户动作错误翻成可执行的提示
    const message =
      raw.includes("INBOX_ACTION_NOT_ALLOWED") ||
      /cannot archive an open actionable|action is not valid|unknown action/i.test(
        raw,
      )
        ? t("inbox.error.actionNotAllowed")
        : raw.includes("INBOX_ALREADY_RESOLVED") ||
            /no longer actionable|already resolved/i.test(raw)
          ? t("inbox.error.alreadyResolved")
          : raw.includes("INBOX_ITEM_NOT_FOUND") || /item not found/i.test(raw)
            ? t("inbox.error.itemMissing")
            : raw;
    toast.error(t("inbox.error.actionFailed", { message }));
  };

  const handleAction = async (
    item: InboxItem,
    action: string,
    payload?: unknown,
  ) => {
    if (action === "open") {
      if (!readOnly && !item.readAt) {
        void updateInboxItems([item.id], { read: true }).catch(() => {});
      }
      const url = item.deepLink?.url;
      if (url) {
        try {
          const parsed = new URL(url);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            openExternal(url);
          }
        } catch {
          /* ignore invalid url */
        }
        return;
      }
      openSession(item.deepLink?.sessionId ?? item.sessionId);
      return;
    }
    if (action === "mark_read" || action === "mark_unread") {
      releasePinnedGroup([item.id]);
      try {
        await updateInboxItems([item.id], { read: action === "mark_read" });
      } catch (error) {
        showError(error);
      }
      return;
    }
    try {
      // 审批的「允许并记住」、提问的 answers 都在 payload 里；丢掉它会让
      // 回答以空数组结算，Agent 收不到用户答案。
      releasePinnedGroup([item.id]);
      await runInboxAction(item.id, action, payload);
      if (action === "archive" || action === "unarchive") {
        toast.success(t(`inbox.actionDone.${action}`));
      }
    } catch (error) {
      showError(error);
    }
  };

  const handleArchive = async (item: InboxItem, archived: boolean) => {
    releasePinnedGroup([item.id]);
    try {
      await updateInboxItems([item.id], { archived });
      toast.success(
        t(archived ? "inbox.actionDone.archive" : "inbox.actionDone.unarchive"),
      );
    } catch (error) {
      showError(error);
    }
  };

  /** 行 = 任务：右键归档/恢复作用于组内所有可归档条目，而不是最新一条 */
  const handleGroupArchive = async (group: InboxGroup, archived: boolean) => {
    const ids = archivableItemIdsOfGroup(group, archived);
    if (ids.length === 0) return;
    releasePinnedGroup(ids);
    try {
      await updateInboxItems(ids, { archived });
      toast.success(
        t(archived ? "inbox.actionDone.archive" : "inbox.actionDone.unarchive"),
      );
    } catch (error) {
      showError(error);
    }
  };

  const handleMarkUnread = async (item: InboxItem) => {
    releasePinnedGroup([item.id]);
    try {
      await updateInboxItems([item.id], { read: false });
    } catch (error) {
      showError(error);
    }
  };

  /** 稍后提醒：null = 取消；行/详情共用一份写入与提示。 */
  const applySnooze = async (
    items: InboxItem[],
    preset: SnoozePreset | null,
  ) => {
    const ids = items.map((item) => item.id);
    if (ids.length === 0) return;
    releasePinnedGroup(ids);
    try {
      await updateInboxItems(ids, {
        snoozedUntil: preset ? snoozeUntil(preset) : null,
      });
      if (preset) {
        toast.success({
          title: t("inbox.row.snoozeDone"),
          action: {
            label: t("inbox.row.undo"),
            onClick: (entry) => {
              toast.dismiss(entry.id);
              void updateInboxItems(ids, { snoozedUntil: null }).catch(
                showError,
              );
            },
          },
        });
      } else {
        toast.success(t("inbox.row.unsnoozeDone"));
      }
    } catch (error) {
      showError(error);
    }
  };

  /** 工具条切换会卸载触发按钮：把焦点接回列表，避免掉到 body */
  const focusFirstVisibleRow = () => {
    requestAnimationFrame(() => {
      listScrollRef.current
        ?.querySelector<HTMLButtonElement>("[data-inbox-group]")
        ?.focus();
    });
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
    // 退出后原按钮已被工具条替换，把焦点送回列表首行
    focusFirstVisibleRow();
  };

  const toggleGroupSelected = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAll = (checked: boolean) => {
    setSelectedKeys(
      checked
        ? new Set(visibleGroups.map((group) => group.key))
        : new Set(),
    );
  };

  /** 批量读写：成功后清空选中，失败保留选择让用户重试 */
  const runBatchUpdate = async (
    ids: readonly string[],
    patch: { read?: boolean; archived?: boolean },
    doneKey: string,
  ) => {
    if (ids.length === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      releasePinnedGroup(ids);
      await updateInboxItems([...ids], patch);
      setSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
      toast.success(t(doneKey, { count: ids.length }));
    } catch (error) {
      showError(error);
    } finally {
      setBatchBusy(false);
    }
  };

  const snoozeSelected = (preset: SnoozePreset | null) => {
    const items = selectedGroups.flatMap((group) => group.items);
    if (items.length === 0) return;
    void applySnooze(items, preset);
  };

  const deleteSelected = () => {
    const items = selectedGroups.flatMap((group) => group.items);
    if (items.length === 0) return;
    requestDelete(items);
  };

  /** 清掉搜索/来源/类型等全部条件，回到当前视图的完整列表 */
  const clearInboxFilters = () => {
    setQuery("");
    setSourceId("all");
    setProjectQuery("");
    setTeamQuery("");
    advancedBySourceRef.current.clear();
    setAdvanced({ ...DEFAULT_INBOX_ADVANCED });
    setSelectedGroupKey(null);
    setFocusGroupKey(null);
    void setInboxFilter({ tab: viewTab });
  };

  /** ↑/↓/Home/End 在行间移动焦点；Enter/Space 由原生 button 负责打开 */
  const moveRowFocus = (
    event: KeyboardEvent<HTMLButtonElement>,
    group: InboxGroup,
  ) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "e") {
      // 多选模式下 e 容易误触发单行归档，交给批量动作条
      if (readOnly || selectMode) return;
      event.preventDefault();
      // 非只读只剩「待关注」Tab，归档方向固定为 true
      void handleGroupArchive(group, true);
      return;
    }
    if (event.key === "r") {
      // 多选模式下按键动作交给批量工具条，避免只处理当前焦点行
      if (selectMode) return;
      event.preventDefault();
      markGroupRead(group);
      return;
    }
    const keys = visibleGroups.map((entry) => entry.key);
    const index = keys.indexOf(group.key);
    if (index < 0) return;
    let nextIndex = index;
    if (event.key === "ArrowDown" || event.key === "j")
      nextIndex = Math.min(keys.length - 1, index + 1);
    else if (event.key === "ArrowUp" || event.key === "k")
      nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = keys.length - 1;
    else return;
    event.preventDefault();
    const nextKey = keys[nextIndex];
    if (!nextKey || nextKey === group.key) return;
    setFocusGroupKey(nextKey);
    const buttons =
      listScrollRef.current?.querySelectorAll<HTMLButtonElement>("[data-inbox-group]");
    for (const button of buttons ?? []) {
      if (button.dataset.inboxGroup !== nextKey) continue;
      button.focus();
      button.scrollIntoView({ block: "nearest" });
      break;
    }
  };

  const requestDelete = (items: InboxItem[], label?: string) => {
    const eligible = items.filter((item) => item.state !== "open");
    if (eligible.length === 0) return;
    setDeleteRequest(
      label && eligible.length > 1
        ? { items: eligible, label }
        : { items: eligible },
    );
  };

  const confirmDelete = async () => {
    const request = deleteRequest;
    setDeleteRequest(null);
    if (!request) return;
    const ids = request.items.map((item) => item.id);
    releasePinnedGroup(ids);
    try {
      await updateInboxItems(ids, { deleted: true });
      setSelectedKeys((prev) => (prev.size === 0 ? prev : new Set()));
      toast.success(t("inbox.actionDone.delete"));
    } catch (error) {
      showError(error);
    }
  };

  const sendToAgent = async (
    item: InboxItem,
    detail: InboxExternalDetail | null,
    mode: SendToAgentMode,
    project: ProjectRecord | null,
    checks?: InboxExternalChecks,
  ) => {
    if (sending) return;
    setSending(true);
    try {
      const prompt = buildAgentHandoff(item, detail, mode, t, checks);
      if (project) {
        const path = projectPrimaryPath(project);
        if (path) setWorkspace(path, "user", project.id);
      }
      // 挂起回链：能同步拿到新线程 id 就直接记；拿不到再由 Base 在
      // mainThreadId 变化后补记（详情里可「查看会话」）
      markSentAgentPending(item.id);
      await aui.threads.switchToNewThread();
      const threadId = aui.threads.getState?.().mainThreadId;
      if (threadId) recordSentAgentThread(item.id, threadId);
      aui.composer.setText(prompt);
      if (mode === "send") {
        await new Promise((resolve) => setTimeout(resolve, 50));
        try {
          aui.composer.send({ steer: false });
        } catch {
          toast.info(t("inbox.issue.fillManually"));
        }
      }
      requestOpenChat();
      toast.success(
        t(
          mode === "send"
            ? "inbox.issue.sentToAgent"
            : "inbox.pr.checks.sentToAgent",
        ),
      );
    } catch (error) {
      showError(error);
    } finally {
      setSending(false);
    }
  };

  const markAllRead = async () => {
    if (snap.counts.unread === 0) return;
    try {
      await markAllInboxRead();
      toast.success(t("inbox.actionDone.markAllRead"));
    } catch (error) {
      showError(error);
    }
  };

  /** 失败来源逐个重推一轮：代理抖动这类瞬态错误点一下就能恢复 */
  const retryBrokenSources = async () => {
    if (retryingBroken || brokenSources.length === 0) return;
    setRetryingBroken(true);
    try {
      for (const entry of brokenSources) {
        try {
          await syncInboxConnector(entry.connector.id);
        } catch {
          /* 单个来源失败不挡其它来源重试，横幅会展示最新错误 */
        }
      }
    } finally {
      setRetryingBroken(false);
    }
  };

  const filtered =
    Boolean(query.trim()) || sourceId !== "all" || activeAdvancedCount > 0;
  const empty = emptyCopy(viewTab, t, filtered);
  const hasConnectors = connectorView.connectors.length > 0;
  /** 任务 tab 用本地事件的条件；平台 tab 用 issue 的条件；「全部」只保留通用条件 */
  const localTab = sourceId === "task";
  const externalTab = sourceId !== "all" && sourceId !== "task";
  /** Token 失效/同步失败的来源：收件箱里直接提示，别让用户翻设置页才发现 */
  const brokenSources = connectorView.connectors
    .map((connector) => {
      const status = connectorView.statuses.find(
        (item) => item.id === connector.id,
      );
      const state = !connector.enabled
        ? "disabled"
        : (status?.state ?? "idle");
      return {
        connector,
        status,
        failed: state === "needs_auth" || state === "error",
      };
    })
    .filter((entry) => entry.failed);

  const selectedProject =
    advanced.project === "all" || advanced.project === "none"
      ? undefined
      : projects.find((entry) => entry.id === advanced.project);
  const selectedProjectLabel =
    advanced.project === "all"
      ? t("inbox.filterMenu.allProjects")
      : advanced.project === "none"
        ? t("inbox.filterMenu.noProject")
        : selectedProject
          ? projectDisplayName(selectedProject)
          : advanced.project;
  const selectedKindLabel =
    advanced.kind === "all"
      ? t("inbox.filter.all")
      : t(`inbox.filter.${advanced.kind}`);
  const selectedExternalKindLabel =
    advanced.externalKind === "all"
      ? t("inbox.filterMenu.externalAll")
      : t(
          advanced.externalKind === "issue"
            ? "inbox.filterMenu.externalIssue"
            : "inbox.filterMenu.externalPr",
        );
  const selectedStatusLabel =
    advanced.status === "all"
      ? t("inbox.filterMenu.statusAll")
      : t(
          advanced.status === "open"
            ? "inbox.filterMenu.statusOpen"
            : "inbox.filterMenu.statusClosed",
        );
  const selectedTimeLabel =
    advanced.time === "all"
      ? t("inbox.filterMenu.all")
      : t(`inbox.filterMenu.times.${advanced.time}`);
  const selectedTeamLabel =
    advanced.team === "all" ? t("inbox.filterMenu.all") : advanced.team;
  const selectedSnoozedLabel = advanced.includeSnoozed
    ? t("inbox.filterMenu.snoozedShow")
    : t("inbox.filterMenu.snoozedHide");
  /** 来源已收进筛选菜单：入口右侧显示当前来源名 */
  const selectedSourceLabel =
    sourceTabs.find((tab) => tab.id === sourceId)?.label ??
    t("inbox.filterMenu.all");

  const snoozedUnread = inboxSnoozedUnreadCount(snap.counts);

  /** 一级页按「需要处理 / 今天 / 更早」分桶；只影响呈现，排序仍沿用列表口径 */
  const sections = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const buckets = [
      {
        key: "needsAction",
        label: t("inbox.section.needsAction"),
        groups: [] as InboxGroup[],
      },
      { key: "today", label: t("inbox.section.today"), groups: [] as InboxGroup[] },
      {
        key: "earlier",
        label: t("inbox.section.earlier"),
        groups: [] as InboxGroup[],
      },
    ];
    for (const group of visibleGroups) {
      const key =
        viewTab === "attention" && group.needsAttention
          ? "needsAction"
          : group.activityAt >= startOfToday.getTime()
            ? "today"
            : "earlier";
      buckets.find((bucket) => bucket.key === key)?.groups.push(group);
    }
    return buckets.filter((bucket) => bucket.groups.length > 0);
  }, [visibleGroups, viewTab, t]);

  /** 详情页返回列表：清掉钉住的行，让列表按最新数据正常收敛 */
  const backToList = () => {
    setSelectedGroupKey(null);
    setPinnedGroup(null);
    setFocusGroupKey(null);
  };

  /**
   * 应用顶栏槽位：一级页不注入（页头写在内容区，与自动化/资料库一致）；
   * 二级页给面包屑「收件箱 › 事项标题」。
   */
  const headerContent = selectedGroup ? (
    <>
      <nav
        data-drag-region="false"
        aria-label={t("inbox.title")}
        className="flex min-w-0 shrink-0 items-center gap-1 text-sm"
      >
        <button
          type="button"
          onClick={backToList}
          className="text-muted-foreground hover:text-foreground rounded px-1 py-0.5 transition-colors"
        >
          {t("inbox.title")}
        </button>
        <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span
          className="max-w-60 truncate font-semibold whitespace-nowrap"
          title={selectedGroup.title}
        >
          {selectedGroup.title}
        </span>
      </nav>
      <span className="min-w-0 flex-1" />
    </>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {headerSlot ? createPortal(headerContent, headerSlot) : null}

      {!selectedGroup ? (
      <div
        onKeyDown={(event) => {
          if (selectMode && event.key === "Escape") {
            event.preventDefault();
            exitSelectMode();
          }
        }}
        onFocusCapture={() => {
          listHasFocusRef.current = true;
        }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && !event.currentTarget.contains(next)) {
            listHasFocusRef.current = false;
          }
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* 页头与视图/来源工具条固定，只有下方列表区内部滚动 */}
        <div className="mx-auto flex w-full max-w-7xl shrink-0 flex-col gap-4 px-6 pt-10 md:px-8 md:pt-12">
          {/* 一级页页头：标题 + 搜索/筛选/刷新（批量模式下换成动作条） */}
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-1">
              <h1 className="text-2xl font-bold tracking-tight">
                {t("inbox.title")}
              </h1>
              <p className="text-muted-foreground text-sm">
                {t("inbox.subtitle")}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
        {selectMode ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Checkbox
              checked={allVisibleSelected}
              indeterminate={!allVisibleSelected && selectedCount > 0}
              onCheckedChange={(checked) => toggleSelectAll(checked === true)}
              aria-label={t("inbox.batch.selectAll")}
              disabled={batchBusy}
              className="mx-0.5"
            />
            <span
              aria-live="polite"
              className={cn(
                "min-w-0 flex-1 truncate text-xs",
                selectedCount > 0 ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {selectedCount > 0
                ? t("inbox.batch.selected", { count: selectedCount })
                : t("inbox.batch.hint")}
            </span>
            <div className="flex shrink-0 items-center gap-0.5">
              {selectedUnreadIds.length > 0 ? (
                <TooltipIconButton
                  tooltip={t("inbox.batch.markRead")}
                  side="bottom"
                  className="text-muted-foreground size-6"
                  disabled={batchBusy}
                  onClick={() =>
                    void runBatchUpdate(
                      selectedUnreadIds,
                      { read: true },
                      "inbox.batch.doneRead",
                    )
                  }
                >
                  <MailCheckIcon className="size-3.5" />
                </TooltipIconButton>
              ) : null}
              {selectedReadIds.length > 0 ? (
                <TooltipIconButton
                  tooltip={t("inbox.batch.markUnread")}
                  side="bottom"
                  className="text-muted-foreground size-6"
                  disabled={batchBusy}
                  onClick={() =>
                    void runBatchUpdate(
                      selectedReadIds,
                      { read: false },
                      "inbox.batch.doneUnread",
                    )
                  }
                >
                  <MailIcon className="size-3.5" />
                </TooltipIconButton>
              ) : null}
              {selectedArchiveIds.length > 0 ? (
                <TooltipIconButton
                  tooltip={t("inbox.batch.archive")}
                  side="bottom"
                  className="text-muted-foreground size-6"
                  disabled={batchBusy}
                  onClick={() =>
                    void runBatchUpdate(
                      selectedArchiveIds,
                      { archived: true },
                      "inbox.batch.doneArchive",
                    )
                  }
                >
                  <ArchiveIcon className="size-3.5" />
                </TooltipIconButton>
              ) : null}
              {selectedUnarchiveIds.length > 0 ? (
                <TooltipIconButton
                  tooltip={t("inbox.batch.unarchive")}
                  side="bottom"
                  className="text-muted-foreground size-6"
                  disabled={batchBusy}
                  onClick={() =>
                    void runBatchUpdate(
                      selectedUnarchiveIds,
                      { archived: false },
                      "inbox.batch.doneUnarchive",
                    )
                  }
                >
                  <ArchiveRestoreIcon className="size-3.5" />
                </TooltipIconButton>
              ) : null}
              {viewTab === "attention" && selectedCount > 0 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label={t("inbox.batch.snooze")}
                        title={t("inbox.batch.snooze")}
                        className="text-muted-foreground hover:bg-muted inline-flex size-6 items-center justify-center rounded-md transition-colors"
                      />
                    }
                  >
                    <ClockIcon className="size-3.5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-40 p-1">
                    <DropdownMenuItem onClick={() => snoozeSelected("1h")}>
                      <ClockIcon className="size-4" />
                      {t("inbox.row.snooze1h")}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => snoozeSelected("tomorrow")}
                    >
                      <ClockIcon className="size-4" />
                      {t("inbox.row.snoozeTomorrow")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => snoozeSelected("1w")}>
                      <ClockIcon className="size-4" />
                      {t("inbox.row.snooze1w")}
                    </DropdownMenuItem>
                    {selectedGroups.some((group) =>
                      group.items.some((item) => item.snoozedUntil),
                    ) ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={() => snoozeSelected(null)}>
                          <ClockIcon className="size-4" />
                          {t("inbox.row.unsnooze")}
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {selectedDeletableCount > 0 ? (
                <TooltipIconButton
                  tooltip={t("inbox.batch.delete")}
                  side="bottom"
                  className="text-muted-foreground hover:text-destructive size-6"
                  onClick={deleteSelected}
                >
                  <Trash2Icon className="size-3.5" />
                </TooltipIconButton>
              ) : null}
              <TooltipIconButton
                tooltip={t("inbox.batch.exit")}
                side="bottom"
                className="text-muted-foreground size-6"
                onClick={exitSelectMode}
              >
                <XIcon className="size-3.5" />
              </TooltipIconButton>
            </div>
          </div>
        ) : (
        <div className="flex min-w-0 items-center gap-2">
          <InputGroup className="w-44 md:w-56">
            <InputGroupAddon className="text-muted-foreground">
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("inbox.searchPlaceholder")}
              aria-label={t("inbox.searchPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              className="text-sm"
            />
            {query ? (
              <InputGroupAddon align="inline-end">
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground grid size-5 place-items-center rounded-full"
                  aria-label={t("inbox.searchClear")}
                  onClick={() => setQuery("")}
                >
                  <XIcon className="size-3" />
                </button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          <div className="flex shrink-0 items-center gap-1">
            <DropdownMenu
              open={filterOpen}
              onOpenChange={(next) => {
                setFilterOpen(next);
                if (!next) {
                  setProjectQuery("");
                  setTeamQuery("");
                }
              }}
            >
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className={cn(
                      "text-muted-foreground relative size-8 shrink-0",
                      filterActive && "text-foreground",
                    )}
                    aria-label={filterButtonLabel}
                    title={filterButtonLabel}
                  />
                }
              >
                <FilterIcon className="size-4" />
                {filterActive ? (
                  <span className="bg-primary text-primary-foreground absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full px-1 text-3xs font-semibold tabular-nums">
                    {activeAdvancedCount}
                  </span>
                ) : null}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56 p-1">
              <DropdownMenuSub>
                <FilterSubTrigger
                  label={t("inbox.filterMenu.source")}
                  value={selectedSourceLabel}
                />
                <DropdownMenuSubContent className="w-48 p-1">
                  <DropdownMenuRadioGroup
                    value={sourceId}
                    onValueChange={(value) => changeSource(value)}
                  >
                    {sourceTabs.map((tab) => {
                      const Icon = tab.icon;
                      return (
                        <DropdownMenuRadioItem
                          key={tab.id}
                          value={tab.id}
                          className="gap-2"
                        >
                          {tab.provider ? (
                            <ProviderMark provider={tab.provider} />
                          ) : Icon ? (
                            <Icon className="size-4 shrink-0" />
                          ) : null}
                          <span className="min-w-0 flex-1 truncate">
                            {tab.label}
                          </span>
                        </DropdownMenuRadioItem>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {viewTab === "attention" ? (
                <DropdownMenuSub>
                  <FilterSubTrigger
                    label={t("inbox.filterMenu.snoozedItems")}
                    value={selectedSnoozedLabel}
                  />
                  <DropdownMenuSubContent className="w-36 p-1">
                    <DropdownMenuRadioGroup
                      value={advanced.includeSnoozed ? "show" : "hide"}
                      onValueChange={(value) =>
                        applyAdvanced({
                          ...advanced,
                          includeSnoozed: value === "show",
                        })
                      }
                    >
                      <FilterChoice
                        label={t("inbox.filterMenu.snoozedHide")}
                        value="hide"
                      />
                      <FilterChoice
                        label={t("inbox.filterMenu.snoozedShow")}
                        value="show"
                      />
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {(sourceId === "all" || localTab) &&
              (projectChoices.length > 0 || advanced.project !== "all") ? (
                <DropdownMenuSub>
                  <FilterSubTrigger
                    label={t("inbox.filterMenu.project")}
                    value={selectedProjectLabel}
                  />
                  <DropdownMenuSubContent className="flex max-h-[min(420px,var(--available-height))] w-64 flex-col overflow-y-hidden p-1">
                    {projectChoices.length > 0 ? (
                      <div className="px-1 pb-1">
                        <div className="relative">
                          <SearchIcon className="text-muted-foreground pointer-events-none absolute start-2 top-1/2 size-3 -translate-y-1/2" />
                          <input
                            value={projectQuery}
                            onChange={(event) =>
                              setProjectQuery(event.target.value)
                            }
                            onKeyDown={(event) => {
                              // 回车不触发菜单项；其它键留在输入框（Escape 仍关闭菜单）
                              if (event.key === "Enter") {
                                event.preventDefault();
                                event.stopPropagation();
                              } else if (event.key !== "Escape") {
                                event.stopPropagation();
                              }
                            }}
                            placeholder={t("inbox.filterMenu.searchProject")}
                            aria-label={t("inbox.filterMenu.searchProject")}
                            className="bg-muted/40 placeholder:text-muted-foreground h-7 w-full rounded-md pe-2 ps-7 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                          />
                          {projectQuery ? (
                            <button
                              type="button"
                              className="text-muted-foreground hover:text-foreground absolute top-1/2 right-1 grid size-5 -translate-y-1/2 place-items-center rounded-full"
                              aria-label={t("inbox.searchClear")}
                              onClick={(event) => {
                                event.stopPropagation();
                                setProjectQuery("");
                              }}
                            >
                              <XIcon className="size-3" />
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                      <DropdownMenuRadioGroup
                        value={advanced.project}
                        onValueChange={(value) =>
                          applyAdvanced({ ...advanced, project: value })
                        }
                      >
                        {visibleProjectChoices.map((choice) => (
                          <FilterChoice
                            key={choice.id}
                            label={choice.label}
                            value={choice.id}
                          />
                        ))}
                      </DropdownMenuRadioGroup>
                      {visibleProjectChoices.length === 0 ? (
                        <div className="text-muted-foreground px-2 py-2 text-center text-xs">
                          {t("inbox.filterMenu.noMatches")}
                        </div>
                      ) : null}
                    </div>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {localTab ? (
                <DropdownMenuSub>
                  <FilterSubTrigger
                    label={t("inbox.filterMenu.taskType")}
                    value={selectedKindLabel}
                  />
                  <DropdownMenuSubContent className="w-40 p-1">
                    <DropdownMenuRadioGroup
                      value={advanced.kind}
                      onValueChange={(value) =>
                        applyAdvanced({
                          ...advanced,
                          kind: value as InboxAdvancedFilters["kind"],
                        })
                      }
                    >
                      <FilterChoice label={t("inbox.filter.all")} value="all" />
                      {LOCAL_KINDS.map((kind) => (
                        <FilterChoice
                          key={kind}
                          label={t(`inbox.filter.${kind}`)}
                          value={kind}
                        />
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {externalTab ? (
                <DropdownMenuSub>
                  <FilterSubTrigger
                    label={t("inbox.filterMenu.externalKind")}
                    value={selectedExternalKindLabel}
                  />
                  <DropdownMenuSubContent className="w-44 p-1">
                    <DropdownMenuRadioGroup
                      value={advanced.externalKind}
                      onValueChange={(value) =>
                        applyAdvanced({
                          ...advanced,
                          externalKind:
                            value as InboxAdvancedFilters["externalKind"],
                        })
                      }
                    >
                      <FilterChoice
                        label={t("inbox.filterMenu.externalAll")}
                        value="all"
                      />
                      <FilterChoice
                        label={t("inbox.filterMenu.externalIssue")}
                        value="issue"
                      />
                      <FilterChoice
                        label={t("inbox.filterMenu.externalPr")}
                        value="pr"
                      />
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {externalTab ? (
                <DropdownMenuSub>
                  <FilterSubTrigger
                    label={t("inbox.filterMenu.status")}
                    value={selectedStatusLabel}
                  />
                  <DropdownMenuSubContent className="w-40 p-1">
                    <DropdownMenuRadioGroup
                      value={advanced.status}
                      onValueChange={(value) =>
                        applyAdvanced({
                          ...advanced,
                          status: value as InboxAdvancedFilters["status"],
                        })
                      }
                    >
                      <FilterChoice
                        label={t("inbox.filterMenu.statusAll")}
                        value="all"
                      />
                      <FilterChoice
                        label={t("inbox.filterMenu.statusOpen")}
                        value="open"
                      />
                      <FilterChoice
                        label={t("inbox.filterMenu.statusClosed")}
                        value="closed"
                      />
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              <DropdownMenuSub>
                <FilterSubTrigger
                  label={t("inbox.filterMenu.time")}
                  value={selectedTimeLabel}
                />
                <DropdownMenuSubContent className="w-40 p-1">
                  <DropdownMenuRadioGroup
                    value={advanced.time}
                    onValueChange={(value) =>
                      applyAdvanced({
                        ...advanced,
                        time: value as InboxAdvancedFilters["time"],
                      })
                    }
                  >
                    <FilterChoice label={t("inbox.filterMenu.all")} value="all" />
                    {(["today", "7d", "30d"] as const).map((time) => (
                      <FilterChoice
                        key={time}
                        label={t(`inbox.filterMenu.times.${time}`)}
                        value={time}
                      />
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {externalTab && teams.length > 0 ? (
                <DropdownMenuSub>
                  <FilterSubTrigger
                    label={t("inbox.filterMenu.team")}
                    value={selectedTeamLabel}
                  />
                  <DropdownMenuSubContent className="flex max-h-[min(420px,var(--available-height))] w-64 flex-col overflow-y-hidden p-1">
                    {teams.length > 6 ? (
                      <div className="px-1 pb-1">
                        <div className="relative">
                          <SearchIcon className="text-muted-foreground pointer-events-none absolute start-2 top-1/2 size-3 -translate-y-1/2" />
                          <input
                            value={teamQuery}
                            onChange={(event) => setTeamQuery(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                event.stopPropagation();
                              } else if (event.key !== "Escape") {
                                event.stopPropagation();
                              }
                            }}
                            placeholder={t("inbox.filterMenu.searchTeam")}
                            aria-label={t("inbox.filterMenu.searchTeam")}
                            className="bg-muted/40 placeholder:text-muted-foreground h-7 w-full rounded-md pe-2 ps-7 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                          />
                        </div>
                      </div>
                    ) : null}
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                      <DropdownMenuRadioGroup
                        value={advanced.team}
                        onValueChange={(value) =>
                          applyAdvanced({ ...advanced, team: value })
                        }
                      >
                        <FilterChoice label={t("inbox.filterMenu.all")} value="all" />
                        {visibleTeams.map((team) => (
                          <FilterChoice key={team} label={team} value={team} />
                        ))}
                      </DropdownMenuRadioGroup>
                      {visibleTeams.length === 0 ? (
                        <div className="text-muted-foreground px-2 py-2 text-center text-xs">
                          {t("inbox.filterMenu.noMatches")}
                        </div>
                      ) : null}
                    </div>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  setProjectQuery("");
                  setTeamQuery("");
                  applyAdvanced({ ...DEFAULT_INBOX_ADVANCED });
                }}
              >
                <RotateCcwIcon className="size-4" />
                {t("inbox.filterMenu.reset")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  setFilterOpen(false);
                  requestSettingsSection("inbox-sources");
                }}
              >
                <PlusIcon className="size-4" />
                {hasConnectors
                  ? t("inbox.issue.manageSources")
                  : t("inbox.issue.addSource")}
              </DropdownMenuItem>
            </DropdownMenuContent>
            </DropdownMenu>
            {visibleGroups.length > 0 ? (
              <TooltipIconButton
                tooltip={t("inbox.batch.select")}
                side="bottom"
                className="text-muted-foreground size-8 shrink-0"
                onClick={() => {
                  setSelectedKeys((prev) =>
                    prev.size === 0 ? prev : new Set(),
                  );
                  setSelectMode(true);
                  focusFirstVisibleRow();
                }}
              >
                <ListChecksIcon className="size-4" />
              </TooltipIconButton>
            ) : null}
            <TooltipIconButton
              tooltip={t("inbox.refresh")}
              side="bottom"
              className="text-muted-foreground size-8 shrink-0"
              disabled={refreshing}
              onClick={spinRefresh}
            >
              <RotateCwIcon
                className={cn("size-4", refreshing && "animate-spin")}
              />
            </TooltipIconButton>
          </div>
        </div>
        )}
            {!selectMode &&
            viewTab === "attention" &&
            (inboxBadgeCount(snap.counts) > 0 ||
              (advanced.includeSnoozed && snap.counts.unread > 0)) ? (
              <TooltipIconButton
                tooltip={t("inbox.markAllRead")}
                side="bottom"
                className="text-muted-foreground size-8 shrink-0"
                onClick={() => void markAllRead()}
              >
                <CheckCheckIcon className="size-4" />
              </TooltipIconButton>
            ) : null}
            </div>
          </div>

          {/* 视图 + 来源 chips：视图级切换用黑胶囊，来源用中性 chip */}
          <div className="flex flex-wrap items-center gap-3 pb-1">
            <Segmented
              value={viewTab}
              ariaLabel={t("inbox.issue.viewFilter")}
              options={VIEW_TABS.map((tab) => ({
                value: tab,
                label: t(`inbox.tabs.${tab}`),
              }))}
              onChange={changeViewTab}
            />
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {sourceTabs.map((tab) => {
                const Icon = tab.icon;
                const active = tab.id === sourceId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => changeSource(tab.id)}
                    className={cn(
                      "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
                      active
                        ? "bg-selected text-foreground font-medium"
                        : "text-muted-foreground hover:bg-hover hover:text-foreground",
                    )}
                  >
                    {tab.provider ? (
                      <ProviderMark provider={tab.provider} />
                    ) : Icon ? (
                      <Icon className="size-3.5 shrink-0" />
                    ) : null}
                    <span className="truncate">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div
          ref={listScrollRef}
          className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
        >
          <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 px-6 pt-4 pb-12 md:px-8">

        {/* Token 失效 / 同步失败：一条窄提示 + 重试同步 / 重新连接 */}
        {brokenSources.length > 0 ? (
          <div className="bg-destructive/10 text-destructive-strong flex flex-wrap items-start gap-2 rounded-lg px-2.5 py-2 text-xs leading-5">
            <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1 basis-40 space-y-0.5">
              {brokenSources.map((entry) => {
                const label =
                  PROVIDER_META[entry.connector.provider]?.label ??
                  entry.connector.provider;
                const rawError =
                  entry.status?.lastError ??
                  t("settings.inboxSources.status.error");
                // 后端错误已带「Jira:」前缀时不再重复拼一次
                const message =
                  rawError.startsWith(`${label}:`) ||
                  rawError.startsWith(`${label}：`)
                    ? rawError.slice(label.length + 1).trimStart()
                    : rawError;
                return (
                  <p
                    key={entry.connector.id}
                    className="line-clamp-2 break-words"
                    title={`${label}：${message}`}
                  >
                    <span className="font-medium">{label}</span>
                    <span className="opacity-80">：{message}</span>
                  </p>
                );
              })}
            </div>
            {/* 网络抖动/代理重启：重试一轮立即恢复，不等退避 */}
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="bg-background/70 h-7 px-2 text-xs"
                disabled={retryingBroken}
                onClick={() => void retryBrokenSources()}
              >
                {t("inbox.issue.retrySync")}
              </Button>
              {brokenSources.some(
                (entry) => entry.status?.state === "needs_auth",
              ) ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="bg-background/70 h-7 px-2 text-xs"
                  onClick={() => requestSettingsSection("inbox-sources")}
                >
                  {t("inbox.issue.reconnect")}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {snap.error ? (
          <div
            role="alert"
            className="border-destructive/20 bg-destructive/5 text-destructive-strong flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs leading-5"
          >
            <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">
              {t("inbox.error.loadFailed")}：{snap.error}
            </span>
            <Button
              variant="ghost"
              size="xs"
              className="shrink-0 gap-1"
              disabled={refreshing}
              onClick={spinRefresh}
            >
              <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} />
              {t("common.action.retry")}
            </Button>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-col gap-6">
          {awaitingGroups ? (
            !showLoading ? (
              // 延迟期内先留白：数据很快到达时，骨架屏根本不会出现
              <div className="min-h-40" aria-busy="true" />
            ) : !snap.loaded ? (
              <div className="flex flex-col gap-2" aria-hidden="true">
                {Array.from({ length: 5 }).map((_, index) => (
                  <div
                    key={index}
                    className="bg-muted/40 h-20 animate-pulse rounded-xl"
                  />
                ))}
              </div>
            ) : (
              <div
                className="text-muted-foreground flex min-h-40 items-center justify-center gap-2 text-xs"
                aria-busy="true"
              >
                <Loader2Icon className="size-3.5 animate-spin" />
                {t("inbox.loading")}
              </div>
            )
          ) : visibleGroups.length === 0 ? (
            <EmptyState
              illustration={<InboxEmptyArt className="w-40" />}
              title={null}
              description={empty.description}
              className="min-h-80 px-6 py-10"
              action={
                filtered ? (
                  <Button
                    variant="link"
                    className={"cursor-pointer"}
                    // className="text-muted-foreground hover:text-foreground h-7 gap-1 px-2 text-xs"
                    onClick={clearInboxFilters}
                  >
                    <RotateCcwIcon className="size-3.5" />
                    {t("inbox.empty.clearFilters")}
                  </Button>
                ) : viewTab === "attention" ? (
                  <div className="flex flex-col items-center gap-1">
                    {snoozedUnread > 0 ? (
                      <Button
                         variant="link"
                        onClick={() =>
                          applyAdvanced({ ...advanced, includeSnoozed: true })
                        }
                      >
                        <ClockIcon className="size-3.5" />
                        {t("inbox.empty.snoozedUnread", {
                          count: snoozedUnread,
                        })}
                      </Button>
                    ) : null}
                    <Button
                       variant="link"
                      onClick={() => requestSettingsSection("inbox-sources")}
                    >
                      <PlusIcon className="size-3.5" />
                      {hasConnectors
                        ? t("inbox.issue.manageSources")
                        : t("inbox.issue.addSource")}
                    </Button>
                  </div>
                ) : null
              }
            />
          ) : (
            <div
              key={listScope}
              className={cn(
                "animate-in fade-in-0 slide-in-from-bottom-1 flex flex-col gap-6 transition-opacity duration-150 motion-reduce:animate-none",
                // 旧列表先垫着，新数据到达前不可点，避免误点不属于当前 Tab 的条目
                showingCachedGroups && "pointer-events-none opacity-60",
              )}
            >
              {sections.map((section) => (
                <section key={section.key} className="flex flex-col">
                  <div className="text-muted-foreground flex items-center gap-2 px-1 pb-1 text-xs font-medium">
                    <span>{section.label}</span>
                    <span className="bg-muted text-muted-foreground inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-3xs tabular-nums">
                      {section.groups.length}
                    </span>
                    <span className="bg-border/60 h-px flex-1" />
                  </div>
                  {section.groups.map((group) => {
                const active = !selectMode && group.key === selectedGroupKey;
                const selected =
                  selectMode && selectedKeys.has(group.key);
                const focusTarget =
                  (focusGroupKey ?? selectedGroupKey ?? visibleGroups[0]?.key) ===
                  group.key;
                const item = group.latest;
                const top = topLineOf(group, t);
                const bottom = bottomLineOf(group, t);
                const snoozed = group.items.some(
                  (entry) =>
                    entry.snoozedUntil &&
                    Date.parse(entry.snoozedUntil) > Date.now(),
                );
                const canArchiveGroup =
                  archivableItemIdsOfGroup(group, true).length > 0;
                const canUnarchiveGroup =
                  archivableItemIdsOfGroup(group, false).length > 0;
                const canDeleteGroup = group.items.some(
                  (entry) => entry.state !== "open",
                );
                return (
                  <div key={group.key} className="group/row relative">
                  <ContextMenu>
                    <ContextMenuTrigger
                      render={
                        <button
                          type="button"
                          data-inbox-group={group.key}
                          aria-current={active}
                          role={selectMode ? "checkbox" : undefined}
                          aria-checked={selectMode ? selected : undefined}
                          tabIndex={showingCachedGroups || !focusTarget ? -1 : 0}
                          disabled={showingCachedGroups}
                          onFocus={() => setFocusGroupKey(group.key)}
                          onKeyDown={(event) => moveRowFocus(event, group)}
                          onClick={() => {
                            if (selectMode) {
                              toggleGroupSelected(group.key);
                              return;
                            }
                            // 先钉住这一行：markGroupRead 之后它会离开待关注，
                            // 不能等刷新回来再补，否则中间会空一帧
                            pinGroupWhileReading(group);
                            setSelectedGroupKey(group.key);
                            markGroupRead(group);
                          }}
                          className={cn(
                            "group flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-hover active:bg-active focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
                            (active || selected) && "bg-selected",
                          )}
                        />
                      }
                    >
                    <span
                      className="grid size-7 shrink-0 place-items-center"
                      aria-hidden
                    >
                      {selectMode ? (
                        // 槽位保持 28px（与类型图标同列，进出批量模式文字不横移），
                        // 但勾选指示缩到 16px：之前是把整块 28px 类型图标底涂成主色，
                        // 比行内 12px/14px 文字大一圈，读起来像按钮而不是复选框。
                        // 尺寸/描边对齐 components/ui/checkbox（页头全选用同一个）。
                        <span
                          className={cn(
                            "grid size-4 place-items-center rounded-xs border transition-colors",
                            selected
                              ? "border-primary bg-primary text-primary-foreground"
                              : "border-input bg-transparent",
                          )}
                        >
                          {selected ? <CheckIcon className="size-3.5" /> : null}
                        </span>
                      ) : (
                        <span className="border-border/60 bg-background text-muted-foreground grid size-7 place-items-center rounded-md border">
                          <InboxRowGlyph item={item} />
                        </span>
                      )}
                    </span>
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="text-muted-foreground shrink-0 text-xs">
                        {top}
                      </span>
                      <span
                        className={cn(
                          "min-w-0 truncate text-sm",
                          group.hasUnread
                            ? "text-foreground font-semibold"
                            : "text-foreground font-normal",
                        )}
                        title={bottom || undefined}
                      >
                        {group.title}
                      </span>
                      {snoozed ? (
                        <span
                          className="text-muted-foreground inline-flex shrink-0 items-center"
                          title={t("inbox.row.snoozed")}
                          aria-label={t("inbox.row.snoozed")}
                        >
                          <ClockIcon className="size-3" />
                        </span>
                      ) : null}
                      {group.hasUnread ? (
                        <>
                          <span
                            className="bg-primary size-1.5 shrink-0 rounded-full"
                            aria-hidden
                          />
                          <span className="sr-only">{t("inbox.row.unread")}</span>
                        </>
                      ) : null}
                    </div>
                    <span className="text-muted-foreground shrink-0 text-xs tabular-nums transition-opacity group-hover/row:opacity-0">
                      {relativeTime(group.updatedAt, t)}
                    </span>
                    </ContextMenuTrigger>
                    {/* 默认 min-w-32（128px）对「图标 + 中文/英文标签」偏窄，
                        对齐面板标签/面板视口右键菜单的 min-w-44。 */}
                    <ContextMenuContent className="min-w-44">
                      <ContextMenuItem onClick={() => void handleMarkUnread(item)}>
                        <MailIcon className="size-4" />
                        {t("inbox.row.markUnread")}
                      </ContextMenuItem>
                      {!readOnly ? (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            onClick={() => void applySnooze(group.items, "1h")}
                          >
                            <ClockIcon className="size-4" />
                            {t("inbox.row.snooze1h")}
                          </ContextMenuItem>
                          <ContextMenuItem
                            onClick={() =>
                              void applySnooze(group.items, "tomorrow")
                            }
                          >
                            <ClockIcon className="size-4" />
                            {t("inbox.row.snoozeTomorrow")}
                          </ContextMenuItem>
                          <ContextMenuItem
                            onClick={() => void applySnooze(group.items, "1w")}
                          >
                            <ClockIcon className="size-4" />
                            {t("inbox.row.snooze1w")}
                          </ContextMenuItem>
                          {group.items.some((entry) => entry.snoozedUntil) ? (
                            <ContextMenuItem
                              onClick={() => void applySnooze(group.items, null)}
                            >
                              <ClockIcon className="size-4" />
                              {t("inbox.row.unsnooze")}
                            </ContextMenuItem>
                          ) : null}
                          <ContextMenuSeparator />
                        </>
                      ) : null}
                      {canUnarchiveGroup ? (
                        <ContextMenuItem
                          onClick={() => void handleGroupArchive(group, false)}
                        >
                          <ArchiveRestoreIcon className="size-4" />
                          {t("inbox.row.unarchive")}
                        </ContextMenuItem>
                      ) : null}
                      {canArchiveGroup ? (
                        <ContextMenuItem
                          onClick={() => void handleGroupArchive(group, true)}
                        >
                          <ArchiveIcon className="size-4" />
                          {t("inbox.row.archive")}
                        </ContextMenuItem>
                      ) : null}
                      {canDeleteGroup ? (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            variant="destructive"
                            onClick={() => requestDelete(group.items, group.title)}
                          >
                            <Trash2Icon className="size-4" />
                            {t("inbox.row.delete")}
                          </ContextMenuItem>
                        </>
                      ) : null}
                    </ContextMenuContent>
                  </ContextMenu>
                  {/* 悬浮显示的更多操作：右键菜单之外给鼠标用户一个可见入口 */}
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon"
                          className="text-muted-foreground hover:text-foreground absolute top-1/2 right-1 size-7 -translate-y-1/2 opacity-0 transition-opacity group-hover/row:opacity-100 focus-visible:opacity-100"
                          aria-label={t("inbox.row.moreActions")}
                          title={t("inbox.row.moreActions")}
                        />
                      }
                    >
                      <MoreHorizontalIcon className="size-4" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-44">
                      <DropdownMenuItem
                        onClick={() => void handleMarkUnread(item)}
                      >
                        <MailIcon className="size-4" />
                        {t("inbox.row.markUnread")}
                      </DropdownMenuItem>
                      {!readOnly ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() =>
                              void applySnooze(group.items, "1h")
                            }
                          >
                            <ClockIcon className="size-4" />
                            {t("inbox.row.snooze1h")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() =>
                              void applySnooze(group.items, "tomorrow")
                            }
                          >
                            <ClockIcon className="size-4" />
                            {t("inbox.row.snoozeTomorrow")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() =>
                              void applySnooze(group.items, "1w")
                            }
                          >
                            <ClockIcon className="size-4" />
                            {t("inbox.row.snooze1w")}
                          </DropdownMenuItem>
                          {group.items.some(
                            (entry) => entry.snoozedUntil,
                          ) ? (
                            <DropdownMenuItem
                              onClick={() =>
                                void applySnooze(group.items, null)
                              }
                            >
                              <ClockIcon className="size-4" />
                              {t("inbox.row.unsnooze")}
                            </DropdownMenuItem>
                          ) : null}
                          <DropdownMenuSeparator />
                        </>
                      ) : null}
                      {canUnarchiveGroup ? (
                        <DropdownMenuItem
                          onClick={() =>
                            void handleGroupArchive(group, false)
                          }
                        >
                          <ArchiveRestoreIcon className="size-4" />
                          {t("inbox.row.unarchive")}
                        </DropdownMenuItem>
                      ) : null}
                      {canArchiveGroup ? (
                        <DropdownMenuItem
                          onClick={() => void handleGroupArchive(group, true)}
                        >
                          <ArchiveIcon className="size-4" />
                          {t("inbox.row.archive")}
                        </DropdownMenuItem>
                      ) : null}
                      {canDeleteGroup ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() =>
                              requestDelete(group.items, group.title)
                            }
                          >
                            <Trash2Icon className="size-4" />
                            {t("inbox.row.delete")}
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  </div>
                );
                  })}
                </section>
              ))}
            </div>
          )}
          {snap.nextCursor ? (
            <div
              ref={loadMoreRef}
              className="flex items-center justify-center py-3"
            >
              {snap.loading ? (
                <span className="border-muted-foreground/30 border-t-foreground size-3.5 animate-spin rounded-full border" />
              ) : (
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground text-xs"
                  onClick={() => void loadMoreInbox()}
                >
                  {t("inbox.loadMore")}
                </button>
              )}
            </div>
          ) : null}
        </div>
          </div>
        </div>
      </div>
      ) : null}

      {/* 二级页：阅读窗 */}
      {selectedGroup && selectedItem ? (
      <section
        ref={detailScrollRef}
        className="h-full min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]"
      >
        {selectedItem.kind === "external" ? (
          <ExternalIssueDetail
            key={selectedItem.id}
            item={selectedItem}
            readOnly={readOnly}
            onArchive={handleArchive}
            onMarkUnread={handleMarkUnread}
            onMarkRead={handleMarkRead}
            onRequestDelete={(item) => requestDelete([item])}
            onSnooze={(item, preset) => void applySnooze([item], preset)}
            onSendToAgent={sendToAgent}
          />
        ) : (
          <LocalItemDetail
            key={selectedItem.id}
            item={selectedItem}
            detail={selectedItemDetail}
            loading={selectedItemDetailLoading}
            error={selectedItemDetailError}
            readOnly={readOnly}
            onAction={handleAction}
            onOpenSession={openItemSession}
            onArchive={handleArchive}
            onMarkUnread={handleMarkUnread}
            onRequestDelete={(item) => requestDelete([item])}
          />
        )}
      </section>
      ) : null}

      <AlertDialog
        open={deleteRequest !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteRequest(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteRequest?.label
                ? t("inbox.detail.deleteBulkTitle", {
                    name: deleteRequest.label,
                    count: deleteRequest.items.length,
                  })
                : deleteRequest && deleteRequest.items.length > 1
                  ? t("inbox.batch.deleteTitle", {
                      count: deleteRequest.items.length,
                    })
                  : t("inbox.detail.deleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("inbox.detail.deleteDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.action.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => void confirmDelete()}
            >
              {t("common.action.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

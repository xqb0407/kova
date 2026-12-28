"use client";

/**
 * 自动化管理页（主区整页视图）：侧边栏「自动化」菜单激活时替换聊天区渲染。
 * 清单来自 lib/automations 镜像 store（sidecar 事实源）；实时运行态来自
 * lib/automation-live 帧投影。
 *
 * 版式与资料库一级页同构（单栏居中，max-w-7xl）：
 * - 一级页：标题 + 副标题 + 工具条（搜索 / 批量管理 / 刷新）+ 卡片网格
 *   （虚线新建卡 + 任务卡：名称 / 排期 + 运行时间 / 运行次数，卡尾启用开关
 *   与 ⋯ 菜单）；
 * - 二级页（详情编辑器 / 运行记录）：顶栏面包屑「自动化 › 任务名」，内容全宽，
 *   编辑器自带 max-w-3xl 内容列；「新建任务」直接铺空白表单，模板卡已在一级页。
 *
 * 批量管理保留：工具条进入批量态（全选/启停/删除/退出），卡片右上角换勾选。
 */

import { useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useAui } from "@assistant-ui/react";
import {
  AlertCircleIcon,
  ChevronRightIcon,
  ClockIcon,
  FilterIcon,
  ListChecksIcon,
  Loader2Icon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  PowerIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { AutomationsEmptyArt } from "@/components/ui/empty-illustrations";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Segmented } from "@/components/custom-ui/segmented";
import {
  clearAutomationHistory,
  deleteAutomation,
  deleteAutomationHistory,
  getAutomationSessionForRun,
  refreshAutomations,
  runAutomationNow,
  setAutomationEnabled,
  useAutomations,
  type AutomationTask,
  type AutomationTemplate,
} from "@/lib/automation/automations";
import { piRequest } from "@/lib/pi/pi-bridge";
import { useAutomationRunning } from "@/lib/automation/automation-live";
import {
  filterHistoryItems,
  filterTasks,
  flattenRunHistory,
  historyStatusLabel,
  isStoppedMessage,
  type HistoryGroupMode,
} from "@/lib/automation/automation-history";
import {
  describeSchedule,
  nextRunLabel,
  relativePast,
} from "@/lib/automation/automation-format";
import { isEventOnlySchedule } from "@/lib/automation/triggers";
import { useThreadItems } from "@/lib/thread-list/thread-items";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { AutomationEditorPane } from "./automation-editor-pane";
import { HistoryEmptyState } from "./automation-empty";
import { RunHistoryTimeline } from "./run-history-timeline";
import { TemplateGrid } from "./template-gallery";
import { TooltipIconButton } from "../assistant-ui/elements/tooltip-icon-button";

/** 30s 心跳：倒计时/相对时间标签自然刷新（避免逐秒重渲染整页） */
function useNowTick(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** 运行记录状态筛选：与时间线上的胶囊文案一一对应（「已停止」是展示态） */
const HISTORY_STATUS_FILTERS = [
  "success",
  "error",
  "stopped",
  "running",
  "queued",
  "paused",
  "resumed",
] as const;

/** 运行记录筛选浮层：分组粒度 + 状态（跨任务视图再加任务），一级页与详情页共用 */
const HistoryFilterPopover: FC<{
  mode: HistoryGroupMode;
  onModeChange: (mode: HistoryGroupMode) => void;
  status: string;
  onStatusChange: (status: string) => void;
  /** 跨任务视图才传任务筛选；任务详情固定单任务 */
  tasks?: AutomationTask[];
  taskId?: string;
  onTaskChange?: (taskId: string) => void;
}> = ({ mode, onModeChange, status, onStatusChange, tasks, taskId, onTaskChange }) => {
  const t = useT();
  const filterCount =
    Number(!!taskId && taskId !== "all") + Number(status !== "all");
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5">
            <FilterIcon className="size-4" />
            {t("automation.history.filter")}
            {filterCount > 0 && (
              <span className="bg-primary text-primary-foreground grid size-4 place-items-center rounded-full text-3xs tabular-nums">
                {filterCount}
              </span>
            )}
          </Button>
        }
      />
      <PopoverContent align="end" className="w-72 gap-3">
        <div className="grid gap-2">
          <span className="text-muted-foreground text-ui font-medium">
            {t("automation.history.groupLabel")}
          </span>
          <Segmented<HistoryGroupMode>
            stretch
            value={mode}
            ariaLabel={t("automation.history.groupLabel")}
            options={[
              { value: "day", label: t("automation.history.groupDay") },
              { value: "week", label: t("automation.history.groupWeek") },
              { value: "month", label: t("automation.history.groupMonth") },
            ]}
            onChange={onModeChange}
          />
        </div>
        {tasks && onTaskChange && taskId !== undefined && (
          <div className="grid gap-2">
            <span className="text-muted-foreground text-ui font-medium">
              {t("automation.history.taskLabel")}
            </span>
            <Select
              value={taskId}
              onValueChange={(value) => onTaskChange(value ?? "all")}
            >
              <SelectTrigger
                className="w-full rounded-md border-input bg-background"
                aria-label={t("automation.history.taskLabel")}
              >
                <SelectValue>
                  {taskId === "all"
                    ? t("automation.history.allTasks")
                    : tasks.find((task) => task.id === taskId)?.name ||
                      t("automation.view.unnamedTask")}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("automation.history.allTasks")}</SelectItem>
                {tasks.map((task) => (
                  <SelectItem key={task.id} value={task.id}>
                    {task.name || t("automation.view.unnamedTask")}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="grid gap-2">
          <span className="text-muted-foreground text-ui font-medium">
            {t("automation.history.statusLabel")}
          </span>
          <Select
            value={status}
            onValueChange={(value) => onStatusChange(value ?? "all")}
          >
            <SelectTrigger
              className="w-full rounded-md border-input bg-background"
              aria-label={t("automation.history.statusLabel")}
            >
              <SelectValue>
                {status === "all"
                  ? t("automation.history.allStatuses")
                  : historyStatusLabel(status)}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("automation.history.allStatuses")}</SelectItem>
              {HISTORY_STATUS_FILTERS.map((option) => (
                <SelectItem key={option} value={option}>
                  {historyStatusLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </PopoverContent>
    </Popover>
  );
};

/** 一级页任务卡：名称 / 排期 + 下次运行 / 运行次数；卡尾启用开关与 ⋯ 菜单。
 *  与资料库知识库卡同版式：等宽网格、悬浮操作不占位。 */
const TaskCard: FC<{
  task: AutomationTask;
  now: number;
  highlighted: boolean;
  batchMode: boolean;
  selected: boolean;
  onSelect: () => void;
  onToggleSelect: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onRunNow: () => void;
  onDelete: () => void;
}> = ({
  task,
  now,
  highlighted,
  batchMode,
  selected,
  onSelect,
  onToggleSelect,
  onToggleEnabled,
  onRunNow,
  onDelete,
}) => {
  const t = useT();
  const running = useAutomationRunning(task.id);
  // 用户主动 Stop 的 run 底层也记成 error，但卡片不该亮红灯/展示内部错误文案
  const errored = task.lastStatus === "error" && !isStoppedMessage(task.lastError);

  const countdown =
    task.enabled && task.nextRunAt ? nextRunLabel(task.nextRunAt, now) : "";
  // 纯事件任务（P2）：排期是内部哨兵，列表按「事件触发」展示
  const scheduleText = isEventOnlySchedule(task.schedule)
    ? t("automation.trigger.eventOnly")
    : describeSchedule(task);
  const timingLine = running
    ? t("automation.view.running")
    : countdown
      ? t("automation.view.nextRun", { countdown })
      : task.lastRunAt
        ? t("automation.view.lastRun", { time: relativePast(task.lastRunAt, now) })
        : "";
  const runCount = task.runHistory?.length ?? 0;

  return (
    <div
      className={cn(
        "group relative",
        highlighted && "ring-primary/60 rounded-xl ring-2",
      )}
    >
      <button
        type="button"
        data-automation-task={task.id}
        role={batchMode ? "checkbox" : undefined}
        aria-checked={batchMode ? selected : undefined}
        aria-busy={running || undefined}
        aria-label={
          batchMode
            ? t("automation.view.selectTaskAria", {
                name: task.name || t("automation.view.unnamedTask"),
              })
            : t("automation.view.editTask")
        }
        onClick={batchMode ? onToggleSelect : onSelect}
        className={cn(
          "hover:border-border hover:bg-hover active:bg-active bg-background flex min-h-28 w-full flex-col gap-2 rounded-xl border border-border/70 p-4 text-left transition-colors",
          batchMode ? "pl-10" : "pr-24",
          batchMode && selected && "border-primary/40 ring-primary/30 ring-1",
        )}
      >
        {/* 第一行：状态图标 + 名称 */}
        <div className="flex min-w-0 items-center gap-2">
          {errored ? (
            <AlertCircleIcon className="text-destructive size-4 shrink-0" />
          ) : running ? (
            <Loader2Icon className="text-primary size-4 shrink-0 animate-spin" />
          ) : (
            <ClockIcon className="text-muted-foreground size-4 shrink-0" />
          )}
          <span className="truncate text-base font-semibold">
            {task.name || t("automation.view.unnamedTask")}
          </span>
        </div>

        {/* 第二行：排期 · 下次/上次运行 */}
        <div
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-2xs",
            errored ? "text-destructive" : "text-muted-foreground",
          )}
        >
          <span className="min-w-0 truncate">{scheduleText}</span>
          {timingLine && (
            <>
              <span aria-hidden>·</span>
              <span className="min-w-0 truncate">{timingLine}</span>
            </>
          )}
        </div>

        {/* 第三行：最近失败原因优先，否则运行次数 */}
        <div
          className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-2xs"
          title={errored ? task.lastError : undefined}
        >
          {errored && task.lastError ? (
            <span className="text-destructive min-w-0 truncate">{task.lastError}</span>
          ) : runCount > 0 ? (
            <span className="shrink-0 tabular-nums">
              {t("automation.view.runTotal", { count: runCount })}
            </span>
          ) : (
            <span>{t("automation.view.neverRun")}</span>
          )}
        </div>
      </button>

      {/* 批量勾选：与悬浮操作同层，不嵌进 button（嵌套按钮不合法） */}
      {batchMode ? (
        <span
          className="absolute top-3 left-3 flex"
          onClick={(e) => e.stopPropagation()}
        >
          <Checkbox
            checked={selected}
            aria-label={t("automation.view.selectTaskAria", {
              name: task.name || t("automation.view.unnamedTask"),
            })}
            onCheckedChange={() => onToggleSelect()}
          />
        </span>
      ) : (
        <div
          className="absolute top-2 right-2 flex items-center gap-0.5"
          onClick={(e) => e.stopPropagation()}
        >
          {/* 启停是清单页最重要的状态，常驻卡尾 */}
          <span className="flex">
            <Switch
              size="sm"
              checked={task.enabled}
              onCheckedChange={onToggleEnabled}
              aria-label={t("automation.view.enableTaskAria", {
                name: task.name || t("automation.view.unnamedTask"),
              })}
            />
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-8 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                  aria-label={t("automation.view.moreActions")}
                  title={t("automation.view.moreActions")}
                >
                  <MoreHorizontalIcon className="size-4" />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="w-40">
              <DropdownMenuItem onClick={onRunNow}>
                <PlayIcon className="size-4" />
                {t("automation.view.runNow")}
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={onDelete}>
                <Trash2Icon className="size-4" />
                {t("automation.view.deleteTask")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
};

/** 详情宿主：useAutomationRunning 按 taskId 订阅，包一层让主视图不必条件化调 hook */
const EditorPaneHost: FC<{
  formEpochKey: string;
  task: AutomationTask | null;
  template: AutomationTemplate | null;
  historyTab?: ReactNode;
  historyFilter?: ReactNode;
  onRunNow?: () => void;
  onSaved: () => void;
  onCancel?: () => void;
  onReset?: () => void;
  onRequestClearHistory?: () => void;
  onRequestDelete?: () => void;
}> = ({
  formEpochKey,
  task,
  template,
  historyTab,
  historyFilter,
  onRunNow,
  onSaved,
  onCancel,
  onReset,
  onRequestClearHistory,
  onRequestDelete,
}) => {
  const running = useAutomationRunning(task?.id);
  return (
    <AutomationEditorPane
      key={formEpochKey}
      task={task}
      template={template}
      historyTab={historyTab}
      historyFilter={historyFilter}
      running={running}
      onRunNow={onRunNow}
      onSaved={onSaved}
      onCancel={onCancel}
      onReset={onReset}
      onRequestClearHistory={onRequestClearHistory}
      onRequestDelete={onRequestDelete}
    />
  );
};

export const AutomationsView: FC<{
  /** 跳转会话后回到聊天（清菜单选中） */
  onBackToChat?: () => void;
  /** 侧边栏 ⚡ 徽标定位请求（nonce 保证重复点击同一任务也重新选中） */
  focusTask?: { taskId: string; nonce: number } | null;
  onFocusConsumed?: () => void;
}> = ({ onBackToChat, focusTask, onFocusConsumed }) => {
  const t = useT();
  const snap = useAutomations();
  const aui = useAui();
  /** 两态：list = 任务卡片网格，detail = 详情/编辑器（新建直接铺空白表单） */
  const [view, setView] = useState<"list" | "detail">("list");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 从模板新建的进行中编辑（与 selectedId 互斥优先） */
  const [draftTemplate, setDraftTemplate] = useState<AutomationTemplate | null>(null);
  /** 空白新建的进行中编辑（右栏直接铺空白表单） */
  const [blankCreate, setBlankCreate] = useState(false);
  /** 编辑器表单重建计数：保存成功 / 重置后按最新任务数据重挂表单 */
  const [formEpoch, setFormEpoch] = useState(0);
  const [query, setQuery] = useState("");
  /** 一级页两个页签：任务卡片 / 跨任务运行记录时间线 */
  const [tab, setTab] = useState<"tasks" | "history">("tasks");
  /** 运行记录分组粒度（按天 / 按周 / 按月，见截图同款分段器） */
  const [historyMode, setHistoryMode] = useState<HistoryGroupMode>("day");
  /** 运行记录筛选：任务与状态（"all" = 全部） */
  const [historyTask, setHistoryTask] = useState("all");
  const [historyStatus, setHistoryStatus] = useState("all");
  const [historyQuery, setHistoryQuery] = useState("");
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  /** 批量删除确认框（与收件箱一致：弹窗确认，不再用二次点击 3 秒确认） */
  const [askBatchDelete, setAskBatchDelete] = useState(false);
  /** 删除任务确认框的目标（null = 关闭） */
  const [askDeleteTask, setAskDeleteTask] = useState<AutomationTask | null>(null);
  const now = useNowTick();
  const selectedTask = useMemo(
    () => snap.tasks.find((task) => task.id === selectedId) ?? null,
    [snap.tasks, selectedId],
  );

  /** 应用 Header 的页面槽位（资料库同款）：标题/摘要/刷新 portal 到顶栏 */
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHeaderSlot(
      document.querySelector<HTMLElement>('[data-slot="page-header-actions"]'),
    );
  }, []);

  // 每次进入页面主动拉一次：sidecar 可能在会话后台被 LLM 工具改过任务表
  useEffect(() => {
    void refreshAutomations();
  }, []);

  // 选中的任务被删（别处删除）时回到卡片清单，不留死详情
  useEffect(() => {
    if (view === "detail" && !draftTemplate && !blankCreate && selectedId && !selectedTask) {
      setSelectedId(null);
      setView("list");
    }
  }, [view, draftTemplate, blankCreate, selectedId, selectedTask]);

  // 徽标定位：切换到详情态选中目标任务 + 短暂描边。清单可能还在加载（首进页面），
  // 找不到任务时按帧重试几次；用完通知宿主清请求（延迟到动效结束）
  useEffect(() => {
    if (!focusTask) return;
    setDraftTemplate(null);
    setBlankCreate(false);
    setView("detail");
    let cancelled = false;
    let tries = 0;
    const locate = () => {
      if (cancelled) return;
      if (snap.tasks.some((task) => task.id === focusTask.taskId)) {
        setSelectedId(focusTask.taskId);
        setHighlightId(focusTask.taskId);
      } else if (tries++ < 8) {
        setTimeout(locate, 250);
      }
    };
    locate();
    const t1 = setTimeout(() => setHighlightId(null), 2600);
    const t2 = setTimeout(() => onFocusConsumed?.(), 2800);
    return () => {
      cancelled = true;
      clearTimeout(t1);
      clearTimeout(t2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTask?.nonce]);

  const openSession = (sessionId: string) => {
    void (async () => {
      try {
        // 与"打开分支"同款：先 reload 让列表就位，避免物化无标题临时行
        await aui.threads.reload();
        await aui.threads.switchToThread(sessionId);
        onBackToChat?.();
      } catch {
        // 会话已删：静默（sidecar 清单随后会反映）
      }
    })();
  };

  // 会话创建：退回聊天并把引导语预填进输入框。agent 模式的对话 run 挂了
  // scheduler_create/list/get/update/delete/run_now 工具组（sidecar
  // automation/mgmt-tools.ts），直接说需求即可。
  const startViaChat = () => {
    onBackToChat?.();
    requestAnimationFrame(() => {
      aui.composer.setText(t("automation.view.promptPrefill"));
    });
  };

  const selectTask = (task: AutomationTask) => {
    if (batchMode) return;
    setDraftTemplate(null);
    setBlankCreate(false);
    setSelectedId(task.id);
    setView("detail");
  };
  const openFromTemplate = (template: AutomationTemplate) => {
    setDraftTemplate(template);
    setBlankCreate(false);
    setSelectedId(null);
    setView("detail");
  };
  /** 一级页「新建」入口：直接铺一张空白表单（模板卡已在清单页，无需中间页） */
  const startBlank = () => {
    exitBatch();
    setDraftTemplate(null);
    setBlankCreate(true);
    setSelectedId(null);
    setView("detail");
    setFormEpoch((e) => e + 1);
  };
  /** 回到一级页卡片清单（顶栏面包屑 / 取消新建共用） */
  const backToList = () => {
    exitBatch();
    setDraftTemplate(null);
    setBlankCreate(false);
    setSelectedId(null);
    setView("list");
  };

  // 新建保存后定位新任务：保存前记录已知 id 集，store 刷新后多出来的那个即新任务
  const knownIdsRef = useRef<ReadonlySet<string>>(new Set());
  const [pendingCreateLocate, setPendingCreateLocate] = useState(false);
  useEffect(() => {
    if (!pendingCreateLocate) return;
    const fresh = snap.tasks.find((task) => !knownIdsRef.current.has(task.id));
    if (fresh) {
      setPendingCreateLocate(false);
      setDraftTemplate(null);
      setSelectedId(fresh.id);
      setFormEpoch((e) => e + 1);
    }
  }, [pendingCreateLocate, snap.tasks]);

  const onEditorSaved = () => {
    if (draftTemplate || blankCreate) {
      // 模板/空白新建：定位新任务（找不到就回落到选择页，清单里点选）
      setBlankCreate(false);
      knownIdsRef.current = new Set(snap.tasks.map((task) => task.id));
      setPendingCreateLocate(true);
      void refreshAutomations();
      return;
    }
    if (selectedTask) {
      // 已有任务：原地重挂表单吃进最新数据（保存应答会刷清单）
      setFormEpoch((e) => e + 1);
    }
  };

  const runNow = (task: AutomationTask) => {
    // 暂停任务立即运行：sidecar execute 对未启用任务静默跳过
    // （防重入/排队复验同样按 enabled），先恢复调度再触发，
    // 清单开关与表单开关会同步回弹，状态变化对用户可见而非无声失败
    void (async () => {
      if (!task.enabled) await setAutomationEnabled(task.id, true);
      await runAutomationNow(task.id);
    })();
  };

  const visibleTasks = useMemo(
    () => filterTasks(snap.tasks, query, "all"),
    [snap.tasks, query],
  );

  // —— 运行记录页签：摊平 → 筛选（任务/状态/搜索）→ 时间线分组 ——
  const allHistoryItems = useMemo(() => flattenRunHistory(snap.tasks), [snap.tasks]);
  const historyItems = useMemo(
    () =>
      filterHistoryItems(allHistoryItems, historyQuery, {
        taskId: historyTask,
        status: historyStatus,
      }),
    [allHistoryItems, historyQuery, historyTask, historyStatus],
  );
  // 详情页签只看当前任务；flatten 已按时间倒序，状态筛选与一级页共用
  const taskHistoryItems = useMemo(
    () =>
      selectedTask
        ? filterHistoryItems(flattenRunHistory([selectedTask]), "", {
            status: historyStatus,
          })
        : [],
    [selectedTask, historyStatus],
  );

  /** 工具条切换会卸载触发按钮：把焦点接回任务卡，空列表回落搜索框 */
  const focusFirstTask = () => {
    requestAnimationFrame(() => {
      const target =
        document.querySelector<HTMLElement>("[data-automation-task]") ??
        document.querySelector<HTMLElement>("[data-automation-search]");
      target?.focus();
    });
  };

  const exitBatch = () => {
    // 只有从批量模式退出才需要接管焦点；新建任务等路径也会调用本函数
    const wasBatch = batchMode;
    setBatchMode(false);
    setSelected(new Set());
    if (wasBatch) focusFirstTask();
  };
  const toggleSelect = (id: string) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  // 清单刷新后剔除已不存在的选中项（比如别处删了任务）
  useEffect(() => {
    if (!batchMode || selected.size === 0) return;
    const alive = new Set(snap.tasks.map((task) => task.id));
    const stale = [...selected].some((id) => !alive.has(id));
    if (stale) setSelected((cur) => new Set([...cur].filter((id) => alive.has(id))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap.tasks]);

  const batchSetEnabled = async (enabled: boolean) => {
    setBatchBusy(true);
    for (const id of selected) {
      try {
        await setAutomationEnabled(id, enabled);
      } catch {
        // 单条失败不中断其余（错误已进镜像 store 横幅）
      }
    }
    setBatchBusy(false);
    exitBatch();
  };
  const batchDelete = async () => {
    setAskBatchDelete(false);
    setBatchBusy(true);
    for (const id of selected) {
      try {
        await deleteAutomation(id);
      } catch {
        // 同上
      }
    }
    setBatchBusy(false);
    exitBatch();
  };

  // 批量工具条状态：全选判定只看筛选后可见的行
  const allVisibleSelected =
    visibleTasks.length > 0 &&
    visibleTasks.every((task) => selected.has(task.id));
  const toggleSelectAll = (checked: boolean) => {
    setSelected(
      checked ? new Set(visibleTasks.map((task) => task.id)) : new Set<string>(),
    );
  };
  const batchActionDisabled = batchBusy || selected.size === 0;
  const batchToggleDisabled = visibleTasks.length === 0;
  const toggleBatch = () => {
    setBatchMode(true);
    focusFirstTask();
  };

  // —— 运行记录删除（详情页签的单条删除 / ⋯菜单清空，共用一个确认框）——
  // 事实源删条目（all 走服务端整清）；"同时删除执行会话"是可选项：
  // 真实会话 id 由 run→session 帧记账映射得来，删侧边栏条目走 runtime
  // （自动切走当前会话），列表里没有的落回 delete_session 直删
  // 内容稳定切片：数组身份随发布重建时不触发本页重渲
  const threadItems = useThreadItems();
  const threadItemsRef = useRef(threadItems);
  threadItemsRef.current = threadItems;
  const [historyBusy, setHistoryBusy] = useState(false);

  type HistoryDeleteOp = { taskId: string; runIds?: string[]; all?: boolean };
  const [historyDeleteReq, setHistoryDeleteReq] = useState<{
    ops: HistoryDeleteOp[];
    count: number;
    label: string;
    sessionIds: string[];
  } | null>(null);
  const [historyAlsoSession, setHistoryAlsoSession] = useState(false);

  const requestHistoryDelete = (ops: HistoryDeleteOp[]) => {
    const runIds = ops.flatMap((o) => o.runIds ?? []);
    const allTaskIds = ops.filter((o) => o.all).map((o) => o.taskId);
    const allRunIds = snap.tasks
      .filter((task) => allTaskIds.includes(task.id))
      .flatMap((task) => (task.runHistory ?? []).map((e) => e.id));
    const count = runIds.length + allRunIds.length;
    const sessionIds = [...runIds, ...allRunIds]
      .map((rid) => getAutomationSessionForRun(rid))
      .filter((s): s is string => typeof s === "string");
    const names = [
      ...new Set(
        ops.map((o) => snap.tasks.find((task) => task.id === o.taskId)?.name || t("automation.view.unnamedTask")),
      ),
    ];
    setHistoryAlsoSession(false);
    setHistoryDeleteReq({
      ops,
      count,
      label:
        names.length === 1
          ? t("automation.view.taskLabel", { name: names[0] })
          : t("automation.view.allTasksLabel", { count: names.length }),
      sessionIds,
    });
  };

  const removeRunSessions = async (sessionIds: string[]) => {
    for (const sid of sessionIds) {
      try {
        const item = threadItemsRef.current.find((i) => i.remoteId === sid);
        if (item) {
          await (aui.threads.item({ id: item.id }).delete() as unknown as Promise<void>);
        } else {
          await piRequest({ type: "delete_session", sessionId: sid });
        }
      } catch {
        // 单个会话删失败不阻断其余（记录已删，会话残留无害）
      }
    }
    if (sessionIds.length > 0) void aui.threads.reload().catch(() => {});
  };

  const confirmHistoryDelete = async () => {
    const req = historyDeleteReq;
    if (!req) return;
    setHistoryDeleteReq(null);
    setHistoryBusy(true);
    for (const op of req.ops) {
      try {
        if (op.all) await clearAutomationHistory(op.taskId);
        else if (op.runIds?.length) await deleteAutomationHistory(op.taskId, op.runIds);
      } catch {
        // 单任务失败继续其余（错误进镜像 store 横幅）
      }
    }
    if (historyAlsoSession) await removeRunSessions(req.sessionIds);
    setHistoryBusy(false);
  };

  /** 详情页签 · 运行记录：该任务的执行时间线（run→session 可跳回会话） */
  const taskHistoryNode: ReactNode = selectedTask ? (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-8 py-4">
      {selectedTask.lastStatus === "error" &&
        selectedTask.lastError &&
        !isStoppedMessage(selectedTask.lastError) && (
        <div
          className="text-destructive bg-destructive/5 border-destructive/20 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs"
          title={selectedTask.lastError}
        >
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{selectedTask.lastError}</span>
        </div>
      )}
      {taskHistoryItems.length === 0 ? (
        <HistoryEmptyState
          title={
            (selectedTask.runHistory?.length ?? 0) > 0
              ? t("automation.view.noMatchingHistory")
              : t("automation.view.noRunHistory")
          }
        />
      ) : (
        <RunHistoryTimeline
          items={taskHistoryItems}
          mode={historyMode}
          now={now}
          showTaskName={false}
          onOpenSession={openSession}
          onDelete={(item) =>
            requestHistoryDelete([{ taskId: item.taskId, runIds: [item.runId] }])
          }
        />
      )}
    </div>
  ) : null;

  /** 详情页签的筛选入口：单任务视图不需要再选任务，只留分组与状态 */
  const detailHistoryFilter: ReactNode = selectedTask ? (
    <HistoryFilterPopover
      mode={historyMode}
      onModeChange={setHistoryMode}
      status={historyStatus}
      onStatusChange={setHistoryStatus}
    />
  ) : null;

  /** 右栏详情态渲染的编辑器目标：模板新建 / 空白新建 > 已选任务 */
  const editorTask = draftTemplate || blankCreate ? null : selectedTask;
  const creating = !!draftTemplate || blankCreate;

  /** 二级页标题：任务名 / 模板名 / 新建 */
  const detailTitle = draftTemplate
    ? draftTemplate.name
      ? t("automation.editor.titleFromTemplate", { name: draftTemplate.name })
      : t("automation.editor.titleFromTemplateNoName")
    : selectedTask?.name || t("automation.editor.titleNew");
  const crumbLabel = detailTitle;

  /** 顶栏内容（注入应用 Header 的页面槽位）：一级页不注入（与资料库一致），
   *  二级页给面包屑「自动化 › 任务名」+ 刷新 */
  const headerContent =
    view === "list" ? null : (
      <>
        <nav
          data-drag-region="false"
          aria-label={t("automation.view.title")}
          className="flex min-w-0 shrink-0 items-center gap-1 text-sm"
        >
          <button
            type="button"
            onClick={backToList}
            className="text-muted-foreground hover:text-foreground rounded px-1 py-0.5 transition-colors"
          >
            {t("automation.view.title")}
          </button>
          <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />
          <span
            className="max-w-60 truncate font-semibold whitespace-nowrap"
            title={crumbLabel}
          >
            {crumbLabel}
          </span>
        </nav>
        <span className="min-w-0 flex-1" />
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={t("automation.view.refresh")}
          title={t("automation.view.refresh")}
          onClick={() => void refreshAutomations()}
        >
          <RefreshCwIcon className="size-4" />
        </Button>
      </>
    );

  /** 一级页：标题 + 工具条 + 任务卡网格（与资料库一级页同构） */
  const listContent = (
    <div className="flex h-full min-h-0 flex-col">
      {/* 页头（标题 / 页签 / 筛选）固定；任务卡或运行时间线在下方独立滚动 */}
      <div className="@container mx-auto flex w-full max-w-7xl shrink-0 flex-col gap-3 px-6 pt-10 md:px-8 md:pt-12">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 className="text-2xl font-bold tracking-tight">
              {t("automation.view.title")}
            </h1>
          </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented<"tasks" | "history">
              value={tab}
              options={[
                {
                  value: "tasks",
                  label:
                    snap.tasks.length > 0
                      ? t("automation.view.tabTasksCount", { count: snap.tasks.length })
                      : t("automation.view.tabTasks"),
                },
                {
                  value: "history",
                  label:
                    allHistoryItems.length > 0
                      ? t("automation.view.tabHistoryCount", {
                          count: allHistoryItems.length,
                        })
                      : t("automation.view.tabHistory"),
                },
              ]}
              onChange={(next) => {
                setTab(next);
                exitBatch();
              }}
            />
        {tab === "history" ? (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <InputGroup className="w-44 md:w-64">
                  <InputGroupAddon className="text-muted-foreground">
                    <SearchIcon />
                  </InputGroupAddon>
                  <InputGroupInput
                    value={historyQuery}
                    onChange={(event) => setHistoryQuery(event.target.value)}
                    placeholder={t("automation.view.searchHistoryPlaceholder")}
                    aria-label={t("automation.view.searchAria")}
                    spellCheck={false}
                    autoComplete="off"
                    className="text-sm"
                  />
                </InputGroup>
                <HistoryFilterPopover
                  mode={historyMode}
                  onModeChange={setHistoryMode}
                  status={historyStatus}
                  onStatusChange={setHistoryStatus}
                  tasks={snap.tasks}
                  taskId={historyTask}
                  onTaskChange={setHistoryTask}
                />
                <TooltipIconButton
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={t("automation.view.refresh")}
                  tooltip={t("automation.view.refresh")}
                  onClick={() => void refreshAutomations()}
                >
                  <RefreshCwIcon className="size-4" />
                </TooltipIconButton>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-2">
                {batchMode ? (
                  <>
                    <Checkbox
                      checked={allVisibleSelected}
                      indeterminate={!allVisibleSelected && selected.size > 0}
                      onCheckedChange={(checked) => toggleSelectAll(checked === true)}
                      aria-label={t("automation.view.selectAll")}
                      disabled={batchBusy}
                      className="mx-1"
                    />
                    <span
                      aria-live="polite"
                      className={cn(
                        "max-w-40 min-w-0 truncate text-xs",
                        selected.size > 0 ? "text-foreground" : "text-muted-foreground",
                      )}
                    >
                      {selected.size > 0
                        ? t("automation.view.batchSelected", { count: selected.size })
                        : t("automation.view.batchHint")}
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <TooltipIconButton
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={t("automation.view.batchEnable")}
                        tooltip={t("automation.view.batchEnable")}
                        disabled={batchActionDisabled}
                        onClick={() => void batchSetEnabled(true)}
                      >
                        <PowerIcon className="size-4" />
                      </TooltipIconButton>
                      <TooltipIconButton
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={t("automation.view.batchPause")}
                        tooltip={t("automation.view.batchPause")}
                        disabled={batchActionDisabled}
                        onClick={() => void batchSetEnabled(false)}
                      >
                        <PauseIcon className="size-4" />
                      </TooltipIconButton>
                      <TooltipIconButton
                        variant="ghost"
                        size="icon"
                        className="text-muted-foreground hover:text-destructive size-8"
                        aria-label={t("automation.view.batchDelete")}
                        tooltip={t("automation.view.batchDelete")}
                        disabled={batchActionDisabled}
                        onClick={() => setAskBatchDelete(true)}
                      >
                        <Trash2Icon className="size-4" />
                      </TooltipIconButton>
                      <TooltipIconButton
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={t("automation.view.exitBatch")}
                        tooltip={t("automation.view.exitBatch")}
                        disabled={batchBusy}
                        onClick={exitBatch}
                      >
                        <XIcon className="size-4" />
                      </TooltipIconButton>
                    </div>
                  </>
                ) : (
                  <>
                    <InputGroup className="w-44 md:w-56">
                      <InputGroupAddon className="text-muted-foreground">
                        <SearchIcon />
                      </InputGroupAddon>
                      <InputGroupInput
                        data-automation-search
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t("automation.view.searchTasksPlaceholder")}
                        aria-label={t("automation.view.searchAria")}
                        spellCheck={false}
                        autoComplete="off"
                        className="text-sm"
                      />
                    </InputGroup>
                    <TooltipIconButton
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={t("automation.view.chatCreate")}
                      tooltip={t("automation.view.chatCreate")}
                      onClick={startViaChat}
                    >
                      <SendIcon className="size-4" />
                    </TooltipIconButton>
                    <TooltipIconButton
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={t("automation.view.batchManage")}
                      tooltip={t("automation.view.batchManage")}
                      disabled={batchToggleDisabled}
                      onClick={toggleBatch}
                    >
                      <ListChecksIcon className="size-4" />
                    </TooltipIconButton>
                    <TooltipIconButton
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0"
                      aria-label={t("automation.view.refresh")}
                      tooltip={t("automation.view.refresh")}
                      onClick={() => void refreshAutomations()}
                    >
                      <RefreshCwIcon className="size-4" />
                    </TooltipIconButton>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

      <div className="@container mx-auto flex w-full max-w-7xl min-h-0 flex-1 flex-col gap-7 overflow-y-auto px-6 pt-7 pb-10 md:px-8 md:pb-12">
        {tab === "history" ? (
          !snap.loaded && !snap.error ? (
            <div className="flex flex-col gap-2">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-14 rounded-lg" />
              ))}
            </div>
          ) : allHistoryItems.length === 0 ? (
            <HistoryEmptyState
              title={t("automation.view.noHistory")}
            />
          ) : historyItems.length === 0 ? (
            <HistoryEmptyState title={t("automation.view.noMatchingHistory")} />
          ) : (
            <div className="w-full">
              <RunHistoryTimeline
                items={historyItems}
                mode={historyMode}
                now={now}
                onOpenSession={openSession}
                onDelete={(item) =>
                  requestHistoryDelete([
                    { taskId: item.taskId, runIds: [item.runId] },
                  ])
                }
              />
            </div>
          )
        ) : !snap.loaded && !snap.error ? (
          <div className="grid grid-cols-1 gap-5 @[560px]:grid-cols-2 @[840px]:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="min-h-28 rounded-xl" />
            ))}
          </div>
        ) : snap.error && !snap.loaded ? (
          <p className="text-muted-foreground py-16 text-center text-sm">
            {t("automation.view.loadFailed")}
          </p>
        ) : snap.tasks.length === 0 ? (
          <EmptyState
            illustration={<AutomationsEmptyArt className="w-52" />}
            title={t("automation.empty.title")}
            action={
              <Button onClick={startBlank}>
                <PlusIcon />
                {t("automation.view.createFirstTask")}
              </Button>
            }
            className="mx-auto w-full max-w-xl flex-1 pb-16"
          />
        ) : visibleTasks.length === 0 ? (
          <p className="text-muted-foreground py-16 text-center text-sm">
            {t("automation.view.noMatchQuery", { query: query.trim() })}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-5 @[560px]:grid-cols-2 @[840px]:grid-cols-3">
            {/* 搜索态/批量态下创建卡让位给结果与勾选 */}
            {!query.trim() && !batchMode && (
              <button
                type="button"
                onClick={startBlank}
                className="text-muted-foreground hover:bg-hover hover:text-foreground active:bg-active flex min-h-28 flex-col items-center justify-center gap-2 rounded-xl border border-dashed text-sm transition-colors"
              >
                <PlusIcon className="size-5" />
                {t("automation.view.newTask")}
              </button>
            )}

            {visibleTasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                now={now}
                highlighted={highlightId === task.id}
                batchMode={batchMode}
                selected={selected.has(task.id)}
                onSelect={() => selectTask(task)}
                onToggleSelect={() => toggleSelect(task.id)}
                onToggleEnabled={(enabled) =>
                  void setAutomationEnabled(task.id, enabled)
                }
                onRunNow={() => runNow(task)}
                onDelete={() => setAskDeleteTask(task)}
              />
            ))}
          </div>
        )}

        {/* 模板常驻一级页（入门路径，不藏进新建页）：搜索/批量态让位。
            分区标题做小字，不与页头大标题抢层级 */}
        {tab === "tasks" && snap.loaded && !query.trim() && !batchMode && (
          <section className="flex flex-col gap-3">
            <h2 className="text-foreground/80 text-sm font-medium">
              {t("automation.templates.heading")}
            </h2>
            <div className="grid grid-cols-1 gap-5 @[560px]:grid-cols-2 @[840px]:grid-cols-3">
              <TemplateGrid onPick={openFromTemplate} />
            </div>
          </section>
        )}
      </div>
    </div>
  );

  /** 二级页 · 详情/编辑器：全宽铺开，编辑器自带 max-w-4xl 内容列 */
  const detailContent = (
    <div className="flex h-full min-h-0 flex-col">
      {!snap.loaded && !snap.error && !creating && !editorTask ? (
        <div className="text-muted-foreground grid flex-1 place-items-center">
          <Loader2Icon className="size-4 animate-spin" />
        </div>
      ) : (
        <EditorPaneHost
          // 每次切目标/保存/重置都按最新数据重建表单态
          formEpochKey={`${editorTask?.id ?? draftTemplate?.id ?? "new"}:${formEpoch}`}
          task={editorTask}
          template={draftTemplate}
          historyTab={taskHistoryNode}
          historyFilter={detailHistoryFilter}
          onRunNow={editorTask ? () => runNow(editorTask) : undefined}
          onSaved={onEditorSaved}
          onCancel={creating ? backToList : undefined}
          onReset={editorTask ? () => setFormEpoch((e) => e + 1) : undefined}
          onRequestClearHistory={
            editorTask
              ? () => requestHistoryDelete([{ taskId: editorTask.id, all: true }])
              : undefined
          }
          onRequestDelete={editorTask ? () => setAskDeleteTask(editorTask) : undefined}
        />
      )}
    </div>
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(event) => {
        if (batchMode && event.key === "Escape") {
          event.preventDefault();
          exitBatch();
        }
      }}
    >
      {headerSlot && headerContent ? createPortal(headerContent, headerSlot) : null}

      {snap.error && (
        <div className="text-destructive bg-destructive/5 border-destructive/20 mx-6 mt-4 flex shrink-0 items-center gap-2 rounded-lg border px-3 py-2 text-xs md:mx-8">
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{snap.error}</span>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-xs"
            onClick={() => void refreshAutomations()}
          >
            {t("automation.view.retry")}
          </Button>
        </div>
      )}

      <div className="min-h-0 min-w-0 flex-1">
        {view === "list" ? listContent : detailContent}
      </div>

      {/* 批量删除确认：与收件箱一致，用弹窗而不是二次点击 */}
      <AlertDialog
        open={askBatchDelete}
        onOpenChange={(open) => {
          if (!open) setAskBatchDelete(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("automation.view.batchDeleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("automation.view.batchDeleteDesc", {
                count: selected.size,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="default">
              {t("automation.view.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              size="default"
              onClick={() => void batchDelete()}
            >
              {t("automation.view.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除任务二次确认（详情 ⋯ 菜单进）：确认后立即关窗再发请求 */}
      <AlertDialog open={!!askDeleteTask} onOpenChange={(open) => !open && setAskDeleteTask(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("automation.view.deleteTaskTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("automation.view.deleteTaskDesc", {
                name: askDeleteTask?.name || t("automation.view.unnamedTask"),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="default">{t("automation.view.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              size="default"
              onClick={() => {
                const task = askDeleteTask;
                setAskDeleteTask(null);
                if (!task) return;
                void (async () => {
                  try {
                    await deleteAutomation(task.id);
                  } catch {
                    // 错误经镜像 store 横幅呈现
                  }
                  exitBatch();
                })();
              }}
            >
              {t("automation.view.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除运行记录的统一确认框：单条剔除 / 清空 / 批量选中都汇到这里。
          sidecar 只删日志条目；关联的执行会话默认可保留，是否连带删除交给
          这个可选勾选（有可定位会话时才出现该行） */}
      <AlertDialog
        open={!!historyDeleteReq}
        onOpenChange={(open) => {
          if (!open) setHistoryDeleteReq(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("automation.view.deleteHistoryTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("automation.view.deleteHistoryDesc", {
                label: historyDeleteReq?.label ?? "",
                count: historyDeleteReq?.count ?? 0,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {historyDeleteReq && historyDeleteReq.sessionIds.length > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={historyAlsoSession}
                onCheckedChange={(checked) => setHistoryAlsoSession(checked === true)}
              />
              {t("automation.view.alsoDeleteSessions", {
                count: historyDeleteReq.sessionIds.length,
              })}
            </label>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel size="default">{t("automation.view.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              size="default"
              onClick={() => void confirmHistoryDelete()}
            >
              {t("automation.view.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </div>
  );
};

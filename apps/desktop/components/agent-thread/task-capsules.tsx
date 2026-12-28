"use client";

/**
 * 输入框上方的状态胶囊行（进度 / 后台）。
 *
 * 2026-12 胶囊化迁移：原快速查看浮层的「进度 / 后台任务 / 子智能体」三个
 * 分区收进 composer 上方的两枚胶囊（形态对齐业界的状态 chip 行，见设计
 * 讨论图 2）；Git / Worktree / 交付物 / 辅助会话仍留在快速查看。
 *
 * - 进度胶囊：todo 清单（TodoWrite 驱动），点开 popover 看行，点行跳活动面板（任务清单）；
 * - 后台胶囊：子智能体委派 + bash 后台命令合并的台账，popover 内两个可折叠
 *   分组（二级展开），运行中的行可就地停止。委派归属靠 subagent-runs 的
 *   会话索引（chunk 拦截口记账），不扫消息流。
 *
 * 性能纪律：胶囊常驻挂载，但只订阅「计数原语」（todo 快照 / bg 快照 /
 * 会话汇总 hook——汇总在数值不变时返回同一引用，流式 token 批次不触发重渲）；
 * 行列表与各自的详细订阅都在 popover 展开后才挂载，收起即卸载。
 */

import { useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import {
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  LoaderCircleIcon,
  SquareIcon,
  SquareTerminalIcon,
  XIcon,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { TodoPriorityDot } from "@/components/custom-ui/todo-list";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import { CAPSULE_PILL, CAPSULE_ROW } from "@/components/agent-thread/capsule-ui";
import {
  backgroundCapsuleState,
  backgroundCommandRows,
  mergeBackgroundCommands,
  taskDelegations,
  todoCapsuleRows,
  todoCapsuleState,
  type BackgroundCapsuleState,
  type CapsuleBackgroundCommandRow,
  type CapsuleDelegationRow,
  type CapsuleMessage,
  type CapsuleTodoRow,
  type TodoCapsuleState,
} from "@/lib/task-capsule-model";
import { fetchTodoState, useThreadTodos } from "@/lib/pi/pi-todo";
import {
  fetchBgTasks,
  startBgTasksWatch,
  stopBgTask,
  useThreadBgTasks,
} from "@/lib/pi/pi-bg-tasks";
import { useT } from "@/lib/i18n";
import { focusPanelTab } from "@/lib/panels/panel-tabs";
import { resultText } from "@/lib/panels/panel-activity";
import { GoalCapsule } from "@/components/agent-thread/goal-strip";
import { useSessionMode } from "@/lib/pi/pi-session-mode";
import { isGoalAwaitingConfirmation, useGoalState } from "@/lib/pi/pi-goal";
import {
  openSubagentTab,
  parseDelegationIdFromResult,
  startSubagentRunsWatch,
  stopSubagent,
  subagentElapsedSeconds,
  useSubagentRunsByToolCalls,
  useSubagentSessionRuns,
  useSubagentSessionSummary,
  type SubagentRunState,
} from "@/lib/subagent/subagent-runs";
import { useSubagentAvatar } from "@/lib/subagent/subagents";
import { subagentAvatarRunState } from "@/lib/subagent/aora-avatars";
import { SubagentAvatar } from "@/components/custom-ui/subagent-avatar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** 委派终态中文短标签（与 tool-row.aui 的 DELEGATION_STATUS_LABEL 同款镜像；
 *  running 不显示文字，转圈即状态） */
const DELEGATION_STATUS_LABEL: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  truncated: "轮次超限",
  aborted: "已中止",
  stopped: "已停止",
  interrupted: "已中断",
};

/** 面板收起时唤起（与 header 的链路追踪入口同一手法） */
function openAgentPanel(): void {
  window.dispatchEvent(new Event("agent-panel:open"));
}

/**
 * 胶囊 popover 的虚拟滚动列表：固定行高 2rem + 间距 0.125rem（按根字号 rem
 * 折算，跟随界面字体档），只渲染视口 + overscan 的行。大数据量（历史重建
 * 1500 条委派/后台命令）下避免一次性挂几千个 DOM 节点与头像组件。
 * renderRow 返回行内容（根节点高度必须是 h-8）；行间间距由 stride 提供。
 */
const VIRTUAL_OVERSCAN = 6;
const CapsuleVirtualList: FC<{
  count: number;
  renderRow: (index: number) => ReactNode;
  /** 行级稳定 key（缺省按下标）：数据重排/更新时行内状态不错位 */
  getKey?: (index: number) => string | number;
  className?: string;
}> = ({ count, renderRow, getKey, className }) => {
  const [scrollTop, setScrollTop] = useState(0);
  const [rem, setRem] = useState(16);
  const [maxH, setMaxH] = useState(288);

  useEffect(() => {
    const read = () => {
      const px = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      setRem(Number.isFinite(px) && px > 0 ? px : 16);
      setMaxH(Math.max(160, Math.min(288, Math.floor(window.innerHeight * 0.5))));
    };
    read();
    window.addEventListener("resize", read);
    return () => window.removeEventListener("resize", read);
  }, []);

  const rowH = 2 * rem;
  const stride = rowH + 0.125 * rem;
  const contentHeight = count > 0 ? count * stride - 0.125 * rem : 0;
  const viewportH = Math.min(contentHeight, maxH);
  const start = Math.max(0, Math.floor(scrollTop / stride) - VIRTUAL_OVERSCAN);
  const visibleRows = Math.ceil(viewportH / stride) + VIRTUAL_OVERSCAN * 2;
  const end = Math.min(count, start + Math.max(0, visibleRows));

  return (
    <div
      role="list"
      data-slot="capsule-virtual-list"
      data-total={count}
      className={cn("relative overflow-y-auto overscroll-contain", className)}
      style={{ height: viewportH }}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <div className="relative" style={{ height: contentHeight }}>
        {Array.from({ length: Math.max(0, end - start) }, (_, k) => {
          const index = start + k;
          return (
            <div
              key={getKey ? getKey(index) : index}
              role="listitem"
              aria-setsize={count}
              aria-posinset={index + 1}
              data-virtual-row="1"
              style={{
                position: "absolute",
                top: index * stride,
                left: 0,
                right: 0,
                height: rowH,
              }}
            >
              {renderRow(index)}
            </div>
          );
        })}
      </div>
    </div>
  );
};

/** 二级菜单行（一级 popover 内的分组入口）：图标 + 标题 + 计数 + 右箭头；
 *  点击在**右侧**展开二级面板（嵌套 Popover 侧向 flyout，不往下推挤一级
 *  菜单）。open 受控：一级内同一时刻只开一个二级，切换分组即换面板。 */
const CapsuleMenuRow: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  icon: FC<{ className?: string }>;
  running: number;
  total: number;
  /** 二级面板的测试/定位标记（data-capsule-sub） */
  subKey: string;
  children: ReactNode;
}> = ({ open, onOpenChange, title, icon: Icon, running, total, subKey, children }) => (
  <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger
      render={
        <button
          type="button"
          className="group hover:bg-hover active:bg-active aria-expanded:bg-selected focus-visible:ring-2 focus-visible:ring-ring/40 flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-colors focus-visible:outline-none"
        >
          <span className="bg-muted text-muted-foreground grid size-5 shrink-0 place-items-center rounded-md">
            <Icon className="size-3.5" />
          </span>
          <span className="truncate text-sm text-foreground">{title}</span>
          <span className="text-muted-foreground ml-auto shrink-0 text-xs tabular-nums">
            {running}/{total}
          </span>
          <ChevronRightIcon
            className={cn(
              "text-muted-foreground size-4 shrink-0 transition-transform duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              open && "translate-x-0.5 text-foreground",
            )}
          />
        </button>
      }
    />
    <PopoverContent
      side="right"
      align="start"
      sideOffset={8}
      data-capsule-sub={subKey}
      aria-label={title}
      className="w-88 gap-0 rounded-xl p-0"
    >
      <div className="flex items-center gap-2 px-3 pt-2 pb-1">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-muted-foreground ml-auto text-xs tabular-nums">
          {running}/{total}
        </span>
      </div>
      <div className="p-1">{children}</div>
    </PopoverContent>
  </Popover>
);

/* ------------------------------ 待办状态图标 ------------------------------ */

/** 统一运行中加载环：淡底盘 + 68% 进度弧（与右侧计划面板 TodoStatusIcon
 *  同一套画法，1.1s 一圈）。进度胶囊 / 后台胶囊 / 行内运行态共用同一枚，
 *  避免不同胶囊里出现两种 loading 图标。 */
const CapsuleSpinner: FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 24 24"
    aria-hidden="true"
    className={cn(
      "shrink-0 animate-spin overflow-visible [animation-duration:1.1s]",
      className,
    )}
  >
    <circle cx="12" cy="12" r="9" fill="currentColor" className="opacity-20" />
    <circle
      cx="12"
      cy="12"
      r="9"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      pathLength={1}
      strokeDasharray="0.68 1"
      transform="rotate(-90 12 12)"
    />
  </svg>
);

/** 待办状态图标：与右侧面板计划清单（custom-ui/todo-list 的 TodoStatusIcon）
 *  同一套画法——完成 = 细环 + 勾（6% 淡底）；进行中 = 20% 淡底 + 68% 进度
 *  弧（面板里无显式进度时持续旋转，这里保持同款节奏）；待办 = 虚线环。
 *  纯静态 SVG（面板那份带 motion 编排，胶囊不需要入场动画）。 */
const TodoStatusGlyph: FC<{ state: "done" | "active" | "pending" }> = ({
  state,
}) => {
  if (state === "done") {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        // 完成态打勾用语义绿（与胶囊「已完成」勾、委派「已完成」文字同色）
        className="size-4 shrink-0 overflow-visible text-emerald-600 dark:text-emerald-400"
      >
        <circle cx="12" cy="12" r="9" fill="currentColor" fillOpacity="0.06" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M7.5 12.25 10.5 15.25 16.75 8.75"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (state === "active") {
    return <CapsuleSpinner className="text-foreground size-4" />;
  }
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="text-muted-foreground size-4 shrink-0 overflow-visible"
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray="2 3"
        strokeLinecap="round"
      />
    </svg>
  );
};

/* ------------------------------ 进度胶囊 ------------------------------ */

/** 进度胶囊：todo 清单的常驻 chip。全部完成转「已完成 + 勾」（图 2 同款），
 *  点开 popover 看行；点行跳活动面板（任务清单）（与原快速查看分区同一跳转语义）。 */
const TodoCapsule: FC<{ state: TodoCapsuleState; rows: CapsuleTodoRow[] }> = ({
  state,
  rows,
}) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const count = `${state.done}/${state.total}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button type="button" className={CAPSULE_PILL}>
            {state.kind === "done" ? (
              <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <TodoStatusGlyph state="active" />
            )}
            <span className="shrink-0">
              {state.kind === "done"
                ? t("chat.capsules.progressDone")
                : t("chat.capsules.progressActive")}
            </span>
            <span className="text-muted-foreground shrink-0 tabular-nums">{count}</span>
          </button>
        }
      />
      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        aria-label={t("chat.capsules.progress")}
        className="w-80 gap-0 rounded-xl p-0"
      >
        <div className="flex items-center gap-2 px-3 pt-2 pb-1">
          <span className="text-sm font-medium">{t("chat.capsules.progress")}</span>
          <span className="text-muted-foreground ml-auto text-xs tabular-nums">
            {count}
          </span>
        </div>
        <div className="p-1">
          <CapsuleVirtualList
            count={rows.length}
            getKey={(index) => rows[index]!.id}
            renderRow={(index) => {
              const row = rows[index]!;
              return (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          // 计划小节在「活动」面板顶部（独立「计划」tab 已并入活动页）
                          focusPanelTab("activity");
                          openAgentPanel();
                        }}
                        className={CAPSULE_ROW}
                      >
                        <TodoStatusGlyph state={row.state} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            row.state === "done" &&
                              "text-muted-foreground line-through",
                          )}
                        >
                          {row.text}
                        </span>
                        {/* 优先级色点与面板清单同款（见 custom-ui/todo-list） */}
                        <TodoPriorityDot priority={row.priority} />
                      </button>
                    }
                  />
                  <TooltipContent side="right" className="max-w-xs">
                    <p className="break-all whitespace-pre-wrap">{row.text}</p>
                  </TooltipContent>
                </Tooltip>
              );
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
};

/* ------------------------------ 后台胶囊 ------------------------------ */

/** 后台任务状态图标：运行中 = 旋转弧（进度行同款节奏）；干净退出 = 勾；
 *  非零/未知退出 = 叉。纯静态 SVG，与 TodoStatusGlyph 同一套画法。 */
const BgTaskStatusGlyph: FC<{ running: boolean; exitCode: number | null }> = ({
  running,
  exitCode,
}) => {
  if (running) {
    return <CapsuleSpinner className="text-foreground size-4" />;
  }
  const ok = exitCode === null || exitCode === 0;
  return ok ? (
    // 干净退出与待办完成态同色（语义绿打勾）
    <CheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
  ) : (
    <XIcon className="text-destructive size-4 shrink-0" />
  );
};

/** 子智能体行（原快速查看 SubagentRowItem 的胶囊版）：头像 + 名称/描述 +
 *  状态（运行中转圈计时 / 终态标签）；点击打开该委派的子智能体标签；
 *  运行中的行带就地停止（stop_subagent 幂等）。
 *  run 缺省 = 历史会话从消息流重建的委派（无绑定 chunk）：有解析出的短 id
 *  显示「已结束」并仍可点开面板（面板会按 id 水合），否则「未启动」不可点。 */
const SubagentCapsuleRow: FC<{
  run?: SubagentRunState;
  agentName: string;
  description: string;
  /** 可打开的委派 id：live run 的 delegationId，或历史结果文本解析出的短 id */
  delegationId?: string;
  onNavigate: () => void;
}> = ({ run, agentName, description, delegationId, onNavigate }) => {
  const isRunning = run?.status === "running" && !run.expired;
  const name = run?.agentName || agentName;
  const desc = run?.description || description;
  const avatar = useSubagentAvatar(name);
  // 行内停止：sidecar stop_subagent 幂等
  const [stopping, setStopping] = useState(false);
  // 运行中每秒一拍刷新用时，条目结算后自动停（run store 的广播只按活动来）
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);
  const elapsed = isRunning && run ? subagentElapsedSeconds(run) : 0;

  let statusNode: ReactNode;
  if (run?.expired) {
    statusNode = <span className="text-muted-foreground text-xs">记录不可用</span>;
  } else if (isRunning) {
    statusNode = (
      <>
        <CapsuleSpinner className="text-muted-foreground size-3.5" />
        {elapsed > 0 ? (
          <span className="text-muted-foreground text-xs tabular-nums">{elapsed}s</span>
        ) : null}
      </>
    );
  } else if (run) {
    const label = DELEGATION_STATUS_LABEL[run.status] ?? run.status;
    const duration =
      run.completedAt && run.startedAt
        ? ` ${Math.max(0, Math.round((run.completedAt - run.startedAt) / 1000))}s`
        : "";
    statusNode = (
      <span
        className={cn(
          "text-xs",
          run.status === "completed"
            ? "text-emerald-600 dark:text-emerald-400"
            : "text-muted-foreground",
        )}
      >
        {label}
        {duration}
      </span>
    );
  } else {
    // 历史重建（无 run 条目）：结果文本可解析出 id = 已结束，否则未启动
    statusNode = (
      <span className="text-muted-foreground text-xs">
        {delegationId ? "已结束" : "未启动"}
      </span>
    );
  }

  return (
    <div className="flex h-8 min-w-0 items-center gap-0.5">
      <Tooltip disabled={!desc && !name}>
        <TooltipTrigger
          render={
            <span
              className={cn(
                "inline-flex min-w-0 flex-1",
                !delegationId && "cursor-not-allowed",
              )}
            >
              <button
                type="button"
                disabled={!delegationId}
                onClick={() => {
                  if (!delegationId) return;
                  onNavigate();
                  openSubagentTab(delegationId, desc || name);
                }}
                className={cn(CAPSULE_ROW, delegationId && "cursor-pointer")}
              >
                <SubagentAvatar
                  name={name || "委派"}
                  avatar={avatar}
                  fallback="plain"
                  className="size-5 rounded-full"
                  iconClassName="text-muted-foreground size-5"
                  characterState={subagentAvatarRunState(run)}
                  animated={isRunning}
                />
                <span className="min-w-0 flex-1 truncate">
                  {name || "委派"}
                  {desc ? (
                    <span className="text-muted-foreground"> · {desc}</span>
                  ) : null}
                </span>
                {statusNode}
              </button>
            </span>
          }
        />
        <TooltipContent side="right" className="max-w-xs">
          <p className="break-all whitespace-pre-wrap">{desc || name}</p>
        </TooltipContent>
      </Tooltip>
      {isRunning && delegationId && run ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                disabled={stopping}
                onClick={(event) => {
                  event.stopPropagation();
                  setStopping(true);
                  stopSubagent(delegationId)
                    .catch((error) => {
                      toast.error(error instanceof Error ? error.message : String(error));
                    })
                    .finally(() => setStopping(false));
                }}
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive h-6 shrink-0 gap-1 px-1.5 text-xs"
              >
                {stopping ? (
                  <LoaderCircleIcon className="size-3 animate-spin" />
                ) : (
                  <SquareIcon className="size-3" />
                )}
                <span>停止</span>
              </Button>
            }
          />
          <TooltipContent side="top">
            <p>{stopping ? "正在停止…" : "停止这个子智能体"}</p>
          </TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
};

/** 后台命令行（原快速查看 BgTasksSection 的行）：停止是行内写操作，直发
 *  stop_bg_task 杀进程组；要看输出仍让模型跑 task_output。 */
const BgCommandRow: FC<{
  threadId: string;
  task: CapsuleBackgroundCommandRow;
}> = ({ threadId, task }) => {
  const t = useT();
  const [stopping, setStopping] = useState(false);
  const handleStop = () => {
    setStopping(true);
    stopBgTask(threadId, task.taskId)
      .catch((error) => {
        // 归属拒绝/宿主忙等：透传真实原因（sidecar 已把错误写进应答）
        toast.error(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setStopping(false));
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div className="hover:bg-hover flex h-8 items-center gap-2.5 rounded-md px-2 text-sm">
            <BgTaskStatusGlyph running={task.running} exitCode={task.exitCode} />
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                !task.running && "text-muted-foreground",
              )}
            >
              {task.command || t("chat.capsules.taskFallback", { id: task.taskId })}
            </span>
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {task.running
                ? t("chat.capsules.running")
                : task.exitCode === null || task.exitCode === 0
                  ? t("chat.capsules.backgroundDone")
                  : t("chat.capsules.exitCode", { code: task.exitCode })}
              <span className="ml-1">#{task.taskId}</span>
            </span>
            {task.running && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={stopping}
                      aria-label={t("chat.capsules.stopCommandAria", { id: task.taskId })}
                      onClick={handleStop}
                      className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive h-6 shrink-0 gap-1 px-1.5 text-xs"
                    >
                      {stopping ? (
                        <LoaderCircleIcon className="size-3 animate-spin" />
                      ) : (
                        <SquareIcon className="size-3" />
                      )}
                      <span>停止</span>
                    </Button>
                  }
                />
                <TooltipContent side="top">
                  <p>{t("chat.capsules.stopCommandAria", { id: task.taskId })}</p>
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        }
      />
      <TooltipContent side="right" className="max-w-xs">
        <p className="break-all whitespace-pre-wrap">{task.command}</p>
      </TooltipContent>
    </Tooltip>
  );
};

/** popover 正文（展开期才挂载）：行列表的订阅在这里——收起即卸载，
 *  不随活动流的 token 批次重渲胶囊与输入卡。
 *  子智能体行 = 历史消息重建的委派（history，旧会话/重启后的显示来源）
 *  与实时会话索引条目（subRuns）合并去重：历史行优先用 live run 补状态，
 *  live 有但消息流还没落盘的条目（attach 回放/流式早期）追加在尾部。 */
const BackgroundPopoverBody: FC<{
  threadId: string;
  state: BackgroundCapsuleState;
  tasks: CapsuleBackgroundCommandRow[];
  history: CapsuleDelegationRow[];
  onClose: () => void;
}> = ({ threadId, state, tasks, history, onClose }) => {
  const t = useT();
  const subRuns = useSubagentSessionRuns(threadId);
  const toolCallIds = useMemo(() => history.map((row) => row.toolCallId), [history]);
  const runsByToolCall = useSubagentRunsByToolCalls(toolCallIds);
  // 一级菜单内同一时刻只开一个二级面板（向右 flyout）。默认只显示一级分组行，
  // 点击分组后才展开二级；避免打开胶囊就突然弹出二级面板。
  const [subOpen, setSubOpen] = useState<"subagents" | "commands" | null>(null);

  // 合并行：历史委派按消息顺序，live 补状态/去掉已被历史覆盖的条目
  const subagentRows = useMemo(() => {
    const list: Array<{
      key: string;
      run?: SubagentRunState;
      agentName: string;
      description: string;
      delegationId?: string;
    }> = [];
    // 已覆盖的委派 id（live 的完整 id 与历史结果解析出的短 id 前缀）
    const covered: string[] = [];
    for (const row of history) {
      const run = runsByToolCall.get(row.toolCallId);
      const parsed = parseDelegationIdFromResult(resultText(row.result) ?? "");
      const delegationId = run?.delegationId ?? parsed;
      if (delegationId) covered.push(delegationId);
      list.push({
        key: row.toolCallId,
        ...(run ? { run } : {}),
        agentName: run?.agentName || row.agentName,
        description: run?.description || row.description,
        ...(delegationId ? { delegationId } : {}),
      });
    }
    for (const run of subRuns) {
      if (
        covered.some(
          (id) => run.delegationId === id || run.delegationId.startsWith(id),
        )
      ) {
        continue;
      }
      list.push({
        key: `run:${run.delegationId}`,
        run,
        agentName: run.agentName,
        description: run.description ?? "",
        delegationId: run.delegationId,
      });
    }
    return list;
  }, [history, runsByToolCall, subRuns]);

  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-2 pb-1">
        <span className="text-sm font-medium">{t("chat.capsules.backgroundTitle")}</span>
        <span className="text-muted-foreground ml-auto text-xs tabular-nums">
          {state.kind === "run"
            ? t("chat.capsules.runningCount", { count: state.running })
            : t("chat.capsules.backgroundDone")}
        </span>
      </div>
      <div className="flex flex-col gap-0.5 p-1">
        {/* 两个分组都是一级菜单行：点击在右侧打开二级面板（侧向 flyout）。
            切换分组即换面板，同一时刻只开一个 */}
        {subagentRows.length > 0 ? (
          <CapsuleMenuRow
            subKey="subagents"
            title={t("chat.capsules.subagents")}
            icon={BotIcon}
            running={state.subRunning}
            total={Math.max(state.subagents, subagentRows.length)}
            open={subOpen === "subagents"}
            onOpenChange={(next) =>
              setSubOpen((cur) =>
                next ? "subagents" : cur === "subagents" ? null : cur,
              )
            }
          >
            <CapsuleVirtualList
              count={subagentRows.length}
              getKey={(index) => subagentRows[index]!.key}
              renderRow={(index) => {
                const row = subagentRows[index]!;
                return (
                  <SubagentCapsuleRow
                    {...(row.run ? { run: row.run } : {})}
                    agentName={row.agentName}
                    description={row.description}
                    {...(row.delegationId ? { delegationId: row.delegationId } : {})}
                    onNavigate={onClose}
                  />
                );
              }}
            />
          </CapsuleMenuRow>
        ) : null}
        {tasks.length > 0 ? (
          <CapsuleMenuRow
            subKey="commands"
            title={t("chat.capsules.commands")}
            icon={SquareTerminalIcon}
            running={state.cmdRunning}
            total={tasks.length}
            open={subOpen === "commands"}
            onOpenChange={(next) =>
              setSubOpen((cur) =>
                next ? "commands" : cur === "commands" ? null : cur,
              )
            }
          >
            <CapsuleVirtualList
              count={tasks.length}
              getKey={(index) => tasks[index]!.taskId}
              renderRow={(index) => (
                <BgCommandRow key={tasks[index]!.taskId} threadId={threadId} task={tasks[index]!} />
              )}
            />
          </CapsuleMenuRow>
        ) : null}
      </div>
    </>
  );
};

/** 后台胶囊：子智能体委派 + bash 后台命令的合并台账（图 1 的两项收进一枚
 *  chip）。运行中 = 转圈 + 运行数；全终态 = 勾 + 「已结束」。popover 内两个
 *  折叠分组（默认展开有运行项的），行数据只在展开后挂载订阅。 */
const BackgroundCapsule: FC<{
  threadId: string;
  state: BackgroundCapsuleState;
  tasks: CapsuleBackgroundCommandRow[];
  history: CapsuleDelegationRow[];
}> = ({ threadId, state, tasks, history }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 头部运行数用计数快照（state）；行列表订阅在 popover 正文里（展开期才有）
  const tip = useMemo(() => {
    const parts: string[] = [];
    if (state.subagents > 0)
      parts.push(t("chat.capsules.subagentCount", { count: state.subagents }));
    if (state.commands > 0)
      parts.push(t("chat.capsules.commandCount", { count: state.commands }));
    return parts.join(" · ");
  }, [state.subagents, state.commands, t]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip disabled={!tip}>
        <PopoverTrigger
          render={
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className={CAPSULE_PILL}
                  // 与原 header 徽标同一 aria 口径（e2e-bash-yield 沿用该定位）
                  aria-label={
                    state.kind === "run"
                      ? t("chat.capsules.bgRunningAria", { count: state.running })
                      : undefined
                  }
                >
                  {state.kind === "run" ? (
                    <CapsuleSpinner className="text-foreground size-4" />
                  ) : (
                    <CheckIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span className="shrink-0">
                    {state.kind === "run"
                      ? t("chat.capsules.background")
                      : t("chat.capsules.backgroundDone")}
                  </span>
                  {state.kind === "run" ? (
                    <span className="text-muted-foreground shrink-0 tabular-nums">
                      {state.running}
                    </span>
                  ) : null}
                </button>
              }
            />
          }
        />
        <TooltipContent side="top">
          <p>{tip}</p>
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        aria-label={t("chat.capsules.backgroundTitle")}
        data-capsule-menu="1"
        className="w-52 gap-0 rounded-xl p-0"
      >
        <BackgroundPopoverBody
          threadId={threadId}
          state={state}
          tasks={tasks}
          history={history}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
};

/* ------------------------------ 胶囊行（顶层） ------------------------------ */

/**
 * 胶囊的副作用水合：todo/后台快照按线程拉一次，后台事件订阅幂等启动。
 *
 * 与渲染分离：副屏等隐藏胶囊的宿主仍要挂它——`AdaptiveSendButton` 的后台
 * 任务计数与「停止」提示读的是同一份 bg 快照，不水合会看到空计数。
 */
export const ComposerTaskCapsuleHydrator: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  useEffect(() => {
    if (!threadId) return;
    fetchTodoState(threadId);
    startBgTasksWatch();
    fetchBgTasks(threadId);
  }, [threadId]);
  return null;
};

/**
 * 状态胶囊行：挂在输入框底簇里——PromptQueueBar 之前、审批/目标条之后：
 * 队列条与输入卡是连体灰背板必须相邻，胶囊贴在队列条上方（无队列时紧贴
 * 输入卡），不会被提升到阻塞卡上面而显得割裂。
 * 有数据才展开（grid 0fr⇄1fr 高度过渡，出现/消失不顶跳输入框）；副屏
 * （划词辅助会话）由 ComposerSections 按 features.sections.taskCapsules
 * 关闭——它收敛成「输入 + 发送」，水合交给上面的 ComposerTaskCapsuleHydrator。
 *
 * 历史兜底（2026-12 补）：旧会话/重启后 run store 与后台台账都为空——从
 * 消息流重建历史 Task 委派与后台 bash 命令（同迁移前快速查看的口径），
 * 与实时数据合并显示。扫描订阅的是 messageCount/isRunning 原始值（不是
 * messages 数组引用，流式每 token 换引用会逐拍重渲）；运行期冻结上一拍
 * 空闲快照（新 Task 半成形/流式增量不扫，实时运行中由会话索引 summary 覆盖）。
 */
export const ComposerTaskCapsules: FC = () => {
  const aui = useAui();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const messageCount = useAuiState((s) => s.thread.messages.length);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const snap = useThreadTodos(threadId ?? undefined);
  const bgTasks = useThreadBgTasks(threadId ?? undefined);
  const subSummary = useSubagentSessionSummary(threadId ?? undefined);
  // 目标运行态（进行中/暂停/受阻/完成）也走胶囊；「无目标建目标提示」与
  // 「待确认验收标准」仍由 GoalStrip 的常驻条渲染（见 goal-strip.tsx）
  const goalSnap = useGoalState(threadId ?? undefined);
  const { mode: sessionMode } = useSessionMode(threadId ?? undefined);
  const goalVisible =
    (!!goalSnap.goal && !isGoalAwaitingConfirmation(goalSnap.goal)) ||
    (sessionMode === "goal" && !goalSnap.goal);

  // 历史重建：空闲期消息稳定（无 token 更新），运行期冻结上一拍空闲快照
  const scanRef = useRef<{ threadId: string; messages: readonly CapsuleMessage[] }>({
    threadId: "",
    messages: [],
  });
  // 轮结束补扫一次：isRunning 翻 false 时工具结果/最终 part 可能尚未落进本轮
  // 消息（或落在紧随其后的微批），仅靠 messageCount/isRunning 依赖会漏扫
  const [historyRevision, setHistoryRevision] = useState(0);
  const wasRunningRef = useRef(false);
  useEffect(() => {
    if (wasRunningRef.current && !isRunning) {
      setHistoryRevision((v) => v + 1);
    }
    wasRunningRef.current = isRunning;
  }, [isRunning]);
  const history = useMemo(() => {
    const current = aui.thread
      .getState()
      .messages as unknown as readonly CapsuleMessage[];
    if (!isRunning) scanRef.current = { threadId: threadId ?? "", messages: current };
    const scan =
      isRunning && scanRef.current.threadId === (threadId ?? "")
        ? scanRef.current.messages
        : current;
    return {
      delegations: taskDelegations(scan),
      commands: backgroundCommandRows(scan),
    };
    // messageCount 是粗粒度信号：故意不依赖 messages 引用（流式每 token 换）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aui, threadId, messageCount, isRunning, historyRevision]);

  const rows = useMemo(() => todoCapsuleRows(snap.tasks), [snap.tasks]);
  const commands = useMemo(
    () => mergeBackgroundCommands(bgTasks, history.commands),
    [bgTasks, history.commands],
  );
  const todoState = todoCapsuleState(rows);
  const bgState = backgroundCapsuleState({
    subagents: subSummary,
    historySubagents: history.delegations.length,
    commands,
  });
  if (!threadId) return null;
  const visible = !!todoState || !!bgState || goalVisible;

  return (
    // relative z-10：输入框上方悬浮条族的层级约定（见 composer 根注释）——
    // 队列条的连体灰背板是定位元素，非定位兄弟会被盖住顶边
    <div
      data-slot="composer-task-capsules"
      // 不加高度过渡：DESIGN 只动 transform/opacity/颜色；胶囊出现/消失直接
      // 占位，不做 grid-template-rows 动画
      className={cn("relative z-10 grid", visible ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="mb-2 flex flex-wrap items-center justify-start gap-1.5">
          <GoalCapsule />
          {todoState ? <TodoCapsule state={todoState} rows={rows} /> : null}
          {bgState ? (
            <BackgroundCapsule
              threadId={threadId}
              state={bgState}
              tasks={commands}
              history={history.delegations}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};

"use client";

import { useEffect, useRef, useState, type FC, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useAuiState } from "@assistant-ui/react";
import {
  ActivityIcon,
  ListChecksIcon,
  Loader2Icon,
  MergeIcon,
  PlayIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TargetIcon,
  XIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { CAPSULE_PILL } from "@/components/agent-thread/capsule-ui";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "@/components/ui/toast";
import { FullAccessConfirmDialog } from "@/components/agent-thread/full-access-confirm-dialog";
import {
  useSandboxSettings,
  getSandboxSettings,
  isSandboxActive,
  saveSandboxSettings,
} from "@/lib/pi/sandbox";
import { setSessionMode, useSessionMode } from "@/lib/pi/pi-session-mode";
import { usePiQueue } from "@/lib/pi/pi-runtime";
import {
  GOAL_DURATION_DRAFT_MAX,
  GOAL_TURN_DRAFT_MAX,
  setGoalAcceptanceMode,
  setGoalDurationDraft,
  setGoalTurnDraft,
  useGoalAcceptanceMode,
  useGoalDurationDraft,
  useGoalTurnDraft,
  type GoalAcceptanceMode,
} from "@/lib/pi/pi-goal-limit-draft";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  canAutoResumeAfterDurationChange,
  canAutoResumeAfterTurnLimitChange,
  clearGoalNow,
  confirmGoalCriteriaNow,
  editGoalCriteriaNow,
  fetchGoalState,
  formatGoalDuration,
  formatGoalPauseReason,
  goalElapsedSeconds,
  isGoalAwaitingConfirmation,
  isGoalBlockedByTimeBudget,
  isGoalNegotiating,
  rejectGoalCriteriaNow,
  resumeGoalNow,
  setGoalLimitNow,
  setGoalObjectiveNow,
  shownGoalTurn,
  skipGoalCriteriaNow,
  MAX_GOAL_OBJECTIVE_LENGTH,
  useGoalState,
  type GoalSnapshot,
  type GoalTurnSummary,
  type GoalVerification,
} from "@/lib/pi/pi-goal";

/** 输入框上方这一簇的提示统一走 Tooltip，不再用原生 DOM title */
const PopoverHintTrigger: FC<
  Omit<React.ComponentProps<"button">, "title"> & { tip: string }
> = ({ tip, ...buttonProps }) => (
  <Tooltip>
    <PopoverTrigger
      render={
        <TooltipTrigger render={<button type="button" {...buttonProps} />} />
      }
    />
    <TooltipContent side="top" className="max-w-xs">
      <p className="break-all whitespace-pre-wrap">{tip}</p>
    </TooltipContent>
  </Tooltip>
);

const HintButton: FC<
  Omit<React.ComponentProps<typeof Button>, "title"> & { tip: string }
> = ({ tip, ...buttonProps }) => (
  <Tooltip>
    <TooltipTrigger render={<Button {...buttonProps} />} />
    <TooltipContent side="top" className="max-w-xs">
      <p className="break-all whitespace-pre-wrap">{tip}</p>
    </TooltipContent>
  </Tooltip>
);

const HintSpan: FC<{
  tip: string;
  className?: string;
  children: React.ReactNode;
}> = ({ tip, className, children }) => (
  <Tooltip>
    <TooltipTrigger render={<span className={className} />}>
      {children}
    </TooltipTrigger>
    <TooltipContent side="top" className="max-w-xs">
      <p className="break-all whitespace-pre-wrap">{tip}</p>
    </TooltipContent>
  </Tooltip>
);

/**
 * 目标模式外壳：常驻条 + 状态胶囊（2026-12 胶囊化）。
 *
 * 运行态（进行中/已暂停/受阻/已完成/无目标待开始）收进输入框上方的「目标」
 * 胶囊（GoalCapsule）；本文件的 GoalStrip 常驻条只保留两类状态：
 * - 待确认验收标准（确认/驳回/跳过/完全访问二次确认是一组决策表单，属审批卡族）；
 * - 以及全部副作用（水合/轮末补拉/替换提示），组件保持挂载。
 *
 * 为什么停因必须写进胶囊文案：goal 模式的两道停机阀（轮次上限、无进展）会让自治
 * 循环**静默停下**。用户离开十分钟回来，如果只在一条转瞬即逝的 toast 或藏进
 * popover 的说明里，他看到的就只是「模型突然不干活了」——所以胶囊直接显示
 * 「已暂停 · 轮次上限 / 时长上限 / 无进展」，点开再给完整原因与操作。
 *
 * 无目标态（goal 档还没发第一句话）：GoalCapsule 渲染「目标 · 待开始」chip，
 * popover 里是说明与建目标前预设（首句话就是目标，唯一入口在此收拢展示）。
 */

/**
 * 条的外壳：满宽（与输入框、与兄弟条同宽，别再 mx-* 缩一圈）、下间距 8px
 * （与队列条/审批卡同值）、必须有不透明底 + 背景模糊，不能只描边。
 * 它就贴在消息列表的末尾上方，透明的话滚动的消息会直接穿过条里的文字——
 * 冷不丁一长串代码从「进行中 · 第 3/300 轮」底下穿过去。底色用 --composer-bg
 * 那层半透明色（与输入框同一个变量）再叠一层模糊，滚动内容会被糊掉而不是透出来。
 */
const STRIP_SHELL =
  "bg-(--composer-bg) border-border/60 relative z-10 mb-2 backdrop-blur-md backdrop-saturate-110";

const STATUS_LABEL: Record<GoalSnapshot["status"], string> = {
  active: "进行中",
  paused: "已暂停",
  blocked: "受阻",
  complete: "已完成",
};

/** 停止态用警告色，进行中用主色，已完成转灰——一眼分出「还在跑」还是「停了」 */
const STATUS_CLASS: Record<GoalSnapshot["status"], string> = {
  active: "text-emerald-600 dark:text-emerald-400",
  paused: "text-amber-600 dark:text-amber-400",
  blocked: "text-amber-600 dark:text-amber-400",
  complete: "text-muted-foreground",
};

/** 是不是因为撞了轮次上限停的（决定「提高上限并继续」这个入口出不出来） */
function stoppedByTurnLimit(goal: GoalSnapshot): boolean {
  const r = goal.pauseReason ?? "";
  return goal.status === "paused" && r.startsWith("automatic turn limit");
}

/**
 * 轮数上限编辑器的**主体**（两个入口共用：建目标前的预设、进行中/暂停后的读数）。
 *
 * 之前只有 Enter 能提交、没有任何可点的确认入口——用户填完 14 就卡在那儿了
 * （触发条上还显示着旧值，看起来像没生效）。现在补上显式的「确定 / 取消」：
 * Enter 等同确定，Escape 或点外面等同取消。两处共用一个主体，免得下次改一处漏一处。
 *
 * @param onCommit 已规整的合法值（null = 不限）；非法输入不回调，弹层保持打开
 */
const TurnLimitEditor: FC<{
  initial: string;
  hint: ReactNode;
  onCommit: (value: number | null) => void;
  onCancel: () => void;
}> = ({ initial, hint, onCommit, onCancel }) => {
  const [text, setText] = useState(initial);
  const parsed = Number.parseInt(text, 10);
  const valid =
    !Number.isNaN(parsed) && parsed >= 0 && parsed <= GOAL_TURN_DRAFT_MAX;

  return (
    <div className="flex flex-col gap-2">
      <InputGroup className="bg-background border-border/60">
        <InputGroupInput
          autoFocus
          type="number"
          min={0}
          max={GOAL_TURN_DRAFT_MAX}
          className="text-right tabular-nums [&::-moz-appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // IME 组合中：回车是确认候选词，不是提交
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter" && valid)
              onCommit(parsed === 0 ? null : parsed);
          }}
        />
        <InputGroupAddon align="inline-end">轮</InputGroupAddon>
      </InputGroup>
      <p className="text-muted-foreground text-xs leading-relaxed">
        {hint}
      </p>
      <div className="flex items-center justify-end gap-1.5">
        <Button
          variant="ghost"
          size="sm"
          className="h-7 px-2.5"
          onClick={() => onCancel()}
        >
          取消
        </Button>
        <Button
          size="sm"
          className="h-7 px-3"
          disabled={!valid}
          onClick={() => onCommit(parsed === 0 ? null : parsed)}
        >
          确定
        </Button>
      </div>
    </div>
  );
};

/**
 * 轮次读数（分母可点）。
 *
 * 上限挂在**这条目标**上而不是全局设置里：该跑多少轮取决于任务本身，「补个 README」
 * 和「把整个鉴权重构完」差两个数量级。所以它的编辑入口就在这里——条上正显示着这个
 * 数，中途发现估少了就地点改，不必翻设置页。
 */
const TurnReadout: FC<{
  goal: GoalSnapshot;
  onCommit: (value: number | null) => void;
  disabled?: boolean;
  /** 因撞轮次上限而停：此时提交等于「提高上限并继续」，会顺手恢复目标 */
  raiseAndResume?: boolean;
}> = ({ goal, onCommit, disabled, raiseAndResume }) => {
  const [open, setOpen] = useState(false);
  const unlimited = goal.maxAutoTurns === null;
  // 已完成 / 已跑满上限时显示实际轮数，其余显示即将开始的那一轮（避免 6/5）
  const shownTurn = shownGoalTurn(goal);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        disabled={disabled}
        tip="点这里改这条目标的轮数上限（0 = 不限）"
        className="hover:text-foreground focus-visible:ring-ring shrink-0 rounded tabular-nums transition-colors focus-visible:ring-1 focus-visible:outline-none disabled:opacity-50"
      >
        {raiseAndResume
          ? "提高上限并继续"
          : unlimited
            ? `第 ${shownTurn} 轮`
            : `第 ${shownTurn}/${goal.maxAutoTurns} 轮`}
      </PopoverHintTrigger>
      <PopoverContent align="end" className="w-56 p-3">
        <div className="mb-2 text-xs font-medium">这条目标的轮数上限</div>
        {open && (
          <TurnLimitEditor
            initial={unlimited ? "0" : String(goal.maxAutoTurns)}
            hint={
              raiseAndResume
                ? "这条目标已跑满上限停在这儿。改成一个更大的数（或 0 = 不限）后会自动继续。"
                : "撞上上限会暂停，届时可再调大。填 0 表示不限轮次（一直跑到完成或卡住）。"
            }
            onCommit={(value) => {
              setOpen(false);
              onCommit(value);
            }}
            onCancel={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  );
};

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** 时长编辑器（分钟；0 = 不限）。与轮数编辑器同构，只是单位不同。 */
const DurationEditor: FC<{
  initial: string;
  hint: ReactNode;
  onCommit: (minutes: number) => void;
  onCancel: () => void;
}> = ({ initial, hint, onCommit, onCancel }) => {
  const [text, setText] = useState(initial);
  const parsed = Number.parseInt(text, 10);
  const valid = !Number.isNaN(parsed) && parsed >= 0 && parsed <= GOAL_DURATION_DRAFT_MAX;

  return (
    <div className="flex flex-col gap-2">
      <InputGroup className="bg-background border-border/60">
        <InputGroupInput
          autoFocus
          type="number"
          min={0}
          max={GOAL_DURATION_DRAFT_MAX}
          className="text-right tabular-nums [&::-moz-appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // IME 组合中：回车是确认候选词，不是提交
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter" && valid) onCommit(parsed);
          }}
        />
        <InputGroupAddon align="inline-end">分钟</InputGroupAddon>
      </InputGroup>
      <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>
      <div className="flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" className="h-7 px-2.5" onClick={onCancel}>
          取消
        </Button>
        <Button
          size="sm"
          className="h-7 px-3"
          disabled={!valid}
          onClick={() => onCommit(parsed)}
        >
          确定
        </Button>
      </div>
    </div>
  );
};

/** 活跃时长读数 + 就地修改 */
const TimeReadout: FC<{
  threadId: string;
  goal: GoalSnapshot;
  disabled?: boolean;
}> = ({ threadId, goal, disabled }) => {
  const [open, setOpen] = useState(false);
  // active 时秒数一直在走：没有定时器的话读数会停在最后一次 goal_state chunk，
  // 长轮次里看起来像没在计时。15s 一次足够（分钟级读数肉眼无差）。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (goal.status !== "active" || goal.activeRunStartedAtMs === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [goal.status, goal.activeRunStartedAtMs]);
  const elapsed = goalElapsedSeconds(goal, now);
  const max = goal.maxDurationSeconds;
  const stoppedByTime = isGoalBlockedByTimeBudget(goal, now);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        disabled={disabled}
        tip="点这里改活跃时长上限（0 = 不限）"
        className="hover:text-foreground focus-visible:ring-ring shrink-0 rounded tabular-nums transition-colors focus-visible:ring-1 focus-visible:outline-none disabled:opacity-50"
      >
        {formatGoalDuration(elapsed)}
        {max === null ? " · 不限" : ` / ${formatGoalDuration(max)}`}
      </PopoverHintTrigger>
      <PopoverContent align="end" className="w-60 p-3">
        <div className="mb-2 text-xs font-medium">活跃时长上限</div>
        {open && (
          <DurationEditor
            initial={max === null ? "0" : String(Math.round(max / 60))}
            hint={
              stoppedByTime
                ? "这条目标已到时长上限停住。改成更大的值（或 0 = 不限）后会自动继续。"
                : "只计目标真正在跑的时间，暂停期间不计。0 表示不限。"
            }
            onCommit={(minutes) => {
              setOpen(false);
              void (async () => {
                try {
                  await setGoalLimitNow(threadId, { maxDurationMinutes: minutes });
                  // 只有新上限真的高于已用时长（或改成不限）才自动继续；调小/仍不够
                  // 时自动恢复会立刻再次撞上限，白闪一下状态
                  if (canAutoResumeAfterDurationChange(goal, minutes)) {
                    await resumeGoalNow(threadId);
                  }
                } catch (err) {
                  console.error("goal time limit failed:", err);
                  toast.error(
                    `修改时长上限失败：${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              })();
            }}
            onCancel={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  );
};

function formatProgressLine(entry: GoalTurnSummary): string {
  const parts = [`第 ${entry.turn} 轮`];
  if (entry.summary) parts.push(entry.summary);
  const facts = [`工具 ${entry.toolCalls}`, `命令 ${entry.commands}`];
  if (entry.errors) facts.push(`失败 ${entry.errors}`);
  parts.push(`（${facts.join("，")}）`);
  return parts.join("：");
}

/** 最近几轮进度：只读展示，不参与任何判定 */
const ProgressPopover: FC<{ progress: GoalTurnSummary[] }> = ({ progress }) => {
  const [open, setOpen] = useState(false);
  const last = progress.at(-1);
  if (!last) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        tip={formatProgressLine(last)}
        className="hover:text-foreground focus-visible:ring-ring flex shrink-0 items-center gap-1 rounded transition-colors focus-visible:ring-1 focus-visible:outline-none"
      >
        <ActivityIcon className="size-3" />
        <span className="hidden sm:inline">进度</span>
      </PopoverHintTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <div className="mb-2 text-xs font-medium">最近 {Math.min(5, progress.length)} 轮</div>
        <div className="flex flex-col gap-2">
          {progress
            .slice(-5)
            .reverse()
            .map((entry) => (
              <div key={`${entry.turn}-${entry.at}`} className="text-xs leading-relaxed">
                <div className="font-medium">第 {entry.turn} 轮</div>
                <div className="text-muted-foreground">{entry.summary || "无文字输出"}</div>
                <div className="text-muted-foreground tabular-nums">
                  工具 {entry.toolCalls} · 命令 {entry.commands} · 失败 {entry.errors}
                  {entry.files.length ? ` · 文件 ${entry.files.join(", ")}` : ""}
                </div>
              </div>
            ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};

function verificationStatusLabel(status: GoalVerification["status"]): string {
  switch (status) {
    case "passed":
      return "通过";
    case "notSatisfied":
      return "未通过";
    case "failedOpen":
      return "验收器异常（按证据通过）";
    case "cancelled":
      return "已取消";
  }
}

function verificationStatusClass(status: GoalVerification["status"]): string {
  switch (status) {
    case "passed":
      return "text-emerald-600 dark:text-emerald-400";
    case "notSatisfied":
    case "failedOpen":
      return "text-amber-600 dark:text-amber-400";
    case "cancelled":
      return "text-muted-foreground";
  }
}

/** 目标完成验收记录（独立裁判每次 goal_complete 的结果，最多 12 条） */
const VerificationPopover: FC<{ verifications: GoalVerification[] }> = ({
  verifications,
}) => {
  const [open, setOpen] = useState(false);
  const last = verifications.at(-1);
  if (!last) return null;
  const lastLabel = verificationStatusLabel(last.status);
  const tip = last.reason
    ? `第 ${last.iteration} 轮验收${lastLabel}：${last.reason}`
    : `第 ${last.iteration} 轮验收${lastLabel}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        tip={tip}
        className="hover:text-foreground focus-visible:ring-ring flex shrink-0 items-center gap-1 rounded transition-colors focus-visible:ring-1 focus-visible:outline-none"
      >
        <ShieldCheckIcon
          className={cn("size-3", verificationStatusClass(last.status))}
        />
        <span className="hidden sm:inline tabular-nums">
          验收 {verifications.length} 次
        </span>
      </PopoverHintTrigger>
      <PopoverContent align="end" className="w-88 p-3">
        <div className="mb-2 text-xs font-medium">
          完成验收记录（{verifications.length}）
        </div>
        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          {[...verifications].reverse().map((v) => (
            <div
              key={v.id}
              data-slot="aui-goal-verification-entry"
              className="rounded-lg border border-border/60 px-2.5 py-2 text-xs leading-relaxed"
            >
              <div className="flex items-center gap-1.5">
                <span className="font-medium">第 {v.iteration} 轮</span>
                <span className={verificationStatusClass(v.status)}>
                  {verificationStatusLabel(v.status)}
                </span>
                <span className="text-muted-foreground ml-auto tabular-nums">
                  {new Date(v.at).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
              {v.reason ? (
                <div className="text-muted-foreground mt-1 break-words whitespace-pre-wrap">
                  {v.reason}
                </div>
              ) : null}
              {v.nextAction && v.status !== "passed" && v.status !== "cancelled" ? (
                <div className="mt-1 break-words text-foreground/80 whitespace-pre-wrap">
                  下一步：{v.nextAction}
                </div>
              ) : null}
              {v.verifierModel || typeof v.tokensUsed === "number" ? (
                <div className="text-muted-foreground/80 mt-1 tabular-nums">
                  {[
                    v.verifierModel ? `验收模型 ${v.verifierModel}` : null,
                    typeof v.tokensUsed === "number"
                      ? `${v.tokensUsed} token`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};

/** 已确认标准的查看/编辑（自动确认后最重要的「可调整」入口） */
const CriteriaPopover: FC<{ threadId: string; goal: GoalSnapshot }> = ({
  threadId,
  goal,
}) => {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [text, setText] = useState("");
  const items = goal.acceptance?.status === "confirmed" ? goal.acceptance.items : [];
  if (items.length === 0) return null;
  const auto = goal.acceptance?.confirmedBy === "auto";
  // complete 是收工记录：侧边 replaceCriteria 会拒绝，入口留着只会让用户点出一个
  // 只落 console 的错误。暂停/受阻时允许改，但保存不会自动续跑，文案要说清楚。
  const editable = goal.status !== "complete";
  const resumable = goal.status === "active";
  const save = () => {
    const criteria = text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (criteria.length === 0 || saving) return;
    setSaving(true);
    // 成功才关弹层：失败时保住用户刚编辑的文本（原实现先关再发，失败后整段丢）
    editGoalCriteriaNow(threadId, criteria)
      .then(() => {
        setOpen(false);
        setEditing(false);
      })
      .catch((err) => {
        console.error("goal criteria edit failed:", err);
        toast.error(
          `保存验收标准失败：${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => setSaving(false));
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setEditing(false);
      }}
    >
      <PopoverHintTrigger
        tip={auto ? "标准已自动确认，点此查看或调整" : "查看验收标准"}
        className="hover:text-foreground focus-visible:ring-ring flex shrink-0 items-center gap-1 rounded transition-colors focus-visible:ring-1 focus-visible:outline-none"
      >
        <ListChecksIcon className="size-3" />
        <span className="hidden md:inline">
          标准 {items.length} 条{auto ? " · 自动" : ""}
        </span>
      </PopoverHintTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <div className="mb-2 flex items-center justify-between text-xs font-medium">
          <span>验收标准{auto ? "（自动确认）" : ""}</span>
          {!editing && editable && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => {
                setText(items.map((c) => c.text).join("\n"));
                setEditing(true);
              }}
            >
              调整
            </Button>
          )}
        </div>
        {editing ? (
          <div className="flex flex-col gap-2">
            <textarea
              autoFocus
              rows={6}
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="border-border/60 bg-background w-full resize-none rounded border p-2 text-xs leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40"
              placeholder="每行一条验收标准"
            />
            <p className="text-muted-foreground text-xs leading-relaxed">
              {resumable
                ? "保存后以你的版本为准；完成时必须逐条给出可核验证据。"
                : goal.status === "blocked"
                  ? "保存后以你的版本为准；目标当前受阻，改完点「继续」才会重新开跑。"
                  : "保存后以你的版本为准；目标当前已暂停，改完点「继续」才会重新开跑。"}
            </p>
            <div className="flex items-center justify-end gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2.5"
                disabled={saving}
                onClick={() => setEditing(false)}
              >
                取消
              </Button>
              <Button
                size="sm"
                className="h-7 px-3"
                disabled={saving || text.trim().length === 0}
                onClick={save}
              >
                保存{resumable ? "并继续" : ""}
              </Button>
            </div>
          </div>
        ) : (
          <ol className="flex flex-col gap-1">
            {items.map((c) => (
              <li key={c.id} className="flex gap-1.5 text-xs leading-relaxed">
                <span className="text-muted-foreground shrink-0 tabular-nums">{c.id}</span>
                <span className="min-w-0">{c.text}</span>
              </li>
            ))}
          </ol>
        )}
      </PopoverContent>
    </Popover>
  );
};

/** 审批档提示 + 一键放手跑（不静默提权，必须用户点） */
const AutonomyPopover: FC<{ threadId: string; goal: GoalSnapshot }> = ({
  threadId,
  goal,
}) => {
  const [open, setOpen] = useState(false);
  /** 完全访问待确认：确认弹窗打开期间不切档，取消则保持当前档 */
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  // 沙箱档镜像：弹窗的「解除沙箱」勾选框只在 workspace 档出现
  const sandboxSettings = useSandboxSettings();
  const commit = (sandboxLift = false) => {
    setOpen(false);
    setConfirmFullAccess(false);
    // 先等沙箱解除落地再切档：避免首个工具调用仍按旧 plan 被拦截。
    // 失败不阻断切档（仅沙箱未解除）。
    void (async () => {
      const settings = getSandboxSettings();
      if (sandboxLift && settings.tier === "workspace") {
        try {
          await saveSandboxSettings({ ...settings, tier: "off" });
        } catch (err) {
          console.error("set_sandbox failed:", err);
          toast.error("解除工作区沙箱失败，仍按沙箱限制执行");
        }
      }
      try {
        // 改权限只是改权限：不顺手恢复 paused/blocked 的目标（用户可能只是想先调好
        // 档位再自己点继续；隐式 resume 会把已停的目标当场重新跑起来）
        await setSessionMode(threadId, "goal", "auto");
      } catch (err) {
        console.error("goal permission switch failed:", err);
        toast.error(
          `切换权限档失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  };
  // 换目标/线程时收起未确认的完全访问（动作绑定的是上一个目标）
  useEffect(() => {
    setConfirmFullAccess(false);
  }, [threadId, goal.id]);
  const apply = () => {
    // 与 composer 的权限下拉同一条纪律：完全访问先过二次确认再下发
    setOpen(false);
    setConfirmFullAccess(true);
  };
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverHintTrigger
          tip="当前每条命令都会确认；点这里选择放手跑的权限档"
          className="text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 focus-visible:ring-ring flex shrink-0 items-center gap-1 rounded transition-colors focus-visible:ring-1 focus-visible:outline-none"
        >
          <ShieldAlertIcon className="size-3" />
          <span className="hidden lg:inline">每条命令都会确认</span>
        </PopoverHintTrigger>
        <PopoverContent align="end" className="w-72 p-3">
          <div className="mb-1 text-xs font-medium">放开权限，让目标自己跑</div>
          <p className="text-muted-foreground mb-2 text-xs leading-relaxed">
            当前是「主动询问」档，每条 write/bash 都会弹卡。目标要跑很多轮时，可以切到完全访问（会再弹一次风险确认）。
          </p>
          <div className="flex flex-col gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="text-red-600 dark:text-red-400 h-8 justify-start text-xs"
              onClick={apply}
            >
              完全访问（命令也不再问，谨慎）
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      <FullAccessConfirmDialog
        open={confirmFullAccess}
        sandboxEnabled={isSandboxActive(sandboxSettings)}
        sandboxForced={sandboxSettings.envForced === true}
        onCancel={() => setConfirmFullAccess(false)}
        onConfirm={commit}
      />
    </>
  );
};

function formatEvidenceRef(ref: Record<string, unknown>): string {
  if (ref.kind === "command") return `命令 ${String(ref.command ?? "")}`;
  if (ref.kind === "file") return `文件 ${String(ref.path ?? "")}`;
  if (ref.kind === "tool") return `工具 ${String(ref.tool ?? "")}`;
  if (ref.kind === "manual") return `人工确认：${String(ref.note ?? "")}`;
  return String(ref.kind ?? "证据");
}

/** 完成后的逐条核验结果（已核验 / 需人工确认） */
const CompletionAuditPopover: FC<{ goal: GoalSnapshot }> = ({ goal }) => {
  const [open, setOpen] = useState(false);
  const audit = goal.completionAudit ?? [];
  if (audit.length === 0) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        tip="查看完成时的逐条核验结果"
        className="hover:text-foreground focus-visible:ring-ring flex shrink-0 items-center gap-1 rounded transition-colors focus-visible:ring-1 focus-visible:outline-none"
      >
        <ListChecksIcon className="size-3" />
        <span className="hidden lg:inline">核验 {audit.length} 条</span>
      </PopoverHintTrigger>
      <PopoverContent
        align="end"
        className="max-h-[70vh] w-[36rem] max-w-[calc(100vw-2rem)] overflow-y-auto p-3"
      >
        <div className="mb-2 text-xs font-medium">完成核验</div>
        <div className="flex flex-col gap-2">
          {audit.map((row) => (
            <div
              key={row.id}
              className="border-border/60 rounded-md border p-2 text-xs leading-relaxed"
            >
              <div className="flex items-start gap-1.5">
                <span className="shrink-0">{row.met ? "✅" : "❌"}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-0 font-medium break-words">
                      {row.id} {row.text}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded px-1 py-0.5 text-2xs whitespace-nowrap",
                        row.verified
                          ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                          : row.manualOnly
                            ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
                            : "bg-muted text-muted-foreground",
                      )}
                    >
                      {row.verified ? "已核验" : row.manualOnly ? "需人工确认" : "未核验"}
                    </span>
                  </div>
                  <div className="text-muted-foreground mt-1 break-words whitespace-pre-wrap">
                    {row.evidence}
                  </div>
                  {(row.refs ?? []).map((ref, i) => (
                    <div key={i} className="text-muted-foreground mt-0.5 break-words">
                      · {formatEvidenceRef(ref)}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};

/**
 * 条上显示的状态：不能只读 goal.status。
 *
 * 「待确认验收标准」时 goal.status 仍是 active（循环没跑，只是停着等人），
 * 按 status 渲染会把「等你确认」写成「进行中」——条上说在跑、实际什么都没跑，
 * 正是这条最该避免的一类谎报。
 */
function displayState(goal: GoalSnapshot): {
  label: string;
  className: string;
  /** 显示运行中的呼吸点（协商轮也算在跑：那一轮确实在勘察与提议） */
  live: boolean;
  /** 显示「继续」按钮 */
  resumable: boolean;
} {
  if (isGoalAwaitingConfirmation(goal)) {
    return {
      label: "待确认标准",
      className: "text-amber-600 dark:text-amber-400",
      live: false,
      resumable: false,
    };
  }
  if (isGoalNegotiating(goal) && goal.status === "active") {
    return {
      label: "拟定标准中",
      className: STATUS_CLASS.active,
      live: true,
      resumable: false,
    };
  }
  return {
    label: STATUS_LABEL[goal.status],
    className: STATUS_CLASS[goal.status],
    live: goal.status === "active",
    // 被时长预算卡死的暂停态点「继续」只会当场再暂停一次（时长为累计值，不会
    // 因为 resume 清零），不要给一个必然失败的按钮；改时长上限才是出口
    resumable: goal.status !== "complete" && !isGoalBlockedByTimeBudget(goal),
  };
}

/** 确认卡片上的可见权限档（与 sidecar 的 ApprovalLevel 同值；auto-edit 暂隐藏） */
const APPROVAL_LEVELS: ReadonlyArray<{ value: string; label: string; hint: string }> = [
  { value: "ask", label: "主动询问", hint: "需要权限时主动询问确认（最保守）" },
  { value: "workspace-write", label: "工作区免确认", hint: "工作区内的写入免问，bash 仍问" },
  { value: "auto", label: "完全访问", hint: "全程不问（适合放手跑完的目标）" },
];

/**
 * 目标原文编辑器（点条上的目标文字打开）。
 *
 * 为什么需要一个显式入口：协商阶段用户直接在对话里发一句「算了，改成做 Y 吧」，
 * 系统按「补充需求」处理——验收标准会照新意图提，但条上的目标原文仍是第一句话，
 * 两边对不上。靠自然语言猜「这是在补需求还是换目标」不可靠，不如给个动作。
 *
 * 改原文会让已提/已确认的标准作废重谈（sidecar 侧的规则），所以这里要说清楚，
 * 否则用户会以为只是改个措辞、标准还在。
 */
const ObjectiveEditor: FC<{
  initial: string;
  /** 当前阶段的契约会不会被这次改动作废（决定提示文案） */
  willVoidCriteria: boolean;
  onCommit: (objective: string) => void;
  onCancel: () => void;
}> = ({ initial, willVoidCriteria, onCommit, onCancel }) => {
  const [text, setText] = useState(initial);
  const trimmed = text.trim();
  const valid = trimmed.length > 0 && trimmed !== initial.trim();

  return (
    <div className="flex flex-col gap-2">
      <div className="text-xs font-medium">这条目标要做的事</div>
      <textarea
        autoFocus
        rows={4}
        maxLength={MAX_GOAL_OBJECTIVE_LENGTH}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && valid) onCommit(trimmed);
          if (e.key === "Escape") onCancel();
        }}
        className="border-border/60 bg-background w-full resize-none rounded border p-2 text-xs leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40"
      />
      <p className="text-muted-foreground text-xs leading-relaxed">
        {willVoidCriteria
          ? "验收标准是按原目标提的，改动后它们会作废、重新协商一轮。"
          : "改动后轮次与停滞计数重新起算，产物另存一份。"}
      </p>
      <div className="flex items-center justify-end gap-1.5">
        <Button variant="ghost" size="sm" className="h-7 px-2.5" onClick={onCancel}>
          取消
        </Button>
        <Button
          size="sm"
          className="h-7 px-3"
          disabled={!valid}
          onClick={() => onCommit(trimmed)}
        >
          确定
        </Button>
      </div>
    </div>
  );
};

/**
 * 条上可点的目标原文。
 *
 * 只在能改的时候可点：已完成的目标是收工记录不是待办，改它没有意义
 * （要接着做就新设一个），所以那时退化成一段纯文本。
 */
const ObjectiveText: FC<{
  goal: GoalSnapshot;
  disabled?: boolean;
  /** 胶囊 popover 里展示全文（换行、不截断），返回原条上仍是单行省略 */
  full?: boolean;
  onCommit: (objective: string) => void;
}> = ({ goal, disabled, full = false, onCommit }) => {
  const [open, setOpen] = useState(false);
  const editable = goal.status !== "complete";
  const voids =
    goal.acceptance?.status === "proposed" || goal.acceptance?.status === "confirmed";
  const layout = full
    ? "w-full whitespace-normal break-words text-left text-sm leading-relaxed text-foreground"
    : "min-w-0 flex-1 truncate";

  if (!editable) {
    return (
      <HintSpan tip={goal.objective} className={cn(layout, full && "block")}>
        {goal.objective}
      </HintSpan>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        disabled={disabled}
        tip="点这里改目标原文"
        className={cn(
          "hover:text-foreground focus-visible:ring-ring rounded text-left transition-colors focus-visible:ring-1 focus-visible:outline-none disabled:opacity-50",
          layout,
        )}
      >
        {goal.objective}
      </PopoverHintTrigger>
      <PopoverContent align="start" className="w-96 p-3">
        {open && (
          <ObjectiveEditor
            initial={goal.objective}
            willVoidCriteria={voids}
            onCommit={(objective) => {
              setOpen(false);
              onCommit(objective);
            }}
            onCancel={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  );
};

/**
 * 验收标准待确认卡片。
 *
 * 为什么在这里选权限档：默认档下每条 write/bash 都要弹审批卡，而目标要跑几十
 * 上百轮——用户在「确认这份契约」的时刻顺带定下这条目标跑在哪个档，比跑到第 30
 * 轮才发现要一条条点确认强。这个值落的是会话级审批偏好，不是目标字段。
 */
const CriteriaConfirmCard: FC<{
  goal: GoalSnapshot;
  busy: boolean;
  /** 当前会话的审批档：默认选中它，避免「点确认」顺手把 ask 提成更松的档 */
  currentApprovalLevel: string;
  onConfirm: (approvalLevel: string) => void;
  onReject: (feedback: string) => void;
  onSkip: () => void;
}> = ({ goal, busy, currentApprovalLevel, onConfirm, onReject, onSkip }) => {
  const initialApproval = APPROVAL_LEVELS.some((l) => l.value === currentApprovalLevel)
    ? currentApprovalLevel
    : // 当前档不在卡片可见档里（例如 review / 已隐藏的 auto-edit）：
      // 回落最保守的 ask，绝不默认提权
      "ask";
  const [approvalLevel, setApprovalLevel] = useState(initialApproval);
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState("");
  const items = goal.acceptance?.items ?? [];
  // 上一版为什么被退回（用户自己的意见 / 目标被改过）：sidecar 让这条意见跨过一次
  // 重提（见 Acceptance.proposed），所以模型改完再提交时这里还看得到——用户复审
  // 新版标准时最需要的就是「我提的那点它真改了吗」
  const previousFeedback = goal.acceptance?.feedback;

  return (
    <div className="flex flex-col gap-2">
      <div className="text-xs font-medium">验收标准（确认后开始执行）</div>
      {previousFeedback && (
        <div className="border-border/60 text-muted-foreground rounded border border-dashed p-2 text-xs leading-relaxed">
          上一版为什么被退回：{previousFeedback}
        </div>
      )}
      <ol className="flex flex-col gap-1">
        {items.map((c) => (
          <li key={c.id} className="flex gap-1.5 text-xs leading-relaxed">
            <span className="text-muted-foreground shrink-0 tabular-nums">{c.id}</span>
            <span className="min-w-0">{c.text}</span>
          </li>
        ))}
      </ol>

      {!rejecting && (
        <>
          <div className="text-muted-foreground mt-1 text-xs">
            这条目标跑在这些操作上的确认档
          </div>
          <div className="grid grid-cols-2 gap-1">
            {APPROVAL_LEVELS.map((l) => (
              <Tooltip key={l.value}>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={() => setApprovalLevel(l.value)}
                      className={cn(
                        "rounded border px-1.5 py-1 text-xs transition-colors",
                        approvalLevel === l.value
                          ? "border-foreground/30 bg-foreground/5 font-medium"
                          : "border-border/60 text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {l.label}
                    </button>
                  }
                />
                <TooltipContent side="top" className="max-w-xs">
                  <p>{l.hint}</p>
                </TooltipContent>
              </Tooltip>
            ))}
          </div>
          <p className="text-muted-foreground text-xs leading-relaxed">
            确认后本会话的确认档会设为「{APPROVAL_LEVELS.find((l) => l.value === approvalLevel)?.label ?? approvalLevel}」。按这个标准完成时，模型必须逐条给出证据；有标准没达标就不算完成。
          </p>
          <div className="flex items-center justify-end gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5"
              disabled={busy}
              onClick={() => setRejecting(true)}
            >
              驳回
            </Button>
            <HintButton
              variant="ghost"
              size="sm"
              className="h-7 px-2.5"
              disabled={busy}
              tip="不要验收标准，直接开始干活"
              onClick={() => onSkip()}
            >
              跳过
            </HintButton>
            <Button
              size="sm"
              className="h-7 px-3"
              disabled={busy}
              onClick={() => onConfirm(approvalLevel)}
            >
              确认并开始
            </Button>
          </div>
        </>
      )}

      {rejecting && (
        <>
          <textarea
            autoFocus
            rows={3}
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder="哪里不对？模型下一轮会按这段意见重提（留空也能提交，但它只能靠猜）"
            className="border-border/60 bg-background w-full resize-none rounded border p-2 text-xs leading-relaxed outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40"
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5"
              onClick={() => setRejecting(false)}
            >
              返回
            </Button>
            <Button
              size="sm"
              className="h-7 px-3"
              disabled={busy}
              onClick={() => onReject(feedback)}
            >
              提交意见
            </Button>
          </div>
        </>
      )}
    </div>
  );
};

export const GoalStrip: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const { mode, approvalLevel } = useSessionMode(threadId);
  const { goal } = useGoalState(threadId);
  const { queue, steer } = usePiQueue();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const [busy, setBusy] = useState(false);
  /** 验收确认卡选了完全访问：先弹确认，确认后才提交「确认并开始」 */
  const [confirmCriteriaFullAccess, setConfirmCriteriaFullAccess] = useState(false);
  // 沙箱档镜像：验收卡确认弹窗的「解除沙箱」勾选框只在 workspace 档出现
  const sandboxSettings = useSandboxSettings();
  /** 队列里等用户决定是否并入当前轮的用户消息（steer 车道已注入，
   *  task / session-report 内部报告由引擎自动续轮，不作为用户排队消息计数） */
  const queuedFollowUps = queue.followUp.filter(
    (entry) => entry.source !== "task" && entry.source !== "session-report",
  );

  // 挂载/换线程时水合（刷新后本地 store 为空，sidecar 的 goal_state 行才是事实源）
  useEffect(() => {
    if (!threadId) return;
    fetchGoalState(threadId).catch(() => {});
  }, [threadId]);

  // 换线程时收起验收卡上未确认的完全访问（提交动作绑定的是旧会话）
  useEffect(() => {
    setConfirmCriteriaFullAccess(false);
  }, [threadId]);

  // 一轮结束（isRunning true → false）后重拉目标快照：kick 起轮失败、或 kick 时
  // 被时长预算再次暂停，都发生在没有活跃请求的窗口，sidecar 的 goal_state chunk
  // 会被静默丢弃；不补拉的话条上会一直停在「进行中 + 呼吸点」。
  const wasRunningRef = useRef(false);
  useEffect(() => {
    if (wasRunningRef.current && !isRunning && threadId) {
      fetchGoalState(threadId).catch(() => {});
    }
    wasRunningRef.current = isRunning;
  }, [isRunning, threadId]);

  // 完成的目标被下一条消息替换成新目标时说一声：否则条上只是换了个目标，
  // 用户不知道旧的收工记录去哪了（旧记录仍在 Inbox）。
  const prevGoalRef = useRef<{ id: string; status: GoalSnapshot["status"] } | null>(null);
  useEffect(() => {
    const prev = prevGoalRef.current;
    const current = goal ? { id: goal.id, status: goal.status } : null;
    if (prev?.status === "complete" && current && current.id !== prev.id) {
      toast.success("上一条目标已完成，已开始新目标");
    }
    prevGoalRef.current = current;
  }, [goal?.id, goal?.status]);

  // goal 档下即使还没有目标也要挂：这一行提示是目标模式唯一的建目标入口
  if (!threadId || (mode !== "goal" && !goal)) return null;

  const act = (fn: (id: string) => Promise<void>) => {
    setBusy(true);
    fn(threadId)
      .catch((err) => {
        console.error("goal action failed:", err);
        // 以前只打 console：用户点了按钮没反应，也没有任何可见反馈
        toast.error(
          `目标操作失败：${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => setBusy(false));
  };

  /** 把排队的第一条用户消息并入当前轮：与队列条的「并入当前回复」同一条链路 */
  const steerFirstQueued = () => {
    const item = queuedFollowUps[0];
    if (!item) return;
    setBusy(true);
    void steer(item.id, item)
      .then(() => toast.success("已并入当前轮，目标将暂停"))
      .catch((err) => {
        console.error("goal queue steer failed:", err);
        toast.error(`并入失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => setBusy(false));
  };

  // 无目标态（goal 档还没发第一条消息）：由 GoalCapsule 的「目标 · 待开始」
  // 胶囊 + popover 承担（说明与上限/验收/时长预设都收在那里）
  if (!goal) return null;

  // 只有「待确认验收标准」还留在常驻条上（确认/驳回/跳过/完全访问确认是一组
  // 决策表单，属审批卡族）；其余运行态（进行中/暂停/受阻/完成）收进输入框
  // 上方的目标胶囊（GoalCapsule）。本组件保持挂载，水合/轮末补拉/替换提示等
  // 副作用继续由这里承担。
  if (!isGoalAwaitingConfirmation(goal)) return null;

  const hint = formatGoalPauseReason(goal.pauseReason);
  const view = displayState(goal);
  const running = view.live;
  const awaiting = isGoalAwaitingConfirmation(goal);
  // 目标停了但这一轮仍在跑（用户刚发消息接管、队列里还有排队的轮次）：
  // 两个事实同时成立，条上要同时说，否则「已暂停」会被读成「什么都没在跑」
  const turnBusy = isRunning && !running;

  return (
    <div
      data-slot="aui-goal-strip"
      className={cn(
        STRIP_SHELL,
        "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
      )}
    >
      <TargetIcon
        className={cn(
          "size-3.5 shrink-0",
          view.className,
        )}
      />
      <ObjectiveText
        goal={goal}
        disabled={busy}
        onCommit={(objective) => act((id) => setGoalObjectiveNow(id, objective))}
      />
      <span className="text-muted-foreground flex shrink-0 items-center gap-2">
        <span className={cn("shrink-0", view.className)}>{view.label}</span>
        <span className="hidden shrink-0 sm:inline">
          <TurnReadout
            goal={goal}
            disabled={busy}
            raiseAndResume={stoppedByTurnLimit(goal)}
            onCommit={(value) =>
              act(async (id) => {
                await setGoalLimitNow(id, value);
                // 只有真的提高了上限（或不限）才顺手恢复；调小/不变还恢复会把
                // 轮次清零重新跑起来，与用户意图相反
                if (canAutoResumeAfterTurnLimitChange(goal, value)) {
                  await resumeGoalNow(id);
                }
              })
            }
          />
        </span>
        <span className="hidden shrink-0 sm:inline">
          <TimeReadout threadId={threadId} goal={goal} disabled={busy} />
        </span>
        <HintSpan
          tip="本目标消耗的 token，含子代理与工具往返（仅供参考，不参与停机判定）"
          className="text-muted-foreground hidden shrink-0 tabular-nums md:inline"
        >
          {formatTokens(goal.tokensUsed)} token
        </HintSpan>
      </span>
      {running && queuedFollowUps.length > 0 && (
        <>
          <span className="text-muted-foreground hidden shrink-0 md:inline">
            有 {queuedFollowUps.length} 条消息排队
          </span>
          <HintButton
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={steerFirstQueued}
            tip="把排队的第一条消息并入当前轮（会暂停目标）"
            className="h-6 shrink-0 px-2 text-xs"
          >
            <MergeIcon className="size-3" />
            并入当前轮
          </HintButton>
        </>
      )}
      {goal.progress.length > 0 && <ProgressPopover progress={goal.progress} />}
      {goal.verifications.length > 0 && (
        <VerificationPopover verifications={goal.verifications} />
      )}
      <CriteriaPopover threadId={threadId} goal={goal} />
      {goal.status === "complete" && <CompletionAuditPopover goal={goal} />}
      {mode === "goal" && approvalLevel === "ask" && goal.status !== "complete" && (
        <AutonomyPopover threadId={threadId} goal={goal} />
      )}
      {/* 待确认标准：这是整条目标的契约，不能只给个图标——清单与三个决定
          （确认/驳回/跳过）都在这张卡里，条上那个按钮只是它的入口 */}
      {awaiting && (
        <Popover>
          <Tooltip>
            <PopoverTrigger
              render={
                <TooltipTrigger
                  render={
                    <Button
                      size="sm"
                      className="h-6 shrink-0 px-2 text-xs"
                      disabled={busy}
                    >
                      确认标准
                      {goal.acceptance?.items.length
                        ? `（${goal.acceptance.items.length} 条）`
                        : ""}
                    </Button>
                  }
                />
              }
            />
            <TooltipContent side="top">
              <p>查看并确认验收标准</p>
            </TooltipContent>
          </Tooltip>
          <PopoverContent align="end" className="w-80 p-3">
            <CriteriaConfirmCard
              goal={goal}
              busy={busy}
              currentApprovalLevel={approvalLevel}
              onConfirm={(level) => {
                // 验收卡里选完全访问同样走二次确认（这里是最容易误选的入口：
                // 档位平铺，且随后就会按该档开始跑整条目标）
                if (level === "auto") {
                  setConfirmCriteriaFullAccess(true);
                  return;
                }
                act((id) => confirmGoalCriteriaNow(id, level));
              }}
              onReject={(text) => act((id) => rejectGoalCriteriaNow(id, text))}
              onSkip={() => act(skipGoalCriteriaNow)}
            />
          </PopoverContent>
        </Popover>
      )}
      <FullAccessConfirmDialog
        open={confirmCriteriaFullAccess}
        busy={busy}
        sandboxEnabled={isSandboxActive(sandboxSettings)}
        sandboxForced={sandboxSettings.envForced === true}
        onCancel={() => setConfirmCriteriaFullAccess(false)}
        onConfirm={(sandboxLift) => {
          setConfirmCriteriaFullAccess(false);
          // 先等沙箱解除落地再提交「确认并开始」；失败不阻断确认动作。
          void (async () => {
            const settings = getSandboxSettings();
            if (sandboxLift && settings.tier === "workspace") {
              try {
                await saveSandboxSettings({ ...settings, tier: "off" });
              } catch (err) {
                console.error("set_sandbox failed:", err);
                toast.error("解除工作区沙箱失败，仍按沙箱限制执行");
              }
            }
            act((id) => confirmGoalCriteriaNow(id, "auto"));
          })();
        }}
      />
      {turnBusy ? (
        <span className="text-muted-foreground hidden shrink-0 md:inline">
          正在处理这条消息
        </span>
      ) : (
        hint &&
        !running && (
          <span className="text-muted-foreground hidden shrink-0 lg:inline">
            {hint}
          </span>
        )
      )}
      {goal.status === "complete" && (
        <span className="text-muted-foreground hidden shrink-0 lg:inline">
          直接说下一件事就开始新目标
        </span>
      )}
      {queue.paused && queuedFollowUps.length > 0 && (
        <span className="text-amber-600 dark:text-amber-400 hidden shrink-0 md:inline">
          有 {queuedFollowUps.length} 条消息已暂停发送 · 在下方队列条点「继续」
        </span>
      )}
      {!running && view.resumable && (
        <HintButton
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => act(resumeGoalNow)}
          // 不在目标档时，「继续」会顺手把档位切回目标模式（sidecar 的 ensureGoalMode：
          // 目标只在 goal 档跑）。按钮上直说这件事，别让用户发现自己的档位被换了
          tip={
            mode === "goal"
              ? "继续这个目标（轮次与停滞计数重新起算）"
              : "继续这个目标（会切回目标模式——它只在这一档跑）"
          }
          className="h-6 shrink-0 px-2"
        >
          {busy ? (
            <Loader2Icon className="size-3 animate-spin" />
          ) : (
            <PlayIcon className="size-3" />
          )}
          <span className="hidden sm:inline">继续</span>
          <span className="sr-only sm:hidden">继续</span>
        </HintButton>
      )}
      {running && (
        // 这里原来是一个 PauseIcon——结果是「进行中」旁边挂着一个暂停符号，
        // 窄窗口下状态文字被 hidden 掉、只剩这个图标，读起来就是「已暂停，
        // 但对话还在跑」。运行中的指示点必须长得像「在跑」：实心圆点 + 呼吸。
        <HintSpan tip="目标自治循环进行中" className="flex shrink-0 items-center">
          <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
        </HintSpan>
      )}
      <HintButton
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() => act(clearGoalNow)}
        tip="清除目标（不影响已写到工作区的改动）"
        className="h-6 shrink-0 px-2"
      >
        <XIcon className="size-3" />
        <span className="sr-only">清除</span>
      </HintButton>
    </div>
  );
};


/**
 * 目标配置 dialog（无目标态点「目标 · 待开始」打开）：轮数上限 / 验收标准 /
 * 活跃时长上限 三项合在一个表单里，不再嵌套两级弹层；草稿随输入即时落 store，
 * 随第一条消息生效。文案只留一句说明，不铺长提示。
 */
const GoalSetupDialog: FC<{
  threadId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}> = ({ threadId, open, onOpenChange }) => {
  const acceptance = useGoalAcceptanceMode(threadId);
  const turnDraft = useGoalTurnDraft(threadId);
  const durationDraft = useGoalDurationDraft(threadId);
  const [turnText, setTurnText] = useState(String(turnDraft));
  const [durationText, setDurationText] = useState(String(durationDraft));
  // 每次打开用 store 现值重置输入框（上次未提交的残留文本丢弃）
  useEffect(() => {
    if (!open) return;
    setTurnText(String(turnDraft));
    setDurationText(String(durationDraft));
    // 仅在打开瞬间同步；打开期间的草稿变化来自本表单自身提交
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const commitTurn = () => {
    const n = Number.parseInt(turnText, 10);
    if (Number.isNaN(n) || n < 0 || n > GOAL_TURN_DRAFT_MAX) {
      setTurnText(String(turnDraft));
      return;
    }
    if (n !== turnDraft) setGoalTurnDraft(n, threadId);
    setTurnText(String(n));
  };
  const commitDuration = () => {
    const n = Number.parseInt(durationText, 10);
    if (Number.isNaN(n) || n < 0 || n > GOAL_DURATION_DRAFT_MAX) {
      setDurationText(String(durationDraft));
      return;
    }
    if (n !== durationDraft) setGoalDurationDraft(n, threadId);
    setDurationText(String(n));
  };
  const modes: Array<{ value: GoalAcceptanceMode; label: string }> = [
    { value: "auto", label: "自动定标准" },
    { value: "manual", label: "手动确认" },
    { value: "skip", label: "不要标准" },
  ];
  const commitOnEnter = (commit: () => void) => (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Enter") {
      commit();
      e.currentTarget.blur();
    }
  };

  const numberInputClass =
    "text-right tabular-nums [&::-moz-appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[25rem]">
        <DialogHeader className="gap-1">
          <DialogTitle>目标配置</DialogTitle>
          <DialogDescription>发送第一条消息即开始目标</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <label htmlFor="goal-turn-limit" className="block text-sm text-foreground">
                轮数上限
              </label>
              <p className="text-muted-foreground mt-0.5 text-xs">0 表示不限</p>
            </div>
            <InputGroup className="bg-background border-border/60 w-32 shrink-0">
              <InputGroupInput
                id="goal-turn-limit"
                type="number"
                min={0}
                max={GOAL_TURN_DRAFT_MAX}
                inputMode="numeric"
                value={turnText}
                onChange={(e) => setTurnText(e.target.value)}
                onBlur={commitTurn}
                onKeyDown={commitOnEnter(commitTurn)}
                className={numberInputClass}
              />
              <InputGroupAddon align="inline-end">轮</InputGroupAddon>
            </InputGroup>
          </div>
          <div className="flex flex-col gap-2">
            <span className="text-sm text-foreground">验收标准</span>
            <div
              role="radiogroup"
              aria-label="验收标准"
              className="bg-muted grid grid-cols-3 gap-1 rounded-lg p-1"
            >
              {modes.map((m) => (
                <button
                  key={m.value}
                  type="button"
                  role="radio"
                  aria-checked={acceptance === m.value}
                  onClick={() => setGoalAcceptanceMode(m.value, threadId)}
                  className={cn(
                    "focus-visible:ring-ring/40 h-7 rounded-md border border-transparent text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none",
                    acceptance === m.value
                      ? "border-border/60 bg-background font-medium text-foreground"
                      : "text-muted-foreground hover:bg-hover hover:text-foreground",
                  )}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <label htmlFor="goal-duration-limit" className="block text-sm text-foreground">
                活跃时长上限
              </label>
              <p className="text-muted-foreground mt-0.5 text-xs">0 表示不限</p>
            </div>
            <InputGroup className="bg-background border-border/60 w-32 shrink-0">
              <InputGroupInput
                id="goal-duration-limit"
                type="number"
                min={0}
                max={GOAL_DURATION_DRAFT_MAX}
                inputMode="numeric"
                value={durationText}
                onChange={(e) => setDurationText(e.target.value)}
                onBlur={commitDuration}
                onKeyDown={commitOnEnter(commitDuration)}
                className={numberInputClass}
              />
              <InputGroupAddon align="inline-end">分钟</InputGroupAddon>
            </InputGroup>
          </div>
        </div>
        <DialogFooter>
          <Button size="sm" className="h-8 rounded-md px-4" onClick={() => onOpenChange(false)}>
            完成
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

/**
 * 目标胶囊（输入框上方状态胶囊行）：
 * - goal 档无目标：「◎ 目标 · 待开始」chip，popover 里是说明与建目标前预设
 *   （上限/验收/时长）——原虚线提示条的唯一建目标入口收进这里，发送第一条
 *   消息就是目标；
 * - 目标运行态：「◎ 目标 · 状态 · 第 x/y 轮」，点开 popover 看全文、停因、
 *   读数与操作；
 * - 待确认验收标准（确认/驳回/跳过/完全访问二次确认）仍由 GoalStrip 常驻条
 *   承担（决策表单属审批卡族），水合/轮末补拉/替换提示等副作用也留在那边。
 *
 * 停因直接写进胶囊文案（已暂停 · 轮次上限 / 时长上限 / 无进展）——延续原条
 * 「静默停机必须一眼可见」的约束，不把原因藏进 popover。
 */
export const GoalCapsule: FC = () => {
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const { mode, approvalLevel } = useSessionMode(threadId);
  const { goal } = useGoalState(threadId ?? undefined);
  const { queue, steer } = usePiQueue();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  // 目标身份切换（无→有 / 新目标 / 清除）时收起：无目标 dialog 与有目标
  // popover 共用同一个 open state，外部建目标时不能把 popover 直接顶开
  const goalId = goal?.id;
  useEffect(() => {
    setOpen(false);
  }, [goalId]);

  if (!threadId) return null;
  if (goal && isGoalAwaitingConfirmation(goal)) return null;
  if (!goal && mode !== "goal") return null;

  // 无目标态：胶囊点开单个配置 dialog（轮数上限/验收标准/活跃时长上限）
  if (!goal) {
    return (
      <>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-slot="aui-goal-capsule"
                className={CAPSULE_PILL}
                onClick={() => setOpen(true)}
              >
                <TargetIcon className="text-muted-foreground size-3.5 shrink-0" />
                <span className="shrink-0">目标</span>
                <span className="text-muted-foreground shrink-0">待开始</span>
              </button>
            }
          />
          <TooltipContent side="top">
            <p>目标配置</p>
          </TooltipContent>
        </Tooltip>
        <GoalSetupDialog threadId={threadId} open={open} onOpenChange={setOpen} />
      </>
    );
  }

  const act = (fn: (id: string) => Promise<void>) => {
    setBusy(true);
    fn(threadId)
      .catch((err) => {
        console.error("goal action failed:", err);
        toast.error(
          `目标操作失败：${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => setBusy(false));
  };

  const queuedFollowUps = queue.followUp.filter(
    (entry) => entry.source !== "task" && entry.source !== "session-report",
  );
  const steerFirstQueued = () => {
    const item = queuedFollowUps[0];
    if (!item) return;
    setBusy(true);
    void steer(item.id, item)
      .then(() => toast.success("已并入当前轮，目标将暂停"))
      .catch((err) => {
        console.error("goal queue steer failed:", err);
        toast.error(`并入失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => setBusy(false));
  };

  const hint = formatGoalPauseReason(goal.pauseReason);
  const view = displayState(goal);
  const running = view.live;
  const turnBusy = isRunning && !running;
  const reason = goal.pauseReason ?? "";
  // 停因进胶囊文案：轮次上限/时长上限/无进展三档是最常见的静默停机
  const statusText = stoppedByTurnLimit(goal)
    ? `${STATUS_LABEL.paused} · 轮次上限`
    : goal.status === "paused" && reason.startsWith("time budget reached")
      ? `${STATUS_LABEL.paused} · 时长上限`
      : goal.status === "paused" && reason.startsWith("no progress")
        ? `${STATUS_LABEL.paused} · 无进展`
        : view.label;
  const unlimited = goal.maxAutoTurns === null;
  const shownTurn = shownGoalTurn(goal);
  const turnText = unlimited
    ? `第 ${shownTurn} 轮`
    : `第 ${shownTurn}/${goal.maxAutoTurns} 轮`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverHintTrigger
        data-slot="aui-goal-capsule"
        className={CAPSULE_PILL}
        tip={hint ? `${goal.objective} · ${hint}` : goal.objective}
      >
        <TargetIcon className={cn("size-3.5 shrink-0", view.className)} />
        <span className="shrink-0">目标</span>
        <span className={cn("shrink-0", view.className)}>{statusText}</span>
        <span className="text-muted-foreground shrink-0 tabular-nums">
          {turnText}
        </span>
      </PopoverHintTrigger>
      <PopoverContent
        align="start"
        side="top"
        sideOffset={8}
        aria-label="目标"
        className="w-88 max-h-[min(60dvh,24rem)] gap-0 overflow-y-auto rounded-xl p-0"
      >
        <div className="flex items-center gap-2 px-3 pt-2 pb-1">
          <TargetIcon className={cn("size-3.5 shrink-0", view.className)} />
          <span className="text-sm font-medium">目标</span>
          <span className={cn("text-xs", view.className)}>{statusText}</span>
          <span className="text-muted-foreground ml-auto text-xs tabular-nums">
            {turnText}
          </span>
        </div>
        <div className="flex flex-col gap-2 px-2 pt-1 pb-2">
          <ObjectiveText
            goal={goal}
            disabled={busy}
            full
            onCommit={(objective) =>
              act((id) => setGoalObjectiveNow(id, objective))
            }
          />
          {hint && !running ? (
            <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>
          ) : null}
          {turnBusy ? (
            <p className="text-muted-foreground text-xs">正在处理这条消息</p>
          ) : null}
          {queue.paused && queuedFollowUps.length > 0 ? (
            <p className="text-amber-600 dark:text-amber-400 text-xs">
              有 {queuedFollowUps.length} 条消息已暂停发送 · 在下方队列条点「继续」
            </p>
          ) : null}
          {goal.status === "complete" ? (
            <p className="text-muted-foreground text-xs">
              直接说下一件事就开始新目标
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <TurnReadout
              goal={goal}
              disabled={busy || goal.status === "complete"}
              raiseAndResume={stoppedByTurnLimit(goal)}
              onCommit={(value) =>
                act(async (id) => {
                  await setGoalLimitNow(id, value);
                  if (canAutoResumeAfterTurnLimitChange(goal, value)) {
                    await resumeGoalNow(id);
                  }
                })
              }
            />
            <TimeReadout
              threadId={threadId}
              goal={goal}
              disabled={busy || goal.status === "complete"}
            />
            <HintSpan
              tip="本目标消耗的 token，含子代理与工具往返（仅供参考，不参与停机判定）"
              className="text-muted-foreground tabular-nums"
            >
              {formatTokens(goal.tokensUsed)} token
            </HintSpan>
            {goal.progress.length > 0 && (
              <ProgressPopover progress={goal.progress} />
            )}
            {goal.verifications.length > 0 && (
              <VerificationPopover verifications={goal.verifications} />
            )}
            <CriteriaPopover threadId={threadId} goal={goal} />
            {goal.status === "complete" && <CompletionAuditPopover goal={goal} />}
            {mode === "goal" &&
              approvalLevel === "ask" &&
              goal.status !== "complete" && (
                <AutonomyPopover threadId={threadId} goal={goal} />
              )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {running && queuedFollowUps.length > 0 ? (
              <>
                <span className="text-muted-foreground text-xs">
                  有 {queuedFollowUps.length} 条消息排队
                </span>
                <HintButton
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={steerFirstQueued}
                  tip="把排队的第一条消息并入当前轮（会暂停目标）"
                  className="h-6 shrink-0 px-2 text-xs"
                >
                  <MergeIcon className="size-3" />
                  并入当前轮
                </HintButton>
              </>
            ) : null}
            {!running && view.resumable ? (
              <HintButton
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => act(resumeGoalNow)}
                tip={
                  mode === "goal"
                    ? "继续这个目标（轮次与停滞计数重新起算）"
                    : "继续这个目标（会切回目标模式——它只在这一档跑）"
                }
                className="h-6 shrink-0 px-2"
              >
                {busy ? (
                  <Loader2Icon className="size-3 animate-spin" />
                ) : (
                  <PlayIcon className="size-3" />
                )}
                <span>继续</span>
              </HintButton>
            ) : null}
            {running ? (
              <HintSpan
                tip="目标自治循环进行中"
                className="text-muted-foreground flex shrink-0 items-center gap-1 text-xs"
              >
                <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
                目标自治循环进行中
              </HintSpan>
            ) : null}
            <HintButton
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                // 先收起 popover：goal 清成 null 后本组件会切到无目标态（GoalSetupDialog
                // 复用同一个 open state），不先关会闪一帧「目标配置」弹窗
                setOpen(false);
                act(clearGoalNow);
              }}
              tip="清除目标（不影响已写到工作区的改动）"
              className="ml-auto h-6 shrink-0 px-2"
            >
              <XIcon className="size-3" />
              <span>清除</span>
            </HintButton>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
};

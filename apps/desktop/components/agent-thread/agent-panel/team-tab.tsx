"use client";

/**
 * Agent 面板「团队」tab：队长会话的团队控制台。
 *
 * 视觉口径（原型确认版）：
 * - 灰托盘承托白卡：tab 底色 muted，队长/成员/验收是独立的白色运行卡；
 * - 每个成员是一张可读的运行卡：头像、状态、任务、当前工具槽、分支/提交、
 *   上下文占用和底部动作，不再用一条贯穿的脊柱 + 满屏细线；
 * - 420px 用缩进树：卡片左侧一条主干 + 每张卡一根短枝，窄面板也能读出层级；
 * - 验收合并用反色底栏做交付锚点，一屏只保留一个主按钮；
 * - 字号仍走 token：中文不低于 12px，11px 只给 mono 元信息。
 *
 * 布局：队长卡（目标/统计/流程/团队动作）→ 成员缩进树 → 验收合并 → 消息。
 */
import { useEffect, useState, type FC } from "react";
import {
  AlertTriangleIcon,
  ArrowUpIcon,
  BookmarkPlusIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleIcon,
  Clock3Icon,
  GitBranchIcon,
  GitMergeIcon,
  LoaderCircleIcon,
  LockIcon,
  MessageSquareIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SquareIcon,
  TerminalIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import type { PendingInteraction, PermissionPayload, QuestionPayload, TeamMember, TeamTask } from "pi-protocol";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";
import { piRequest } from "@/lib/pi/pi-bridge";
import { requestOpenSession } from "@/lib/pi/open-session";
import { openPanelTabFor } from "@/lib/panels/panel-tabs";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { TabEmpty } from "./tab-empty";
import { TeamAgentAvatar } from "@/components/teams/team-agent-avatar-lazy";
import { NumberTicker } from "@/components/motion/number-ticker";
import {
  diagnoseTeamSession,
  refreshTeamSnapshot,
  teamAccept,
  teamDone,
  teamMerge,
  teamMessage,
  teamNoteAdd,
  teamPause,
  teamResume,
  teamRetryMember,
  teamStopMember,
  useTeamMemberUsage,
  useTeamSnapshot,
  type TeamSessionDiagnosis,
} from "@/lib/teams/team-snapshot";

const MEMBER_STATUS_LABEL_KEY: Record<string, string> = {
  starting: "chat.team.memberStatus.starting",
  running: "chat.team.memberStatus.running",
  needs_attention: "chat.team.memberStatus.needs_attention",
  idle: "chat.team.memberStatus.idle",
  paused: "chat.team.memberStatus.paused",
  completed: "chat.team.memberStatus.completed",
  failed: "chat.team.memberStatus.failed",
  stopped: "chat.team.memberStatus.stopped",
  interrupted: "chat.team.memberStatus.interrupted",
};

const TEAM_STATUS_LABEL_KEY: Record<string, string> = {
  active: "chat.team.status.active",
  paused: "chat.team.status.paused",
  completed: "chat.team.status.completed",
  abandoned: "chat.team.status.abandoned",
};

const TASK_STATUS_LABEL_KEY: Record<string, string> = {
  pending: "chat.team.taskStatus.pending",
  in_progress: "chat.team.taskStatus.in_progress",
  completed: "chat.team.taskStatus.completed",
};

/** 状态点：只有「需要确认 / 失败」带语义色，其余用中性前景/灰 */
const STATUS_DOT: Record<string, string> = {
  starting: "bg-foreground/50",
  running: "bg-foreground",
  needs_attention: "bg-amber-500",
  idle: "bg-muted-foreground/40",
  paused: "bg-muted-foreground/40",
  completed: "bg-emerald-500",
  failed: "bg-destructive",
  stopped: "bg-muted-foreground/40",
  interrupted: "bg-muted-foreground/40",
  active: "bg-foreground",
  abandoned: "bg-muted-foreground/40",
};

/** 状态药丸：文字始终在场，颜色只做辅助；运行态保持中性，避免彩色噪声 */
const STATUS_PILL: Record<string, string> = {
  starting: "bg-foreground/[0.06] text-foreground",
  running: "bg-foreground/[0.06] text-foreground",
  needs_attention: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  idle: "bg-muted text-muted-foreground",
  paused: "bg-muted text-muted-foreground",
  completed: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  failed: "bg-destructive/10 text-destructive",
  stopped: "bg-muted text-muted-foreground",
  interrupted: "bg-muted text-muted-foreground",
  active: "bg-foreground/[0.06] text-foreground",
  abandoned: "bg-muted text-muted-foreground",
};

// needs_attention 是等用户处理审批/提问：只能打开会话处理，不能从团队面板
// “重试”绕过（重试会中止当前等待中的交互）。
const RESUMABLE: ReadonlySet<string> = new Set([
  "paused",
  "failed",
  "stopped",
  "interrupted",
]);

/** 已停止/失败/中断等终态成员的改动也允许验收（force），但仍在跑/等确认的不行。 */
const FORCE_ACCEPTABLE: ReadonlySet<string> = new Set([
  "paused",
  "idle",
  "failed",
  "stopped",
  "interrupted",
]);

/** 审批卡摘要：优先 note，其次命令/路径，最后截断 JSON。
 *  命令里常见的 `cd "<worktree>" && ` 前缀会按当前成员路径剥掉，露出真正要执行的命令。 */
function approvalPreview(input: unknown, worktreePath?: string): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const command = typeof record.command === "string" ? record.command : undefined;
  const filePath =
    typeof record.path === "string"
      ? record.path
      : typeof record.file_path === "string"
        ? record.file_path
        : undefined;
  let text = command ?? filePath ?? "";
  if (text && worktreePath) {
    const prefixes = [
      `cd "${worktreePath}" && `,
      `cd '${worktreePath}' && `,
      `cd ${worktreePath} && `,
    ];
    for (const prefix of prefixes) {
      if (text.startsWith(prefix)) {
        text = text.slice(prefix.length);
        break;
      }
    }
  }
  if (!text) {
    try {
      text = JSON.stringify(input);
    } catch {
      text = "";
    }
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** 提问卡摘要：取第一个问题的标题。 */
function questionPreview(payload: QuestionPayload): string | undefined {
  const first = Array.isArray(payload.questions) ? payload.questions[0] : undefined;
  if (!first || typeof first !== "object") return undefined;
  const record = first as Record<string, unknown>;
  const text =
    typeof record.question === "string"
      ? record.question
      : typeof record.prompt === "string"
        ? record.prompt
        : typeof record.header === "string"
          ? record.header
          : undefined;
  return text ? (text.length > 120 ? `${text.slice(0, 120)}…` : text) : undefined;
}

function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const formatElapsed = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? ` ${s % 60}s` : ""}`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
};

/** 状态 = 药丸 + 点 + 文字（不只靠颜色；运行态不制造彩色噪声） */
const StatusPill: FC<{ status: string; label: string }> = ({ status, label }) => (
  <span
    className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-2xs font-medium ${
      STATUS_PILL[status] ?? STATUS_PILL.idle
    }`}
  >
    <span aria-hidden className={`size-1.5 rounded-full ${STATUS_DOT[status] ?? STATUS_DOT.idle}`} />
    {label}
  </span>
);

const ContextBar: FC<{ used: number; window: number }> = ({ used, window: win }) => {
  // 0 用量不画一条空灰线：失败/未开跑的成员没有上下文可展示。
  if (win <= 0 || used <= 0) return null;
  const pct = Math.min(100, Math.round((used / win) * 100));
  return (
    <div className="mt-2 flex min-w-0 items-center gap-2">
      <div className="bg-muted h-1 min-w-0 flex-1 overflow-hidden rounded-full">
        <div
          className={`h-full rounded-full transition-[width] duration-300 ${
            pct >= 85 ? "bg-amber-500" : "bg-foreground/50"
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="text-muted-foreground shrink-0 font-mono text-3xs tabular-nums">
        {pct}% · {compactNumber(used)}/{compactNumber(win)}
      </span>
    </div>
  );
};

/** 队长卡里的统计块：无边框、无竖线，靠列间距分组 */
const StatCell: FC<{ label: string; value: string; hint?: string }> = ({
  label,
  value,
  hint,
}) => (
  <div className="min-w-0">
    <p className="text-muted-foreground text-2xs">{label}</p>
    <p className="mt-0.5 text-ui-lg font-semibold tabular-nums">{value}</p>
    {hint ? <p className="text-muted-foreground mt-0.5 truncate text-2xs">{hint}</p> : null}
  </div>
);

const FlowSteps: FC<{ step: number }> = ({ step }) => {
  const t = useT();
  const steps = [
    t("chat.team.flow.execute"),
    t("chat.team.flow.accept"),
    t("chat.team.flow.merge"),
    t("chat.team.flow.done"),
  ];
  return (
    <div className="flex items-center gap-2">
      {steps.map((label, index) => {
        const done = index < step;
        const current = index === step;
        return (
          <div key={label} className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className={`inline-flex shrink-0 items-center gap-1 text-2xs ${
                current ? "text-foreground font-medium" : "text-muted-foreground"
              }`}
            >
              {done ? <CheckIcon aria-hidden className="size-3" /> : null}
              {label}
            </span>
            {index < steps.length - 1 ? (
              <span
                aria-hidden
                className={cn(
                  "h-0.5 min-w-2 flex-1 rounded-full",
                  index < step ? "bg-foreground/35" : "bg-border",
                )}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
};

const STOPPED_ERROR_RE =
  /run aborted by stop request|aborted by stop request|aborted by user|stopped by user|stopped by the team leader/i;

const GHOST_BUTTON =
  "inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40";

const MemberCard: FC<{
  member: TeamMember;
  task?: TeamTask;
  usage?: { usedTokens: number; contextWindow: number };
  now: number;
  busy: boolean;
  /** 团队已结束：隐藏成员动作，避免对已终止团队 retry/message。 */
  ended?: boolean;
  /** 团队已暂停：message 会被协议拒绝，只保留 retry/stop。 */
  teamPaused?: boolean;
  onOpen: (sessionId: string) => void;
  onOpenChanges: (member: TeamMember) => void;
  onMessage: (member: TeamMember) => void;
  onStop: (member: TeamMember) => void;
  onRetry: (member: TeamMember) => void;
  onAccept: (member: TeamMember) => void;
  /** undefined = list_pending 尚未返回；[] = 已同步但没有挂起项 */
  pendingItems?: PendingInteraction[];
  onRespondApproval: (
    member: TeamMember,
    interactionId: string,
    approved: boolean,
    remember?: boolean,
  ) => void;
}> = ({
  member,
  task,
  usage,
  now,
  busy,
  ended,
  teamPaused,
  onOpen,
  onOpenChanges,
  onMessage,
  onStop,
  onRetry,
  onAccept,
  pendingItems,
  onRespondApproval,
}) => {
  const t = useT();
  const active = member.status === "running" || member.status === "starting";
  const stopError = Boolean(member.error && STOPPED_ERROR_RE.test(member.error));
  const errorText = member.error
    ? stopError && (member.status === "stopped" || member.status === "interrupted")
      ? undefined
      : stopError
        ? t("chat.team.memberErrorStopped")
        : member.error
    : undefined;
  const activityFresh = member.activity && now - member.activity.at < 90_000;
  const startedAt = member.startedAt ? new Date(member.startedAt).getTime() : undefined;
  // 只有还在跑的成员才用 now；空闲/中断/暂停的成员如果继续用 now，会把
  // 11 小时前开始的会话显示成“已工作 11 小时”。终态用 completedAt，暂停/
  // 空闲用最后一次工具活动时间；都没有就不显示用时。
  const ticking =
    member.status === "running" ||
    member.status === "starting" ||
    member.status === "needs_attention";
  const endedAt = member.completedAt
    ? new Date(member.completedAt).getTime()
    : ticking
      ? now
      : member.activity?.at;
  const elapsedMs =
    startedAt !== undefined && endedAt !== undefined && endedAt > startedAt
      ? endedAt - startedAt
      : undefined;

  return (
    <article className="border-border/60 bg-background rounded-lg border p-3">
      <div className="flex items-start gap-2.5">
        <TeamAgentAvatar
          name={member.name}
          status={member.status}
          size={30}
          animated={active || member.status === "needs_attention"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onOpen(member.sessionId)}
              className="focus-visible:ring-ring/40 min-w-0 truncate font-mono text-ui font-medium hover:underline focus-visible:ring-2 focus-visible:outline-none"
              title={t("chat.team.openSession")}
            >
              {member.name}
            </button>
            <StatusPill
              status={member.status}
              label={t(MEMBER_STATUS_LABEL_KEY[member.status] ?? "chat.team.memberStatus.idle")}
            />
            {elapsedMs !== undefined ? (
              <span className="text-muted-foreground ml-auto inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
                <Clock3Icon aria-hidden className="size-3" />
                <NumberTicker
                  value={Math.floor(elapsedMs / 1000)}
                  format={(seconds) => formatElapsed(seconds * 1000)}
                  duration={0.28}
                  stagger={0}
                  startOnView={false}
                />
              </span>
            ) : null}
          </div>
          {task ? (
            <p className="text-muted-foreground mt-0.5 truncate text-2xs">
              <span className="font-mono">#{task.id}</span>{" "}
              {t(TASK_STATUS_LABEL_KEY[task.status] ?? task.status)} · {task.subject}
            </p>
          ) : null}
        </div>
      </div>

      {active || member.status === "paused" ? (
        <div className="bg-muted/70 mt-2 flex h-8 items-center gap-2 rounded-md px-2.5">
          <span
            className={`flex size-4 shrink-0 items-center justify-center rounded-xs ${
              active ? "bg-foreground text-background" : "bg-muted text-muted-foreground"
            }`}
          >
            {active ? (
              <TerminalIcon aria-hidden className="size-2.5" />
            ) : (
              <PauseIcon aria-hidden className="size-2.5" />
            )}
          </span>
          {activityFresh && member.activity ? (
            <>
              <span className="shrink-0 font-mono text-3xs">{member.activity.toolName}</span>
              {member.activity.summary ? (
                <span
                  className="text-muted-foreground min-w-0 flex-1 truncate text-2xs"
                  title={member.activity.summary}
                >
                  {member.activity.summary}
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-muted-foreground min-w-0 flex-1 truncate text-2xs">
              {member.status === "paused" ? t("chat.team.pausedHint") : t("chat.team.working")}
            </span>
          )}
          {active ? (
            <LoaderCircleIcon
              aria-hidden
              className="text-muted-foreground size-3.5 shrink-0 animate-spin"
            />
          ) : null}
        </div>
      ) : null}

      <div className="text-muted-foreground mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-2xs">
        {member.branch ? (
          <span className="inline-flex min-w-0 items-center gap-1">
            <GitBranchIcon aria-hidden className="size-3 shrink-0" />
            <span className="truncate font-mono" title={member.branch}>
              {member.branch}
            </span>
          </span>
        ) : null}
        {member.diff && member.diff.files > 0 ? (
          <span className="shrink-0 tabular-nums">
            +{member.diff.added}/-{member.diff.removed} · {member.diff.files}
          </span>
        ) : null}
        {member.commit ? (
          <span className="shrink-0 font-mono">{member.commit.slice(0, 7)}</span>
        ) : null}
        {member.acceptedAt ? (
          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
            <CheckIcon aria-hidden className="size-3" />
            {t("chat.team.accepted")}
          </span>
        ) : null}
        {member.mergedAt ? (
          <span className="inline-flex items-center gap-1">
            <GitMergeIcon aria-hidden className="size-3" />
            {t("chat.team.merged")}
          </span>
        ) : null}
        {member.branch || member.prUrl ? (
          <button
            type="button"
            onClick={() => onOpenChanges(member)}
            className="text-foreground focus-visible:ring-ring/40 shrink-0 text-2xs hover:underline focus-visible:ring-2 focus-visible:outline-none"
          >
            {t("chat.team.viewChanges")}
          </button>
        ) : null}
        {member.prUrl ? (
          <a
            href={member.prUrl}
            target="_blank"
            rel="noreferrer"
            className="text-sky-700 dark:text-sky-400 shrink-0 font-mono text-2xs hover:underline"
            title={member.prUrl}
          >
            PR{member.prNumber ? ` #${member.prNumber}` : ""}
          </a>
        ) : null}
      </div>

      {usage ? <ContextBar used={usage.usedTokens} window={usage.contextWindow} /> : null}

      {member.report ? (
        <p className="bg-muted/50 text-muted-foreground mt-2 line-clamp-3 rounded-md px-2.5 py-2 text-2xs whitespace-pre-wrap">
          {member.report}
        </p>
      ) : null}
      {errorText ? (
        <p
          className="bg-destructive/10 text-destructive mt-2 line-clamp-3 rounded-md px-2.5 py-2 text-2xs whitespace-pre-wrap"
          title={member.error}
        >
          {errorText}
        </p>
      ) : null}
      {member.status === "needs_attention" ? (
        <p className="text-muted-foreground mt-1.5 text-2xs">
          {t("chat.team.needsAttentionHint")}
        </p>
      ) : null}

      {ended ? null : member.status === "needs_attention" ? (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => onOpen(member.sessionId)}
            className={GHOST_BUTTON}
          >
            <MessageSquareIcon aria-hidden className="size-3.5" />
            {t("chat.team.openSession")}
          </button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {teamPaused ? null : (
            <button
              type="button"
              onClick={() => onMessage(member)}
              disabled={busy}
              className={GHOST_BUTTON}
            >
              <MessageSquareIcon aria-hidden className="size-3.5" />
              {t("chat.team.sendMessage")}
            </button>
          )}
          {RESUMABLE.has(member.status) ? (
            <button
              type="button"
              onClick={() => onRetry(member)}
              disabled={busy}
              className={GHOST_BUTTON}
            >
              <RotateCcwIcon aria-hidden className="size-3" />
              {t("chat.team.retryMember")}
            </button>
          ) : null}
          {!member.acceptedAt &&
          member.worktreePath &&
          FORCE_ACCEPTABLE.has(member.status) ? (
            <button
              type="button"
              onClick={() => onAccept(member)}
              disabled={busy || teamPaused}
              className={GHOST_BUTTON}
              title={t("chat.team.acceptMember")}
            >
              <CheckIcon aria-hidden className="size-3" />
              {t("chat.team.acceptMember")}
            </button>
          ) : null}
          {active ? (
            <button
              type="button"
              onClick={() => onStop(member)}
              disabled={busy}
              className={`${GHOST_BUTTON} hover:bg-destructive/10 hover:text-destructive`}
            >
              <SquareIcon aria-hidden className="size-2.5" />
              {t("chat.team.stop")}
            </button>
          ) : null}
        </div>
      )}

      {/* 成员挂起的审批/提问直接放在自己的成员卡里（样式对齐消息列表审批卡） */}
      {!ended && member.status === "needs_attention" ? (
        <div className="border-border/50 mt-2.5 border-t pt-2.5">
          {pendingItems === undefined ? (
            <p className="text-muted-foreground text-2xs">
              {t("chat.team.pendingSyncing")}
            </p>
          ) : pendingItems.length === 0 ? (
            <p className="text-muted-foreground text-2xs">
              {t("chat.team.noPendingItems")}
            </p>
          ) : (
            <div className="divide-border/50 flex flex-col divide-y">
              {pendingItems.map((item) => {
                if (item.kind === "permission") {
                  const payload = item.payload as PermissionPayload;
                  const preview = approvalPreview(payload.input, member.worktreePath);
                  return (
                    <div
                      key={item.interactionId}
                      className="flex flex-wrap items-start gap-x-2.5 gap-y-2 py-2 first:pt-0 last:pb-0"
                    >
                      <span className="mt-0.5 shrink-0 text-amber-500 [&_svg]:size-4">
                        <ShieldAlertIcon aria-hidden />
                      </span>
                      <div className="min-w-0 flex-1 basis-48">
                        <p className="text-sm font-medium">
                          {t("chat.team.approvalRequestPrefix")}{" "}
                          <span className="font-mono">{payload.toolName}</span>
                        </p>
                        {preview ? (
                          <p
                            className="text-muted-foreground mt-0.5 truncate font-mono text-xs"
                            title={preview}
                          >
                            {preview}
                          </p>
                        ) : null}
                        {payload.note ? (
                          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                            {payload.note}
                          </p>
                        ) : null}
                        {payload.canRemember && payload.rememberScopes?.length ? (
                          <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                            {t("chat.team.rememberInSessionHint")}
                          </p>
                        ) : null}
                      </div>
                      <div className="ml-auto flex shrink-0 flex-wrap justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            onRespondApproval(member, payload.approvalId, false)
                          }
                          className="h-8 rounded-full px-3"
                        >
                          <XIcon className="size-3.5" />
                          {t("chat.team.reject")}
                        </Button>
                        {payload.canRemember && !payload.rememberScopes?.length ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              onRespondApproval(member, payload.approvalId, true, true)
                            }
                            className="h-8 rounded-full px-3"
                          >
                            <BookmarkPlusIcon className="size-3.5" />
                            {t("chat.team.approveRemember")}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            onRespondApproval(member, payload.approvalId, true)
                          }
                          className="h-8 rounded-full px-3"
                        >
                          <CheckIcon className="size-3.5" />
                          {payload.canRemember
                            ? t("chat.team.approveOnce")
                            : t("chat.team.approve")}
                        </Button>
                      </div>
                    </div>
                  );
                }
                const question = questionPreview(item.payload as QuestionPayload);
                return (
                  <div
                    key={item.interactionId}
                    className="flex flex-wrap items-start gap-x-2.5 gap-y-2 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="mt-0.5 shrink-0 text-amber-500 [&_svg]:size-4">
                      <MessageSquareIcon aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1 basis-48">
                      <p className="text-sm font-medium">
                        {t("chat.team.waitingQuestion")}
                      </p>
                      {question ? (
                        <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                          {question}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onOpen(member.sessionId)}
                      className="ml-auto h-8 shrink-0 rounded-full px-3"
                    >
                      {t("chat.team.openToAnswer")}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </article>
  );
};

/** 成员卡下方内联弹出的消息输入框（对齐主 composer 样式）。 */
const MemberMessageComposer: FC<{
  member: TeamMember;
  text: string;
  busy: boolean;
  onChange: (value: string) => void;
  onSend: () => void;
  onCancel: () => void;
}> = ({ member, text, busy, onChange, onSend, onCancel }) => {
  const t = useT();
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <div className="text-muted-foreground flex items-center gap-1.5 px-1 text-2xs">
        <TeamAgentAvatar
          name={member.name}
          status={member.status}
          size={16}
          animated={false}
        />
        <span className="min-w-0 truncate">
          {t("chat.team.messageTo", { name: member.name })}
        </span>
      </div>
      <div
        className={cn(
          "relative flex w-full flex-col",
          "border-(--composer-hairline) bg-(--composer-bg) shadow-[0_1px_1px_rgb(0_0_0/0.03)] backdrop-blur-xl",
          "rounded-[var(--composer-radius,1rem)] gap-1 border p-[7px_6px_9px]",
        )}
      >
        <textarea
          value={text}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              onSend();
            }
          }}
          rows={2}
          autoFocus
          className="aui-composer-input placeholder:text-muted-foreground/75 min-h-9 w-full resize-none bg-transparent px-2 py-1 text-ui leading-6 focus:outline-none"
          placeholder={t("chat.team.messagePlaceholder")}
        />
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="text-muted-foreground truncate text-2xs">
            {t("chat.team.messageHint")}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={onCancel}
              className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/40 inline-flex h-7 items-center rounded-md px-2 text-2xs focus-visible:ring-2 focus-visible:outline-none"
            >
              {t("common.action.cancel")}
            </button>
            <button
              type="button"
              onClick={onSend}
              disabled={busy || !text.trim()}
              aria-label={t("chat.team.send")}
              title={t("chat.team.send")}
              className={cn(
                "aui-composer-send inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors",
                text.trim() && !busy
                  ? "bg-foreground text-background hover:bg-foreground/85"
                  : "bg-foreground/[0.06] text-muted-foreground",
              )}
            >
              <ArrowUpIcon className="size-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const TASK_GROUPS = ["pending", "in_progress", "completed"] as const;

/** 任务板：只读看板。状态由成员/队长推进，用户只做观察与打开 owner 会话。 */
const TaskBoard: FC<{
  tasks: TeamTask[];
  members: TeamMember[];
  onOpen: (sessionId: string) => void;
}> = ({ tasks, members, onOpen }) => {
  const t = useT();
  if (tasks.length === 0) {
    return <p className="text-muted-foreground mt-2 px-1 text-2xs">{t("chat.team.noTasks")}</p>;
  }
  const completedIds = new Set(
    tasks.filter((task) => task.status === "completed").map((task) => task.id),
  );
  const taskResultText = (result: string | undefined): string | undefined => {
    if (!result) return undefined;
    if (/^Team (?:ended|abandoned) before this task completed\.$/.test(result)) {
      return t("chat.team.taskEndedReason");
    }
    const spawnFailure = /^Could not start teammate:\s*([\s\S]*)$/.exec(result);
    if (spawnFailure) {
      return t("chat.team.taskSpawnFailed", { reason: spawnFailure[1] ?? "" });
    }
    if (/reassign or resume the teammate/i.test(result)) {
      return /failed/i.test(result)
        ? t("chat.team.taskFailedReason")
        : t("chat.team.taskStoppedReason");
    }
    return result;
  };
  return (
    <div className="mt-2 flex flex-col gap-3">
      {TASK_GROUPS.map((status) => {
        const groupTasks = tasks.filter((task) => task.status === status);
        if (groupTasks.length === 0) return null;
        const Icon =
          status === "completed"
            ? CheckIcon
            : status === "in_progress"
              ? LoaderCircleIcon
              : CircleIcon;
        return (
          <section key={status}>
            <div className="flex items-center gap-2 px-1">
              <Icon
                aria-hidden
                className={cn(
                  "size-3 shrink-0",
                  status === "completed"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : status === "in_progress"
                      ? "text-foreground"
                      : "text-muted-foreground",
                )}
              />
              <h4 className="text-muted-foreground text-2xs font-medium">
                {t(`chat.team.taskStatus.${status}`)}
              </h4>
              <span className="text-muted-foreground font-mono text-3xs tabular-nums">
                {groupTasks.length}
              </span>
              <span aria-hidden className="bg-border h-px flex-1" />
            </div>
            <div className="mt-1.5 flex flex-col gap-2">
              {groupTasks.map((task) => {
                const owner = task.owner
                  ? members.find((member) => member.name === task.owner)
                  : undefined;
                const blockedBy = (task.dependsOn ?? []).filter(
                  (id) => !completedIds.has(id),
                );
                const resultText = taskResultText(task.result);
                return (
                  <article
                    key={task.id}
                    className="border-border/60 bg-background rounded-lg border p-3"
                  >
                    <div className="flex items-start gap-2">
                      <span className="text-muted-foreground mt-0.5 shrink-0 font-mono text-3xs tabular-nums">
                        #{task.id}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-ui leading-5 font-medium">{task.subject}</p>
                        {task.description ? (
                          <p className="text-muted-foreground mt-0.5 line-clamp-2 text-2xs">
                            {task.description}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    {blockedBy.length ? (
                      <p className="text-muted-foreground mt-1 flex min-w-0 items-center gap-1 text-2xs">
                        <LockIcon aria-hidden className="size-3 shrink-0" />
                        {t("chat.team.blockedBy")}
                        <span className="truncate font-mono">
                          #{blockedBy.join(", #")}
                        </span>
                      </p>
                    ) : null}
                    <div className="text-muted-foreground mt-2 flex min-w-0 items-center gap-1.5 text-2xs">
                      {task.owner ? (
                        owner ? (
                          <>
                            <TeamAgentAvatar
                              name={owner.name}
                              status={owner.status}
                              size={18}
                              animated={owner.status === "running"}
                            />
                            <button
                              type="button"
                              onClick={() => onOpen(owner.sessionId)}
                              className="focus-visible:ring-ring/40 text-foreground min-w-0 truncate font-mono text-2xs hover:underline focus-visible:ring-2 focus-visible:outline-none"
                              title={t("chat.team.openSession")}
                            >
                              {task.owner}
                            </button>
                            <span className="shrink-0">
                              ·{" "}
                              {t(
                                MEMBER_STATUS_LABEL_KEY[owner.status] ??
                                  "chat.team.memberStatus.idle",
                              )}
                            </span>
                          </>
                        ) : (
                          // 成员被移除/资产手工改过：保留 owner 名，不要误显示成未指派
                          <span className="inline-flex min-w-0 items-center gap-1">
                            <UsersIcon aria-hidden className="size-3 shrink-0" />
                            <span className="truncate font-mono">{task.owner}</span>
                          </span>
                        )
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          <UsersIcon aria-hidden className="size-3" />
                          {t("chat.team.unassigned")}
                        </span>
                      )}
                      {resultText ? (
                        <span className="ml-auto min-w-0 truncate" title={task.result}>
                          {resultText}
                        </span>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
};

export const TeamTab: FC = () => {
  const t = useT();
  const panelSessionId = useMainSessionId();
  const { team, loaded, failed, refresh } = useTeamSnapshot(panelSessionId);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDone, setConfirmDone] = useState(false);
  const [messageTarget, setMessageTarget] = useState<TeamMember | null>(null);
  const [messageText, setMessageText] = useState("");
  const [noteText, setNoteText] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [view, setView] = useState<"members" | "tasks" | "notes">("members");
  const [diagnosis, setDiagnosis] = useState<TeamSessionDiagnosis | null>(null);
  const [pendingByMember, setPendingByMember] = useState<
    Record<string, PendingInteraction[]>
  >({});

  // 待审批成员：用 list_pending 把每个成员当前挂起的审批/提问拉进面板，
  // 用户可直接在团队 panel 批量处理审批，不必逐个点进成员会话。
  const attentionKey = (team?.members ?? [])
    .filter((member) => member.status === "needs_attention")
    .map((member) => `${member.name}:${member.sessionId}:${member.threadId ?? ""}`)
    .join("|");
  useEffect(() => {
    const members = (team?.members ?? []).filter(
      (member) => member.status === "needs_attention",
    );
    if (members.length === 0) {
      setPendingByMember({});
      return undefined;
    }
    // 新一批待确认成员：先清空旧值，尚未返回的成员显示「正在同步」，
    // 返回空数组表示确实没有挂起项（不再和加载中混淆）。
    setPendingByMember({});
    let alive = true;
    const load = async () => {
      const entries = await Promise.all(
        members.map(async (member) => {
          try {
            const res = await piRequest<{ type: "pending"; items: PendingInteraction[] }>({
              type: "list_pending",
              sessionId: member.sessionId,
              ...(member.threadId ? { threadId: member.threadId } : {}),
            });
            return [member.name, res.items] as const;
          } catch {
            return [member.name, [] as PendingInteraction[]] as const;
          }
        }),
      );
      if (alive) setPendingByMember(Object.fromEntries(entries));
    };
    void load();
    const timer = setInterval(() => void load(), 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attentionKey]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!confirmDone) return undefined;
    const timer = setTimeout(() => setConfirmDone(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmDone]);

  useEffect(() => {
    if (!team && loaded && panelSessionId) {
      let alive = true;
      void diagnoseTeamSession(panelSessionId).then((result) => {
        if (alive) setDiagnosis(result);
      });
      return () => {
        alive = false;
      };
    }
    setDiagnosis(null);
    return undefined;
  }, [team, loaded, panelSessionId]);

  const memberIds = team?.members.map((member) => member.sessionId) ?? [];
  const usageMap = useTeamMemberUsage(memberIds);

  useEffect(() => {
    if (!team || (team.status !== "active" && team.status !== "paused")) return undefined;
    const timer = setInterval(() => refresh(), 2500);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team?.teamId, team?.status]);

  const sessionId = team?.leadSessionId ?? panelSessionId;

  const runAction = async (key: string, work: () => Promise<unknown>) => {
    if (!sessionId || busy) return;
    setBusy(key);
    try {
      await work();
      void refreshTeamSnapshot(sessionId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const openMember = (targetSessionId: string) => {
    requestOpenSession(targetSessionId, { unarchive: false });
  };

  const openMemberChanges = (member: TeamMember) => {
    // 成员会话有独立 thread 的 panel 桶：先给它开 Git 标签，再切过去，
    // 否则 openPanelTab("git") 会开在队长当前会话上。
    if (member.threadId) openPanelTabFor(member.threadId, "git");
    requestOpenSession(member.sessionId, { unarchive: false });
    window.dispatchEvent(new Event("agent-panel:open"));
  };

  const sendMessage = async () => {
    if (!sessionId || !messageTarget || !messageText.trim()) return;
    setBusy("message");
    try {
      await teamMessage(sessionId, messageTarget.name, messageText.trim());
      setMessageTarget(null);
      setMessageText("");
      void refreshTeamSnapshot(sessionId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const sendNote = async () => {
    if (!sessionId || !noteText.trim()) return;
    setBusy("note");
    try {
      await teamNoteAdd(sessionId, noteText.trim());
      setNoteText("");
      void refreshTeamSnapshot(sessionId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  /** 在团队 panel 内直接结算成员审批（仍写入原成员的交互台账/审批链）。 */
  const respondApproval = (
    member: TeamMember,
    interactionId: string,
    approved: boolean,
    remember = false,
  ) => {
    if (!member.threadId) {
      openMember(member.sessionId);
      return;
    }
    void runAction(`approval:${interactionId}`, async () => {
      await piRequest<{ type: "tool_confirmed"; approvalId: string }>({
        type: "tool_confirm",
        approvalId: interactionId,
        interactionId,
        approved,
        ...(approved && remember ? { remember: true } : {}),
        threadId: member.threadId,
        sessionId: member.sessionId,
      });
      setPendingByMember((prev) => ({
        ...prev,
        [member.name]: (prev[member.name] ?? []).filter(
          (item) => item.interactionId !== interactionId,
        ),
      }));
    });
  };

  if (!loaded) {
    return (
      <div className="text-muted-foreground flex h-full items-center justify-center gap-1.5 text-2xs">
        <LoaderCircleIcon className="size-3.5 animate-spin" />
        {t("chat.team.loading")}
      </div>
    );
  }
  if (failed) {
    return <TabEmpty icon={UsersIcon} text={t("chat.team.unavailable")} />;
  }
  if (!team) {
    const hint =
      diagnosis?.known && !diagnosis.hasProject
        ? t("chat.team.emptyNoProject")
        : t("chat.team.empty");
    return <TabEmpty icon={UsersIcon} text={hint} />;
  }

  const tasks = team.tasks;
  const completedTasks = tasks.filter((task) => task.status === "completed").length;
  const activeCount = team.members.filter(
    (member) => member.status === "running" || member.status === "starting",
  ).length;
  const totalTokens = [...usageMap.values()].reduce((sum, usage) => sum + usage.usedTokens, 0);
  const completedMembers = team.members.filter((member) => member.status === "completed");
  const acceptedMembers = team.members.filter((member) => member.acceptedAt);
  const deliverableMembers = team.members.filter(
    (member) => member.status === "completed" || member.acceptedAt,
  );
  const unacceptedDone = completedMembers.filter((member) => !member.acceptedAt);
  const unmergedAccepted = acceptedMembers.filter((member) => !member.mergedAt);
  const canAccept = unacceptedDone.length > 0;
  const canMerge = unmergedAccepted.length > 0;
  const showAcceptance = deliverableMembers.length > 0;
  const merge = team.merge;
  const terminated = team.status === "completed" || team.status === "abandoned";

  // 流程条按真实进度走，不按 team.status 猜测：一个 0/2 任务就结束的团队
  // 不能显示“执行/验收/合并全部完成”。
  let flowStep = 0;
  if (tasks.length === 0 || completedTasks === tasks.length) {
    if (completedMembers.length > 0) {
      if (acceptedMembers.length === completedMembers.length && unmergedAccepted.length === 0) {
        flowStep = 3;
      } else if (acceptedMembers.length > 0) {
        flowStep = 2;
      } else {
        flowStep = 1;
      }
    }
  }

  const primaryButton =
    "inline-flex h-8 items-center gap-1.5 rounded-md bg-foreground px-3 text-ui font-medium text-background hover:bg-foreground/90 focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40";
  const secondaryButton =
    "inline-flex h-8 items-center gap-1.5 rounded-md bg-muted/70 px-3 text-ui text-foreground hover:bg-muted focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40";
  const destructiveButton =
    "inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-ui text-destructive hover:bg-destructive/10 focus-visible:ring-ring/40 focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40";
  const finishButton = confirmDone
    ? destructiveButton
    : "text-muted-foreground hover:text-destructive hover:bg-destructive/10 focus-visible:ring-ring/40 inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-ui focus-visible:ring-2 focus-visible:outline-none";
  const darkSecondaryButton =
    "inline-flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md bg-background/10 px-2.5 text-2xs font-medium text-background hover:bg-background/15 focus-visible:ring-background/40 focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40";
  const darkPrimaryButton =
    "inline-flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md bg-background px-2.5 text-2xs font-medium text-foreground hover:bg-background/90 focus-visible:ring-background/40 focus-visible:ring-2 focus-visible:outline-none disabled:opacity-40";
  const leadAvatarStatus =
    team.status === "active"
      ? "running"
      : team.status === "paused"
        ? "paused"
        : team.status === "completed"
          ? "completed"
          : "stopped";

  return (
    <div className="bg-muted/40 flex h-full flex-col overflow-y-auto px-3 py-3">
      {/* 队长卡：目标、统计、流程和团队动作都在这一张卡上 */}
      <article className="border-border/60 bg-background rounded-lg border p-3">
        <div className="flex items-center gap-2.5">
          <TeamAgentAvatar
            name="team-lead"
            status={leadAvatarStatus}
            size={36}
            animated={team.status === "active"}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-ui font-semibold">team-lead</span>
              <StatusPill
                status={team.status}
                label={t(TEAM_STATUS_LABEL_KEY[team.status] ?? team.status)}
              />
            </div>
            <p className="text-muted-foreground mt-0.5 text-2xs">{t("chat.team.leaderNode")}</p>
          </div>
        </div>

        <p className="mt-3 line-clamp-4 text-ui-lg leading-6 font-semibold" title={team.goal}>
          {team.goal}
        </p>
        <p className="text-muted-foreground mt-1 flex min-w-0 items-center gap-1.5 text-2xs">
          <GitBranchIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate font-mono" title={team.repoRoot}>
            {team.repoRoot}
          </span>
          {team.base ? <span className="shrink-0 font-mono">@ {team.base}</span> : null}
        </p>

        <div className="mt-3 grid grid-cols-3 gap-3">
          <StatCell label={t("chat.team.stats.tasks")} value={`${completedTasks}/${tasks.length}`} />
          <StatCell
            label={t("chat.team.stats.members")}
            value={`${activeCount}/${team.members.length}`}
            hint={t("chat.team.stats.activeHint")}
          />
          <StatCell
            label={t("chat.team.stats.context")}
            value={totalTokens > 0 ? compactNumber(totalTokens) : "—"}
            hint={t("chat.team.stats.contextHint")}
          />
        </div>

        <div className="mt-3">
          <FlowSteps step={flowStep} />
        </div>

        {team.warnings?.length ? (
          <p className="mt-2 text-2xs leading-5 text-amber-700 dark:text-amber-400">
            {team.warnings.join("；")}
          </p>
        ) : null}

        {!terminated ? (
          <>
            <div className="mt-3 flex items-center gap-2">
            {team.status === "paused" ? (
              <button
                type="button"
                className={primaryButton}
                disabled={Boolean(busy)}
                onClick={() => void runAction("resume", () => teamResume(sessionId!))}
              >
                <PlayIcon className="size-3.5" />
                {t("chat.team.resumeTeam")}
              </button>
            ) : (
              <button
                type="button"
                className={secondaryButton}
                disabled={Boolean(busy)}
                onClick={() => void runAction("pause", () => teamPause(sessionId!))}
              >
                <PauseIcon className="size-3.5" />
                {t("chat.team.pauseTeam")}
              </button>
            )}
            <button
              type="button"
              className={`ml-auto ${finishButton}`}
              disabled={Boolean(busy)}
              onClick={() => {
                if (!confirmDone) {
                  setConfirmDone(true);
                  return;
                }
                setConfirmDone(false);
                void runAction("done", () => teamDone(sessionId!));
              }}
            >
              <SquareIcon className="size-3" />
              {confirmDone ? t("chat.team.confirmFinish") : t("chat.team.finishTeam")}
            </button>
          </div>
          {confirmDone && tasks.length > completedTasks ? (
            <p className="text-amber-700 dark:text-amber-400 mt-2 text-2xs">
              {t("chat.team.confirmFinishWithUnfinished", {
                count: tasks.length - completedTasks,
              })}
            </p>
            ) : null}
          </>
        ) : (
          <p
            className={cn(
              "mt-3 text-2xs",
              tasks.length > completedTasks
                ? "text-amber-700 dark:text-amber-400"
                : "text-muted-foreground",
            )}
          >
            {tasks.length > completedTasks
              ? t("chat.team.finishedWithUnfinished", {
                  count: tasks.length - completedTasks,
                })
              : t("chat.team.finishedHint")}
          </p>
        )}
      </article>

      {/* 成员 / 任务 / 黑板：都在团队 panel 内切换 */}
      <div className="mt-4 flex items-center gap-2 px-1">
        <div
          className="bg-muted inline-flex rounded-full p-0.5"
          role="group"
          aria-label={t("chat.team.tabLabel")}
        >
          {(["members", "tasks", "notes"] as const).map((nextView) => (
            <button
              key={nextView}
              type="button"
              aria-pressed={view === nextView}
              onClick={() => {
                setView(nextView);
                // 切换视图收起成员消息框：任务板/黑板下不该继续挂着「发给某成员」的输入区
                if (nextView !== "members") {
                  setMessageTarget(null);
                  setMessageText("");
                }
              }}
              className={cn(
                "focus-visible:ring-ring/40 h-7 rounded-full px-3 text-2xs transition-colors focus-visible:ring-2 focus-visible:outline-none",
                view === nextView
                  ? "bg-foreground text-background font-medium"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {nextView === "members"
                ? t("chat.team.viewMembers")
                : nextView === "tasks"
                  ? t("chat.team.viewTasks")
                  : t("chat.team.blackboardTitle")}
            </button>
          ))}
        </div>
        <span className="text-muted-foreground ml-auto text-2xs tabular-nums">
          {view === "members"
            ? t("chat.team.activeMembers", {
                active: activeCount,
                total: team.members.length,
              })
            : view === "tasks"
              ? `${tasks.length} ${t("chat.team.stats.tasks")}`
              : `${team.notes?.length ?? 0} ${t("chat.team.blackboardTitle")}`}
        </span>
      </div>

      {view === "members" ? (
        team.members.length === 0 ? (
          <p className="text-muted-foreground mt-2 px-1 text-2xs">{t("chat.team.noMembers")}</p>
        ) : (
          <div className="relative mt-2 pl-9">
          {team.members.map((member, index) => (
            <div key={member.name} className="relative pb-2.5 last:pb-0">
              {/* 主干：上一张卡底部 → 本卡分支点；最后一张也必须接上这 28px */}
              {index > 0 ? (
                <span
                  aria-hidden
                  className="bg-border line-flow-y text-foreground/50 absolute top-0 -left-5 h-7 w-px"
                />
              ) : null}
              {/* 分支点 → 本卡底部（含与下一张卡之间的间距） */}
              {index < team.members.length - 1 ? (
                <span
                  aria-hidden
                  className="bg-border line-flow-y text-foreground/50 absolute top-7 bottom-0 -left-5 w-px"
                />
              ) : null}
              <span
                aria-hidden
                className="bg-border line-flow text-foreground/50 absolute top-7 -left-5 h-px w-5"
              />
              <MemberCard
                member={member}
                task={tasks.find((task) => task.id === member.taskId)}
                usage={usageMap.get(member.sessionId)}
                now={now}
                busy={Boolean(busy)}
                ended={terminated}
                teamPaused={team.status === "paused"}
                onOpen={openMember}
                onOpenChanges={openMemberChanges}
                onMessage={(target) => {
                  setMessageTarget(target);
                  setMessageText("");
                }}
                onStop={(target) =>
                  void runAction(`stop:${target.name}`, () =>
                    teamStopMember(sessionId!, target.name),
                  )
                }
                onRetry={(target) =>
                  void runAction(`retry:${target.name}`, () =>
                    teamRetryMember(sessionId!, target.name),
                  )
                }
                onAccept={(target) =>
                  void runAction(`accept:${target.name}`, () =>
                    teamAccept(sessionId!, target.name, true),
                  )
                }
                pendingItems={pendingByMember[member.name]}
                onRespondApproval={respondApproval}
              />
              {messageTarget?.name === member.name && view === "members" && !terminated ? (
                <MemberMessageComposer
                  member={member}
                  text={messageText}
                  busy={Boolean(busy)}
                  onChange={setMessageText}
                  onSend={() => void sendMessage()}
                  onCancel={() => {
                    setMessageTarget(null);
                    setMessageText("");
                  }}
                />
              ) : null}
            </div>
            ))}
          </div>
        )
      ) : view === "tasks" ? (
        <TaskBoard tasks={tasks} members={team.members} onOpen={openMember} />
      ) : (
        <div className="mt-2 flex flex-col gap-2">
          {!team.notes || team.notes.length === 0 ? (
            <p className="text-muted-foreground px-1 text-2xs">
              {t("chat.team.notesEmpty")}
            </p>
          ) : (
            team.notes.slice(-20).map((note) => (
              <article
                key={note.id}
                className="border-border/60 bg-background rounded-md border px-2.5 py-2"
              >
                <div className="flex items-center gap-1.5">
                  <TeamAgentAvatar
                    name={note.author}
                    status="idle"
                    size={16}
                    animated={false}
                  />
                  <span className="text-muted-foreground font-mono text-3xs">
                    {note.author}
                  </span>
                </div>
                <p className="mt-1 text-2xs leading-5 break-words whitespace-pre-wrap">
                  {note.text}
                </p>
              </article>
            ))
          )}
          {terminated ? null : (
            // 参考主 composer 的磨砂输入卡：同款圆角/描边/近影/发送圆钮
            <div
              className={cn(
                "relative flex w-full flex-col",
                "border-(--composer-hairline) bg-(--composer-bg) shadow-[0_1px_1px_rgb(0_0_0/0.03)] backdrop-blur-xl",
                "rounded-[var(--composer-radius,1rem)] gap-1 border p-[7px_6px_9px]",
              )}
            >
              <textarea
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    void sendNote();
                  }
                }}
                rows={2}
                className="aui-composer-input placeholder:text-muted-foreground/75 min-h-9 w-full resize-none bg-transparent px-2 py-1 text-ui leading-6 focus:outline-none"
                placeholder={t("chat.team.notePlaceholder")}
              />
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-muted-foreground truncate text-2xs">
                  {t("chat.team.noteHint")}
                </span>
                <button
                  type="button"
                  onClick={() => void sendNote()}
                  disabled={Boolean(busy) || !noteText.trim()}
                  aria-label={t("chat.team.noteSend")}
                  title={t("chat.team.noteSend")}
                  className={cn(
                    "aui-composer-send inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors",
                    noteText.trim() && !busy
                      ? "bg-foreground text-background hover:bg-foreground/85"
                      : "bg-foreground/[0.06] text-muted-foreground",
                  )}
                >
                  <ArrowUpIcon className="size-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 验收与合并：有完成/已验收成员时才出现反色交付栏 */}
      <div className="mt-4">
        {!showAcceptance ? (
          <>
            <div className="flex items-center gap-2 px-1">
              <GitMergeIcon aria-hidden className="text-muted-foreground size-3.5" />
              <h4 className="text-muted-foreground text-2xs font-medium">
                {t("chat.team.acceptanceTitle")}
              </h4>
            </div>
            <p className="text-muted-foreground mt-1.5 px-1 text-2xs">
              {terminated
                ? t("chat.team.acceptanceEmptyFinished")
                : t("chat.team.acceptanceEmpty")}
            </p>
          </>
        ) : (
          <section className="bg-foreground text-background rounded-lg p-3">
            <div className="flex items-center gap-2">
              <GitMergeIcon aria-hidden className="size-4 shrink-0" />
              <h4 className="text-ui font-medium">{t("chat.team.acceptanceTitle")}</h4>
              <span className="text-background text-2xs tabular-nums">
                {acceptedMembers.length}/{deliverableMembers.length} {t("chat.team.accepted")}
              </span>
            </div>

            <div className="mt-2 flex flex-col">
              {deliverableMembers.map((member) => (
                <div
                  key={member.name}
                  className="flex min-w-0 items-center gap-2 py-1 text-2xs"
                >
                  <TeamAgentAvatar
                    name={member.name}
                    status={member.status}
                    size={18}
                    animated={false}
                  />
                  <span className="min-w-0 truncate font-mono text-ui">{member.name}</span>
                  <span className="min-w-0 truncate font-mono">
                    {member.commit
                      ? member.commit.slice(0, 7)
                      : member.diff
                        ? `${member.diff.files} files`
                        : t("chat.team.noChanges")}
                  </span>
                  <span className="ml-auto shrink-0">
                    {member.mergedAt
                      ? t("chat.team.merged")
                      : member.acceptedAt
                        ? t("chat.team.accepted")
                        : t("chat.team.notAccepted")}
                  </span>
                </div>
              ))}
            </div>

            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                className={darkSecondaryButton}
                disabled={Boolean(busy) || !canAccept}
                onClick={() => void runAction("accept", () => teamAccept(sessionId!))}
              >
                <CheckIcon className="size-3.5" />
                {t("chat.team.acceptDone")}
              </button>
              <button
                type="button"
                className={team.status === "paused" ? darkSecondaryButton : darkPrimaryButton}
                disabled={Boolean(busy) || !canMerge}
                onClick={() => void runAction("merge", () => teamMerge(sessionId!))}
              >
                <GitMergeIcon className="size-3.5" />
                {t("chat.team.mergeAccepted")}
              </button>
            </div>
          </section>
        )}

        {merge && merge.status !== "idle" ? (
          <div className="border-border/60 bg-background mt-2 rounded-md border px-2.5 py-2 text-2xs">
            <p className="flex items-center gap-1.5">
              {merge.status === "conflict" ? (
                <AlertTriangleIcon className="text-destructive size-3.5 shrink-0" />
              ) : (
                <GitMergeIcon className="size-3.5 shrink-0" />
              )}
              <span className={merge.status === "conflict" ? "text-destructive" : ""}>
                {t(`chat.team.merge.${merge.status}`)}
              </span>
              {merge.targetBranch ? (
                <span className="text-muted-foreground font-mono">→ {merge.targetBranch}</span>
              ) : null}
            </p>
            {merge.conflicts?.length ? (
              <p className="text-destructive mt-1 whitespace-pre-wrap">
                {t("chat.team.mergeConflicts")}
                {"\n"}
                {merge.conflicts.join("\n")}
              </p>
            ) : null}
            {merge.error && merge.status !== "conflict" ? (
              <p className="text-destructive mt-1">{merge.error}</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
};

"use client";

/**
 * 消息流里的团队卡（`team` 工具调用行）。
 *
 * 与 Task 委派行同级：把原始 JSON 参数行换成可读的编排卡——动作、目标、
 * 成员状态点、任务进度、验收/合并结果、错误原因；右上角直达团队面板。
 * 实时成员状态优先取 team store（按 teamId 对齐，历史卡不会被新团队串台），
 * 拿不到时退回工具结果里的快照。投影逻辑在 lib/teams/team-card-model.ts。
 */
import type { ToolCallMessagePartComponent } from "@assistant-ui/react";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  LoaderCircleIcon,
  UsersIcon,
} from "lucide-react";
import type { TeamMemberStatus } from "pi-protocol";
import { openPanelTab } from "@/lib/panels/panel-tabs";
import { useMainSessionId } from "@/lib/pi/pi-interaction-session";
import { requestOpenSession } from "@/lib/pi/open-session";
import { useTeamSnapshot } from "@/lib/teams/team-snapshot";
import { TeamAgentAvatar } from "@/components/teams/team-agent-avatar-lazy";
import {
  mergeLiveMembers,
  parseTeamResult,
  teamCardMembers,
  teamCardSummary,
} from "@/lib/teams/team-card-model";

const ACTION_LABEL: Record<string, string> = {
  delegate: "拆活",
  spawn: "新增成员",
  task_add: "加任务",
  task_update: "改任务",
  status: "查看状态",
  wait: "等待成员",
  message: "发消息",
  stop: "停止",
  accept: "验收",
  merge: "合并",
  summary: "汇总",
  done: "结束团队",
};

const STATUS_LABEL: Record<string, string> = {
  starting: "启动中",
  running: "进行中",
  needs_attention: "待确认",
  idle: "空闲",
  paused: "已暂停",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
  interrupted: "已中断",
};

function strArg(args: unknown, key: string): string | undefined {
  const value = (args as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export const TeamToolCard: ToolCallMessagePartComponent = ({
  args,
  result,
  status,
  isError,
}) => {
  const action = strArg(args, "action") ?? "status";
  const { data, error } = parseTeamResult(result);
  const dataTeam = data?.team as { teamId?: unknown } | undefined;
  const teamId =
    typeof data?.teamId === "string"
      ? data.teamId
      : typeof dataTeam?.teamId === "string"
        ? dataTeam.teamId
        : undefined;
  const sessionId = useMainSessionId();
  const { team } = useTeamSnapshot(sessionId);
  // 只有结果里明确带了 teamId 才允许接 live 团队；否则历史卡会把当前团队的
  // 成员状态串到旧卡上（尤其 wait/status/message 这些结果以前没有 teamId）。
  const liveTeam = team && teamId && team.teamId === teamId ? team : undefined;
  const live = liveTeam
    ? liveTeam.members.map((member) => ({
        name: member.name,
        status: member.status,
        ...(member.sessionId ? { sessionId: member.sessionId } : {}),
        ...(member.branch ? { branch: member.branch } : {}),
        ...(member.taskId ? { taskId: member.taskId } : {}),
      }))
    : undefined;
  const members = mergeLiveMembers(teamCardMembers(data), live);
  const tasks = liveTeam ? (liveTeam.tasks as unknown as Record<string, unknown>[]) : [];
  const goal = strArg(args, "goal") ?? liveTeam?.goal;
  const running = status?.type === "running";
  const failed = isError === true || Boolean(error) || data?.status === "failed";
  const summary = error ? undefined : teamCardSummary(action, data, members, tasks.length);
  const progress = (() => {
    if (error || !tasks.length) return undefined;
    const done = tasks.filter((task) => task.status === "completed").length;
    return `任务 ${done}/${tasks.length}`;
  })();

  const openTeam = () => {
    openPanelTab("team");
    window.dispatchEvent(new Event("agent-panel:open"));
  };
  const needsAttention = members.filter((member) => member.status === "needs_attention");
  const openPending = () => {
    const first = needsAttention.find((member) => member.sessionId);
    if (first?.sessionId) {
      requestOpenSession(first.sessionId, { unarchive: false });
      return;
    }
    openTeam();
  };

  const taskDone = tasks.filter((task) => task.status === "completed").length;
  const conflict = data?.status === "conflict";
  const showGoal = action === "delegate" && Boolean(goal);
  const metric = members.length
    ? `${members.length} 成员${tasks.length ? ` · ${taskDone}/${tasks.length} 任务` : ""}`
    : undefined;

  return (
    <div className="bg-background border-border/60 my-1.5 rounded-lg border px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <UsersIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
        <span className="text-ui shrink-0 font-medium">团队 · {ACTION_LABEL[action] ?? action}</span>
        {running ? (
          <LoaderCircleIcon
            aria-hidden
            className="text-muted-foreground size-3.5 shrink-0 animate-spin"
          />
        ) : null}
        {failed ? (
          <AlertCircleIcon aria-hidden className="text-destructive size-3.5 shrink-0" />
        ) : conflict ? (
          <AlertTriangleIcon
            aria-hidden
            className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          />
        ) : null}
        {metric ? (
          <span className="text-muted-foreground min-w-0 truncate text-2xs tabular-nums">
            {metric}
          </span>
        ) : null}
        <button
          type="button"
          onClick={openTeam}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-2xs hover:bg-muted focus-visible:ring-2 focus-visible:outline-none"
        >
          查看团队
        </button>
      </div>

      {showGoal ? (
        <p className="text-muted-foreground mt-1 line-clamp-1 text-2xs" title={goal}>
          {goal}
        </p>
      ) : null}

      {members.length ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {members.map((member) => (
            <span
              key={member.name}
              className="bg-muted/60 inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5"
              title={member.branch ?? member.name}
            >
              <TeamAgentAvatar
                name={member.name}
                status={member.status}
                size={18}
                animated={
                  member.status === "running" ||
                  member.status === "starting" ||
                  member.status === "needs_attention"
                }
              />
              <span className="text-foreground truncate font-mono text-2xs">{member.name}</span>
              <span className="text-muted-foreground shrink-0 text-2xs">
                {STATUS_LABEL[member.status] ?? (member.status as TeamMemberStatus)}
              </span>
            </span>
          ))}
        </div>
      ) : null}

      {needsAttention.length > 0 ? (
        <button
          type="button"
          onClick={openPending}
          title="打开第一个待确认成员的会话；批准/回答只在成员会话或收件箱里进行。"
          className="bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 focus-visible:ring-ring/40 mt-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-medium focus-visible:ring-2 focus-visible:outline-none dark:text-amber-400"
        >
          <AlertTriangleIcon aria-hidden className="size-3" />
          {needsAttention.length} 个成员待审批
          <span aria-hidden className="font-mono">
            →
          </span>
        </button>
      ) : null}

      {summary || error ? (
        <div className="mt-1 flex min-w-0 items-start gap-2 text-2xs">
          {summary ? (
            <span className="text-muted-foreground min-w-0 truncate">{summary}</span>
          ) : null}
          {error ? (
            <span className="text-destructive line-clamp-3 min-w-0 whitespace-pre-wrap">
              {error}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export default TeamToolCard;

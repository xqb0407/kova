/**
 * 队长专属的 `team` 工具（单工具 + action 枚举，避免工具表膨胀）。
 *
 * 只负责 schema/参数校验与结果映射；所有编排在 teams/control.ts。挂在
 * buildAgentExtensions（与 session_* 同组），teammate（controlDepth=1）与
 * 子代理结构性拿不到。
 */
import { arr, bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Running } from "../types";
import {
  delegate,
  formatTeamSummary,
  getTeam,
  isTeamEligible,
  teamAccept,
  teamDone,
  teamMerge,
  teamMessage,
  teamPause,
  teamResume,
  teamRetryMember,
  teamStatus,
  teamStop,
  teamSummary,
  teamTaskAdd,
  teamTaskUpdate,
  teamWait,
  spawnTeammateForTask,
} from "./control";

export const TEAM_TOOL_NAME = "team";

const ACTIONS = [
  "delegate",
  "spawn",
  "task_add",
  "task_update",
  "status",
  "wait",
  "message",
  "pause",
  "resume",
  "retry",
  "stop",
  "accept",
  "merge",
  "summary",
  "done",
] as const;

type TeamAction = (typeof ACTIONS)[number];

function textResult(value: unknown, details: unknown = value) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    details,
  };
}

function errorResult(error: unknown) {
  // 非 Error 的抛出物（plain object）String() 只剩 "[object Object]"——
  // 模型和用户都读不到任何信息；能序列化就序列化，保住可读原因
  const text =
    error instanceof Error
      ? error.message
      : (() => {
          try {
            return JSON.stringify(error) ?? String(error);
          } catch {
            return String(error);
          }
        })();
  return {
    content: [{ type: "text" as const, text }],
    details: { error: text },
    isError: true as const,
  };
}

const TEAM_DESCRIPTION = [
  "Create and run a Kova agent team: split a complex development task into parallel teammates, each working in its own managed git worktree, then accept and merge their branches.",
  "Use a team only when the work needs multiple independent code changes that can own disjoint files and benefit from separate worktrees, review, and merge. For read-only research, audits, a single small edit, or overlapping files, use Task subagents or edit directly; a team would create empty branches and unnecessary worktrees.",
  "Use delegate when the user wants several independent pieces of work done in parallel without touching the same files. Each teammate is a full conversation with its own worktree and approval flow; it runs independently after this tool returns.",
  "Recommended flow: delegate -> team wait/status -> review reports and diffs -> team accept -> team merge (conflicts stop and must be resolved by the user) -> team done -> back in Agent mode, run the project's checks -> summarize for the user.",
  "Rules: start from a clean project workspace (teams require a Git repository); a conversation can have only one active team; delegate is for independent parallel tasks — for dependent work use task_add with dependsOn and spawn the dependent task only after the dependencies complete; do not answer a teammate's approval or question for the user (status will show needs_attention — ask the user to open that member's session); never claim a merge succeeded without checking the tool result.",
  "Actions: delegate | spawn | task_add | task_update | status | wait | message | pause | resume | retry | stop | accept | merge | summary | done.",
].join("\n");

export function buildTeamTools(run: Running): AgentTool[] {
  if (!isTeamEligible(run)) return [];
  const tool: AgentTool = {
    name: TEAM_TOOL_NAME,
    label: "Team",
    description: TEAM_DESCRIPTION,
    parameters: obj({
      action: union(ACTIONS.map((action) => lit(action)), {
        description: "Team action. Defaults to status.",
      }),
      teamId: opt(str({ description: "Team id from delegate/status. Omit for the active team of this conversation." })),
      goal: opt(str({ description: "Overall team goal (delegate)." })),
      tasks: opt(
        arr(
          obj({
            subject: str({ minLength: 1, description: "Short task title." }),
            description: opt(str({ description: "Task details the teammate must know." })),
            name: opt(str({ description: "Optional ASCII teammate name (api, tests, docs). Auto-generated when omitted." })),
          }),
          { minItems: 1, maxItems: 4, description: "Independent tasks to delegate in parallel (delegate)." },
        ),
      ),
      name: opt(str({ description: "Teammate name for spawn (ASCII: letters, digits, - or _)." })),
      taskId: opt(str({ description: "Task id for spawn/task_update." })),
      subject: opt(str({ description: "Task subject for spawn without taskId / task_add." })),
      description: opt(str({ description: "Task description for spawn/task_add." })),
      owner: opt(str({ description: "Task owner for task_update; empty string clears it." })),
      status: opt(
        union([lit("pending"), lit("in_progress"), lit("completed")], {
          description: "Task status for task_update.",
        }),
      ),
      result: opt(str({ description: "Task result summary for task_update." })),
      dependsOn: opt(
        arr(str({ description: "Task id." }), {
          description:
            "Task ids that must be completed before this task can start (task_add/task_update); spawn is rejected while blocked.",
        }),
      ),
      member: opt(str({ description: "Teammate name for message/stop/accept." })),
      members: opt(arr(str({ description: "Teammate name." }), { description: "Subset for wait/merge." })),
      text: opt(str({ description: "Message text for message." })),
      urgent: opt(bool({ description: "message: steer into the teammate's active turn instead of queueing." })),
      mode: opt(union([lit("any"), lit("all")], { description: "wait mode; defaults to all." })),
      timeoutMs: opt(num({ minimum: 0, maximum: 300_000, description: "wait timeout in ms (default 120000)." })),
      dryRun: opt(bool({ description: "merge: only run preflight checks and report the planned branches." })),
      force: opt(bool({ description: "accept: allow accepting a non-completed teammate after inspection." })),
      base: opt(str({ description: "Git base for teammate worktrees (defaults to HEAD / team base)." })),
      includeUncommitted: opt(
        bool({ description: "Copy the main workspace's uncommitted changes into each new worktree (default false)." }),
      ),
    }),
    executionMode: "sequential",
    replay: "never",
    execute: async (_toolCallId, params, signal) => {
      const action = ((params as { action?: string }).action ?? "status") as TeamAction;
      try {
        switch (action) {
          case "delegate": {
            const p = params as {
              goal?: string;
              tasks?: { subject: string; description?: string; name?: string }[];
              base?: string;
              includeUncommitted?: boolean;
            };
            if (!p.goal?.trim()) return errorResult("delegate requires goal");
            if (!Array.isArray(p.tasks) || p.tasks.length === 0) {
              return errorResult("delegate requires at least one task");
            }
            return textResult(
              await delegate(run, {
                goal: p.goal,
                tasks: p.tasks,
                ...(p.base ? { base: p.base } : {}),
                ...(p.includeUncommitted !== undefined
                  ? { includeUncommitted: p.includeUncommitted }
                  : {}),
              }),
            );
          }
          case "spawn": {
            const p = params as {
              teamId?: string;
              name?: string;
              taskId?: string;
              subject?: string;
              description?: string;
              base?: string;
              includeUncommitted?: boolean;
            };
            const team = getTeam(run, p.teamId);
            const name = p.name?.trim() || `agent${team.members.length + 1}`;
            if (!p.taskId && !p.subject?.trim()) {
              return errorResult("spawn requires taskId or subject");
            }
            return textResult(
              await spawnTeammateForTask(run, {
                name,
                ...(p.taskId ? { taskId: p.taskId } : {}),
                ...(p.subject ? { subject: p.subject } : {}),
                ...(p.description ? { description: p.description } : {}),
                ...(p.base ? { base: p.base } : {}),
                ...(p.includeUncommitted !== undefined
                  ? { includeUncommitted: p.includeUncommitted }
                  : {}),
              }),
            );
          }
          case "task_add": {
            const p = params as {
              teamId?: string;
              subject?: string;
              description?: string;
              owner?: string;
              dependsOn?: string[];
            };
            if (!p.subject?.trim()) return errorResult("task_add requires subject");
            return textResult(
              await teamTaskAdd(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                subject: p.subject,
                ...(p.description ? { description: p.description } : {}),
                ...(p.owner ? { owner: p.owner } : {}),
                ...(p.dependsOn !== undefined ? { dependsOn: p.dependsOn } : {}),
              }),
            );
          }
          case "task_update": {
            const p = params as {
              teamId?: string;
              taskId?: string;
              owner?: string;
              status?: "pending" | "in_progress" | "completed";
              result?: string;
              dependsOn?: string[];
            };
            if (!p.taskId) return errorResult("task_update requires taskId");
            return textResult(
              await teamTaskUpdate(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                taskId: p.taskId,
                ...(p.owner !== undefined ? { owner: p.owner } : {}),
                ...(p.status ? { status: p.status } : {}),
                ...(p.result !== undefined ? { result: p.result } : {}),
                ...(p.dependsOn !== undefined ? { dependsOn: p.dependsOn } : {}),
              }),
            );
          }
          case "status":
            return textResult(await teamStatus(run, (params as { teamId?: string }).teamId));
          case "wait": {
            const p = params as {
              teamId?: string;
              members?: string[];
              mode?: "any" | "all";
              timeoutMs?: number;
            };
            return textResult(
              await teamWait(
                run,
                {
                  ...(p.teamId ? { teamId: p.teamId } : {}),
                  ...(p.members?.length ? { members: p.members } : {}),
                  ...(p.mode ? { mode: p.mode } : {}),
                  ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
                },
                signal,
              ),
            );
          }
          case "message": {
            const p = params as {
              teamId?: string;
              member?: string;
              text?: string;
              urgent?: boolean;
            };
            if (!p.member) return errorResult("message requires member");
            if (!p.text?.trim()) return errorResult("message requires text");
            return textResult(
              await teamMessage(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                member: p.member,
                text: p.text,
                ...(p.urgent !== undefined ? { urgent: p.urgent } : {}),
              }),
            );
          }
          case "pause": {
            const p = params as { teamId?: string };
            return textResult(
              await teamPause(run, p.teamId ? { teamId: p.teamId } : {}),
            );
          }
          case "resume": {
            const p = params as { teamId?: string };
            return textResult(
              await teamResume(run, p.teamId ? { teamId: p.teamId } : {}),
            );
          }
          case "retry": {
            const p = params as { teamId?: string; member?: string };
            if (!p.member) return errorResult("retry requires member");
            return textResult(
              await teamRetryMember(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                member: p.member,
              }),
            );
          }
          case "stop": {
            const p = params as { teamId?: string; member?: string };
            return textResult(
              await teamStop(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                ...(p.member ? { member: p.member } : {}),
              }),
            );
          }
          case "accept": {
            const p = params as { teamId?: string; member?: string; force?: boolean };
            return textResult(
              await teamAccept(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                ...(p.member ? { member: p.member } : {}),
                ...(p.force !== undefined ? { force: p.force } : {}),
              }),
            );
          }
          case "merge": {
            const p = params as {
              teamId?: string;
              members?: string[];
              dryRun?: boolean;
            };
            return textResult(
              await teamMerge(run, {
                ...(p.teamId ? { teamId: p.teamId } : {}),
                ...(p.members?.length ? { members: p.members } : {}),
                ...(p.dryRun !== undefined ? { dryRun: p.dryRun } : {}),
              }),
            );
          }
          case "summary": {
            const result = await teamSummary(run, (params as { teamId?: string }).teamId);
            return textResult({ text: result.text, team: result.team });
          }
          case "done": {
            // force 只留给桌面面板的用户二次确认：模型不能绕过 done 守卫
            // 把还在跑的团队直接结束。未完成时它必须先 wait/stop/accept。
            const p = params as { teamId?: string };
            return textResult(
              await teamDone(run, p.teamId ? { teamId: p.teamId } : {}),
            );
          }
          default:
            return errorResult(`Unknown team action: ${String(action)}`);
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  };
  return [tool];
}

/** 供文档/测试核对；注册本身由 buildTeamTools 决定。 */
export const TEAM_TOOL_NAMES = new Set([TEAM_TOOL_NAME]);
export { formatTeamSummary };

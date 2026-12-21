/**
 * Agent Teams 协议命令：快照（面板数据源）+ 人驱动动作（暂停/继续/验收/合并/
 * 结束/重试/发消息/停止）。
 *
 * 动作类命令是**用户在面板上点击**触发的，与 team 工具共用 teams/control 的
 * 同一层实现；签名里需要真实 run 的字段（projectId/cwd/审批档），所以优先取
 * 驻留 run，冷会话用索引行构造最小投影（否则 sendToSession 的归属校验会把
 * 同项目成员判成域外——真机上面板发消息必失败的原因）。
 */
import type { Running } from "../../types";
import type { Team } from "pi-protocol";
import { send } from "../stream";
import type { CommandHandler } from "../command";
import { sessionGet } from "../../storage/hostdb";
import { findRunBySession } from "../../sessions/registry";
import {
  isTeamEligible,
  refreshTeamState,
  teamAccept,
  teamDone,
  teamMerge,
  teamMessage,
  teamPause,
  teamNoteAdd,
  teamResume,
  teamRetryMember,
  teamStop,
  teamsForSession,
} from "../../teams/control";

/** 动作命令的 run：驻留优先；冷会话用索引行（projectId/cwd 必须有，
 *  sendToSession 的同项目归属校验依赖它们）。 */
async function runForSession(sessionId: string): Promise<Running> {
  const resident = findRunBySession(sessionId)?.run;
  if (resident) return resident;
  const row = await sessionGet(sessionId);
  if (!row) throw new Error(`session not found: ${sessionId}`);
  return {
    sessionId,
    mode: "agent",
    controlDepth: 0,
    projectId: row.projectId ?? undefined,
    cwd: row.cwd,
    persistedCwd: row.cwd,
  } as unknown as Running;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

async function sendActionResult(
  reqId: string,
  action: string,
  work: (run: Running) => Promise<unknown>,
  sessionId: string,
): Promise<void> {
  try {
    const run = await runForSession(sessionId);
    const result = await work(run);
    send({ id: reqId, type: "team_action_result", action, ok: true, result });
  } catch (error) {
    // 动作失败走业务应答而不是协议 error：面板要 toast 原因并保留当前面板，
    // piRequest 抛错会让调用方丢失结构化上下文。
    send({
      id: reqId,
      type: "team_action_result",
      action,
      ok: false,
      error: errorText(error),
    });
  }
}

export const handlers: Record<string, CommandHandler> = {
  team_snapshot: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) {
      send({ id: reqId, type: "team_snapshot", team: null });
      return;
    }
    const teamId = typeof msg.teamId === "string" && msg.teamId ? msg.teamId : undefined;
    // teamId 只能在本会话自己的团队里查——防止知道 id 的其它会话读别人的盘面
    const team: Team | null = teamId
      ? (teamsForSession(sessionId).find((item) => item.teamId === teamId) ?? null)
      : (teamsForSession(sessionId).find(
          (item) => item.status === "active" || item.status === "paused",
        ) ??
        teamsForSession(sessionId)[0] ??
        null);
    if (!team) {
      send({ id: reqId, type: "team_snapshot", team: null });
      return;
    }
    // 实时状态对账只需要 sessionId/资格判定；不构造完整 run，避免快照路径
    // 因会话冷/索引缺失而失败。
    const fakeRun = {
      sessionId: team.leadSessionId,
      mode: "agent",
      controlDepth: 0,
    } as unknown as Running;
    const fresh = isTeamEligible(fakeRun)
      ? await refreshTeamState(fakeRun, team).catch(() => team)
      : team;
    send({ id: reqId, type: "team_snapshot", team: fresh });
  },

  team_pause: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_pause: sessionId is required");
    await sendActionResult(
      reqId,
      "pause",
      (run) =>
        teamPause(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
        }),
      sessionId,
    );
  },

  team_resume: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_resume: sessionId is required");
    await sendActionResult(
      reqId,
      "resume",
      (run) =>
        teamResume(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
        }),
      sessionId,
    );
  },

  team_retry: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_retry: sessionId is required");
    const member = typeof msg.member === "string" ? msg.member : "";
    if (!member) throw new Error("team_retry: member is required");
    await sendActionResult(
      reqId,
      "retry",
      (run) =>
        teamRetryMember(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
          member,
        }),
      sessionId,
    );
  },

  team_accept: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_accept: sessionId is required");
    await sendActionResult(
      reqId,
      "accept",
      (run) =>
        teamAccept(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
          ...(typeof msg.member === "string" && msg.member ? { member: msg.member } : {}),
          // 面板对已停止/失败成员的「验收改动」走 force；后端仍拒绝仍在跑的成员。
          ...(msg.force === true ? { force: true } : {}),
        }),
      sessionId,
    );
  },

  team_merge: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_merge: sessionId is required");
    await sendActionResult(
      reqId,
      "merge",
      (run) =>
        teamMerge(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
          ...(msg.dryRun === true ? { dryRun: true } : {}),
        }),
      sessionId,
    );
  },

  team_done: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_done: sessionId is required");
    await sendActionResult(
      reqId,
      "done",
      (run) =>
        teamDone(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
          // 面板的「结束团队」已经过二次确认；用户明确结束，允许清理未完成任务。
          force: true,
        }),
      sessionId,
    );
  },

  team_message: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_message: sessionId is required");
    const member = typeof msg.member === "string" ? msg.member : "";
    const text = typeof msg.text === "string" ? msg.text : "";
    if (!member) throw new Error("team_message: member is required");
    if (!text.trim()) throw new Error("team_message: text is required");
    const run = await runForSession(sessionId);
    const result = await teamMessage(run, {
      member,
      text,
      ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
      ...(msg.urgent === true ? { urgent: true } : {}),
    });
    send({ id: reqId, type: "team_message_result", ...result });
  },

  team_note_add: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_note_add: sessionId is required");
    const text = typeof msg.text === "string" ? msg.text : "";
    if (!text.trim()) throw new Error("team_note_add: text is required");
    await sendActionResult(
      reqId,
      "note_add",
      (run) =>
        teamNoteAdd(run, {
          ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
          text,
        }),
      sessionId,
    );
  },

  team_stop: async (reqId, msg) => {
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "";
    if (!sessionId) throw new Error("team_stop: sessionId is required");
    const run = await runForSession(sessionId);
    const result = await teamStop(run, {
      ...(typeof msg.teamId === "string" && msg.teamId ? { teamId: msg.teamId } : {}),
      ...(typeof msg.member === "string" && msg.member ? { member: msg.member } : {}),
    });
    send({ id: reqId, type: "team_stop_result", ...result });
  },
};

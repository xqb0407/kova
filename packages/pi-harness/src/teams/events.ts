/**
 * 团队变更广播：无 id 自发帧（team_changed），宿主原样转发给所有前端。
 * 只发"变了"信号，不携带全量团队——面板按当前会话防抖重拉 team_snapshot，
 * 避免任务/成员字段演进时两端各维护一份推送投影。
 */
import type { Team } from "pi-protocol";
import { send } from "../protocol/stream";
import type { TeamUpdateReason } from "./store";

export function broadcastTeamChanged(team: Pick<Team, "teamId" | "leadSessionId">, reason: TeamUpdateReason): void {
  send({
    type: "team_changed",
    teamId: team.teamId,
    sessionId: team.leadSessionId,
    reason,
    at: Date.now(),
  });
}

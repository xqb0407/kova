/**
 * 团队提示词：队长每轮的团队盘面 + teammate 的初始任务书。
 *
 * 两块都走「当前事实」注入而不是系统提示词首条：团队状态会随成员完成/任务
 * 流转变化，写进 system 会让前缀缓存整段失效。队长的盘面经
 * run.pendingTeamInjection 在下一轮请求前投递一次；teammate 的任务书就是它
 * 会话的第一条用户消息。
 */
import type { Running } from "../types";
import type { Team, TeamMember, TeamTask } from "pi-protocol";

const MAX_BOARD_CHARS = 3_200;

/** 把 teammate 产出/消息里的团队协议标记中和：只防伪造成本最低的一类注入。 */
export function neutralizeTeamMarkers(text: string): string {
  return String(text ?? "")
    // 常见零宽字符先折叠掉，避免 `<k​ova-team>` 绕过前缀匹配
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/<\/?kova-team[^>]*>/gi, (match) => match.replace(/[<>]/g, (ch) => (ch === "<" ? "&lt;" : "&gt;")))
    .replace(/<\/?system-reminder[^>]*>/gi, (match) => match.replace(/[<>]/g, (ch) => (ch === "<" ? "&lt;" : "&gt;")));
}

function memberLine(member: TeamMember): string {
  const task = member.taskId ? ` task#${member.taskId}` : "";
  const diff = member.diff ? ` +${member.diff.added}/-${member.diff.removed} (${member.diff.files} files)` : "";
  const accepted = member.acceptedAt ? " accepted" : "";
  const merged = member.mergedAt ? " merged" : "";
  return `- ${member.name}: ${member.status}${task}${diff}${accepted}${merged}`;
}

function taskLine(task: TeamTask): string {
  const owner = task.owner ? ` @${task.owner}` : "";
  // 任务是用户/模型写的文本：同样要中和团队协议标记，不能让它提前闭合盘面。
  const raw = neutralizeTeamMarkers(task.subject);
  const subject = raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
  return `- #${task.id} [${task.status}]${owner} ${subject}`;
}

function noteLine(note: { author: string; text: string }): string {
  const text = neutralizeTeamMarkers(note.text).replace(/\s+/g, " ");
  return `- [${neutralizeTeamMarkers(note.author)}] ${text.length > 240 ? `${text.slice(0, 240)}…` : text}`;
}

function recentNotes(team: Team, max = 8): string[] {
  const notes = team.notes ?? [];
  return notes.slice(-max).map(noteLine);
}

/** 队长每轮可见的紧凑盘面（没有团队时不产生任何字节）。 */
export function formatTeamBoard(team: Team): string {
  const lines = [
    "<kova-team-board>",
    `Team ${team.teamId} (${team.status}) — ${neutralizeTeamMarkers(team.goal)}`,
    `Repo: ${neutralizeTeamMarkers(team.repoRoot)}${team.base ? ` @ ${neutralizeTeamMarkers(team.base)}` : ""}${
      team.isolation === "copy" ? " · isolation=copy (non-Git snapshots)" : ""
    }${team.autoClaim ? " · autoClaim" : ""}`,
    "Members:",
    ...(team.members.length ? team.members.map(memberLine) : ["- (none)"]),
    "Tasks:",
    ...(team.tasks.length ? team.tasks.map(taskLine) : ["- (none)"]),
  ];
  if (team.notes?.length) {
    lines.push("Blackboard:", ...recentNotes(team));
  }
  if (team.merge) {
    lines.push(
      `Merge: ${team.merge.status}${
        team.merge.targetBranch
          ? ` -> ${neutralizeTeamMarkers(team.merge.targetBranch)}`
          : ""
      }${
        team.merge.conflicts?.length
          ? ` conflicts=${team.merge.conflicts.map((file) => neutralizeTeamMarkers(file)).join(",")}`
          : ""
      }`,
    );
  }
  lines.push(
    "Use team status/wait to refresh. Never answer a teammate's approval or question for the user; open that member's session instead.",
    "</kova-team-board>",
  );
  const text = lines.join("\n");
  return text.length > MAX_BOARD_CHARS ? `${text.slice(0, MAX_BOARD_CHARS)}\n…</kova-team-board>` : text;
}

/** 把最新盘面挂到 run 上：下一轮请求前由 prompt-pipeline 投递一次。 */
export function setTeamPromptState(run: Running, team: Team | null): void {
  run.pendingTeamInjection = team ? formatTeamBoard(team) : undefined;
}

/** teammate 的初始任务书（自包含；它看不到队长会话）。 */
export function buildTeammateBrief(input: {
  team: Team;
  memberName: string;
  task: TeamTask;
  worktreePath: string;
  branch?: string;
  baseCommit?: string;
}): string {
  const { team, memberName, task, worktreePath, branch, baseCommit } = input;
  const isCopy = team.isolation === "copy";
  const notes = recentNotes(team, 6);
  return [
    `<kova-team-brief team="${team.teamId}" member="${memberName}">`,
    `You are teammate "${memberName}" in a Kova agent team.`,
    `Team goal: ${neutralizeTeamMarkers(team.goal)}`,
    `Your task #${task.id}: ${neutralizeTeamMarkers(task.subject)}`,
    task.description?.trim()
      ? `Task details:\n${neutralizeTeamMarkers(task.description.trim())}`
      : "",
    "",
    `Workspace: ${neutralizeTeamMarkers(worktreePath)}`,
    branch ? `Branch: ${neutralizeTeamMarkers(branch)}` : "",
    baseCommit ? `Base commit: ${neutralizeTeamMarkers(baseCommit)}` : "",
    isCopy
      ? "Isolation: copy (non-Git workspace snapshot). This directory is your only write scope; the leader syncs file diffs back after acceptance."
      : "This managed git worktree is your only write scope. The leader and other teammates work in separate worktrees, so do not edit anything outside it.",
    ...(notes.length ? ["", "Shared blackboard (read/write with team_board):", ...notes] : []),
    "",
    "Rules:",
    "1. Work only on your task; do not pick up other tasks unless you claim one with team_task (or your team has autoClaim enabled).",
    isCopy
      ? "2. No Git branches/commits here: edit files in this snapshot only; the leader computes the diff and syncs it after acceptance."
      : "2. Do not switch branches, commit, merge, rebase, or touch the main repository. The leader commits and merges after acceptance.",
    "3. Run the relevant tests/checks inside this workspace when feasible; install dependencies here if the workspace lacks them.",
    "4. When done, finish with a concise report: summary, files changed, verification commands and results, remaining risks or follow-ups.",
    "5. If you are blocked or need a user decision, say so explicitly in the report instead of guessing.",
    "6. Collaboration tools: team_board (shared notes), team_peer (message another teammate by name), team_task (list/claim pending tasks whose dependencies are complete).",
    "</kova-team-brief>",
  ]
    .filter((line) => line !== "")
    .join("\n");
}

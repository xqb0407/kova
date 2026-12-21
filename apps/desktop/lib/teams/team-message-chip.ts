/**
 * 团队内部 user 消息（任务书 / 续派 / 自动认领 / 队友消息）解析：把原始长文本
 * 投影成聊天里可折叠的芯片摘要。模型上下文仍是原文，这里只服务展示。
 */
export type TeamPromptChipKind =
  | "brief"
  | "continuation"
  | "auto_claim"
  | "peer"
  | "message";

export type TeamPromptChip = {
  kind: TeamPromptChipKind;
  teamId: string;
  member?: string;
  peerName?: string;
  taskId?: string;
  subject?: string;
  summary?: string;
  fullText: string;
};

function parseBriefTask(text: string): { taskId?: string; subject?: string; goal?: string; member?: string; teamId: string } | null {
  if (!text.trimStart().startsWith("<kova-team-brief")) return null;
  const head = /<kova-team-brief\b[^>]*\bteam="([^"]+)"[^>]*>/i.exec(text);
  if (!head) return null;
  const member = /\bmember="([^"]+)"/i.exec(head[0])?.[1];
  const task = /Your task #(\d+): ([^\n]+)/i.exec(text);
  const goal = /Team goal: ([^\n]+)/i.exec(text);
  return {
    teamId: head[1]!,
    ...(member ? { member } : {}),
    ...(task ? { taskId: task[1]!, subject: task[2]!.trim() } : {}),
    ...(goal ? { goal: goal[1]!.trim() } : {}),
  };
}

export function parseTeamPromptChip(raw: string): TeamPromptChip | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const brief = parseBriefTask(text);
  if (brief) {
    return {
      kind: "brief",
      teamId: brief.teamId,
      ...(brief.member ? { member: brief.member } : {}),
      ...(brief.taskId ? { taskId: brief.taskId } : {}),
      ...(brief.subject ? { subject: brief.subject } : {}),
      ...(brief.goal ? { summary: brief.goal } : {}),
      fullText: text,
    };
  }
  const tagged = /^\[team\s+([^\]]+)\]\s*([\s\S]*)$/.exec(text);
  if (!tagged) return null;
  const teamId = tagged[1]!.trim();
  const body = tagged[2]!.trim();
  const continuation =
    /^Continue your assigned task(?: #(\d+) \(([^)]+)\))? from where you stopped\.?/i.exec(body);
  if (continuation) {
    return {
      kind: "continuation",
      teamId,
      ...(continuation[1] ? { taskId: continuation[1] } : {}),
      ...(continuation[2] ? { subject: continuation[2].trim() } : {}),
      fullText: text,
    };
  }
  if (/^You completed your previous task and automatically claimed the next one/i.test(body)) {
    const nested = /Your task #(\d+): ([^\n]+)/i.exec(body);
    return {
      kind: "auto_claim",
      teamId,
      ...(nested ? { taskId: nested[1]!, subject: nested[2]!.trim() } : {}),
      fullText: text,
    };
  }
  const peer = /^message from teammate\s+([^:]+):\s*([\s\S]*)$/i.exec(body);
  if (peer) {
    const message = peer[2]!.trim();
    return {
      kind: "peer",
      teamId,
      peerName: peer[1]!.trim(),
      summary: message,
      fullText: text,
    };
  }
  return {
    kind: "message",
    teamId,
    summary: body,
    fullText: text,
  };
}

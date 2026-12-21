/**
 * 团队工具卡的数据投影（纯函数，便于单测）：工具结果可能是 JSON 字符串、
 * 纯文本错误、或 { content:[{type:"text"}] } 线形；这里统一收口成
 * { data | error }，并派生成员列表与动作摘要。
 */

export type TeamCardMember = {
  name: string;
  status: string;
  sessionId?: string;
  branch?: string;
  taskId?: string;
};

export type ParsedTeamResult = {
  data?: Record<string, unknown>;
  error?: string;
};

export function teamResultText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    const value = result as { error?: unknown; content?: unknown };
    if (typeof value.error === "string") return value.error;
    if (Array.isArray(value.content)) {
      const text = value.content
        .map((part) => part as { type?: string; text?: unknown })
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("\n");
      if (text.trim()) return text;
    }
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

export function parseTeamResult(result: unknown): ParsedTeamResult {
  const text = teamResultText(result).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    // 错误结果也是 JSON（details.error 已在上层转成纯文本），这里只认对象
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { data: parsed };
    }
    return { error: text };
  } catch {
    return { error: text };
  }
}

export function teamCardMembers(data: Record<string, unknown> | undefined): TeamCardMember[] {
  const raw = data?.members;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      const item = entry as Record<string, unknown>;
      const name = typeof item.name === "string" ? item.name : "";
      if (!name) return null;
      return {
        name,
        status: typeof item.status === "string" ? item.status : "running",
        ...(typeof item.sessionId === "string" ? { sessionId: item.sessionId } : {}),
        ...(typeof item.branch === "string" ? { branch: item.branch } : {}),
        ...(typeof item.taskId === "string" ? { taskId: item.taskId } : {}),
      } satisfies TeamCardMember;
    })
    .filter((item): item is TeamCardMember => item !== null);
}

/** 实时团队按 teamId 对齐后覆盖工具结果里的成员状态（历史卡不串台）。 */
export function mergeLiveMembers(
  toolMembers: TeamCardMember[],
  live: TeamCardMember[] | undefined,
): TeamCardMember[] {
  if (!live?.length) return toolMembers;
  const byName = new Map(live.map((member) => [member.name, member]));
  return toolMembers.length
    ? toolMembers.map((member) => ({ ...member, ...byName.get(member.name) }))
    : live;
}

export function teamCardSummary(
  action: string,
  data: Record<string, unknown> | undefined,
  members: TeamCardMember[],
  taskCount: number,
): string | undefined {
  if (!data) return undefined;
  switch (action) {
    case "delegate":
      return "独立 Worktree 已创建";
    case "wait": {
      const status = String(data.status ?? "");
      if (status === "timed_out") return "等待超时";
      if (status === "cancelled") return "等待已取消";
      if (status === "failed") return "等待失败";
      const needs = members.filter((member) => member.status === "needs_attention").length;
      if (needs) return `${needs} 个成员待确认`;
      const failed = members.filter(
        (member) =>
          member.status === "failed" ||
          member.status === "interrupted" ||
          member.status === "stopped",
      ).length;
      if (failed) return `${failed} 个成员中断或失败`;
      const done = members.filter((member) => member.status === "completed").length;
      if (members.length > 0 && done === members.length) return "全部完成";
      return undefined;
    }
    case "accept": {
      const accepted = Array.isArray(data.accepted) ? data.accepted : [];
      return `已验收 ${accepted.length} 个成员`;
    }
    case "merge": {
      const status = String(data.status ?? "-");
      const target = typeof data.targetBranch === "string" ? ` → ${data.targetBranch}` : "";
      const conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
      const line = `合并${target}：${
        status === "merged" ? "成功" : status === "conflict" ? "冲突已中止" : status
      }`;
      return conflicts.length
        ? `${line} · 冲突 ${conflicts.slice(0, 3).join(", ")}`
        : line;
    }
    case "done":
      return "团队已结束";
    case "stop":
      return Array.isArray(data.stopped) && data.stopped.length
        ? `已停止 ${data.stopped.join("、")}`
        : undefined;
    case "message":
      return typeof data.member === "string" ? `已发送给 ${data.member}` : undefined;
    case "spawn":
      return "已新增成员";
    case "task_add":
      return "任务已添加";
    case "task_update":
      return "任务已更新";
    case "note_add":
    case "note_list":
      return "共享黑板已更新";
    case "pr": {
      const prs = Array.isArray(data.prs) ? data.prs : [];
      return prs.length ? `已创建 ${prs.length} 个 PR` : undefined;
    }
    case "cleanup": {
      const cleaned = Array.isArray(data.cleaned) ? data.cleaned : [];
      return cleaned.length ? `已清理 ${cleaned.length} 个成员目录` : undefined;
    }
    case "summary":
      return "已生成团队汇总";
    case "status":
      return undefined;
    default:
      return undefined;
  }
}

/**
 * finding 聚合：把「用户评论」与「Agent 评论」收进同一份数据模型。
 *
 * 数据源：
 * - 用户评论：消息投影里的 `data.codeComments`（发送时写入的 `[[code-comments]]` 块）；
 * - Agent 评论：`code_comment` 工具调用的 args（结构化 tool-call，随消息持久化）。
 *   工具 2026-12 改名前叫 `code_review_comment`，历史会话里的旧名一并认，
 *   否则老会话的行内评论会整片消失。
 *
 * 两者在代码查看器/审查 diff 的**原始行号**处内联展示；聊天里只留紧凑入口。
 * 这里保持纯函数，UI 只负责过滤/分组/定位。
 */
import { toWorkspaceRelative } from "./code-reference";
import type { CodeCommentEntry } from "./code-comment-store";

export type ReviewFindingSource = "user" | "agent";

export type ReviewFinding = {
  /** 去重键前缀后的稳定 id（用户评论 = comment id；Agent = toolCallId） */
  id: string;
  source: ReviewFindingSource;
  /** 工作区相对路径优先；绝对路径由 UI 归一 */
  path: string;
  startLine?: number;
  endLine?: number;
  title?: string;
  body: string;
  /** 0 = 必须修，1 = 高，2 = 中，3 = 低；用户评论通常没有 */
  severity?: 0 | 1 | 2 | 3;
  /** diff 删除侧（行号是旧文件） */
  deleted?: boolean;
};

type PartLike = {
  type?: string;
  name?: string;
  data?: unknown;
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  /** 增强态（message.parts）才有；内容态（message.content）没有 */
  status?: { type?: string };
  /** 投影给内容态 tool-call 的失败/直播标记（见 messageProjection.ts） */
  isError?: boolean;
  isPreliminary?: boolean;
};

type MessageLike = { content?: unknown };

function readLine(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return undefined;
  return Math.trunc(parsed);
}

function readSeverity(value: unknown): 0 | 1 | 2 | 3 | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return undefined;
  const truncated = Math.trunc(parsed);
  return truncated >= 0 && truncated <= 3
    ? (truncated as 0 | 1 | 2 | 3)
    : undefined;
}

function findingsFromUserData(part: PartLike): ReviewFinding[] {
  if (part.type !== "data" || part.name !== "codeComments") return [];
  const comments = (part.data as { comments?: unknown } | undefined)?.comments;
  if (!Array.isArray(comments)) return [];
  const out: ReviewFinding[] = [];
  for (const raw of comments) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : "";
    const path = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!id || !path) continue;
    const startLine = readLine(entry.startLine);
    const endLine = readLine(entry.endLine) ?? startLine;
    out.push({
      id,
      source: "user",
      path,
      ...(startLine !== undefined ? { startLine, endLine } : {}),
      body: typeof entry.comment === "string" ? entry.comment : "",
      ...(entry.deleted === true ? { deleted: true } : {}),
    });
  }
  return out;
}

/** Agent 评论工具名：现名 code_comment，旧名 code_review_comment（改名前） */
const AGENT_COMMENT_TOOL_NAMES = new Set(["code_comment", "code_review_comment"]);

function findingsFromToolCall(part: PartLike): ReviewFinding[] {
  if (part.type !== "tool-call" || !AGENT_COMMENT_TOOL_NAMES.has(part.toolName ?? "")) {
    return [];
  }
  // 工具未落定：args 在流式期是部分解析（file/title 先到、body 后到），按
  // finding 展示会让行内卡片与汇总卡边跑边长、半截文案闪变；失败/中止同理。
  // 增强态（message.parts）有 status；内容态（message.content）没有，但投影
  // 会带 isError/isPreliminary——汇总卡走的正是内容态，必须同时拒绝这两个，
  // 不能只靠 status（否则这里是个空操作）。
  if (part.isError === true || part.isPreliminary === true) return [];
  if (part.status && part.status.type !== "complete") return [];
  const args =
    part.args && typeof part.args === "object"
      ? (part.args as Record<string, unknown>)
      : {};
  const path = typeof args.file === "string" ? args.file.trim() : "";
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const body = typeof args.body === "string" ? args.body.trim() : "";
  // code_comment 的契约要求 file/title/body 三者齐全（见
  // code-comment-tool.ts）；缺 body 的流式半截 args 在失败/中止后仍会
  // 留在内容态里，按完整性兜底，不能拿“有标题就算”放行。
  if (!path || !title || !body) return [];
  const startLine = readLine(args.startLine);
  const endLine = readLine(args.endLine) ?? startLine;
  const severity = readSeverity(args.severity);
  return [
    {
      id: part.toolCallId ?? `${path}:${startLine ?? ""}`,
      source: "agent",
      path,
      ...(startLine !== undefined ? { startLine, endLine } : {}),
      ...(title ? { title } : {}),
      body,
      ...(severity !== undefined ? { severity } : {}),
    },
  ];
}

/** 按消息顺序收集 findings；同一 id 只保留第一次出现 */
export function collectReviewFindings(
  messages: readonly MessageLike[],
): ReviewFinding[] {
  const seen = new Set<string>();
  const out: ReviewFinding[] = [];
  for (const message of messages) {
    const content = Array.isArray(message.content) ? message.content : [];
    for (const raw of content) {
      if (!raw || typeof raw !== "object") continue;
      const part = raw as PartLike;
      for (const finding of [
        ...findingsFromUserData(part),
        ...findingsFromToolCall(part),
      ]) {
        const key = `${finding.source}:${finding.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(finding);
      }
    }
  }
  return out;
}

/** 路径归一：绝对路径在工作区内转相对；统一 `/` 分隔、去掉 `./` 前缀 */
export function normalizeReviewPath(
  path: string,
  workspace?: string | null,
): string {
  const rel = workspace ? toWorkspaceRelative(path, workspace) : path;
  return rel.replace(/\\/gu, "/").replace(/^\.\/+/u, "");
}

function findingToCodeComment(
  finding: ReviewFinding,
  target: string,
): CodeCommentEntry {
  return {
    id: finding.source === "agent" ? `agent:${finding.id}` : finding.id,
    path: target,
    startLine: finding.startLine!,
    endLine: finding.endLine ?? finding.startLine!,
    comment: finding.body,
    ...(finding.deleted ? { deleted: true } : {}),
    source: finding.source,
    ...(finding.title ? { title: finding.title } : {}),
    ...(finding.severity !== undefined ? { severity: finding.severity } : {}),
    readOnly: true,
    createdAt: 0,
  };
}

/** 按归一化路径把 findings 分桶成行内评论条目（审查面板多文件渲染时只算
 *  一次，避免每文件每次渲染都重走 findings 并重复做路径归一）。
 *  没有行号的 finding 无法内联，跳过；id 加 `agent:` 前缀避免与用户评论撞。 */
export function groupReviewFindingsByPath(
  findings: readonly ReviewFinding[],
  workspace?: string | null,
): Map<string, CodeCommentEntry[]> {
  const out = new Map<string, CodeCommentEntry[]>();
  for (const finding of findings) {
    if (finding.startLine === undefined) continue;
    const target = normalizeReviewPath(finding.path, workspace);
    let list = out.get(target);
    if (!list) {
      list = [];
      out.set(target, list);
    }
    list.push(findingToCodeComment(finding, target));
  }
  return out;
}

/** 把某个文件命中的 findings 转成行内评论条目（只读、按行号锚定）。
 *  没有行号的 finding 无法内联，跳过；id 加 `agent:` 前缀避免与用户评论撞。 */
export function reviewFindingsToCodeComments(
  findings: readonly ReviewFinding[],
  path: string | undefined,
  workspace?: string | null,
): CodeCommentEntry[] {
  if (!path) return [];
  const target = normalizeReviewPath(path, workspace);
  const out: CodeCommentEntry[] = [];
  for (const finding of findings) {
    if (finding.startLine === undefined) continue;
    if (normalizeReviewPath(finding.path, workspace) !== target) continue;
    out.push(findingToCodeComment(finding, target));
  }
  return out;
}

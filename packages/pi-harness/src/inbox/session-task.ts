/**
 * 收件箱任务回投：从收件箱「交给 Agent」发起的会话在每轮用户 prompt 收尾时，
 * 把完成/失败/停止结果写回 Inbox（kind=task）。
 *
 * 关联不落盘：桌面「交给 Agent」把事项芯片
 * `:inbox[标题]{name=inbox:<encodeURIComponent(itemId)>}` 写进首条用户消息，
 * 芯片随转录持久化。这里在收尾时依次从「本轮提示文本 → 进程内缓存 → 转录里
 * 的历史用户消息」解析来源 itemId，重启后仍能认出同一任务。
 */
import type { InboxItem } from "pi-protocol";
import { logErr } from "../log";
import { scanTranscript } from "../sessions/transcript";
import { buildSessionTaskItem } from "./items";
import { isInboxEnabled, upsertInboxItem } from "./store";

/**
 * 与桌面 lib/composer/inbox-reference 的芯片格式一致。
 * label 允许含 `]`：旧版未清洗标题（如 `[Bug] xxx`）曾把 `]` 直接写进芯片，
 * 惰性匹配到 `]{name=inbox:` 为止，仍能认出来源事项。
 */
const INBOX_CHIP_RE =
  /:inbox\[([^\n]{1,1024}?)\]\{name=inbox:([^}\n]{1,1024})\}/gu;
/** 详情里最终回复的截断预算：与子代理 finalText 同量级 */
const MAX_REPLY_CHARS = 4_000;

export type InboxTaskLink = { itemId: string; label: string };

/** 解析用户消息里的收件箱事项芯片；取第一条。格式坏/解码失败返回 null */
export function parseInboxChipLink(text: string): InboxTaskLink | null {
  if (!text || !text.includes(":inbox[")) return null;
  for (const match of text.matchAll(INBOX_CHIP_RE)) {
    const raw = match[2];
    if (!raw) continue;
    try {
      const itemId = decodeURIComponent(raw);
      if (!itemId) continue;
      return { itemId, label: match[1]?.trim() ?? "" };
    } catch {
      // 损坏的编码段跳过，继续看下一条
    }
  }
  return null;
}

/** 消息 content 的文本块拼接（string 或 text part 数组；不读非 text 部件） */
export function messageTextOf(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => part as { type?: string; text?: unknown })
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

/** 取消息列表里最后一条 assistant 的文本（截断）；最后一条无文本即无结果 */
export function lastAssistantTextOf(
  messages: readonly unknown[],
  limit = MAX_REPLY_CHARS,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string } | undefined;
    if (message?.role !== "assistant") continue;
    const text = messageTextOf(message).trim();
    if (!text) return undefined;
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  }
  return undefined;
}

type CachedLink = InboxTaskLink | null;
/** 进程内缓存：键同时覆盖 sessionId 与 threadId（草稿线程改绑前后都能命中） */
const linkCache = new Map<string, CachedLink>();

function cacheLink(keys: Array<string | undefined>, link: CachedLink): void {
  for (const key of keys) {
    if (key) linkCache.set(key, link);
  }
}

function cachedLink(keys: Array<string | undefined>): CachedLink | undefined {
  for (const key of keys) {
    if (!key) continue;
    if (linkCache.has(key)) return linkCache.get(key);
  }
  return undefined;
}

/** 测试缝：清空进程内关联缓存 */
export function resetInboxTaskLinksForTest(): void {
  linkCache.clear();
}

function resolveInboxTaskLink(args: {
  threadId?: string;
  sessionId?: string;
  userText?: string;
}): InboxTaskLink | null {
  const keys = [args.sessionId, args.threadId];
  // 本轮提示带芯片优先：编辑/新事项会刷新缓存
  const fromText = args.userText ? parseInboxChipLink(args.userText) : null;
  if (fromText) {
    cacheLink(keys, fromText);
    return fromText;
  }
  const cached = cachedLink(keys);
  if (cached !== undefined) return cached;
  // 重启后缓存为空：回读转录里的历史用户消息找芯片（首个命中即来源）
  if (args.sessionId) {
    try {
      for (const row of scanTranscript(args.sessionId).messages) {
        const message = row.agent as unknown as { role?: string };
        if (message?.role !== "user") continue;
        const hit = parseInboxChipLink(messageTextOf(message));
        if (hit) {
          cacheLink(keys, hit);
          return hit;
        }
      }
    } catch (error) {
      logErr("inbox: read transcript for task link failed:", error);
    }
  }
  cacheLink(keys, null);
  return null;
}

/**
 * 一轮用户对话收尾时记录收件箱任务条目。
 * 不是收件箱任务（消息里没有事项芯片）时 no-op；失败只记日志，绝不影响源流程。
 */
export function recordInboxSessionTaskCompletion(args: {
  threadId: string;
  sessionId?: string;
  /** 本轮用户提示原文（含芯片）；无芯片的后续轮可缺省，走缓存/转录 */
  userText?: string;
  ok: boolean;
  stopped?: boolean;
  error?: string;
  reply?: string;
  startedAt?: number;
  finishedAt?: number;
  turnId?: string;
}): InboxItem | null {
  try {
    if (!args.sessionId || !isInboxEnabled()) return null;
    const link = resolveInboxTaskLink({
      threadId: args.threadId,
      sessionId: args.sessionId,
      ...(args.userText ? { userText: args.userText } : {}),
    });
    if (!link) return null;
    const item = buildSessionTaskItem({
      sessionId: args.sessionId,
      threadId: args.threadId,
      inboxItemId: link.itemId,
      taskTitle: link.label,
      ok: args.ok,
      stopped: args.stopped,
      reply: args.reply,
      error: args.error,
      startedAt: args.startedAt,
      finishedAt: args.finishedAt,
      turnId: args.turnId,
    });
    upsertInboxItem(item, { markRead: args.stopped === true });
    return item;
  } catch (error) {
    logErr("inbox: record session task completion failed:", error);
    return null;
  }
}

"use client";

/**
 * 代码行评论的芯片载荷（`:comment[...]{name=comment:<id>}`）。
 *
 * 芯片文本只带 id，完整评论放这里；点击芯片由 Dialog 读取展示，发送时由
 * `expandCodeCommentDirectives` 还原成模型可读的引用 + 评论正文。
 *
 * 模块级 Map 与 `element-refs` 同口径：生命周期跟随页面，不落盘。评论只
 * 存在于当前 composer 草稿；发送后 transcript 里是展开后的正文。
 */
import type { CodeCommentRange } from "./code-comment";

export type CodeCommentEntry = CodeCommentRange & {
  id: string;
  path: string;
  comment: string;
  /** 评论范围对应的源码快照（Dialog 展示用；diff 从 patch 提取） */
  selectedText?: string;
  createdAt: number;
  /** 评论来源：用户（草稿/已发送）或 Agent 审查工具 */
  source?: "user" | "agent";
  /** Agent finding 标题 */
  title?: string;
  /** Agent finding 严重级（0-3） */
  severity?: 0 | 1 | 2 | 3;
  /** 历史评论只读：卡片不提供删除（删除只作用于当前草稿） */
  readOnly?: boolean;
};

export const OPEN_CODE_COMMENT_EVENT = "kova:code-comment-open";

const entries = new Map<string, CodeCommentEntry>();
/**
 * 已发送消息里的评论（编辑消息时从消息的 data part 回填）：只给
 * `getCodeComment` 查（芯片点击/markdown 展开），不参与 `listCodeComments`，
 * 因此不会把历史评论混进右侧面板的待发送卡片。
 */
const archivedEntries = new Map<string, CodeCommentEntry>();
const listeners = new Set<() => void>();
let version = 0;
/** 芯片删掉/发送后理论上应清；这里再兜一层上限，防极端情况无界增长 */
const MAX_ENTRIES = 200;

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

export function subscribeCodeComments(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCodeCommentsVersion(): number {
  return version;
}

/** 某个文件下尚未发送的评论（路径与芯片插入时一致，通常为 workspace 相对） */
export function listCodeComments(path: string | undefined): CodeCommentEntry[] {
  if (!path) return [];
  return [...entries.values()].filter((entry) => entry.path === path);
}

function createId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `comment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createCodeCommentEntry(
  ref: CodeCommentRange & { path: string },
  comment: string,
  selectedText?: string,
): CodeCommentEntry {
  return {
    id: createId(),
    path: ref.path,
    startLine: ref.startLine,
    endLine: ref.endLine,
    ...(ref.deleted ? { deleted: true } : {}),
    comment: comment.trim(),
    ...(selectedText ? { selectedText } : {}),
    createdAt: Date.now(),
  };
}

export function putCodeComment(entry: CodeCommentEntry): void {
  entries.set(entry.id, entry);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (!oldest) break;
    entries.delete(oldest);
  }
  notify();
}

export function getCodeComment(id: string): CodeCommentEntry | undefined {
  return entries.get(id) ?? archivedEntries.get(id);
}

/** 某个文件下已发送的评论（历史区；与消息 data part 同 id，合并时去重） */
export function listArchivedCodeComments(
  path: string | undefined,
): CodeCommentEntry[] {
  if (!path) return [];
  return [...archivedEntries.values()].filter((entry) => entry.path === path);
}

/** 编辑已发送消息时把消息里解析出的评论放进来：芯片点击仍能打开详情，
 *  重发时 `buildCodeCommentsBlockForText` 也能取到完整正文。 */
export function hydrateCodeComments(
  incoming: readonly CodeCommentEntry[],
): void {
  for (const entry of incoming) {
    archivedEntries.set(entry.id, {
      ...entry,
      source: entry.source ?? "user",
      readOnly: true,
    });
  }
  // 与草稿 store 同样的上限：历史评论只服务编辑态，防无界增长
  while (archivedEntries.size > MAX_ENTRIES) {
    const oldest = archivedEntries.keys().next().value;
    if (!oldest) break;
    archivedEntries.delete(oldest);
  }
}

export function removeCodeComment(id: string): void {
  const removedDraft = entries.delete(id);
  const removedArchived = archivedEntries.delete(id);
  if (removedDraft || removedArchived) notify();
}

export function clearCodeComments(ids: readonly string[]): void {
  let changed = false;
  for (const id of ids) {
    const entry = entries.get(id);
    if (!entry) continue;
    entries.delete(id);
    // 发送成功 = 从待发送区移到历史区：右侧面板不再显示，但队列编辑/重发
    // 仍能凭芯片 id 拿到完整正文（不依赖消息重新投影）。
    archivedEntries.set(id, { ...entry, source: "user", readOnly: true });
    changed = true;
  }
  while (archivedEntries.size > MAX_ENTRIES) {
    const oldest = archivedEntries.keys().next().value;
    if (!oldest) break;
    archivedEntries.delete(oldest);
  }
  if (changed) notify();
}

/** 合并草稿评论与消息里的历史评论：按 id 去重，草稿（可编辑/可删）优先；
 *  行号排序保证同一位置的多条卡片顺序稳定。 */
export function mergeCodeComments(
  draft: readonly CodeCommentEntry[],
  history: readonly CodeCommentEntry[],
): CodeCommentEntry[] {
  const byId = new Map<string, CodeCommentEntry>();
  for (const entry of history) byId.set(entry.id, entry);
  for (const entry of draft) byId.set(entry.id, entry);
  return [...byId.values()].sort(
    (left, right) =>
      left.startLine - right.startLine || left.endLine - right.endLine,
  );
}

/** 用户评论的 store key（与 chip id 同源；Agent finding 在合并前加前缀） */
export function commentIdFromDirectiveId(id: string): string {
  return id.startsWith("comment:") ? id.slice("comment:".length) : id;
}

/**
 * 代码行评论（悬浮 + → 行下内联编辑 → 评论芯片 → 对话）：纯函数层。
 *
 * 输入框里只放一条 `:comment[path:lines · preview]{name=comment:<id>}` 芯片，
 * 完整评论在 code-comment-store；点击芯片由 Dialog 展示，发送时展开为
 * `@path (lines N-M)` + 评论正文，模型按行号读文件。
 * 这里做三件容易出错的事：diff 行选择归一成单侧行号、拼芯片、发送前展开。
 */
import { defaultDirectiveFormatter } from "@assistant-ui/core";
import {
  formatCodeReference,
  parseCodeDirectiveId,
  type CodeReference,
} from "./code-reference";
import {
  commentIdFromDirectiveId,
  type CodeCommentEntry,
} from "./code-comment-store";

/** @pierre/diffs 的 gutter utility 回调形状（只取用得到的字段） */
export type DiffLineSelection = {
  start: number;
  end: number;
  side?: "deletions" | "additions";
  endSide?: "deletions" | "additions";
};

export type CodeCommentRange = Pick<CodeReference, "startLine" | "endLine" | "deleted">;

/**
 * diff 行选择 → 可引用到当前文件的行范围。
 *
 * - additions 侧（新增行 + 上下文行）：行号就是当前文件行号；
 * - deletions 侧：行号是旧文件行号，标 deleted 让模型别直接按新文件读；
 * - 跨旧/新两侧（拖选穿过删除块与新增块）：两侧行号不能组成一个连续区间，
 *   退回锚点所在侧的单行，避免给出错误的 @path (lines ...)。
 */
export function normalizeDiffLineSelection(range: DiffLineSelection): CodeCommentRange {
  const startSide = range.side ?? "additions";
  const endSide = range.endSide ?? startSide;
  if (startSide !== endSide) {
    const line = startSide === "additions" ? range.start : range.end;
    return { startLine: line, endLine: line };
  }
  return {
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
    ...(startSide === "deletions" ? { deleted: true } : {}),
  };
}

/** 从整份源码里取评论范围的行文本（1 起，越界夹取） */
export function getTextForLineRange(
  code: string,
  startLine: number,
  endLine: number,
): string {
  const lines = code.split(/\r?\n/);
  const start = Math.max(1, Math.min(startLine, endLine));
  const end = Math.min(lines.length, Math.max(startLine, endLine));
  if (start > end) return "";
  return lines.slice(start - 1, end).join("\n");
}

/**
 * 从 unified patch 提取某一侧的行文本（diff 芯片 Dialog 展示源码用）。
 * lineNumber 是该侧的展示行号：additions 侧 = 新文件行号，deletions 侧 =
 * 旧文件行号。不在 hunk 里的行取不到，按空行处理。
 */
export function extractPatchLineRange(
  patch: string,
  side: "deletions" | "additions",
  startLine: number,
  endLine: number,
): string {
  const oldLines = new Map<number, string>();
  const newLines = new Map<number, string>();
  let oldNumber = 0;
  let newNumber = 0;

  for (const raw of patch.split(/\r?\n/)) {
    if (raw.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (match) {
        oldNumber = Number(match[1]);
        newNumber = Number(match[2]);
      }
      continue;
    }
    if (raw.startsWith("\\")) continue;
    if (raw.startsWith("diff ") || raw.startsWith("index ")) continue;
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;

    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === " ") {
      oldLines.set(oldNumber, text);
      newLines.set(newNumber, text);
      oldNumber += 1;
      newNumber += 1;
    } else if (marker === "-") {
      oldLines.set(oldNumber, text);
      oldNumber += 1;
    } else if (marker === "+") {
      newLines.set(newNumber, text);
      newNumber += 1;
    }
  }

  const lines = side === "deletions" ? oldLines : newLines;
  const start = Math.max(1, Math.min(startLine, endLine));
  const end = Math.max(startLine, endLine);
  const result: string[] = [];
  for (let line = start; line <= end; line += 1) {
    result.push(lines.get(line) ?? "");
  }
  return result.join("\n");
}

/** 评论 → 输入框芯片：label 带路径/行号和评论预览，完整正文在 store。 */
export function buildCodeCommentChip(entry: CodeCommentEntry): string {
  const range =
    entry.startLine === entry.endLine
      ? `${entry.startLine}`
      : `${entry.startLine}-${entry.endLine}`;
  const preview = entry.comment
    .replace(/[\[\]\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 48);
  const label = `${entry.path}:${range}${preview ? ` · ${preview}` : ""}`;
  return defaultDirectiveFormatter.serialize({
    type: "comment",
    label,
    id: `comment:${entry.id}`,
  });
}

/**
 * 发送前展开：`:comment[...]` 芯片 → `@path (lines N-M)` + 评论正文。
 * 芯片对应的 store 条目在编辑/发送期间应一直存在；找不到时退而解析 label
 * 前缀（path:range），至少保住文件行号引用，绝不把内部 token 发给模型。
 */
export const CODE_COMMENTS_BLOCK_NAME = "code-comments";

/** 发送块里 selectedText 的上限：防止整文件选区把上下文顶爆；行号引用已足够
 *  让模型自己读文件。 */
const BLOCK_SELECTED_TEXT_MAX = 4000;

function randomBlockBoundary(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** 发送时写入正文末尾的结构化评论块（随机边界，和资料库隐藏块同款）：
 *  评论芯片留在正文里供展示/编辑，完整正文与选区在这里供模型阅读、也供
 *  消息投影在刷新/编辑时还原评论卡片。 */
export function buildCodeCommentsBlock(
  entries: readonly CodeCommentEntry[],
  boundary = randomBlockBoundary(),
): string {
  const comments = entries.map((entry) => ({
    id: entry.id,
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    ...(entry.deleted ? { deleted: true } : {}),
    comment: entry.comment,
    ...(entry.selectedText
      ? { selectedText: entry.selectedText.slice(0, BLOCK_SELECTED_TEXT_MAX) }
      : {}),
  }));
  return [
    `[[${CODE_COMMENTS_BLOCK_NAME}:${boundary}]]`,
    JSON.stringify({ comments }),
    `[[/${CODE_COMMENTS_BLOCK_NAME}:${boundary}]]`,
  ].join("\n");
}

const CODE_COMMENTS_BLOCK_RE =
  /\[\[code-comments(?::[^\]]+)?\]\]([\s\S]*?)\[\[\/code-comments(?::[^\]]+)?\]\]/gu;
const CODE_COMMENTS_START_RE = /\[\[code-comments(?::[^\]]+)?\]\]/;

function parseBlockEntry(value: unknown): CodeCommentEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string" || !entry.id) return null;
  if (typeof entry.path !== "string" || !entry.path) return null;
  if (typeof entry.comment !== "string") return null;
  if (!Number.isFinite(entry.startLine) || !Number.isFinite(entry.endLine)) {
    return null;
  }
  const startLine = Number(entry.startLine);
  const endLine = Number(entry.endLine);
  if (startLine < 1 || endLine < startLine) return null;
  return {
    id: entry.id,
    path: entry.path,
    startLine,
    endLine,
    ...(entry.deleted === true ? { deleted: true } : {}),
    comment: entry.comment,
    ...(typeof entry.selectedText === "string"
      ? { selectedText: entry.selectedText }
      : {}),
    createdAt: 0,
  };
}

/** 从正文里提取并移除评论块；未闭合块按异常转录从起点截断（不把内部
 *  JSON 漏给用户）。块损坏时只剥离，不产生评论。 */
export function extractCodeCommentsBlock(text: string): {
  text: string;
  comments: CodeCommentEntry[];
} {
  if (!text.includes("[[code-comments")) return { text, comments: [] };
  const comments: CodeCommentEntry[] = [];
  let out = text.replace(CODE_COMMENTS_BLOCK_RE, (_raw, payload: string) => {
    try {
      const parsed = JSON.parse(payload.trim()) as { comments?: unknown };
      if (!Array.isArray(parsed.comments)) return "";
      for (const item of parsed.comments) {
        const entry = parseBlockEntry(item);
        if (entry) comments.push(entry);
      }
    } catch {
      /* 损坏块：只剥离，不让 JSON 漏进气泡 */
    }
    return "";
  });
  const start = out.search(CODE_COMMENTS_START_RE);
  if (start >= 0) out = out.slice(0, start);
  return {
    text: out.replace(/[ \t]+$/gm, "").trimEnd(),
    comments,
  };
}

/** 正文里所有评论芯片（id + 原始 label）；id 去重，保持出现顺序 */
export function collectCodeCommentRefs(
  text: string,
): { id: string; label: string }[] {
  if (!text.includes(":comment[")) return [];
  const out: { id: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const segment of defaultDirectiveFormatter.parse(text)) {
    if (segment.kind === "text" || segment.type !== "comment") continue;
    const id = commentIdFromDirectiveId(segment.id);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: segment.label });
  }
  return out;
}

/** store 里找不到时从芯片 label 还原最小引用（路径/行号 + 预览），
 *  页面刷新/旧草稿等丢失 store 的场景至少不把内部 token 发给模型。 */
function commentEntryFromLabel(
  id: string,
  label: string,
): CodeCommentEntry | null {
  const [rangePart, ...preview] = label.split(" · ");
  const ref = parseCodeDirectiveId(rangePart ?? "");
  if (!ref) return null;
  return {
    id,
    path: ref.path,
    startLine: ref.startLine,
    endLine: ref.endLine,
    ...(ref.deleted ? { deleted: true } : {}),
    comment: preview.join(" · ").trim(),
    createdAt: 0,
  };
}

/** 发送前把正文里的评论芯片收集成结构化块；没有评论返回 null */
export function buildCodeCommentsBlockForText(
  text: string,
  lookup: (id: string) => CodeCommentEntry | undefined,
): string | null {
  const refs = collectCodeCommentRefs(text);
  if (refs.length === 0) return null;
  const entries: CodeCommentEntry[] = [];
  for (const { id, label } of refs) {
    const entry = lookup(id) ?? commentEntryFromLabel(id, label);
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return null;
  return buildCodeCommentsBlock(entries);
}

/** 展示层剥离评论芯片：消息气泡只显示评论卡片，不显示内部 token。
 *  只删 comment 类型，其它指令原样保留。 */
export function stripCodeCommentDirectives(text: string): string {
  if (!text.includes(":comment[")) return text;
  return text
    .replace(/:comment\[[^\]\n]{1,1024}\](?:\{name=[^}\n]{1,1024}\})?/gu, "")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}
/** 文本里所有评论芯片的 store id（发送成功后清理行下卡片用） */
export function collectCodeCommentIds(text: string): string[] {
  if (!text.includes(":comment[")) return [];
  return defaultDirectiveFormatter
    .parse(text)
    .flatMap((segment) =>
      segment.kind === "mention" && segment.type === "comment"
        ? [commentIdFromDirectiveId(segment.id)]
        : [],
    );
}

export function expandCodeCommentDirectives(
  text: string,
  lookup: (id: string) => CodeCommentEntry | undefined,
): string {
  if (!text.includes(":comment[")) return text;
  const segments = defaultDirectiveFormatter.parse(text);
  let out = "";
  let changed = false;
  for (const segment of segments) {
    if (segment.kind === "text") {
      out += segment.text;
      continue;
    }
    if (segment.type === "comment") {
      const entry = lookup(commentIdFromDirectiveId(segment.id));
      if (entry) {
        const ref: CodeReference = {
          path: entry.path,
          startLine: entry.startLine,
          endLine: entry.endLine,
          ...(entry.deleted ? { deleted: true } : {}),
        };
        const body = entry.comment.trim();
        out += body ? `${formatCodeReference(ref)}\n${body}` : formatCodeReference(ref);
        changed = true;
        continue;
      }
      // store 丢失（页面刷新后的旧草稿等）：label 前缀仍能还原引用
      const labelRef = parseCodeDirectiveId(segment.label.split(" · ")[0] ?? "");
      if (labelRef) {
        out += formatCodeReference(labelRef);
        changed = true;
        continue;
      }
    }
    out += defaultDirectiveFormatter.serialize({
      type: segment.type,
      label: segment.label,
      id: segment.id,
    });
  }
  return changed ? out : text;
}

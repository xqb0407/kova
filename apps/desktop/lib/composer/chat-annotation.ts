/**
 * 对话消息划词注释（「询问」→ 添加注释）的纯函数层。
 *
 * 草稿态注释活在 `chat-annotation-store`（按线程键控），发送时序列化成
 * `[[chat-annotations:<boundary>]]` 隐藏块追加到正文末尾：
 * - 模型在块里读到「原文 + 可选评论」，知道用户在针对哪段文字提什么要求；
 * - 转录持久化无需 sidecar 改动；
 * - 消息投影（messageProjection）把块还原成 `chatAnnotations` data part 给
 *   用户气泡展示，编辑/重发时再回填进 store 不丢注释。
 */
export type ChatAnnotation = {
  id: string;
  /** 来源消息 id（DOM 上的 [data-message-id]） */
  messageId: string;
  /** 选中的原文 */
  text: string;
  /** 可选评论 */
  comment: string;
  /** 原文在消息文本里的起止字符偏移（用于 DOM 重渲后重新定位高亮） */
  startOffset: number;
  endOffset: number;
  createdAt: number;
};

/** 用户消息里承载划词注释的 data part（messageProjection 从隐藏块解析） */
export const CHAT_ANNOTATIONS_DATA_PART = "chatAnnotations";

/** 稳定空数组：useSyncExternalStore / useAuiState 的 selector 需要稳定引用 */
export const EMPTY_CHAT_ANNOTATIONS: readonly ChatAnnotation[] = [];

export const CHAT_ANNOTATIONS_BLOCK_NAME = "chat-annotations";

function randomBlockBoundary(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** 发送时写入正文末尾的结构化注释块（随机边界，和代码评论/资料库隐藏块同款） */
export function buildChatAnnotationsBlock(
  entries: readonly ChatAnnotation[],
  boundary = randomBlockBoundary(),
): string {
  const annotations = entries.map((entry) => ({
    id: entry.id,
    messageId: entry.messageId,
    text: entry.text,
    comment: entry.comment,
    startOffset: entry.startOffset,
    endOffset: entry.endOffset,
  }));
  return [
    `[[${CHAT_ANNOTATIONS_BLOCK_NAME}:${boundary}]]`,
    JSON.stringify({ annotations }),
    `[[/${CHAT_ANNOTATIONS_BLOCK_NAME}:${boundary}]]`,
  ].join("\n");
}

const CHAT_ANNOTATIONS_BLOCK_RE =
  /\[\[chat-annotations(?::[^\]]+)?\]\]([\s\S]*?)\[\[\/chat-annotations(?::[^\]]+)?\]\]/gu;
const CHAT_ANNOTATIONS_START_RE = /\[\[chat-annotations(?::[^\]]+)?\]\]/;

function parseBlockEntry(value: unknown): ChatAnnotation | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string" || !entry.id) return null;
  if (typeof entry.text !== "string" || !entry.text) return null;
  const startOffset = Number.isFinite(entry.startOffset)
    ? Math.max(0, Number(entry.startOffset))
    : 0;
  const endOffset = Number.isFinite(entry.endOffset)
    ? Math.max(startOffset, Number(entry.endOffset))
    : startOffset + entry.text.length;
  return {
    id: entry.id,
    messageId: typeof entry.messageId === "string" ? entry.messageId : "",
    text: entry.text,
    comment: typeof entry.comment === "string" ? entry.comment : "",
    startOffset,
    endOffset,
    createdAt: 0,
  };
}

/** 从正文里提取并移除注释块；未闭合块按异常转录从起点截断（不把内部 JSON
 *  漏给用户）。块损坏时只剥离，不产生注释。 */
export function extractChatAnnotationsBlock(text: string): {
  text: string;
  annotations: ChatAnnotation[];
} {
  if (!text.includes("[[chat-annotations")) {
    return { text, annotations: [] };
  }
  const annotations: ChatAnnotation[] = [];
  let out = text.replace(CHAT_ANNOTATIONS_BLOCK_RE, (_raw, payload: string) => {
    try {
      const parsed = JSON.parse(payload.trim()) as { annotations?: unknown };
      if (!Array.isArray(parsed.annotations)) return "";
      for (const item of parsed.annotations) {
        const entry = parseBlockEntry(item);
        if (entry) annotations.push(entry);
      }
    } catch {
      /* 损坏块：只剥离，不让 JSON 漏进气泡 */
    }
    return "";
  });
  const start = out.search(CHAT_ANNOTATIONS_START_RE);
  if (start >= 0) out = out.slice(0, start);
  return {
    text: out.replace(/[ \t]+$/gm, "").trimEnd(),
    annotations,
  };
}

type ContentPartLike = {
  type: string;
  name?: string;
  data?: unknown;
};

/** 消息 content 里的划词注释；没有 data part 时返回稳定空数组 */
export function chatAnnotationsFromContent(
  content: readonly ContentPartLike[],
): readonly ChatAnnotation[] {
  for (const part of content) {
    if (part.type !== "data" || part.name !== CHAT_ANNOTATIONS_DATA_PART) {
      continue;
    }
    const annotations = (part.data as { annotations?: unknown } | undefined)
      ?.annotations;
    if (!Array.isArray(annotations)) continue;
    return annotations as ChatAnnotation[];
  }
  return EMPTY_CHAT_ANNOTATIONS;
}

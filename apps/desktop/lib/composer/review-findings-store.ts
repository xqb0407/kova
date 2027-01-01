import { collectReviewFindings, type ReviewFinding } from "./review-findings";

/**
 * 行内评论 findings 的增量派生 store（供 useReviewFindings 使用）。
 *
 * 为什么要增量 + 引用稳定：旧实现 useAuiState 直接订阅整份 thread.messages，
 * 流式期间每个 token 都换 messages 数组 → 审查面板 / 文件预览每帧重渲染并
 * 全量重扫所有消息 content 里的 code_comment。这里按消息 id 缓存单条消息的
 * findings（消息对象/内容引用不变直接复用），内容变了只重扫该条；输出与原
 * collectReviewFindings 逐项等价，结果未变时返回同一数组引用，
 * useSyncExternalStore 按 Object.is 短路，纯文本流式期间消费方零重渲染。
 */

type MessageLike = { id?: unknown; content?: unknown; parts?: unknown };

const EMPTY: ReviewFinding[] = [];

function messageContentOf(message: unknown): unknown {
  const raw = message as MessageLike | null | undefined;
  return raw?.parts ?? raw?.content;
}

function findingEqual(a: ReviewFinding, b: ReviewFinding): boolean {
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.path === b.path &&
    a.startLine === b.startLine &&
    a.endLine === b.endLine &&
    a.title === b.title &&
    a.body === b.body &&
    a.severity === b.severity &&
    a.deleted === b.deleted
  );
}

function findingsEqual(
  a: readonly ReviewFinding[],
  b: readonly ReviewFinding[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!findingEqual(a[i]!, b[i]!)) return false;
  }
  return true;
}

export type ReviewFindingsStore = {
  /** 从消息数组派生 findings；内容未变时返回同一引用（快照稳定性所在） */
  derive(messages: readonly unknown[]): ReviewFinding[];
  reset(): void;
};

export function createReviewFindingsStore(): ReviewFindingsStore {
  /** 消息 id → 该消息 content 引用及其 findings（跨消息去重前） */
  const byMessage = new Map<
    string,
    { ref: unknown; findings: ReviewFinding[] }
  >();
  let lastMessages: readonly unknown[] | null = null;
  let lastResult: ReviewFinding[] = EMPTY;

  function derive(messages: readonly unknown[]): ReviewFinding[] {
    if (messages === lastMessages) return lastResult;
    const out: ReviewFinding[] = [];
    const seen = new Set<string>();
    const live = new Set<string>();
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index] as MessageLike | null | undefined;
      const key =
        typeof message?.id === "string" && message.id
          ? message.id
          : `\u0000idx:${index}`;
      live.add(key);
      const content = messageContentOf(message);
      let entry = byMessage.get(key);
      if (!entry || entry.ref !== content) {
        const findings =
          content == null
            ? EMPTY
            : collectReviewFindings([{ content }]);
        if (entry && findingsEqual(entry.findings, findings)) {
          // 内容换了但 findings 语义未变：沿用旧 findings 引用，下游不抖
          entry.ref = content;
        } else {
          entry = {
            ref: content,
            findings: findings.length === 0 ? EMPTY : findings,
          };
          byMessage.set(key, entry);
        }
      }
      for (const finding of entry.findings) {
        const dedupeKey = `${finding.source}:${finding.id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        out.push(finding);
      }
    }
    if (byMessage.size > live.size) {
      for (const key of [...byMessage.keys()]) {
        if (!live.has(key)) byMessage.delete(key);
      }
    }
    lastMessages = messages;
    if (
      out.length === lastResult.length &&
      out.every((finding, index) => finding === lastResult[index])
    ) {
      return lastResult;
    }
    lastResult = out.length === 0 ? EMPTY : out;
    return lastResult;
  }

  return {
    derive,
    reset() {
      byMessage.clear();
      lastMessages = null;
      lastResult = EMPTY;
    },
  };
}

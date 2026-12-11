/**
 * 会话锚点刻度的选取规则（thread-preview-rail 用）：一轮对话一个刻度。
 *
 * 只锚定 user 消息（悬停预览卡会把该轮回复配成 description）。此前 user +
 * 该轮末条 assistant 各一个刻度（≈ 轮数 × 2），与“一轮一个”的预期不符。
 * 开场是 assistant 预置内容（首条 user 消息之前）时保留该连续段末条兜底，
 * 否则开场内容没有任何刻度可跳。
 *
 * 折叠轮的用户气泡照常渲染（Codex 风格只收起中间步骤），锚点因此不受
 * 折叠状态影响，两种形态下一轮恒为一个刻度。
 */
export function pickRoundAnchors<T extends { dataset: { slot?: string } }>(
  anchors: T[],
): T[] {
  const kept: T[] = [];
  let leadingAssistant: T | null = null;
  let seenUser = false;
  for (const anchor of anchors) {
    if (anchor.dataset.slot === "aui_user-message-root") {
      // 首条 user 消息落位时把开场 assistant 段的末条一并收进兜底
      if (!seenUser && leadingAssistant) kept.push(leadingAssistant);
      seenUser = true;
      kept.push(anchor);
    } else if (!seenUser) {
      leadingAssistant = anchor;
    }
  }
  if (!seenUser && leadingAssistant) kept.push(leadingAssistant);
  return kept;
}

/** 刻度映射所需的最小锚点信息（由 thread-preview-rail 从 DOM 提取） */
export type MessageAnchor = { slot?: string; messageId?: string };

/**
 * 消息 id → 刻度下标（滚动帧用视口中心命中的消息反查本轮刻度）。
 *
 * 文档序上 user 消息各占一个刻度，其后的 assistant 消息归到该轮；首条 user
 * 之前的 assistant 段归到开场刻度——与 pickRoundAnchors 的兜底口径一致。
 * 属于同一轮的 process 消息与正文共用消息根，因此 id 相同、映射结果一致。
 */
export function buildRoundIndexByMessage(
  anchors: readonly MessageAnchor[],
  keptCount: number,
): Map<string, number> {
  const leadingAssistant =
    anchors[0]?.slot === "aui_assistant-message-content";
  const hasUser = anchors.some(
    (anchor) => anchor.slot === "aui_user-message-root",
  );
  const userOffset = leadingAssistant && hasUser ? 1 : 0;
  const index = new Map<string, number>();
  let usersSeen = 0;
  for (const anchor of anchors) {
    if (!anchor.messageId) continue;
    if (anchor.slot === "aui_user-message-root") {
      const itemIndex = userOffset + usersSeen;
      usersSeen += 1;
      if (itemIndex < keptCount) index.set(anchor.messageId, itemIndex);
    } else {
      const itemIndex =
        usersSeen > 0
          ? userOffset + usersSeen - 1
          : leadingAssistant
            ? 0
            : -1;
      if (itemIndex >= 0 && itemIndex < keptCount) {
        index.set(anchor.messageId, itemIndex);
      }
    }
  }
  return index;
}

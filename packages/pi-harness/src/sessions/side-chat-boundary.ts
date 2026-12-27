/**
 * 辅助会话继承父会话上下文后追加的边界提醒（模型可见、UI 隐藏）。
 *
 * 独立成模块而不是留在 transcript-copy.ts：`transcript.ts` 的标题生成也要按
 * 这条边界定位「副屏自己的第一条用户消息」，而 transcript-copy 反过来依赖
 * transcript 的 sessionPath/readTranscriptHeaderRemote——放这里避免循环依赖。
 */
export const SIDE_CHAT_BOUNDARY_TEXT = [
  "The preceding conversation was inherited from the parent task for reference only.",
  "Do not continue the parent's active work automatically; answer only new questions sent in this side chat.",
  "Modify the workspace only when the user explicitly asks you to do so in this side chat.",
].join(" ");

// vendored from assistant-ui `@assistant-ui/react-pi@0.0.25` (MIT) —
// https://github.com/assistant-ui/assistant-ui/tree/main/packages/react-pi
// 保留上游文件名与结构以便对照上游 cherry-pick；改动需在此注明：
// vendored path: src/ThreadController.ts（runtime/ 子目录对应上游 src/runtime/）
// - 重新生成/编辑重发的乐观镜像去重下界（2026-10-02 带图重生重复气泡修复）：
//   截断后重发走 sendUserAppend(message, undefined, 0) 全文匹配——截断快照会把
//   在飞数组收缩，回显落点低于按下标取的界，界匹配永远确认不了乐观镜像
//  （气泡永久重复、顺序错乱，仅切会话/刷新恢复）；普通发送仍按下界匹配。
// - 截断确认后的乐观本地截断 truncateLocally（2026-10-02 新旧互换顺序修复）：
//   旧行不等截断后快照回程、确认服务端截断后立即在内存移除，与重发压入的
//   新气泡同一提交帧上新旧互换——否则带图会话快照回程慢，新气泡先上屏、
//   旧行滞留，视觉顺序颠倒。
// - 隐藏页面合并刷新改走定时器（2026-10-16 回焦首帧长任务修复，见
//   defaultScheduleNotify）：rAF 在隐藏页不跑，整段隐藏期的 message_update
//   原本会憋到回焦第一帧一次性渲染（流式期间跳过的代码高亮这时集中补上，
//   叠加布局与贴尾滚动就是一次秒级长任务，被卡顿看门狗记成界面冻结）。
//   defaultScheduleNotify 因此从模块私有变为具名导出，供单测覆盖。

/**
 * Per-thread controller: bridges Pi client events into a snapshot-authoritative
 * `PiThreadState` and exposes the imperative actions the runtime hook wires into
 * a `useExternalStoreRuntime`.
 *
 * The `PiClient` is the transport boundary (HTTP/SSE, RPC subprocess, IPC), so
 * there is no separate event-source class here. React store subscriptions stay
 * local; the controller opens live Pi events only for an explicit `connect()`
 * or operations that need a live runtime. `load()` is the cold read path and
 * seeds from `getThread`.
 *
 * Browser-safe; imports no `@earendil-works/pi-*` packages.
 */

import { ExportedMessageRepository } from "@assistant-ui/react";
import type {
  AppendMessage,
  ThreadMessage,
  ThreadMessageLike,
} from "@assistant-ui/react";
import { isSubagentReportText, isTaskReportText } from "pi-protocol";
import {
  createPiThreadState,
  prependOlderHistory,
  pruneSteerDeliveries,
  reducePiThreadState,
  removeHostUiRequest,
  type PiThreadState,
} from "./threadState";
import { errorText } from "pi-runtime";
import { isKnownPiClientEventType } from "../eventTypes";
import {
  createPiProjectionCache,
  projectPiThreadMessagesShared,
  quoteToMarkdownBlock,
} from "./messageProjection";
import { expandCodeDirectives } from "@/lib/composer/code-reference";
import {
  buildCodeCommentsBlockForText,
  collectCodeCommentIds,
} from "@/lib/composer/code-comment";
import {
  clearCodeComments,
  getCodeComment,
  hydrateCodeComments,
} from "@/lib/composer/code-comment-store";
import type { CodeCommentEntry } from "@/lib/composer/code-comment-store";
import {
  buildChatAnnotationsBlock,
  chatAnnotationsFromContent,
  type ChatAnnotation,
} from "@/lib/composer/chat-annotation";
import {
  addChatAnnotations,
  clearChatAnnotations,
  listChatAnnotations,
} from "@/lib/composer/chat-annotation-store";
import { expandCommitDirectives } from "@/lib/composer/commit-reference";
import { buildWorkspaceContextBlock } from "@/lib/composer/workspace-reference";
import { buildLibraryContext } from "@/lib/composer/library-reference";
import { buildInboxContextBlock } from "@/lib/composer/inbox-reference";
import { prefetchLibraryNoteBodies } from "@/lib/composer/library-note-inline";
import { prefetchLibraryAutoHints } from "@/lib/composer/library-auto-hints";
import { isImageMimeOk } from "@/lib/attachments/prompt-attachments";
import { projectFolderFor } from "@/lib/workspace/library-save-note";
import {
  piSessionCwdMap,
  piStoreKeyForThread,
} from "@/lib/pi/pi-thread-adapter";
import { isLibraryAutoRecallEnabled } from "@/lib/settings/library-recall-pref";
import { armPromoteAnchor, clearPromoteAnchor } from "@/lib/ui/promote-anchor";
import { noteSpan } from "@/components/debug/perf-store";
import {
  responseForApproval,
  responseForInterrupt,
  responseForToolApproval,
  type PiInterruptAnswer,
} from "./hostUi";
import type {
  PiClearedQueue,
  PiClient,
  PiClientEvent,
  PiAgentMessage,
  PiHostUiResponse,
  PiImageContent,
  PiInputFilePart,
  PiQueueEntry,
  PiSendMessageInput,
  PiThinkingLevel,
  PiThreadSnapshot,
  SteerDelivery,
} from "../types";

/** 只有 sidecar 明确拒绝才算「未受理」；超时/断线/换代时结果未知，
 *  不能据此撤掉等待行（消息可能已经被受理，只是事件没到）。 */
const DEFINITIVE_STEER_REJECTION_PATTERNS = [
  "no active turn to steer into",
  "unknown message type",
  "does not support per-item queue ops",
];

const isDefinitiveSteerRejection = (error: unknown): boolean => {
  const text = errorText(error);
  return DEFINITIVE_STEER_REJECTION_PATTERNS.some((pattern) =>
    text.includes(pattern),
  );
};

export type PiSendOptions = {  /** Overrides the derived behavior. While the thread is running this is
   * REQUIRED by Pi (`prompt()` throws otherwise); the controller derives a
   * `"followUp"` default from run status when omitted. */
  streamingBehavior?: "followUp" | "steer";
  /** 预生成的请求 id（队列条目 id = 真实 reqId）：接力泵重发沿用原条目 id，
   *  控制器排队发送时自行生成——客户端见值照用。 */
  requestId?: string;
  /** 内部注入（后台任务报告重放）：跳过用户发言路径 */
  internal?: boolean;
  /** 条目来源（task = 后台任务报告；session-report = 派发会话终态回投） */
  source?: "user" | "task" | "session-report";
};

export type PiNotificationScheduler = (flush: () => void) => void;

/** `getStateSnapshot` (or `getState` where it is absent) and
 * `getMessageRepository` are read as `useSyncExternalStore` snapshots, so an
 * implementation must return a reference that changes only when a subscribed
 * channel notifies; a freshly built value per call loops React. */
export interface PiThreadControllerLike {
  getState(): PiThreadState;
  /** The state as of the last listener notification. `getState()` can run
   * ahead of it while a coalesced message frame is pending, so only this is a
   * valid `useSyncExternalStore` snapshot. Optional for backwards
   * compatibility; callers fall back to `getState()`. */
  getStateSnapshot?(): PiThreadState;
  getProjectedMessages(): readonly ThreadMessageLike[];
  getMessageRepository(): ExportedMessageRepository;
  getVersion(): number;
  /** 事件订阅是否仍在线（30s 空闲退订/换代后为 false）。切回已加载控制器时
   *  用它判断状态是否还随事件实时更新，避免无谓地重拉整份快照。 */
  isLive?(): boolean;
  /** 最近一次 load() 是否失败（loadState 没有 failed 取值，失败也落回 loaded，
   *  调用方据此决定切回时是否要重试而不是把失败态当缓存命中）。 */
  loadFailed?(): boolean;
  /** 建立事件订阅；options.includeSnapshot 默认 true（直接调用方沿用重挂
   *  播种快照的契约），usePiThreadStore 由自己的 load() 统一负责快照时传 false。 */
  connect(options?: { includeSnapshot?: boolean }): () => void;
  subscribe(listener: () => void): () => void;
  subscribeMetadata(listener: () => void): () => void;
  subscribeMessages(listener: () => void): () => void;
  load(force?: boolean): Promise<void>;
  refresh(): Promise<void>;
  /** 上翻一页更早历史（服务端分页）：前置进 olderMessages，投影输入变为
   *  olderMessages + messages；没有更多/在途时 no-op。 */
  loadOlderHistory(): Promise<void>;
  sendMessage(message: AppendMessage, options?: PiSendOptions): Promise<void>;
  /** 重新生成（症状3）：服务端截断 parentId 之后（含下一条 user 消息）的
   *  转录，重发那条 user 消息。运行中由 sidecar busy 守卫拒绝。 */
  reloadMessage(parentId: string | null): Promise<void>;
  /** 编辑重发（症状3）：截断被编辑消息（message.sourceId）及其后全部转录，
   *  发送编辑后的新内容。投影不保留文档附件，file parts 无法随重发还原。 */
  editMessage(message: AppendMessage): Promise<void>;
  cancel(): Promise<void>;
  /** Clear Pi's server-side queue; resolves with the cleared items (text +
   * image attachments) so the UI can restore them to the composer. */
  clearQueue(): Promise<PiClearedQueue>;
  /** 此刻发送是否会进队列（与 sendUserAppend 的 isQueuedSend 同口径）：
   *  runtime 层的新线程乐观气泡据此决定压不压（排队消息不进消息列表）。 */
  willQueueSend(): boolean;
  // 改动（4a）：逐项队列操作（id = 真实 reqId）。客户端不支持时抛错——
  // 官方契约只有整队清空，no-op 会静默吞掉用户的操作意图。
  queueCancel(id: string): Promise<void>;
  queuePromote(id: string): Promise<void>;
  /** 并入排队项。entry 用于登记本地 submitting 等待行（跨请求完成时仍挂在
   *  目标会话控制器上）；不传时只发请求，等待行的登记由调用方负责。 */
  queueSteer(id: string, entry?: PiQueueEntry): Promise<void>;
  /** 改动（4a）：弹出队首交由前端重发（刷新接力泵用）；无孤儿队列时为 null。 */
  queuePop(): Promise<PiQueueEntry | null>;
  // 改动（v3.1）：暂停/恢复/排序（客户端不支持时抛错，同上口径）。
  queuePause(): Promise<void>;
  queueResume(): Promise<void>;
  queueMove(id: string, toIndex: number): Promise<void>;
  /** 接力泵直发重发：按原载荷（文本+附件）走 sendMessage 汇聚点，绕开
   *  composer 共用车道（泵弹出后前后端队列短暂分歧时 composer 车道会把
   *  重发误判进排队，压出 pending 幽灵条目）。 */
  queueResend(entry: PiQueueEntry): Promise<void>;
  setModel(input: { provider: string; modelId: string }): Promise<void>;
  setThinkingLevel(level: PiThinkingLevel): Promise<void>;
  /** Answer a request by its id with a decision alone: a `confirm` takes it as
   * is, a refusal dismisses any other kind, and accepting one without its
   * option or text rejects. */
  respondToToolApproval(approvalId: string, approved: boolean): Promise<void>;
  /** Answer the host-UI request raised during a tool call, by `toolCallId`. */
  resumeToolCall(toolCallId: string, payload: unknown): Promise<void>;
  /** Answer a side-channel (free-standing) host-UI request directly. */
  respondToHostUiRequest(response: PiHostUiResponse): Promise<void>;
  dispose(): void;
}

/** 冷开尾窗分页大小（消息行数；服务端按轮首对齐，避免切开一轮）。
 *  长线程（400 轮/5MB+）冷开只解析/传输尾窗，其余由 loadOlderHistory 按需上翻。 */
export const HISTORY_PAGE_SIZE = 48;

/** 停止对账看门狗的节奏：abort→agent_end 正常一两秒内完成，4 秒已是余量；
 *  快照仍报 running（abort 在串行队列排队/收尾中）则按此节奏有限次重排。 */
const STOP_RECONCILE_DELAY_MS = 4_000;
/** 看门狗重排上限：5 轮 × 4s = 20s，覆盖串行队列被慢命令占满的最坏情形；
 *  超过即放弃（后续 agent_end 或 pi_restarted 广播仍会兜底归位），避免病态
 *  场景下无限轮询 getThread。 */
const STOP_RECONCILE_MAX_CYCLES = 5;

export const defaultScheduleNotify: PiNotificationScheduler = (flush) => {
  // 隐藏页面 rAF 不跑，继续挂在 rAF 上等于把整段隐藏期间的 message_update
  // 攒到回焦第一帧一次性渲染——隐藏期可能长达分钟级（流式期间跳过高亮的代码
  // 块也正好在这一帧集中补高亮），首帧因此被顶成秒级长任务。退回定时器给合并
  // 窗口一个上限：隐藏页的定时器本身会被降频到秒级/分钟级，总渲染量不变，
  // 只是不再全部堆在同一帧。
  if (typeof document !== "undefined" && document.hidden) {
    setTimeout(flush, 16);
    return;
  }
  if (typeof globalThis.requestAnimationFrame === "function") {
    globalThis.requestAnimationFrame(() => flush());
    return;
  }
  setTimeout(flush, 16);
};

const notifyListeners = (listeners: Iterable<() => void>) => {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error("[react-pi] Listener threw an error", error);
    }
  }
};

/** Event types the reducer acts on. Anything else triggers a snapshot refresh
 * (forward-compat for Pi's open, module-augmented event union). */
const MESSAGE_DIRTY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "snapshot",
  "agent_start",
  "agent_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_update",
  "tool_execution_end",
  "extension_ui_request",
  "extension_ui_resolved",
]);

const MESSAGE_FRAME_COALESCED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "message_update",
  "tool_execution_update",
]);

const METADATA_DIRTY_EVENT_TYPES: ReadonlySet<string> = new Set([
  "snapshot",
  "agent_start",
  "agent_end",
  "queue_update",
  "steer_delivery_update",
  "compaction_start",
  "compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "session_info_changed",
  "thinking_level_changed",
  "context_usage",
  "extension_ui_request",
  "extension_ui_resolved",
  "error",
]);

/** Parse a `data:<mime>;base64,<data>` URL into Pi `ImageContent`. Non-data-URL
 * strings pass through as opaque base64 with a generic image mime. */
const toImageContent = (image: string): PiImageContent => {
  const match = /^data:([^;,]+)(?:;base64)?,(.*)$/is.exec(image);
  if (match) {
    return {
      type: "image",
      mimeType: match[1]!.toLowerCase(),
      data: match[2]!,
    };
  }
  return { type: "image", mimeType: "image/png", data: image };
};

/** All content parts of an append message, with attachment parts flattened in. */
export const appendMessageParts = (message: AppendMessage) => [
  ...message.content,
  ...(message.attachments?.flatMap((a) => a.content ?? []) ?? []),
];

/** AppendMessage 携带的引用（SelectionToolbar「询问」）。库把引用放在
 *  metadata.custom.quote（QuoteInfo = { text, messageId }），不占 content——
 *  空文本引用直接忽略，其余原样透传。 */
export const appendMessageQuote = (
  message: AppendMessage,
): { text: string; messageId?: string } | undefined => {
  const custom = (
    message.metadata as { custom?: { quote?: unknown } } | undefined
  )?.custom;
  const quote = custom?.quote as
    | { text?: unknown; messageId?: unknown }
    | undefined;
  if (!quote || typeof quote.text !== "string" || quote.text.trim() === "") {
    return undefined;
  }
  return {
    text: quote.text,
    ...(typeof quote.messageId === "string"
      ? { messageId: quote.messageId }
      : {}),
  };
};

export const buildPiSendInput = (
  message: AppendMessage,
  streamingBehavior: "followUp" | "steer" | undefined,
  /** 自动召回隐藏块（发送汇聚点预取，标题/路径 only） */
  autoHints?: string | null,
  /** 当前线程草稿里的划词注释（原文 + 可选评论） */
  annotations?: readonly ChatAnnotation[],
): PiSendMessageInput => {
  const parts = appendMessageParts(message);

  const textChunks: string[] = [];
  const attachments: PiImageContent[] = [];
  const files: PiInputFilePart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      textChunks.push(part.text);
    } else if (part.type === "image") {
      attachments.push(toImageContent(part.image));
    } else if (part.type === "file") {
      // Composer 附件（对话框直选的图片/文档等）：透传给客户端解析为
      // 协议附件（path/data 载荷），不再静默丢弃
      files.push({
        data: part.data,
        mimeType: part.mimeType,
        ...(part.filename ? { filename: part.filename } : {}),
      });
    }
  }

    // 引用（「询问」）：把引用文本以 Markdown 引用块前置进正文——模型因此看到
    // "针对哪段文字"的完整上下文；只要引用没有正文也照样发出（纯询问"这段是
    // 什么意思"）。投影侧按同一条约定还原成引用块渲染（splitLeadingQuoteBlock）
    const quote = appendMessageQuote(message);
    // 引用芯片发送处理：
    // - `:code[...]`（文件视图选区「引用到对话」）→ 展开成 `@path (lines N-M)`；
    // - `:file[...]` / `:folder[...]`（文件树「添加到对话」）→ **芯片原样保留**
    //   （用户气泡显示文件/文件夹芯片）；路径细节写进 `[[workspace-refs]]`
    //   隐藏块给模型，展示层剥离。
    // - `:comment[...]`（代码评论）→ **芯片原样保留**（消息气泡渲染成评论卡片，
    //   编辑重发拿回芯片）；完整评论/选区写进正文末尾的 `[[code-comments]]`
    //   隐藏块——模型按块里的 File/Lines/Comment 理解，展示层剥离该块。
    // - `:library[...]`（资料库「引用到对话」）→ **芯片原样保留**（用户气泡渲染
    //   成芯片，而不是展开后的绝对路径）；路径/正文放进正文末尾的隐藏块：
    //   - `[[library-refs]]`：每条引用的 rel + 绝对路径（+ 行号），缺失的标
    //     「已删除」——模型按此用文件工具读取，绝不发死路径；
    //   - `[[library-notes]]`：小笔记（≤16KB）正文内联，模型无需再 read。
    //   两个隐藏块展示层剥离（splitPromptNotices / messageProjection），编辑
    //   重发拿到的仍是芯片。小笔记正文在发送汇聚点前已由
    //   prefetchLibraryNoteBodies 预取进缓存。
    const inlineNoteBlocks: string[] = [];
    // :command 芯片**不在这里展开**：消息以芯片原文落盘/展示（气泡渲染成高亮
    // 芯片、编辑重发拿回芯片），/name 还原与模板展开在 sidecar 请求时完成
    // （transformContext → expandUserCommandMessages）
    const userText = textChunks
      .map((chunk) => expandCommitDirectives(expandCodeDirectives(chunk)))
      .join("\n\n");
    const refsLines = buildLibraryContext(userText, (block) =>
      inlineNoteBlocks.push(block),
    );
    // 隐藏块用随机边界：笔记正文里写了 `[[/library-notes]]` 也不会提前截断
    const boundary = Math.random().toString(36).slice(2, 10);
    const contextBlocks: string[] = [];
    if (refsLines) {
      contextBlocks.push(
        `[[library-refs:${boundary}]]\n${refsLines}\n[[/library-refs:${boundary}]]`,
      );
    }
    // 代码评论：芯片留在正文里（展示/编辑），完整正文与选区进隐藏块；
    // store 丢失时按芯片 label 还原最小引用，绝不把内部 token 发给模型。
    const codeCommentsBlock = buildCodeCommentsBlockForText(
      userText,
      getCodeComment,
    );
    if (codeCommentsBlock) contextBlocks.push(codeCommentsBlock);
    // 划词注释（划词 → 添加注释）：原文 + 评论写进隐藏块，模型据此理解
    // 用户在针对哪段话提要求；展示层还原成注释卡片，不进正文气泡
    if (annotations && annotations.length > 0) {
      contextBlocks.push(buildChatAnnotationsBlock(annotations));
    }
    // 工作区文件/文件夹：芯片留在正文（气泡显示芯片），路径细节进隐藏块
    const workspaceRefsBlock = buildWorkspaceContextBlock(userText);
    if (workspaceRefsBlock) contextBlocks.push(workspaceRefsBlock);
    // 收件箱事项芯片（「交给 Agent」）：上下文快照进隐藏块，见 inbox-reference
    const inboxBlock = buildInboxContextBlock(userText, boundary);
    if (inboxBlock) contextBlocks.push(inboxBlock);
    if (inlineNoteBlocks.length > 0) {
      contextBlocks.push(
        `[[library-notes:${boundary}]]\n${inlineNoteBlocks.join("\n")}\n[[/library-notes:${boundary}]]`,
      );
    }
    // 自动召回：模型没主动 kb_search 时的保底线索（只有标题/rel，正文仍需
    // kb_read）。放在显式引用之后，避免把用户点选的引用淹没。
    if (autoHints) contextBlocks.push(autoHints);
    const userTextWithNotes =
      contextBlocks.length > 0
        ? `${userText}\n\n${contextBlocks.join("\n\n")}`
        : userText;
    const content = quote
      ? userTextWithNotes
        ? `${quoteToMarkdownBlock(quote.text)}\n\n${userTextWithNotes}`
        : quoteToMarkdownBlock(quote.text)
      : userTextWithNotes;

  return {
    content,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(streamingBehavior ? { streamingBehavior } : {}),
  };
};

/** 从 append 消息的 runConfig 读取用户声明的车道意图（单一解析点：
 *  ThreadController 与 usePiRuntime 队列适配器共用）。空正文仅划词注释的
 *  排队发送靠它在运行中显式声明 followUp（thread.append 无法带 steer 字段）。 */
export const readSteeringIntent = (
  message: AppendMessage,
): "followUp" | "steer" | undefined => {
  const intent = message.runConfig?.custom?.["streamingBehavior"];
  return intent === "followUp" || intent === "steer" ? intent : undefined;
};

// 改动（稳定消息 id）：乐观消息自带自生成 __optimisticId——此前按下标拿 id，
// 与快照尾部真实 user 行撞号会被外部 store"重复 id 保留最后"吞掉一条
//（发送时"闪一下消失"）；自生成号段与转录 seq 永不碰撞。
const optimisticUserMessageFromInput = (
  input: PiSendMessageInput,
  optimisticId: string,
): PiAgentMessage => ({
  role: "user",
  content:
    input.attachments && input.attachments.length > 0
      ? [{ type: "text", text: input.content }, ...input.attachments]
      : input.content,
  timestamp: Date.now(),
  __optimisticId: optimisticId,
});

/** 重发用：把投影出的 user 消息还原为 AppendMessage。图片与文档都投在
 * message.attachments（气泡外附件卡），重发时从 attachments 的 content 里
 * 还原回 image（data URL）/ file（文档原路径）parts——文档行本身已被投影
 * 门禁从正文剥离，必须靠 file part 还原，否则重发会丢掉文档附件。 */
const appendMessageFromUserProjection = (
  message: ThreadMessageLike,
): AppendMessage => {
  // AppendMessage["content"] 是 readonly 联合，不能直接 push——先收集到
  // 显式可写的 part 联合，再整体赋值（结构上可赋给 readonly 成员）。
  type ResendPart =
    | { type: "text"; text: string }
    | { type: "image"; image: string }
    | { type: "file"; data: string; mimeType: string; filename?: string };
  const parts: ResendPart[] = [];
  if (typeof message.content === "string") {
    parts.push({ type: "text", text: message.content });
  } else {
    for (const part of message.content) {
      if (part.type === "text") {
        parts.push({ type: "text", text: part.text });
      } else if (part.type === "image") {
        parts.push({ type: "image", image: part.image });
      }
    }
  }
  for (const attachment of message.attachments ?? []) {
    for (const part of attachment.content) {
      if (part.type === "image") {
        parts.push({ type: "image", image: part.image });
      } else if (
        part.type === "file" &&
        part.mimeType.startsWith("image/")
      ) {
        parts.push({ type: "image", image: part.data });
      } else if (part.type === "file") {
        parts.push({
          type: "file",
          data: part.data,
          mimeType: part.mimeType,
          ...(part.filename ? { filename: part.filename } : {}),
        });
      }
    }
  }
  // 本版本 AppendMessage 必填 createdAt/metadata（含 custom）与
  // parentId/sourceId/runConfig；重发链路只消费 role/content
  // （buildPiSendInput），其余补占位值即可。
  // 引用随 metadata 一起带回：投影把引用还原成 metadata.custom.quote（正文里
  // 已剥掉引用块），重发/编辑若丢掉它，重发的 prompt 就少了引用文本
  const carriedQuote = (
    message.metadata as { custom?: { quote?: unknown } } | undefined
  )?.custom?.quote;
  return {
    role: "user",
    content: parts,
    createdAt: new Date(),
    metadata: { custom: carriedQuote ? { quote: carriedQuote } : {} },
    parentId: null,
    sourceId: null,
    runConfig: undefined,
  };
};

/** Text-only reconcile key: the echoed transcript message may carry extra
 *  fields (e.g. enriched image content), so structural equality is too strict —
 *  the prompt text is the stable part. */
const userContentKey = (message: PiAgentMessage): string | null => {
  if (message.role !== "user") return null;
  const content = message.content;
  if (typeof content === "string") return stripLeadingSentinels(content);
  if (!Array.isArray(content)) return null;
  return stripLeadingSentinels(
    (content as readonly { type: string; text?: string }[])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n"),
  );
};

/** 用户行开头的系统哨兵块（[[queued-steer]] / [[auto-continue]] / [[goal-…]] 等）：
 *  传输层语义，不属于用户文本。回显比对必须先剥掉——否则并入回显（带前缀）
 *  永远匹配不上无前缀的乐观镜像，气泡永久重复滞留。哨兵块只剥开头；用户自己
 *  正文里出现的同形文本在回显侧原样保留（镜像侧同样处理，两侧口径一致）。 */
const LEADING_SENTINEL_BLOCKS = /^(?:\[\[[^\]\n]{1,80}\]\][ \t]*)+/;
const stripLeadingSentinels = (text: string): string =>
  text.replace(LEADING_SENTINEL_BLOCKS, "").trimStart();

/** 当前状态里的 user 行数。起跑上屏的回显确认以「发送时的条数」为基线，
 *  而不是数组下标——快照应答可能先到并替换消息数组，下标会漂移。 */
const countUserMessages = (messages: readonly PiAgentMessage[]): number =>
  messages.reduce(
    (count, message) => count + (message.role === "user" ? 1 : 0),
    0,
  );

/** 当前状态里的最大 __seq（无 seq 的窗口/合成行为 null）。回显确认用它做
 *  更强基线：尾窗分页（tail=48）下快照会滑窗，发送前的老 user 行可能被
 *  滑出窗口、新回的 echo seq 更大——只数「基线之后第几条 user 行」会把
 *  echo 错判成第 1 条（≤ baseUserMessages）永远确认不了，乐观镜像滞留成
 *  气泡下方多出来的那条「用户消息」。 */
const maxTranscriptSeqOf = (
  messages: readonly PiAgentMessage[],
): number | null => {
  let max: number | null = null;
  for (const message of messages) {
    const seq = (message as { __seq?: unknown }).__seq;
    if (typeof seq === "number" && (max === null || seq > max)) max = seq;
  }
  return max;
};

/** 基线之后新增的 user 行里是否有本条的落盘回显。前缀匹配保留：附件被拒收
 *  时落盘文本会多出说明行（与 reconcile 原口径一致）。纯图/纯文档消息的
 *  文本键为空：纯图回显无文本；纯文档（或被拒收的附件）回显是 sidecar 追加
 *  的「[用户附件：…]」说明行。`[[auto-continue]]` 等系统 user 行用双括号
 *  哨兵，必须排除——它们也占 user 行，但不是本条回显。 */
export const hasNewUserEcho = (
  messages: readonly PiAgentMessage[],
  baseUserMessages: number,
  optimistic: PiAgentMessage,
  baseMaxSeq: number | null = null,
): boolean => {
  const key = userContentKey(optimistic);
  if (key === null) return false;
  const isEcho = (message: PiAgentMessage): boolean => {
    if (key.length === 0) {
      const echoed = (userContentKey(message) ?? "").trimStart();
      return (
        echoed === "" ||
        (echoed.startsWith("[") && !echoed.startsWith("[["))
      );
    }
    const echoed = userContentKey(message);
    return echoed === key || echoed?.startsWith(key) === true;
  };
  // 主判据：seq 越过发送时的最大 seq（窗口滑走也不影响）
  if (baseMaxSeq !== null) {
    for (const message of messages) {
      if (message.role !== "user") continue;
      const seq = (message as { __seq?: unknown }).__seq;
      if (typeof seq !== "number" || seq <= baseMaxSeq) continue;
      if (isEcho(message)) return true;
    }
  }
  // 兼容判据（无 seq 的行/旧快照）：基线之后第几条 user 行。有 seq 基线的
  // 情况下带 seq 的行已由主判据按上界判定，这里跳过它们——否则基线之前
  // 同文的旧消息会被误认成本次 echo
  let seen = 0;
  for (const message of messages) {
    if (message.role !== "user") continue;
    const seq = (message as { __seq?: unknown }).__seq;
    if (typeof seq === "number" && baseMaxSeq !== null) continue;
    seen += 1;
    if (seen <= baseUserMessages) continue;
    if (isEcho(message)) return true;
  }
  return false;
};

type OptimisticUserMessage = {
  message: PiAgentMessage;
  baseMessageCount: number;
  /** 起跑上屏的镜像：发送时状态里的 user 行数（回显确认基线，见 hasNewUserEcho） */
  baseUserMessages?: number;
  /** 起跑上屏的镜像：发送时窗口内最大 __seq（回显确认的滑窗免疫基线） */
  baseMaxSeq?: number | null;
  /** 起跑上屏的镜像对应的 prompt reqId（onPromptEnd 兜底清理用）；重发路径
   *  的即时镜像没有 reqId，仍只靠回显确认。 */
  requestId?: string;
};

/** 终结帧后乐观镜像的清理宽限。终帧（finish/error）先于强制快照派发，而
 *  Stop 期间立即落盘的用户行只能随快照回来；若终帧同步撤镜像，用户会先看到
 *  自己刚发的消息消失、稍后快照回来再重新出现。留一个短窗口让回显/快照接管，
 *  超时仍无回显才按失败清理。 */
const PENDING_PROMPT_FINISH_GRACE_MS = 800;

/** 长文本流式降帧阈值：正文超过 8KB 后投影/通知从 rAF(~16ms) 降到 ~30fps，
 *  避免每个 delta 都重解析整段 Markdown 把长会话切线程/滚动卡成百毫秒长任务。
 *  刻意只保留这一档：再往下压到 20fps/12.5fps 会让长回答的流式肉眼可见地
 *  变卡顿（用户直接感知的体验损失），而实测长任务峰值并不在稳态流式上。 */
const STREAM_THROTTLE_TEXT_BYTES = 8 * 1024;
const STREAM_THROTTLE_INTERVAL_MS = 32;

const markStateRunning = (state: PiThreadState): PiThreadState => {
  if (state.runStatus === "running" && state.metadata.status === "running") {
    return state;
  }
  return {
    ...state,
    runStatus: "running",
    lastError: undefined,
    metadata:
      state.metadata.status === "running"
        ? state.metadata
        : { ...state.metadata, status: "running" },
  };
};

export class PiThreadController implements PiThreadControllerLike {
  private state: PiThreadState;
  private stateSnapshot: PiThreadState;
  private projectedMessages: readonly ThreadMessageLike[] = [];
  /** 无 React 消费者的后台 controller（切走后 30s 断开宽限期、团队后台会话）
   *  不再每帧重投影：消息事件只置脏，等重新挂载时按需补算一次。 */
  private projectionDirty = false;
  /** 增量投影的续算锚点（见 messageProjection 的 PiProjectionCache）：流式期间
   *  每帧只重投影真正变过的尾部，而不是整份转录。一线程一份，不跨线程共享。 */
  private readonly projectionCache = createPiProjectionCache();
  private messageRepository = ExportedMessageRepository.fromArray([]);
  /** 投影消息 → 已转换的运行时消息，按对象身份记忆。
   *
   *  为什么必须做：`ExportedMessageRepository.fromArray` 会对**每一条**消息重跑
   *  `fromThreadMessageLike`，而后者给每个 tool-call part 造新对象、给 content 造
   *  新数组——流式期间每帧全量跑一遍，代价是 O(全部消息 × 全部 part)，并且**摧毁
   *  对象身份**：上层所有按身份做的缓存（框架自己的 thread-message-client、面板的
   *  文件索引、getTurnParts…）统统失效。实测（真机日志）：消息 <10 时卡顿 0.09
   *  次/窗口，消息 ≥50 时 3.62 次/窗口、最差 2.7fps。
   *
   *  单条转换仍走框架自己的 fromArray（只喂一条），这样 status 的兜底口径与原来
   *  完全一致，不用重实现它内部未导出的 getRepositoryContentAutoStatus。 */
  private readonly runtimeMessageCache = new WeakMap<
    ThreadMessageLike,
    ThreadMessage
  >();
  private version = 0;
  private readonly allListeners = new Set<() => void>();
  private readonly metadataListeners = new Set<() => void>();
  private readonly messageListeners = new Set<() => void>();
  private connectionRetainers = 0;
  private readonly optimisticUserMessages: OptimisticUserMessage[] = [];
  /** sidecar 换代腰斩的在跑轮：快照里没有可回显的回复行，置位后投影在
   *  「末尾是 user 行、轮已空闲、无乐观消息」时补一条合成的 aborted 空回复，
   *  「回复已被你终止」占位才有落点；新一轮回复落定后条件自然不再成立。 */
  private interruptedByRestart = false;
  /** 已发出、尚未起跑的 prompt：reqId → 该条的用户消息。起跑帧（start）到
   *  才推入 optimisticUserMessages 上屏——压缩/会话准备期间先把消息画出来，
   *  不用等 agent.prompt 的回显（轮前压缩可能几十秒）。同一 reqId 的终结帧
   *  （finish/error）负责把从未回显的镜像撤掉。 */
  private readonly pendingPromptMessages = new Map<
    string,
    {
      message: PiAgentMessage;
      revealed: boolean;
      /** 发送时状态里的 user 行数：起跑前快照若已带回回显，据此避免重复上屏 */
      baseUserMessages: number;
      /** 发送时窗口内最大 __seq：窗口滑走后仍能认出回显行（见 hasNewUserEcho） */
      baseMaxSeq: number | null;
      /** 本次发送登记的锚点基线：失败清理时只清自己那一条，不误清更新的发送 */
      baselineLastUserId: string | null;
      /** followUp 排队发送：发送时先不 arm，等 start 帧/气泡上屏再 arm——
       *  队列可能等几分钟，62s 看门狗会把还没起跑的意图提前过期掉。 */
      queued: boolean;
    }
  >();
  /** finish 后等待回显接管的宽限清理计时器（见 PENDING_PROMPT_FINISH_GRACE_MS） */
  private readonly pendingPromptFinishTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private unsubscribeFromEvents: (() => void) | null = null;
  /** 并入请求的本地尝试序号：同一 requestId 回队后再次并入时，旧 RPC 的
   *  完成/失败回调不能清理或推进新尝试的等待行。 */
  private steerDeliveryAttemptSeq = 0;
  private readonly steerDeliveryAttempts = new Map<string, number>();
  /** 传输结果不确定（超时/断线）时合并触发一次目标会话快照对账。 */
  private steerDeliveryReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  /** prompt 起跑通知退订（见 ensureEventSubscription / dropLocalQueueEntry） */
  private unsubscribeFromPromptStart: (() => void) | null = null;
  /** prompt 终结通知退订（见 ensureEventSubscription / finishPendingPrompt） */
  private unsubscribeFromPromptEnd: (() => void) | null = null;
  private eventSubscriptionGeneration = 0;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** 停止对账看门狗（armStopReconcile）：abort 后 runStatus 迟迟不翻 idle 时
   *  拉快照对账——sidecar 换代后 agent_end 永远不会来，这是唯一归位出口 */
  private stopReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private stopReconcileCycles = 0;
  private loadPromise: Promise<void> | null = null;
  /** 更早历史是否已全部加载过（loadOlderHistory 拿到 hasMore=false 后置位）：
   *  后续尾窗快照的 hasMore 仍按服务端「本窗之前有行」返回 true，这里覆盖成
   *  false，避免已加载完整历史后上翻按钮再次出现/重复拉旧页。 */
  private historyComplete = false;
  /** 最近一次 load() 是否失败：失败时 loadState 仍回 loaded（带 lastError），
   *  单独记一位避免 usePiRuntime 把失败态当缓存命中而不再重试。 */
  private lastLoadFailed = false;
  private messageFlushScheduled = false;
  /** 改动（稳定消息 id）：乐观用户消息的自生成 id 序号（`pi-optimistic:${n}`）。 */
  private optimisticUserSeq = 0;
  /** Fallback sequence for snapshots without a supervisor-provided sequence. */
  private readonly localSnapshotSeq = 0;

  private readonly client: PiClient;
  private readonly threadId: string;
  /** 本线程已自动提示过的资料库 rel：同一条笔记不重复注入隐藏块 */
  private readonly autoHintedRels = new Set<string>();
  private readonly options: {
    scheduleNotify?: PiNotificationScheduler;
    /** 停止对账看门狗的节奏/轮数（测试注入用；缺省走模块常量） */
    stopReconcileDelayMs?: number;
    stopReconcileMaxCycles?: number;
  };

  constructor(
    client: PiClient,
    threadId: string,
    options: {
      scheduleNotify?: PiNotificationScheduler;
      stopReconcileDelayMs?: number;
      stopReconcileMaxCycles?: number;
    } = {},
  ) {
    this.client = client;
    this.threadId = threadId;
    this.options = options;
    this.state = createPiThreadState(threadId);
    this.stateSnapshot = this.state;
  }

  public getState() {
    return this.state;
  }

  public getStateSnapshot() {
    return this.stateSnapshot;
  }

  public getProjectedMessages() {
    this.ensureProjectedFresh();
    return this.projectedMessages;
  }

  public getMessageRepository() {
    this.ensureProjectedFresh();
    return this.messageRepository;
  }

  /** 后台挂起的投影在首次读取（重新挂载/测试）时补算；读者会拿到最新结果。 */
  private ensureProjectedFresh() {
    if (!this.projectionDirty) return;
    this.recomputeProjectedMessagesAndNotify(false);
  }

  public getVersion() {
    return this.version;
  }

  public isLive(): boolean {
    return this.unsubscribeFromEvents !== null;
  }

  public loadFailed(): boolean {
    return this.lastLoadFailed;
  }

  public connect(options?: { includeSnapshot?: boolean }) {
    this.connectionRetainers += 1;
    // 默认仍在（重新）订阅时播种权威快照（直接调用方契约 / 运行态分叉自愈）。
    // usePiThreadStore 负责调度 load() 的快照时机，因此传 includeSnapshot:false，
    // 避免每次切会话同时触发 load() + 订阅播种两份整份快照/两次 JSON.parse。
    this.ensureEventSubscription({
      includeSnapshot: options?.includeSnapshot !== false,
    });
    return () => {
      this.connectionRetainers = Math.max(0, this.connectionRetainers - 1);
      this.maybeDisconnectFromEvents();
    };
  }

  public subscribe(listener: () => void) {
    this.allListeners.add(listener);
    return () => {
      this.allListeners.delete(listener);
      this.maybeDisconnectFromEvents();
    };
  }

  public subscribeMetadata(listener: () => void) {
    this.metadataListeners.add(listener);
    return () => {
      this.metadataListeners.delete(listener);
      this.maybeDisconnectFromEvents();
    };
  }

  public subscribeMessages(listener: () => void) {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
      this.maybeDisconnectFromEvents();
    };
  }

  public dispose() {
    // React StrictMode can detach then resubscribe the same controller.
    this.clearDisconnectTimer();
    if (this.stopReconcileTimer) {
      clearTimeout(this.stopReconcileTimer);
      this.stopReconcileTimer = null;
    }
    if (this.steerDeliveryReconcileTimer) {
      clearTimeout(this.steerDeliveryReconcileTimer);
      this.steerDeliveryReconcileTimer = null;
    }
    this.steerDeliveryAttempts.clear();
    this.allListeners.clear();
    this.metadataListeners.clear();
    this.messageListeners.clear();
    this.pendingPromptMessages.clear();
    this.clearPendingPromptFinishTimers();
    this.disconnectFromEvents();
  }

  private clearPendingPromptFinishTimers() {
    for (const timer of this.pendingPromptFinishTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingPromptFinishTimers.clear();
  }

  /** 是否有消费者（挂载中的 runtime / 连接保留期）：控制器缓存 LRU 淘汰前
   *  判用——正在被看的会话永不淘汰；后台跑 turn 的会话被摘除后，回合结果
   *  仍由 sidecar 落库 + pi-running 全局事件提醒兜底，切回时新控制器从快照
   *  重建（含在飞 partial 基底），不丢内容。 */
  public isInUse(): boolean {
    return this.hasConsumers();
  }

  private ensureEventSubscription(options?: { includeSnapshot?: boolean }) {
    this.clearDisconnectTimer();
    if (this.unsubscribeFromEvents) return;
    const generation = ++this.eventSubscriptionGeneration;
    this.unsubscribeFromEvents = this.client.subscribe(
      this.threadId,
      (event: PiClientEvent) => {
        if (generation !== this.eventSubscriptionGeneration) return;
        if (event.threadId !== this.threadId) return;
        this.dispatch(event);
      },
      options,
    );
    // prompt 起跑对账（见 dropLocalQueueEntry）：客户端无此面（旧实现）时跳过
    this.unsubscribeFromPromptStart =
      this.client.onPromptStart?.(this.threadId, (requestId) => {
        if (generation !== this.eventSubscriptionGeneration) return;
        this.dropLocalQueueEntry(requestId);
        // 起跑即上屏：轮前压缩发生在 agent.prompt 之前，回显要等压缩结束，
        // 期间消息流里既没有气泡也没有等待行（见 revealPendingUserMessage）
        this.revealPendingUserMessage(requestId);
      }) ?? null;
    // prompt 终结（finish/error）：撤掉起跑后始终没等到回显的镜像
    this.unsubscribeFromPromptEnd =
      this.client.onPromptEnd?.(this.threadId, (requestId) => {
        if (generation !== this.eventSubscriptionGeneration) return;
        this.finishPendingPrompt(requestId);
        this.finishSteerDelivery(requestId);
      }) ?? null;
  }

  private disconnectFromEvents() {
    if (
      !this.unsubscribeFromEvents &&
      !this.unsubscribeFromPromptStart &&
      !this.unsubscribeFromPromptEnd
    ) {
      return;
    }
    // 先取出再清空：此前直接先置 null 再没调用，client 的订阅回调从未退订，
    // 每次切会话/淘汰控制器都会把整份控制器和快照钉在 client listeners 里
    const unsubscribeEvents = this.unsubscribeFromEvents;
    this.unsubscribeFromEvents = null;
    unsubscribeEvents?.();
    this.unsubscribeFromPromptStart?.();
    this.unsubscribeFromPromptStart = null;
    this.unsubscribeFromPromptEnd?.();
    this.unsubscribeFromPromptEnd = null;
    this.eventSubscriptionGeneration += 1;
  }

  private hasConsumers(): boolean {
    return (
      this.connectionRetainers > 0 ||
      this.allListeners.size > 0 ||
      this.metadataListeners.size > 0 ||
      this.messageListeners.size > 0
    );
  }

  private maybeDisconnectFromEvents() {
    if (this.hasConsumers()) return;
    if (this.disconnectTimer) return;
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null;
      if (this.hasConsumers()) return;
      this.disconnectFromEvents();
    }, 30_000);
  }

  private clearDisconnectTimer() {
    if (!this.disconnectTimer) return;
    clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
  }

  public async load(force = false) {
    if (this.loadPromise && !force) return this.loadPromise;

    // 冷读已完成的会话（切回/重挂触发）不再回写 loadState：每次回写都会
    // 「发布 → 全量通知」，而 store 每次提交都会 notifySubscribers；在挂载抖动
    // （控制器重建等）下这会放大成 forceStoreRerender → commit → notify 的
    // 同步嵌套自环（Maximum update depth exceeded / 界面卡死）。后台刷新照旧
    // 取快照；首次加载（pending）与强制刷新（refresh()）保持原 loading 语义。
    if (force || this.state.loadState !== "loaded") {
      this.setState({ ...this.state, loadState: "loading" });
    }
    const sequenceAtStart = this.state.lastSeq;

    // 冷开/刷新都取尾窗（服务端按轮首对齐）；用户可用 localStorage 开关退回
    // 全量。旧端不认识 tail 会忽略并按全量返回，hasMore=false 自然全量。
    const pagingOff =
      typeof localStorage !== "undefined" &&
      localStorage.getItem("kova.historyPaging") === "off";
    const request = this.client
      .getThread(this.threadId, pagingOff ? undefined : { tail: HISTORY_PAGE_SIZE })
      .then((snapshot: PiThreadSnapshot) => {
        if (this.loadPromise !== request) return;
        if (snapshot.hasMore === false && !snapshot.incremental) {
          this.historyComplete = true;
        }
        this.applySnapshot(snapshot, sequenceAtStart);
      })
      .catch((error: unknown) => {
        if (this.loadPromise !== request) throw error;
        this.lastLoadFailed = true;
        this.setState({
          ...this.state,
          loadState: "loaded",
          lastError: errorText(error),
        });
        throw error;
      })
      .finally(() => {
        if (this.loadPromise === request) this.loadPromise = null;
      });

    this.loadPromise = request;
    return request;
  }

  public refresh() {
    return this.load(true);
  }

  private refreshInBackground() {
    if (this.loadPromise) return; // a load is already in flight; avoid storms
    void this.refresh().catch(() => {
      // load() already records the error on state.
    });
  }
  /** 上翻一页更早历史（服务端分页）：状态里只保留当前尾窗 + 已加载旧页，
   *  投影输入 = olderMessages + messages。读取首条带 seq 的消息作游标；
   *  旧端没有 getThreadPage 时退回一次全量刷新。 */
  public async loadOlderHistory(): Promise<void> {
    if (this.state.historyLoading || !this.state.historyHasMore) return;
    let firstSeq: number | undefined;
    // 游标 = 当前已加载的最早一行（已上翻过旧页时在 olderMessages 里）
    for (const message of [...this.state.olderMessages, ...this.state.messages]) {
      const seq = (message as { __seq?: unknown }).__seq;
      if (typeof seq === "number") {
        firstSeq = seq;
        break;
      }
    }
    if (firstSeq === undefined) {
      this.setState({ ...this.state, historyHasMore: false });
      return;
    }
    if (!this.client.getThreadPage) {
      try {
        await this.load(true);
      } catch {
        return;
      }
      this.historyComplete = true;
      this.setState({ ...this.state, historyHasMore: false });
      return;
    }
    this.setState({ ...this.state, historyLoading: true });
    try {
      const page = await this.client.getThreadPage(this.threadId, {
        beforeSeq: firstSeq,
        tail: HISTORY_PAGE_SIZE,
      });
      const hasMore = page.hasMore ?? false;
      if (!hasMore) this.historyComplete = true;
      const next = prependOlderHistory(this.state, page.messages, hasMore);
      this.setState({ ...next, historyLoading: false });
      // olderMessages 改变投影输入：重算并通知消息订阅者（滚动锚点由
      // message-window 在调用前记录高度、提交后补偿）
      this.recomputeProjectedMessagesAndNotify();
    } catch (error) {
      this.setState({
        ...this.state,
        historyLoading: false,
        lastError: errorText(error),
      });
      throw error;
    }
  }

  public async sendMessage(message: AppendMessage, options?: PiSendOptions) {
    return this.sendUserAppend(message, options, this.state.messages.length);
  }

  /** sendMessage 本体；baseMessageCount 是乐观镜像回显去重的匹配下界
   *  （reconcileOptimisticUserMessages 只扫 .slice(下界)）。普通发送取当前
   *  转录长度——回显只会追加在其后；重发路径（截断后）必须传 0 全文匹配：
   *  压入镜像时在飞数组还是截断前长度，随后截断快照把数组收缩，服务端
   *  回显落点低于旧下界，界匹配永远确认不了镜像 → 用户气泡永久重复
   * （带图重新生成必现：大帧让「快照先落、回显后到」占主导）。截断已把
   *  可能同文的旧尾部从服务端删掉，全文匹配安全——撞键只剩更早轮巧合
   *  同文，提前摘除镜像无碍，真回显随 agent_start 同批帧即刻落位。
   *
   *  bypassQueueLane：接力泵直发重发（queueResend）走这里——弹出项的排队
   *  归属已由 sidecar 定论，控制器不能再按本地残留队列把它误判进排队分支
   *  （旧实现只绕开 composer 车道，isQueuedSend 仍会压出 pending 幽灵）。 */
  private async sendUserAppend(
    message: AppendMessage,
    options: PiSendOptions | undefined,
    baseMessageCount: number,
    optimisticMirror = false,
    bypassQueueLane = false,
    /** 重发/编辑：与乐观气泡同一提交丢掉 seq >= beforeSeq 的旧行（见调用点） */
    truncateBeforeSeq?: number,
  ) {
    if (message.role !== "user") {
      throw new Error("Pi only supports sending user messages");
    }

    // 排队判定必须与 sidecar shouldQueue（busyThreads || 队列非空）同口径：
    // agent_end 之后 turn 仍占线的窗口（委派收敛、轮间压缩、收尾 finally）里
    // runStatus 已翻 idle，但 sidecar 会照常入队。此时若走普通发送分支会压入
    // 乐观气泡，回显又排在队列里 → 气泡与队列条并存（"排队消息提前渲染"）
    const isQueuedSend = !bypassQueueLane && this.willQueueSend();
    const behavior =
      options?.streamingBehavior ??
      readSteeringIntent(message) ??
      (isQueuedSend ? "followUp" : undefined);

    // 资料库小笔记正文预取（≤16KB，发送汇聚点覆盖普通/排队/重发全路径）：
    // 命中的笔记随 prompt 内联，模型免一次 read；读取失败/超限保持路径引用。
    // 自动召回与正文预取共用同一份 parts，避免重复拆 message。
    // autoHintedRels：本线程已提示过的笔记不重复注入（长会话降噪）。
    const sendParts = appendMessageParts(message);
    // 评论芯片随消息发出后，清掉行下待发送卡片（失败分支不清，保留草稿）
    const commentIds = sendParts.flatMap((part) =>
      part.type === "text" ? collectCodeCommentIds(part.text) : [],
    );
    // 划词注释：草稿存在按线程键控的 store 里（不在 AppendMessage 里）；发送
    // 汇聚点读出来并入隐藏块，成功后清草稿与高亮。内部注入（后台任务报告等）
    // 不携带用户草稿注释。
    const annotationKey = piStoreKeyForThread(this.threadId);
    const draftAnnotations = options?.internal
      ? []
      : listChatAnnotations(annotationKey);
    const annotationIds = draftAnnotations.map((entry) => entry.id);
    // 自动召回的工作空间优先：会话有项目 cwd 时，命中 `项目/<目录名>/` 的
    // 笔记稳定提前（与 @ 选择器同规则；无目录任务不 boost）
    const sessionCwd = piSessionCwdMap.get(this.threadId);
    const hintPromise = isLibraryAutoRecallEnabled()
      ? prefetchLibraryAutoHints(sendParts, {
          excludeRels: this.autoHintedRels,
          preferPrefix: sessionCwd
            ? `${projectFolderFor(sessionCwd)}/`
            : undefined,
        })
      : Promise.resolve(null);
    const [hintResult] = await Promise.all([
      hintPromise,
      prefetchLibraryNoteBodies(sendParts),
    ]);
    for (const rel of hintResult?.rels ?? []) this.autoHintedRels.add(rel);
    const built = buildPiSendInput(
      message,
      behavior,
      hintResult?.block ?? null,
      draftAnnotations,
    );
    // 所有发送都带预生成 id：排队条目 id 与协议 reqId 同值（逐项操作按它命
    // 中服务端），起跑/终结通知也按它找回本条消息（见 pendingPromptMessages）
    const requestId = options?.requestId ?? this.newQueueRequestId();
    const input: PiSendMessageInput = {
      ...built,
      requestId,
      // 后台任务报告重放：internal 必须随消息骨架带下去，否则报告轮会被当成
      // 用户发言走 goal/library/标题路径（哨兵只能隐藏气泡，挡不住这些副作用）
      ...(options?.internal ? { internal: true } : {}),
      ...(options?.source ? { source: options.source } : {}),
    };
    this.ensureEventSubscription({ includeSnapshot: false });

    // 起跑上屏的登记口径：steer 并入语义本就「无感」（有并入徽标/回显承担
    // 反馈），截断重发已有即时镜像——两者都不再压第二份。其余（普通直发、
    // followUp 排队、接力泵重发）登记，等 start 帧到再上屏。
    // 纯文档消息（无文本、无图片）不登记：文档不在乐观消息的投影里（附件卡
    // 只认 image part），压出来会是一个空气泡；等回显的「[用户附件：…]」
    // 说明行更合适。
    const hasVisibleDraft =
      input.content.trim().length > 0 || (input.attachments?.length ?? 0) > 0;
    if (behavior !== "steer" && !optimisticMirror && hasVisibleDraft) {
      this.rememberPendingPrompt(requestId, input, isQueuedSend);
    }

    if (isQueuedSend) {
      try {
        const result = await this.sendQueued(input, behavior ?? "followUp");
        clearCodeComments(commentIds);
        clearChatAnnotations(annotationKey, annotationIds);
        return result;
      } catch (error) {
        // 入队失败（上限/传输异常）：本条不会起跑，撤掉待上屏登记；
        // 锚点意图按 requestId 只清本次登记，别误清同线程更新的一次发送
        this.pendingPromptMessages.delete(requestId);
        clearPromoteAnchor(this.threadId, { armId: requestId });
        throw error;
      }
    }

    // 普通发送不在发送瞬间压气泡（服务端可能仍排队，气泡与队列条会并存）；
    // 但也不能只等回显——轮前压缩发生在 agent.prompt 之前，回显可能被压缩
    // 推迟几十秒，期间消息流里什么都没有。起跑帧（start）是「这条真开跑了」
    // 的权威信号，由 revealPendingUserMessage 在该帧上屏；回显到达后由
    // reconcileOptimisticUserMessages 去重，终结帧再由 finishPendingPrompt 兜底。
    if (!optimisticMirror) {
      try {
        await this.client.sendMessage(this.threadId, input);
      } catch (error) {
        this.pendingPromptMessages.delete(requestId);
        clearPromoteAnchor(this.threadId, { armId: requestId });
        this.setState({ ...this.state, lastError: errorText(error) });
        throw error;
      }
      clearCodeComments(commentIds);
      clearChatAnnotations(annotationKey, annotationIds);
      return;
    }

    const optimistic = optimisticUserMessageFromInput(
      input,
      `pi-optimistic:${++this.optimisticUserSeq}`,
    );
    this.optimisticUserMessages.push({
      message: optimistic,
      baseMessageCount,
    });
    // 截断与镜像必须同一提交：先截断再压镜像会有一帧内容高度塌陷（旧回复
    // 消失了、新气泡/锚点垫片还没上），浏览器把 scrollTop 夹到新 max，下一帧
    // 垫片补回高度再滚回去——重发时那一下「上下一跳」就是这两帧造成的。
    const truncateRows = <T extends PiAgentMessage>(rows: readonly T[]): readonly T[] => {
      if (truncateBeforeSeq === undefined) return rows;
      // 截断点之后整段丢弃：无 seq 的合成行（model_change 分隔线）若位于
      // 截断点之后也要一并丢掉，不能只按 seq 过滤把它们留在旧页里。
      const kept: T[] = [];
      for (const m of rows) {
        const seq = (m as { __seq?: unknown }).__seq;
        if (typeof seq === "number" && seq >= truncateBeforeSeq) break;
        kept.push(m);
      }
      return kept.length === rows.length ? rows : kept;
    };
    const messages = truncateRows(this.state.messages);
    const olderMessages = truncateRows(this.state.olderMessages);
    this.setState(
      markStateRunning({ ...this.state, messages, olderMessages }),
    );
    this.recomputeProjectedMessagesAndNotify();

    try {
      await this.client.sendMessage(this.threadId, input);
    } catch (error) {
      const index = this.optimisticUserMessages.findIndex(
        (entry) => entry.message === optimistic,
      );
      if (index !== -1) this.optimisticUserMessages.splice(index, 1);
      this.recomputeProjectedMessagesAndNotify();
      // The optimistic `running` mark must not outlive the failed send; any
      // events from a run that did start will self-heal the status.
      this.setState({
        ...this.state,
        lastError: errorText(error),
        runStatus: "failed",
        metadata: { ...this.state.metadata, status: "failed" },
      });
      throw error;
    }
    clearCodeComments(commentIds);
    clearChatAnnotations(annotationKey, annotationIds);
  }

  /** 重新生成：core 传的 parentId 是「被重生成 assistant 的前一条消息 id」，
   *  即那条 user 消息本身；null = 首条消息无前驱锚点，从头重发。锚点位不是
   *  user（如连续 assistant、中间夹系统行）时向上回溯最近的 user 作截断重发点。 */
  public async reloadMessage(parentId: string | null) {
    const messages = this.getProjectedMessages();
    let target: (typeof messages)[number] | undefined;
    if (parentId != null) {
      const anchorIndex = messages.findIndex((m) => m.id === parentId);
      if (anchorIndex === -1)
        throw new Error(`message not found: ${parentId}`);
      for (let i = anchorIndex; i >= 0; i--) {
        if (messages[i].role === "user") {
          target = messages[i];
          break;
        }
      }
    } else {
      target = messages.find((m) => m.role === "user");
    }
    if (!target) throw new Error("no user message to reload");
    await this.resendAfterTruncate(
      target,
      appendMessageFromUserProjection(target),
    );
  }

  /** 编辑重发：core 在 onEdit 载荷里带被编辑消息的投影 id（sourceId），
   *  以它为截断点发送编辑后的完整 AppendMessage。 */
  public async editMessage(message: AppendMessage) {
    if (message.role !== "user") {
      throw new Error("Pi only supports editing user messages");
    }
    const sourceId = message.sourceId;
    if (typeof sourceId !== "string") {
      throw new Error("edited message has no source id");
    }
    const target = this.getProjectedMessages().find((m) => m.id === sourceId);
    if (!target) throw new Error(`message not found: ${sourceId}`);
    await this.resendAfterTruncate(target, message);
  }

  /** 截断 + 重发的共用漏斗：只认 `pi-msg:<seq>` 稳定 id（乐观镜像与
   *  下标回退 id 未落盘，无从截断）。截断成功后先后台刷一次快照收敛
   *  UI，再走 sendMessage 的正常发送语义（乐观镜像 + running 标记）。 */
  private async resendAfterTruncate(
    target: ThreadMessageLike,
    message: AppendMessage,
  ) {
    const match = /^pi-msg:(\d+)$/.exec(target.id ?? "");
    if (!match) {
      throw new Error("message is not persisted yet; cannot resend");
    }
    // 重生成/编辑重发：把投影消息里的评论 data part 回填进历史区。页面刷新
    // 后内存 store 为空，靠这一步才能让重发块保留完整评论正文（而不是只有
    // 芯片 label 里的 48 字预览）。
    for (const part of typeof target.content === "string" ? [] : target.content) {
      if (typeof part === "string" || part.type !== "data") continue;
      const dataPart = part as {
        name?: string;
        data?: { comments?: CodeCommentEntry[] };
      };
      if (dataPart.name !== "codeComments") continue;
      const comments = dataPart.data?.comments;
      if (comments && comments.length > 0) hydrateCodeComments(comments);
    }
    // 划词注释同理回填：重发生成的正文由 sendUserAppend 从 store 重新并入
    // 隐藏块，否则编辑重发会静默丢掉注释。
    const restoredAnnotations = chatAnnotationsFromContent(
      typeof target.content === "string" ? [] : target.content,
    );
    if (restoredAnnotations.length > 0) {
      addChatAnnotations(piStoreKeyForThread(this.threadId), restoredAnnotations);
    }
    await this.client.truncateToSeq(this.threadId, Number(match[1]));
    // 下界传 0（全文匹配）：见 sendUserAppend 头注——截断快照收缩在飞数组后，
    // 回显落点低于按下标取的界，重生成/编辑重发的乐观镜像会永久滞留成重复气泡。
    // 本地截断交给 sendUserAppend 与镜像同一次提交（避免中间一帧高度塌陷）。
    try {
      await this.sendUserAppend(message, undefined, 0, true, false, Number(match[1]));
    } finally {
      // 快照在镜像落位之后才拉：避免它在截断与气泡之间插入一次高度塌陷
      this.refreshInBackground();
    }
  }

  /** Mid-run sends land in Pi's queue, not the transcript (Pi appends the user
   * message only when the queue flushes), so the optimistic mirror goes into
   * `state.queue` — the thread stays clean and the queue UI shows it instantly.
   * The next real `queue_update` replaces the arrays wholesale and self-heals.
   *  steer 模式除外（见下）：并入无队列条目可镜像。
   *
   *  乐观条目的 id 用**真实 reqId**（控制器先生成、随 `input.requestId` 下发，
   *  客户端照用）：这样队列条的 ✕/并入/立即发送在任何时刻点下去 sidecar 都认得
   *  这条。此前用 `pending-<时间戳>` 临时 id，服务端查不到 → 撤销无效果，且当
   *  服务端其实没排队（空闲直接执行）时没有任何 queue_update 来清它，条目永远
   *  挂着（幽灵行 + 气泡并存）。附件随条目带上（协议形状）：队列条出缩略图，
   *  纯图消息不再是空行。 */
  private async sendQueued(
    input: PiSendMessageInput,
    behavior: "followUp" | "steer",
  ) {
    const mode = behavior === "steer" ? "steering" : "followUp";
    // steer（并入当前轮）跳过乐观写入：注入成功的队列快照从未变过，sidecar
    // 不会为它发 queue_update，写进 state.queue.steering 的条目没有事件来清
    // （悬挂条目还连带把 queueBusy 订阅保活拖住）；并入语义本就无感、不显示
    // 排队条。注入失败时 sidecar 落回真队列，条目以 followUp 形态随
    // queue_update 出现，无需本地镜像。
    if (mode === "steering") {
      const requestId = input.requestId ?? this.newQueueRequestId();
      const wireInput: PiSendMessageInput = { ...input, requestId };
      const attempt = this.beginLocalSteerDeliveryFromInput(requestId, wireInput);
      try {
        await this.client.sendMessage(this.threadId, wireInput);
        this.markLocalSteerAccepted(requestId, attempt);
      } catch (error) {
        if (isDefinitiveSteerRejection(error)) {
          this.removeSteerDelivery(requestId, attempt);
        } else {
          // 超时/断线：消息可能已被受理，保留等待行并对账
          this.scheduleSteerDeliveryReconcile();
        }
        this.setState({ ...this.state, lastError: errorText(error) });
        throw error;
      }
      return;
    }
    const requestId = input.requestId ?? this.newQueueRequestId();
    const wireInput: PiSendMessageInput = { ...input, requestId };
    const optimisticEntry: PiQueueEntry = {
      id: requestId,
      content: input.content,
      ...(input.attachments && input.attachments.length > 0
        ? {
            attachments: input.attachments.map((a, index) => ({
              name: `image-${index + 1}.${a.mimeType.split("/")[1] ?? "png"}`,
              mimeType: a.mimeType,
              data: a.data,
            })),
          }
        : {}),
    };
    const optimisticQueue = {
      ...this.state.queue,
      [mode]: [...this.state.queue[mode], optimisticEntry],
    };
    this.setState({ ...this.state, queue: optimisticQueue });

    try {
      await this.client.sendMessage(this.threadId, wireInput);
    } catch (error) {
      // Roll back only while our optimistic mirror is still exactly what we
      // set. Any queue write since — a `queue_update`, a snapshot on
      // (re)connect/refresh, a clear, or a sibling send — replaces the queue
      // object, and the entry is then no longer ours to match: removing the
      // stale entry is left to the authoritative writes instead.
      const reconciled = this.state.queue !== optimisticQueue;
      const entries = this.state.queue[mode];
      const index = reconciled
        ? -1
        : entries.findIndex((entry) => entry.id === requestId);
      this.setState({
        ...this.state,
        lastError: errorText(error),
        ...(index !== -1
          ? {
              queue: {
                ...this.state.queue,
                [mode]: entries.filter((_, i) => i !== index),
              },
            }
          : {}),
      });
      throw error;
    }
  }

  /** 此刻发送是否会进队列（与 sendUserAppend 的 isQueuedSend 同口径）：
   *  运行中/压缩中/重试中，或本地队列非空（含乐观条目）。runtime 层的新线程
   *  乐观气泡据此决定压不压——排队消息不进消息列表（设计文档 §3.3 R1）。 */
  public willQueueSend(): boolean {
    return (
      this.state.runStatus === "running" ||
      this.state.metadata.compactionActive === true ||
      this.state.metadata.retryActive === true ||
      this.state.queue.steering.length > 0 ||
      this.state.queue.followUp.length > 0
    );
  }

  /** 队列条目 id = 真实 reqId：控制器先生成（复用给乐观条目与协议帧），
   *  客户端 sendMessage 见 requestId 直接照用、不再自造。 */
  private newQueueRequestId(): string {
    const uuid =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return `pi-${uuid}`;
  }

  /** 本地并入等待行：请求已发出、尚未收到 sidecar accepted 时也要可见。
   *  状态挂在目标会话控制器上——请求在切到别的会话后才完成，也不会写错会话。
   *  返回本次尝试序号：异步完成/失败只能操作自己这次尝试。 */
  private setSteerDeliveries(next: readonly SteerDelivery[]) {
    this.setState({ ...this.state, steerDeliveries: next });
    // 等待行已被气泡/回队/终止接管后，清掉对应的本地尝试台账
    for (const id of this.steerDeliveryAttempts.keys()) {
      if (!next.some((delivery) => delivery.requestId === id)) {
        this.steerDeliveryAttempts.delete(id);
      }
    }
  }

  private beginLocalSteerDelivery(id: string, entry: PiQueueEntry): number {
    const attempt = ++this.steerDeliveryAttemptSeq;
    this.steerDeliveryAttempts.set(id, attempt);
    const delivery: SteerDelivery = {
      requestId: id,
      ...(this.state.metadata.activeTurnId
        ? { turnId: this.state.metadata.activeTurnId }
        : {}),
      text: entry.content,
      ...(entry.attachments && entry.attachments.length > 0
        ? { attachments: [...entry.attachments] }
        : {}),
      phase: "submitting",
    };
    this.setSteerDeliveries([
      ...this.state.steerDeliveries.filter((item) => item.requestId !== id),
      delivery,
    ]);
    return attempt;
  }

  private beginLocalSteerDeliveryFromInput(
    id: string,
    input: PiSendMessageInput,
  ): number {
    const attachments = input.attachments?.map((attachment, index) => ({
      name: `image-${index + 1}.${attachment.mimeType.split("/")[1] ?? "png"}`,
      mimeType: attachment.mimeType,
      data: attachment.data,
    }));
    return this.beginLocalSteerDelivery(id, {
      id,
      content: input.content,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
  }

  /** 请求已受理：服务端事件可能先到并已推进阶段，不要把它降级回 accepted。 */
  private markLocalSteerAccepted(id: string, attempt: number) {
    if (this.steerDeliveryAttempts.get(id) !== attempt) return;
    const existing = this.state.steerDeliveries.find(
      (delivery) => delivery.requestId === id,
    );
    if (!existing || existing.phase !== "submitting") return;
    this.setSteerDeliveries(
      this.state.steerDeliveries.map((delivery) =>
        delivery.requestId === id
          ? { ...delivery, phase: "accepted" }
          : delivery,
      ),
    );
  }

  private removeSteerDelivery(id: string, attempt?: number) {
    if (attempt !== undefined && this.steerDeliveryAttempts.get(id) !== attempt) {
      return;
    }
    this.steerDeliveryAttempts.delete(id);
    if (!this.state.steerDeliveries.some((d) => d.requestId === id)) return;
    this.setSteerDeliveries(
      this.state.steerDeliveries.filter((d) => d.requestId !== id),
    );
  }

  /** 传输结果不确定（超时/断线/换代）：保留等待行，合并触发一次目标会话
   *  快照对账。快照按「气泡/回队行接替」规则收敛，找不到证据时保留条目。 */
  private scheduleSteerDeliveryReconcile() {
    if (this.steerDeliveryReconcileTimer) return;
    this.steerDeliveryReconcileTimer = setTimeout(() => {
      this.steerDeliveryReconcileTimer = null;
      this.refreshInBackground();
    }, 250);
  }

  /** 「这条消息真的开跑了」对账（客户端 start chunk 观察）：服务端没排过队的
   *  消息永远不会广播 queue_update，本地乐观条目只能靠这个信号摘除——否则
   *  就是「气泡已渲染 + 队列条还挂着一条」的幽灵。派发中的条目本就在
   *  出队快照里消失（wholesale 替换），这里只兜本地残留。 */
  private dropLocalQueueEntry(requestId: string) {
    const queue = this.state.queue;
    const steering = queue.steering.filter((entry) => entry.id !== requestId);
    const followUp = queue.followUp.filter((entry) => entry.id !== requestId);
    if (
      steering.length === queue.steering.length &&
      followUp.length === queue.followUp.length
    ) {
      return;
    }
    this.setState({
      ...this.state,
      queue: { steering, followUp, paused: queue.paused },
    });
  }

  /** 登记「已发出、等起跑」的用户消息。上限兜底：start/end 通知若因传输
   *  异常丢失，台账也不会随发送次数无限增长。
   *
   *  顺带登记顶部锚点接管（armPromoteAnchor）：气泡挂载时 assistant 回复还不
   *  存在，框架的顶部锚点三元组不齐、垫片建不出来——气泡先停在列表末尾，等
   *  首个 token 才被框架的 smooth 滚动拉到视口顶部（「先出去、再慢慢拉上去」
   *  的来源）。这里在发送时把**当前投影里的最后一条用户消息 id**作为基线交
   *  出去，PromoteTopAnchor 据此在新气泡上屏那一帧建临时 target + instant 钉
   *  顶，抢在框架 smooth 之前。不能用最后一条消息 id：上一条 assistant 会让
   *  激活条件永远不成立，assistant 占位也可能和用户气泡同帧出现。
   *
   *  followUp 排队发送（queued=true）不在这里 arm：队列可能等几分钟，62s
   *  看门狗会把还没起跑的意图提前过期。基线仍存进台账，等 start 帧真正
   *  上屏时由 revealPendingUserMessage 再 arm。 */
  private rememberPendingPrompt(
    requestId: string,
    input: PiSendMessageInput,
    queued = false,
  ) {
    let baselineLastUserId: string | null = null;
    const projected = this.getProjectedMessages();
    for (let i = projected.length - 1; i >= 0; i -= 1) {
      const message = projected[i];
      if (message?.role === "user") {
        baselineLastUserId = String(message.id);
        break;
      }
    }
    const optimisticId = `pi-optimistic:${++this.optimisticUserSeq}`;
    this.pendingPromptMessages.set(requestId, {
      message: optimisticUserMessageFromInput(input, optimisticId),
      revealed: false,
      baseUserMessages: countUserMessages(this.state.messages),
      baseMaxSeq: maxTranscriptSeqOf(this.state.messages),
      baselineLastUserId,
      queued,
    });
    if (!queued) {
      armPromoteAnchor(this.threadId, baselineLastUserId, requestId);
    }
    while (this.pendingPromptMessages.size > 20) {
      const oldest = this.pendingPromptMessages.keys().next().value;
      if (oldest === undefined) break;
      this.pendingPromptMessages.delete(oldest);
    }
  }

  /** 起跑即上屏：把该 reqId 的消息推入乐观镜像。轮前压缩发生在 agent.prompt
   *  之前，此时转录里还没有这条 user 行，靠它撑过压缩期间的空窗。同一 id 只
   *  上屏一次（start 每流一帧）；回显到达后由 reconcile 摘除。
   *
   *  起跑帧与快照应答没有顺序保证：快照可能已经把这条 user 行带进来了（真实
   *  气泡已在屏上）。此时不能再压镜像——镜像按投影规则恒排在消息列表末尾，
   *  会变成「助手回复下面又冒出一条用户消息」的重复。 */
  private revealPendingUserMessage(requestId: string) {
    const pending = this.pendingPromptMessages.get(requestId);
    if (!pending || pending.revealed) return;
    pending.revealed = true;
    // 排队发送的意图等起跑帧再 arm：发送时 arm 会被 62s 看门狗在排队期间
    // 提前过期（见 rememberPendingPrompt 注释）。此时基线仍是排队前的
    // 最后一条用户消息，新气泡/回显的 id 必变，激活口径照常成立。
    if (pending.queued) {
      armPromoteAnchor(this.threadId, pending.baselineLastUserId, requestId);
    }
    if (
      hasNewUserEcho(
        this.state.messages,
        pending.baseUserMessages,
        pending.message,
        pending.baseMaxSeq,
      )
    ) {
      return;
    }
    this.optimisticUserMessages.push({
      message: pending.message,
      baseMessageCount: this.state.messages.length,
      baseUserMessages: pending.baseUserMessages,
      baseMaxSeq: pending.baseMaxSeq,
      requestId,
    });
    this.recomputeProjectedMessagesAndNotify();
  }

  /** 终结兜底：该 reqId 的 finish/error 已到，若镜像还没被回显确认（起跑后
   *  失败/被停止，消息从未落到转录），撤掉它，避免幽灵气泡留到下次刷新。
   *
   *  终帧与「本轮已结束」的强制快照是先后脚派发的，且 Stop 路径会先把用户行
   *  立即落盘、快照随后带回。这里不能同步撤镜像——否则已落盘的消息会先消失、
   *  再随快照重现。宽限 PENDING_PROMPT_FINISH_GRACE_MS，让回显/快照先接管；
   *  期间 reconcile 确认回显后会自行摘除镜像，计时器找不到目标即退出。 */
  private finishPendingPrompt(requestId: string) {
    const pending = this.pendingPromptMessages.get(requestId);
    if (!pending) return;
    this.pendingPromptMessages.delete(requestId);
    if (!pending.revealed) return;
    const hasMirror = this.optimisticUserMessages.some(
      (entry) => entry.requestId === requestId,
    );
    if (!hasMirror) return;
    const existing = this.pendingPromptFinishTimers.get(requestId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pendingPromptFinishTimers.delete(requestId);
      const index = this.optimisticUserMessages.findIndex(
        (entry) => entry.requestId === requestId,
      );
      if (index === -1) return;
      this.optimisticUserMessages.splice(index, 1);
      this.recomputeProjectedMessagesAndNotify();
    }, PENDING_PROMPT_FINISH_GRACE_MS);
    this.pendingPromptFinishTimers.set(requestId, timer);
  }

  /** 并入请求的 prompt 流已终结但仍停在 submitting：这次并入根本没被受理
   *  （无模型/准备阶段失败等）。已 accepted 的交给轮末 recorded/requeued
   *  结算与快照对账，不在这里抢跑。 */
  private finishSteerDelivery(requestId: string) {
    const delivery = this.state.steerDeliveries.find(
      (item) => item.requestId === requestId,
    );
    if (!delivery || delivery.phase !== "submitting") return;
    this.removeSteerDelivery(requestId);
  }

  /** sidecar 换代（pi_restarted）：旧实例的在飞 prompt 不会再收到 finish，
   *  起跑时上屏、始终没等到回显的镜像因此没有清理出口，会一直挂到控制器被
   *  淘汰。这里撤掉这些已上屏的镜像；尚未起跑的登记保留（排队项可能随
   *  queue_state 恢复后重新派发，起跑帧还要用它上屏）。
   *  确实已落盘的消息由紧随的对账快照带回；重发路径的即时镜像没有
   *  requestId，同样保留——它同时承担截断后空位的占位。 */
  public discardLostPrompts(): void {
    for (const [requestId, pending] of this.pendingPromptMessages) {
      if (pending.revealed) this.pendingPromptMessages.delete(requestId);
    }
    const kept = this.optimisticUserMessages.filter((entry) => !entry.requestId);
    if (kept.length === this.optimisticUserMessages.length) return;
    // 旧实例的 prompt 不会再收终帧，宽限计时器也没有意义
    this.clearPendingPromptFinishTimers();
    this.optimisticUserMessages.length = 0;
    this.optimisticUserMessages.push(...kept);
    this.recomputeProjectedMessagesAndNotify();
  }

  /** sidecar 换代对账：在跑轮被腰斩且快照没有可回显的回复时，投影补一条
   *  合成的 aborted 空回复（见 interruptedByRestart / projectedInputMessages）。 */
  public markInterruptedTurn(): void {
    if (this.interruptedByRestart) return;
    this.interruptedByRestart = true;
    this.recomputeProjectedMessagesAndNotify();
  }

  public async clearQueue(): Promise<PiClearedQueue> {
    // Snapshot the queue we are clearing. Every queue write allocates a fresh
    // object — sendQueued, the `queue_update` reducer, and a reconnect/refresh
    // snapshot (applySnapshot, even when the contents are unchanged) — so a
    // changed reference means some write landed while the request was in
    // flight, which may be a refresh rather than a newer message. Bias toward
    // skipping the local empty when it changed: leaving a stale entry is
    // self-healed by the next `queue_update`, whereas emptying could drop a
    // message the server still holds.
    const queueBefore = this.state.queue;
    const cleared = await this.client.clearQueue(this.threadId);
    // Optimistically empty the local mirror; Pi's own `queue_update` (emitted
    // by `session.clearQueue`) confirms it.
    if (
      this.state.queue === queueBefore &&
      (queueBefore.steering.length > 0 || queueBefore.followUp.length > 0)
    ) {
      this.setState({
        ...this.state,
        queue: { steering: [], followUp: [], paused: false },
      });
    }
    return cleared;
  }

  /** 改动（4a）：逐项队列操作，id = 真实 reqId，直通 sidecar 队列引擎。
   *  先本地摘掉（撤销要立刻可见——服务端若真的没这条/已被派发，下一条
   *  queue_update 或快照会把它带回来，真相在服务端、不撒谎），再尽力通知
   *  服务端；失败（传输层异常）时条目已被权威快照恢复路径兜住。 */
  public async queueCancel(id: string) {
    if (!this.client.queueCancel) {
      throw new Error("Pi client does not support per-item queue ops");
    }
    // 撤销的条目不会再派发：起跑上屏登记一并作废（防止残登记占满上限后
    // 把真正排队的条目挤掉）
    this.pendingPromptMessages.delete(id);
    this.dropLocalQueueEntry(id);
    await this.client.queueCancel(this.threadId, id);
  }

  /** 接力泵直发重发：弹出项按原载荷（文本 + 图片/文档附件）直接走 sendMessage
   *  汇聚点。必须绕开 composer 共用车道（aui.composer.send）——泵弹出后前端
   *  队列条与 sidecar 引擎可能短暂分歧（空快照事件在途），composer 车道的
   *  isQueuedSend 会按「队列非空」误判进排队分支，压出 pending 幽灵条目
   *  （sidecar 空闲直接执行，永远没有 queue_update 来清它）。直发把判定收敛
   *  到与 sidecar 同口径的单点：撞竞态轮（线程又忙了）时 isQueuedSend 照常
   *  接管续排队，语义不变；空闲则回显直接落气泡（回显是气泡唯一来源）。 */
  public async queueResend(entry: PiQueueEntry): Promise<void> {
    type ResendPart =
      | { type: "text"; text: string }
      | { type: "image"; image: string }
      | { type: "file"; data: string; mimeType: string; filename?: string };
    const parts: ResendPart[] = [];
    if (entry.content.length > 0) parts.push({ type: "text", text: entry.content });
    for (const attachment of entry.attachments ?? []) {
      if (isImageMimeOk(attachment.mimeType)) {
        if (!attachment.data) continue;
        // 协议附件 data 是无前缀 base64，还原成 data URL 让 buildPiSendInput 的
        // image 分支原样收回（sidecar 出队时已把 path-only 图片读盘内联）
        parts.push({
          type: "image",
          image: `data:${attachment.mimeType};base64,${attachment.data}`,
        });
        continue;
      }
      // 文档：path 原样（同一路径引用，不复制）或 data 内联；走 file part 让
      // buildPiSendInput → extractPromptAttachments 复用与 composer 相同的裁决
      const data = attachment.path
        ? attachment.path
        : attachment.data
          ? `data:${attachment.mimeType};base64,${attachment.data}`
          : "";
      if (!data) continue;
      parts.push({
        type: "file",
        data,
        mimeType: attachment.mimeType,
        ...(attachment.name ? { filename: attachment.name } : {}),
      });
    }
    if (parts.length === 0) return;
    const message: AppendMessage = {
      role: "user",
      content: parts,
      createdAt: new Date(),
      metadata: { custom: {} },
      parentId: null,
      sourceId: null,
      runConfig: undefined,
    };
    // bypassQueueLane：不做本地排队镜像（该条已不在服务端队列里，是泵弹出来
    // 直发的）；requestId 沿用原条目 id——重发若又进队列（撞竞态轮），队列条
    // 的 ✕/并入仍按同一 id 命中。task / session-report 的报告条目重发时必须
    // 恢复 internal 标记：否则 sidecar 把报告当用户发言（goal/library 被污染）。
    // 旧队列项可能没有 source（升级前入队/旧快照）：按哨兵文本兜底识别，
    // 重发时把来源补回去，后续排队/恢复也继续按报告渲染。显式报告来源优先，
    // 其余（缺失/历史 user 标记）做文本识别，普通用户原文不会被误判。
    const reportSource =
      entry.source === "task" || entry.source === "session-report"
        ? entry.source
        : isSubagentReportText(entry.content)
          ? ("session-report" as const)
          : isTaskReportText(entry.content)
            ? ("task" as const)
            : entry.source;
    await this.sendUserAppend(
      message,
      {
        requestId: entry.id,
        ...(reportSource
          ? {
              internal: reportSource !== "user",
              source: reportSource,
            }
          : {}),
      },
      this.state.messages.length,
      false,
      true,
    );
  }

  public async queuePromote(id: string) {
    if (!this.client.queuePromote) {
      throw new Error("Pi client does not support per-item queue ops");
    }
    await this.client.queuePromote(this.threadId, id);
  }

  public async queueSteer(id: string, entry?: PiQueueEntry) {
    if (!this.client.queueSteer) {
      throw new Error("Pi client does not support per-item queue ops");
    }
    // 并入后由 sidecar 注入活跃轮（回显带 [[queued-steer]] 前缀），不再走普通
    // 派发：最初的「起跑上屏」登记必须撤销——否则 start 帧会推出无前缀的乐观
    // 镜像，而带前缀的回显经哨兵剥离后虽然能匹配（见 userContentKey），
    // 撤销登记可以连那一帧的闪现都省掉
    this.pendingPromptMessages.delete(id);
    const attempt = entry ? this.beginLocalSteerDelivery(id, entry) : undefined;
    try {
      // 乐观约束只在「确实有一轮在跑、且我们知道它」时下发。换轮空窗里
      // （finish 已到、下一轮 agent_start 未到）metadata.activeTurnId 可能是
      // undefined，也可能是**上一轮的旧号**：前者发 null、后者发旧号，sidecar
      // 的轮号比对都恒不等 → 并入被静默拒绝，条目留在队列、消息最后按普通轮
      // 落盘（气泡没有并入徽标）。这正是「注入了却还在队列」且时好时坏的来源。
      // runStatus === "running" 保证这个号来自本轮 agent_start，不是残留。
      const expectedTurnId =
        this.state.runStatus === "running"
          ? this.state.metadata.activeTurnId
          : undefined;
      await this.client.queueSteer(this.threadId, id, expectedTurnId);
      if (attempt !== undefined) this.markLocalSteerAccepted(id, attempt);
    } catch (error) {
      if (isDefinitiveSteerRejection(error)) {
        // 明确拒绝：本次并入没有受理，撤掉等待行；队列条目仍在。
        this.removeSteerDelivery(id, attempt);
      } else {
        // 超时/断线/换代：sidecar 可能已经受理，只是回执/事件没到。
        // 保留等待行并对目标会话做一次快照对账，不能假定消息没送达。
        this.scheduleSteerDeliveryReconcile();
      }
      throw error;
    }
  }

  /** 改动（4a）：弹出队首（接力泵）。客户端不支持时返回 null（视为无孤儿）。 */
  public async queuePop(): Promise<PiQueueEntry | null> {
    if (!this.client.queuePop) return null;
    return this.client.queuePop(this.threadId);
  }

  // 改动（v3.1）：暂停/恢复/排序。状态更新由引擎 queue_update 事件
  // 回流，控制器不做本地乐观改写（与 queueCancel 同口径）。
  public async queuePause() {
    if (!this.client.queuePause) {
      throw new Error("Pi client does not support queue pause");
    }
    await this.client.queuePause(this.threadId);
  }

  public async queueResume() {
    if (!this.client.queueResume) {
      throw new Error("Pi client does not support queue resume");
    }
    await this.client.queueResume(this.threadId);
  }

  public async queueMove(id: string, toIndex: number) {
    if (!this.client.queueMove) {
      throw new Error("Pi client does not support queue move");
    }
    await this.client.queueMove(this.threadId, id, toIndex);
  }

  public async cancel() {
    // 新一次停止从 0 计轮：上一轮看门狗走满放弃路径时计数停在 max，且那次
    // 运行之后多半由 agent_end 收尾（无回调可清零）——不清会让下一次停止
    // 带着满值计数，看门狗第一轮就不再重试
    this.stopReconcileCycles = 0;
    try {
      await this.client.cancelRun(this.threadId);
    } catch (error) {
      this.setState({ ...this.state, lastError: errorText(error) });
      // abort 没送达（传输层异常 = sidecar 已死/卡死）更要兜：run 大概率
      // 永远不会结算，看门狗快照对账是唯一归位出口
      this.armStopReconcile();
      throw error;
    }
    this.armStopReconcile();
  }

  /** 停止对账看门狗：正常情况下 abort 后 agent_end 一两秒内就到；但 sidecar
   *  换代（dev --watch 热重启/崩溃重启）后 running 表已空，agent_end 永远
   *  不会来——UI 卡在 running，再点停止也是对空表 abort。超时未结算就拉
   *  快照对账（快照权威）；快照仍报 running（abort 在串行队列里排队/收尾
   *  中）则有限次重排，超过即放弃——后续 agent_end 或 pi_restarted 广播
   *  仍会兜底归位。 */
  private armStopReconcile() {
    if (this.stopReconcileTimer) clearTimeout(this.stopReconcileTimer);
    const delayMs =
      this.options.stopReconcileDelayMs ?? STOP_RECONCILE_DELAY_MS;
    const maxCycles =
      this.options.stopReconcileMaxCycles ?? STOP_RECONCILE_MAX_CYCLES;
    this.stopReconcileTimer = setTimeout(() => {
      this.stopReconcileTimer = null;
      if (this.state.runStatus !== "running") {
        this.stopReconcileCycles = 0;
        return;
      }
      this.stopReconcileCycles += 1;
      void this.refresh()
        .catch(() => {
          // load() 已把错误记进 state.lastError
        })
        .finally(() => {
          if (this.state.runStatus !== "running") {
            this.stopReconcileCycles = 0;
            return;
          }
          if (this.stopReconcileCycles < maxCycles) {
            this.armStopReconcile();
          }
        });
    }, delayMs);
  }

  public async setModel(input: { provider: string; modelId: string }) {
    try {
      await this.client.setModel(this.threadId, input);
    } catch (error) {
      this.setState({ ...this.state, lastError: errorText(error) });
      throw error;
    }
    await this.refresh();
  }

  public async setThinkingLevel(level: PiThinkingLevel) {
    try {
      await this.client.setThinkingLevel(this.threadId, level);
    } catch (error) {
      this.setState({ ...this.state, lastError: errorText(error) });
      throw error;
    }
    await this.refresh();
  }

  public async respondToToolApproval(approvalId: string, approved: boolean) {
    const request = this.state.hostUiRequests.find((r) => r.id === approvalId);
    await this.respond(
      request
        ? responseForToolApproval(request, { approvalId, approved })
        : responseForApproval(approvalId, approved),
    );
  }

  public async resumeToolCall(toolCallId: string, payload: unknown) {
    const request = this.state.hostUiRequests.find(
      (r) => r.toolCallId === toolCallId,
    );
    if (!request) {
      throw new Error(
        `No pending host-UI request for tool call "${toolCallId}"`,
      );
    }
    if (request.kind === "confirm") {
      await this.respond(responseForApproval(request.id, payload === true));
    } else {
      await this.respond(
        responseForInterrupt(request.id, payload as PiInterruptAnswer),
      );
    }
  }

  public async respondToHostUiRequest(response: PiHostUiResponse) {
    await this.respond(response);
  }

  private async respond(response: PiHostUiResponse) {
    try {
      await this.client.respondToHostUiRequest(this.threadId, response);
    } catch (error) {
      this.setState({ ...this.state, lastError: errorText(error) });
      throw error;
    }
    // Optimistically clear the resolved request so the gate closes immediately.
    // Done directly (not via the reducer) because a synthetic event at the
    // current seq would be dropped by the dedup guard; the supervisor's real
    // `extension_ui_resolved` is idempotent over this removal.
    const next = removeHostUiRequest(this.state, response.requestId);
    if (next !== this.state) {
      this.setState(next);
      this.recomputeProjectedMessagesAndNotify();
    }
  }

  private applySnapshot(snapshot: PiThreadSnapshot, sequenceAtStart: number) {
    // 快照成功落定即清失败标记（含订阅播种/重挂自愈的快照）；load 失败后的
    // 切回重试才会命中。
    this.lastLoadFailed = false;
    if (!snapshot.incremental) {
      if (snapshot.hasMore === false) {
        this.historyComplete = true;
      } else if (this.historyComplete && snapshot.hasMore) {
        // 已加载完整更早历史：尾窗快照的 hasMore 只是相对本窗，不再提示上翻
        snapshot = { ...snapshot, hasMore: false };
      }
    }
    const currentSequence = this.state.lastSeq;
    // Live records stamp snapshots at handle time, so an uncontested snapshot
    // behind the request-start watermark belongs to a rebuilt record.
    const sequenceResetWhileLoading = currentSequence < sequenceAtStart;
    const responseWasOvertaken =
      snapshot.seq !== undefined &&
      currentSequence > sequenceAtStart &&
      snapshot.seq < currentSequence;

    if (sequenceResetWhileLoading || responseWasOvertaken) {
      if (this.state.loadState !== "loaded") {
        this.setState({ ...this.state, loadState: "loaded" });
      }
      return;
    }

    this.dispatch({
      type: "snapshot",
      snapshot,
      threadId: this.threadId,
      seq: snapshot.seq ?? this.localSnapshotSeq,
    });
  }

  private dispatch(event: PiClientEvent) {
    // 增量快照的 base 必须就是本地转录最后一条已落盘行；不连续（例如控制器
    // 刚被淘汰/回放状态落后）时不能把 delta 当全量应用，拉一次全量自愈。
    // reducer 里的 mergeIncrementalSnapshot 也会拒绝错误合并，这里负责补网络。
    if (
      event.type === "snapshot" &&
      event.snapshot.incremental === true &&
      event.snapshot.reset !== true
    ) {
      const afterSeq = event.snapshot.afterSeq;
      let lastSeq: number | undefined;
      for (const message of this.state.messages) {
        const seq = (message as { __seq?: unknown }).__seq;
        if (typeof seq === "number") lastSeq = seq;
      }
      const baseOk =
        (afterSeq === 0 && lastSeq === undefined) || lastSeq === afterSeq;
      if (typeof afterSeq !== "number" || !baseOk) {
        void this.load(true).catch(() => undefined);
        return;
      }
    }
    // 投递等待行的撤条必须由「气泡/回队行已接管」驱动，不能只看服务端
    // active 集合：事件先到、消息快照后到时允许短暂保留等待条。
    const next = pruneSteerDeliveries(reducePiThreadState(this.state, event));
    const changed = next !== this.state;
    if (changed) this.state = next;

    this.reconcileOptimisticUserMessages();

    if (changed && METADATA_DIRTY_EVENT_TYPES.has(event.type)) {
      this.notifyMetadataListeners();
    }

    if (changed && MESSAGE_DIRTY_EVENT_TYPES.has(event.type)) {
      if (!this.hasConsumers()) {
        // 后台 controller（无挂载 UI）只累状态，不逐帧重投影/建仓库/通知：
        // 4 条流并发时这是最大的一块分配 churn；重新挂载时 getter 补算。
        this.projectionDirty = true;
      } else if (MESSAGE_FRAME_COALESCED_EVENT_TYPES.has(event.type)) {
        this.scheduleProjectedMessageFlush();
      } else {
        this.recomputeProjectedMessagesAndNotify();
      }
    }

    // Pi 0.80.7 emits entry_appended only for custom extension entries. Keep
    // snapshot reconciliation for other variants if Pi broadens that event.
    const needsSnapshotRefresh =
      !isKnownPiClientEventType(event.type) ||
      (event.type === "entry_appended" && event.entry?.type !== "custom");
    if (needsSnapshotRefresh) this.refreshInBackground();
  }

  private setState(next: PiThreadState) {
    if (next === this.state) return;
    this.state = next;
    this.notifyMetadataListeners();
  }

  private projectedInputMessages() {
    const messages: PiAgentMessage[] = [
      ...this.state.olderMessages,
      ...this.state.messages,
      ...this.optimisticUserMessages.map((entry) => entry.message),
    ];
    // sidecar 换代腰斩的在跑轮：快照权威，被腰斩的回复（尤其一个字没出的）
    // 不在转录里，对账归位后 UI 只剩用户消息。这里补一条合成的 aborted
    // 空回复，「回复已被你终止」占位才有落点。新一轮回复落定后末尾不再是
    // user 行，条件自然失效；发送中的乐观消息存在时不补（会被插到新消息后）。
    if (
      this.interruptedByRestart &&
      this.state.runStatus !== "running" &&
      this.optimisticUserMessages.length === 0 &&
      messages[messages.length - 1]?.role === "user"
    ) {
      messages.push({
        role: "assistant",
        content: [],
        api: "interrupted",
        provider: "interrupted",
        model: "",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0,
          },
        },
        stopReason: "aborted",
        timestamp: Date.now(),
      });
    }
    return messages;
  }

  private reconcileOptimisticUserMessages() {
    if (this.optimisticUserMessages.length === 0) return;

    const remaining: OptimisticUserMessage[] = [];
    for (const entry of this.optimisticUserMessages) {
      // 起跑上屏的镜像按「发送时的 user 行数 / 最大 seq」确认（快照可替换
      // 数组、尾窗可滑动，下标与窗口计数都不可靠）；重发路径的即时镜像沿用
      // 原来的下标下界
      const confirmed =
        entry.baseUserMessages !== undefined
          ? hasNewUserEcho(
              this.state.messages,
              entry.baseUserMessages,
              entry.message,
              entry.baseMaxSeq ?? null,
            )
          : (() => {
              const key = userContentKey(entry.message);
              return this.state.messages
                .slice(entry.baseMessageCount)
                .some((message) => {
                  const echoed = userContentKey(message);
                  // 前缀匹配：附件被 sidecar 拒收时，落盘文本是 noticeAppendedText
                  // 原文 + 拒收/落盘说明行（prompt-attachments），全文相等会让镜像
                  // 永远摘不掉 → 气泡与回显行重复并存
                  return (
                    echoed === key ||
                    (key !== null &&
                      key.length > 0 &&
                      echoed?.startsWith(key) === true)
                  );
                });
            })();
      if (!confirmed) remaining.push(entry);
    }

    if (remaining.length === this.optimisticUserMessages.length) return;
    this.optimisticUserMessages.length = 0;
    this.optimisticUserMessages.push(...remaining);
  }

  private projectMessages() {
    return projectPiThreadMessagesShared(
      {
        messages: this.projectedInputMessages(),
        olderCount: this.state.olderMessages.length,
        toolExecutions: this.state.toolExecutions,
        runStatus: this.state.runStatus,
        hostUiRequests: this.state.hostUiRequests,
      },
      this.projectedMessages,
      this.projectionCache,
    );
  }

  private recomputeProjectedMessagesAndNotify(notify = true) {
    this.projectionDirty = false;
    const t0 =
      process.env.NODE_ENV === "production" ? 0 : performance.now();
    const next = this.projectMessages();
    if (next === this.projectedMessages) {
      if (this.state !== this.stateSnapshot) this.publishState();
      if (t0) noteSpan("投影+通知", performance.now() - t0);
      return;
    }
    this.projectedMessages = next;
    // 增量重建仓库：未变的投影消息复用上次的转换结果（对象身份因此跨帧稳定），
    // 只有真正变过的那条走一遍转换。链式 parentId 与原 fromArray 口径一致。
    // 4 个流并发时每帧每线程重建 800 条仓库条目 = 每秒十几万个新对象，
    // 是 renderer 堆峰值/GC 长任务的主要来源；这里按条目复用（前缀零分配）。
    const prevEntries = this.messageRepository.messages;
    const entries = new Array<(typeof prevEntries)[number]>(next.length);
    let prevMessageId: string | null = null;
    for (let i = 0; i < next.length; i += 1) {
      const projected = next[i]!;
      let message = this.runtimeMessageCache.get(projected);
      if (!message) {
        message = ExportedMessageRepository.fromArray([projected]).messages[0]!.message;
        this.runtimeMessageCache.set(projected, message);
      }
      const prev = prevEntries[i];
      entries[i] =
        prev && prev.message === message && prev.parentId === prevMessageId
          ? prev
          : { parentId: prevMessageId, message };
      prevMessageId = message.id;
    }
    this.messageRepository = { messages: entries };
    // 通知扇出跑完才算完：store 每次更新都会把所有已挂载的 useAuiState 选择器
    // 同步跑一遍（见 @assistant-ui/store 的 notifySubscribers），这笔开销既不在
    // React 的 render 阶段里、也不在 paint 里——正是「最长帧远大于渲染+绘制」的
    // 缺口中最大的一块嫌疑。计时口径含投影 + 仓库重建 + 通知扇出。
    if (notify) this.notifyMessageListeners();
    if (t0) noteSpan("投影+通知", performance.now() - t0);
  }

  /** 当前流式 assistant 的正文长度（只统计 text part，到阈值即提前退出） */
  private streamingTextLength(): number {
    const index = this.state.streamingMessageIndex;
    if (index === undefined) return 0;
    const content = (this.state.messages[index] as { content?: unknown } | undefined)
      ?.content;
    if (!Array.isArray(content)) return 0;
    let total = 0;
    for (const part of content) {
      const p = part as { type?: unknown; text?: unknown };
      if (p?.type === "text" && typeof p.text === "string") {
        total += p.text.length;
        if (total >= STREAM_THROTTLE_TEXT_BYTES) break;
      }
    }
    return total;
  }

  private scheduleProjectedMessageFlush() {
    if (this.messageFlushScheduled) return;
    this.messageFlushScheduled = true;
    const flush = () => {
      this.messageFlushScheduled = false;
      if (!this.hasConsumers()) {
        this.projectionDirty = true;
        return;
      }
      this.recomputeProjectedMessagesAndNotify();
    };
    if (this.streamingTextLength() >= STREAM_THROTTLE_TEXT_BYTES) {
      // 长文本流式：约 30fps 合帧，避免每个 delta 都全量重解析 Markdown
      setTimeout(flush, STREAM_THROTTLE_INTERVAL_MS);
      return;
    }
    const scheduleNotify = this.options.scheduleNotify ?? defaultScheduleNotify;
    scheduleNotify(flush);
  }

  private bumpVersion() {
    this.version += 1;
  }

  /** `message_end` advances state without moving the projection, so neither
   * the metadata nor the message channel describes what changed. Publishing on
   * `all` alone reaches every state subscriber without redefining what
   * `subscribeMetadata` fires for. */
  private publishState() {
    this.stateSnapshot = this.state;
    this.bumpVersion();
    notifyListeners(this.allListeners);
  }

  private notifyMetadataListeners() {
    this.stateSnapshot = this.state;
    this.bumpVersion();
    notifyListeners(this.metadataListeners);
    notifyListeners(this.allListeners);
  }

  private notifyMessageListeners() {
    this.stateSnapshot = this.state;
    this.bumpVersion();
    notifyListeners(this.messageListeners);
    notifyListeners(this.allListeners);
  }
}

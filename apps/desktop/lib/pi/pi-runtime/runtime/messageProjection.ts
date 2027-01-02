// vendored from assistant-ui `@assistant-ui/react-pi@0.0.25` (MIT) —
// https://github.com/assistant-ui/assistant-ui/tree/main/packages/react-pi
// 保留上游文件名与结构以便对照上游 cherry-pick；改动需在此注明：
// vendored path: src/messageProjection.ts（runtime/ 子目录对应上游 src/runtime/）
// 本地改动：
// - 工具结果 image 块不再转 modelContent file parts，改为镜像 sidecar
//   image-parts.ts 闸门（2MiB 上限 / mime 白名单 / 降级占位 notices）投影为
//   data part（name "image"，PiImagePartData）——与旧链路直播 chunk 及刷新
//   后的历史重建同构，UI 图廊（group-images）据此认亲渲染（2026-10-01 缺图修复）
// - projectAssistantInto 合并相邻 text block 为一个 text part（2026-10-01 分行修复）：
//   上游 provider 在流式期间会按 chunk 递增 contentIndex（reasoning/tool_calls
//   交替时另起 text block，见 openai-completions 的 getContentIndex），同一段回答
//   会以多个相邻 text block 到达。一个 block 一个 part 时，UI 侧 groupBy 对 text
//   返回 []（不分组），每个 part 渲染成独立的 <MarkdownText />，在 flex-col gap-2
//   容器里表现为"几个字一行、流结束才合并成一段"
// - 稳定消息 id（2026-10-01 闪没修复）：转录行 seq（sidecar thread_snapshot 透传的
//   __seq）优先做 id 锚点，在飞/未落盘消息按独立前缀的 index 回退；此前纯下标 id 会
//   随任意转录行先落盘整体漂移——React key 重挂、turnKey（=轮首消息 id）孤儿化（折叠
//   态与耗时台账全失效），或与尾部乐观消息撞号被外部 store 按"重复 id 保留最后"吞掉
//   一条（发送时"闪一下消失"）。乐观消息自带 __optimisticId（pi-optimistic:${n}），
//   与转录 id 永不碰撞。
// - 长度截断续跑哨兵过滤 + 最终中止标记（2026-10-02 气泡泄漏修复）：带
//   [[auto-continue]] 前缀的 user 行（sidecar 自动续跑注入，pi-protocol 单源
//   判定 isAutoContinueMessage）不再渲染成用户提问气泡——thread_snapshot 直出
//   原生行不过 sidecar 的 UI 投影，此前漏到气泡。跳过时不 flush：直播上连续
//   assistant 轮本就并入同组，保持「刷新=直播」同构。快照行的 __truncationStopped
//   标注（sidecar isTruncationStoppedRow：预算耗尽的截断轮）转成
//   data-truncation-stopped part，AssistantMessage 渲染「任务已中止」分隔线
//   （stopped-marker 同款机制）。
// - 注入行统一门禁（2027-01-02 目标续跑气泡泄漏修复）：同一分支改为
//   isHiddenInjectedUserMessage（契约层单源并集）。此前逐项枚举漏了 goal 续跑
//   （[[goal-continue]]），目标模式下每条续跑注入的整段 <goal_objective> 都落进
//   用户气泡——新增哨兵不再往调用点抄并集。

/**
 * Pure projection of the canonical Pi transcript (`PiAgentMessage[]`) into
 * assistant-ui's `ThreadMessageLike[]` / `ExportedMessageRepository`.
 *
 * Design:
 * - Each Pi *turn* is one assistant message (text/thinking/toolCall parts). A
 *   multi-step run is several assistant messages interleaved with `toolResult`
 *   messages. We MERGE a maximal run of assistant + toolResult messages into a
 *   single assistant `ThreadMessageLike`, with one `ThreadStep` per turn and
 *   `parentId` linking each turn's parts to its step (so chain-of-thought + tool
 *   work group visually).
 * - `toolResult` messages are paired into their `tool-call` part by
 *   `toolCallId` (parallel tools finish out of source order — pairing is by id,
 *   not position).
 * - Live streaming tool output (`toolExecutions[id].partialResult`) fills a
 *   tool-call's `result`, flagged `isPreliminary` while the tool still runs,
 *   until the final `toolResult` message lands.
 * - Tool-associated host-UI requests project onto the tool-call's `approval`
 *   (`approvalForRequest`). Free-standing requests stay on the side channel
 *   (not projected here).
 * - Every other Pi role (`bashExecution`, `custom`, `branchSummary`,
 *   `compactionSummary`, unknown) becomes a standalone `DataMessagePart`.
 *
 * Browser-safe; imports no `@earendil-works/*` packages.
 */

import { ExportedMessageRepository } from "@assistant-ui/react";
import type {
  ThreadMessageLike,
} from "@assistant-ui/react";
import {
  isHiddenInjectedUserMessage,
  isTaskReportMessage,
  PROMPT_DOC_TYPES,
  stripImGroupPrompt,
} from "pi-protocol";
import { imageSizeFromBase64 } from "@/lib/pi/image-size";
import { normalizeImageMime as normalizeMime } from "@/lib/pi/image-mime";
import { internImageDataUrl } from "@/lib/pi/snapshot-images";
import {
  parseUserAttachmentNotice,
  stripLibraryContextBlocks,
} from "@/lib/pi/prompt-notices";
import { extractCodeCommentsBlock } from "@/lib/composer/code-comment";
import type { CodeCommentEntry } from "@/lib/composer/code-comment-store";
import { extractChatAnnotationsBlock } from "@/lib/composer/chat-annotation";
import type { ChatAnnotation } from "@/lib/composer/chat-annotation";
import { approvalForRequest, splitHostUiRequests } from "./hostUi";
import type { PiThreadState } from "./threadState";
import type {
  PiAgentMessage,
  PiAssistantMessage,
  PiBashExecutionMessage,
  PiBranchSummaryMessage,
  PiCompactionSummaryMessage,
  PiCustomMessage,
  PiGoalVerificationMessage,
  PiHostUiRequest,
  PiModelChangeMessage,
  PiToolResultContent,
  PiToolResultMessage,
  PiUserContent,
  PiUserMessage,
} from "../types";

type ContentPart = Exclude<ThreadMessageLike["content"], string>[number];
type ToolCallPart = Extract<ContentPart, { type: "tool-call" }>;
type Step = NonNullable<
  NonNullable<ThreadMessageLike["metadata"]>["steps"]
>[number];
type ProjectedAttachment = NonNullable<ThreadMessageLike["attachments"]>[number];

export interface PiProjectionInput {
  messages: readonly PiAgentMessage[];
  /** 分页：messages 头部前置的 olderMessages 行数。无 seq 的在飞尾部行按
   *  「相对当前窗」的下标生成 id，避免上翻旧页时下标整体右移导致流式气泡
   *  换 id 被 React 卸载重挂。缺省 0（旧调用/测试不受影响）。 */
  olderCount?: number;
  toolExecutions: PiThreadState["toolExecutions"];
  runStatus: PiThreadState["runStatus"];
  hostUiRequests: readonly PiHostUiRequest[];
}

/** 稳定 id 锚点：sidecar 快照透传的转录行 __seq / 前端乐观消息的 __optimisticId /
 *  不占 seq 的设定行（modelChange）用的 __stableId */
type StableIdAnchor = {
  __seq?: number;
  __optimisticId?: string;
  __stableId?: string;
};

const seqOf = (anchor: StableIdAnchor | undefined): number | undefined =>
  typeof anchor?.__seq === "number" ? anchor.__seq : undefined;

// seq 空间（落盘后单调不变）优先；在飞消息没有 seq，退回**独立前缀**的下标——
// 独立前缀保证回退 id 绝不与别处已落盘行的 seq id 撞号（seq 与下标号段重叠）。
// 设定行（modelChange）不占 seq，用 sidecar 的文件序 __stableId 锚定。
const messageId = (anchor: StableIdAnchor | undefined, index: number) =>
  anchor?.__optimisticId ??
  anchor?.__stableId ??
  (seqOf(anchor) !== undefined
    ? `pi-msg:${seqOf(anchor)}`
    : `pi-msg-idx:${index}`);
const stepId = (anchor: StableIdAnchor | undefined, index: number) =>
  seqOf(anchor) !== undefined
    ? `pi-step:${seqOf(anchor)}`
    : `pi-step-idx:${index}`;

// 快照里的 image 块已在 PiClientBase.fetchSnapshot 规范成 data URL（同图
// intern 共享引用）：已是 data URL 的原样返回，避免再拼一份 base64 副本
const toDataUrl = (data: string, mimeType: string) =>
  /^data:/i.test(data) ? data : internImageDataUrl(data, mimeType);

const createdAtOf = (message: { timestamp?: number }): Date =>
  new Date(typeof message.timestamp === "number" ? message.timestamp : 0);

// —— 工具结果图片闸门（镜像 sidecar image-parts.ts，唯一事实源在 sidecar）——
// 投影只加 UI 通道：image 块按 sidecar 同款语义转 data part（快照 = 刷新后同构），
// 越界/白名单外/空数据的图不进线，改为结果文本尾部一行占位提示，绝不静默吞图。
// 正常路径不会命中体积闸：sidecar 在 tool_execution_end 已按模型
// inputLimits.images.resize 缩放/转码（image-normalize.ts），这里只是旧会话
// 残留数据与处理器降级时的最后防线。

/** data part 名：UI 侧 makeAssistantDataUI("image") 按名认领渲染 */
const IMAGE_PART_NAME = "image";

/** 单图原始字节上限（≈2MiB），与 sidecar IMAGE_INLINE_MAX_BYTES 同值 */
const IMAGE_INLINE_MAX_BYTES = 2 * 1024 * 1024;

/** 允许内联的栅格格式归一/白名单见 @/lib/pi/image-mime（与快照规范化共享） */

/** 工具图片 data part 的 data 形状（镜像 pi-bridge.ts PiImagePartData） */
type PiImagePartData = {
  src: string;
  mimeType: string;
  bytes: number;
  toolCallId: string | null;
  toolName?: string;
  alt?: string;
  /** 落盘路径（生图工具结果里的「→ 已保存 <path>」）：图片卡片折叠详情用 */
  path?: string;
  /** 原图尺寸：渲染前按比例占位（避免落图时顶开下方内容） */
  width?: number;
  height?: number;
};

export interface ProjectedImage {
  /** 稳定 id：`img-<toolCallId>-<图块序号>`；快照与流式同值 */
  id: string;
  data: PiImagePartData;
}

const projectToolResult = (
  content: readonly PiToolResultContent[] | undefined,
  ctx: { toolCallId: string | null },
): { result?: string; images: ProjectedImage[] } => {
  if (!content) return { images: [] };
  // 保留 sidecar 拼装语义：非文本块贡献空段（join 出空行），结果文本与
  // 旧链路（sidecar projectToolResult 的 output）逐字一致
  let result = content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  const notices: string[] = [];
  const images: ProjectedImage[] = [];
  // alt 取第一个非空文本块首行（工具侧约定的 headline）
  const alt = content
    .map((part) => (part.type === "text" ? part.text.trim() : ""))
    .find((t) => t.length > 0)
    ?.split("\n")[0]
    ?.slice(0, 120);
  // 落盘路径：生图工具在结果文本里以「→ 已保存 <path>」逐张列出，顺序与图块
  // 一致。带进 data part 后，图片卡片自己就能展示保存路径（工具行不再重复
  // 这段元信息）。
  const savedPaths = result
    .split("\n")
    .map((line) => /^→ 已保存 (.+)$/.exec(line.trim())?.[1]?.trim())
    .filter((p): p is string => !!p);
  let imgIndex = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type !== "image") continue;
    const index = imgIndex++;
    const raw = part.data.trim();
    const mime = normalizeMime(part.mimeType);
    if (!mime) {
      const label =
        typeof part.mimeType === "string" && part.mimeType.trim()
          ? part.mimeType.trim()
          : "未知类型";
      notices.push(`[图片未展示：不支持的类型 ${label}（仅 png/jpeg/gif/webp）]`);
      continue;
    }
    if (!raw) {
      notices.push(`[图片未展示：${mime} 数据为空]`);
      continue;
    }
    // 快照入口已把 image 块规范成 data URL；旧数据/直播块仍是纯 base64，
    // 交给 internImageDataUrl 复用已有引用，避免重复拼串
    const isDataUrl = /^data:/i.test(raw);
    const comma = isDataUrl ? raw.indexOf(",") : -1;
    if (isDataUrl) {
      // 已是 data URL 时校验头部自身：必须 base64 且 MIME 与 part.mimeType
      // 归一后一致（防伪装成 png 的 data:image/svg+xml 等脏数据绕过白名单）
      const dataUrlMime = normalizeMime(/^data:([^;,]+)/i.exec(raw)?.[1] ?? "");
      const header = comma >= 0 ? raw.slice(0, comma) : "";
      if (dataUrlMime !== mime || !/;base64/i.test(header)) {
        notices.push(`[图片未展示：不支持的图片数据格式]`);
        continue;
      }
    }
    const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;
    const bytes = Math.floor((b64.length * 3) / 4); // base64 长度近似解码后字节，免解码
    if (bytes > IMAGE_INLINE_MAX_BYTES) {
      notices.push(
        `[图片未展示：约 ${(bytes / (1024 * 1024)).toFixed(1)} MiB，超过 ${(IMAGE_INLINE_MAX_BYTES / (1024 * 1024)).toFixed(1)} MiB 内联上限]`,
      );
      continue;
    }
    const size = imageSizeFromBase64(b64, mime);
    images.push({
      id: `img-${ctx.toolCallId ?? "direct"}-${index}`,
      data: {
        src: isDataUrl ? raw : internImageDataUrl(b64, mime),
        mimeType: mime,
        bytes,
        toolCallId: ctx.toolCallId,
        ...(alt ? { alt } : {}),
        ...(savedPaths[index] ? { path: savedPaths[index] } : {}),
        ...(size ? { width: size.width, height: size.height } : {}),
      },
    });
  }
  if (notices.length) {
    result = result.trim() ? `${result}\n${notices.join("\n")}` : notices.join("\n");
  }
  return { result, images };
};

const readToolResultContent = (
  value: unknown,
): readonly PiToolResultContent[] | undefined => {
  if (value == null) return undefined;
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  return content.filter(
    (part): part is PiToolResultContent =>
      typeof part === "object" &&
      part !== null &&
      (((part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string") ||
        ((part as { type?: unknown }).type === "image" &&
          typeof (part as { data?: unknown }).data === "string" &&
          typeof (part as { mimeType?: unknown }).mimeType === "string")),
  );
};

/** 并入当前轮（steer）注入消息的哨兵前缀（镜像 sidecar transcript.ts
 *  STEER_PREFIX，唯一事实源在 sidecar；改动需两处同步）。转录/事件流原样携带
 *  落盘，投影层剥前缀并补 data-steeredNote 标记 part——user-message.tsx 检测到
 *  该 part 在气泡上方渲染「已并入当前回复」徽标（stopped-marker 同款机制）。
 *  直播 message_start 与 thread_snapshot 直出都走本投影，一处修复两条路径
 *  （旧链路的剥前缀在历史重建侧，react-pi 新链曾以裸前缀上屏）。
 *
 *  尾随空格不参与判定：正文为空（纯图/纯引用）或经过注记剥离的注入行，
 *  落盘文本可能只剩 `[[queued-steer]]` 本身——按带空格的字符串精确比对会让
 *  徽标丢失、哨兵裸显，同时队列条那边永远等不到 steeredNote（等待行滞留）。 */
const STEER_SENTINEL_RE = /^\[\[queued-steer\]\][ \t]*(?:\r?\n[ \t]*)*/u;

/* ---------------------------- 引用（「询问」） ---------------------------- */

/**
 * 引用（SelectionToolbar「询问」）的持久化约定：发送时把引用文本以 Markdown
 * 引用块（"> " 前缀）前置进正文（见 ThreadController 的 buildPiSendInput），
 * 投影时再拆回 metadata.custom.quote，交给 MessageParts 的 Quote 渲染器出
 * 引用块。选这个约定因为它三头兼顾：模型读到的是标准引用语义（知道"针对哪段
 * 文字"作答）、转录持久化不需要 sidecar 改动、刷新/重发都不丢引用。
 */
export const quoteToMarkdownBlock = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

/**
 * 拆出前导引用块：返回引用文本与剩余正文（引用块后的空行一并吃掉）。
 * 没有引用块返回 null——普通消息一字不动。
 */
export const splitLeadingQuoteBlock = (
  text: string,
): { quote: string; rest: string } | null => {
  const lines = text.split("\n");
  const quoted: string[] = [];
  let i = 0;
  while (i < (lines.length) && (lines[i] ?? "").startsWith(">")) {
    quoted.push((lines[i] ?? "").replace(/^> ?/, ""));
    i += 1;
  }
  if (quoted.length === 0) return null;
  if (i < lines.length && (lines[i] ?? "").trim() === "") i += 1;
  return { quote: quoted.join("\n"), rest: lines.slice(i).join("\n") };
};

/** 本地改动（UI 格式回归）：user 消息的 image 块投成 attachments——附件卡
 * 在气泡外渲染（UserMessageAttachments / MessagePrimitive.Attachments），与旧
 * AI SDK 链路（pi-thread-adapter 的 file part → attachments）同款形态。
 * 缩略图数据源 useAttachmentSrc 只认 attachment.content 里的 image 内容 part，
 * 故 content 用 [{type:"image", image: dataURL}]；命名对齐 sidecar
 * transcript.ts 的 image-N.ext（jpeg 归一 jpg）。传 attachmentIdPrefix 才走
 * 附件模式；不传保持 image 内容 part 内联（custom 消息是 assistant 角色，
 * fromThreadMessageLike 只允许 user 消息带 attachments）。 */
/** 按扩展名反查文档 MIME（白名单单源在 pi-protocol）；未知后缀退通用二进制 */
const docMimeOfName = (name: string): string => {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return PROMPT_DOC_TYPES[ext]?.mime ?? "application/octet-stream";
};

const projectUserContent = (
  content: PiUserMessage["content"],
  attachmentIdPrefix?: string,
  steerRequestId?: string,
): {
  parts: ContentPart[];
  attachments: ProjectedAttachment[];
  /** 前导引用块还原出的引用文本（无引用时缺省） */
  quote?: string;
} => {
  const parts: ContentPart[] = [];
  const attachments: ProjectedAttachment[] = [];
  const codeComments: CodeCommentEntry[] = [];
  const annotations: ChatAnnotation[] = [];
  const blocks: readonly PiUserContent[] =
    typeof content === "string" ? [{ type: "text", text: content }] : content;
  let imgSeq = 0;
  for (const part of blocks) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "image") {
      const mime = part.mimeType || "image/png";
      if (attachmentIdPrefix === undefined) {
        parts.push({ type: "image", image: toDataUrl(part.data, mime) });
      } else {
        imgSeq += 1;
        const ext = mime.split("/")[1] ?? "png";
        const filename = `image-${imgSeq}.${ext === "jpeg" ? "jpg" : ext}`;
        attachments.push({
          id: `${attachmentIdPrefix}-att-${imgSeq}`,
          type: "image",
          name: filename,
          contentType: mime,
          status: { type: "complete" },
          content: [
            {
              type: "image",
              image: toDataUrl(part.data, mime),
              filename,
            },
          ],
        });
      }
    } else if (part.type === "text") {
      // 代码评论隐藏块：解析成 data part（消息下方评论卡片 + 编辑回填），
      // 正文只留评论芯片（展示层再剥芯片），模型/UI 都不会看到原始 JSON。
      const extracted = extractCodeCommentsBlock(part.text);
      if (extracted.comments.length > 0) codeComments.push(...extracted.comments);
      // 划词注释隐藏块（[[chat-annotations]]）：同样还原成 data part 给用户
      // 气泡出「原文 + 评论」卡片，正文不露原始 JSON。
      const annotationExtracted = extractChatAnnotationsBlock(extracted.text);
      if (annotationExtracted.annotations.length > 0) {
        annotations.push(...annotationExtracted.annotations);
      }
      // 资料库上下文隐藏块（[[library-refs]] / [[library-notes]]）：给模型的
      // 路径与正文，投影时剥掉——编辑重发拿到的就是芯片 + 干净正文，不会把
      // 绝对路径或整篇笔记灌回输入框
      const text = stripLibraryContextBlocks(annotationExtracted.text);
      if (text) parts.push({ type: "text", text });
    }
  }
  // IM 群聊发言人哨兵（[[im-group:张三]]）：群聊是共享会话，哨兵给模型区分
  // “谁在说话”，不是用户原文——与 sidecar transcript.userUiParts 同口径剥离，
  // 气泡只显示群成员原话（快照直出的用户消息也走这里）。
  const groupTextIndex = parts.findIndex((part) => part.type === "text");
  if (groupTextIndex >= 0) {
    const groupPart = parts[groupTextIndex];
    if (groupPart?.type === "text") {
      const body = stripImGroupPrompt(groupPart.text);
      if (body) parts[groupTextIndex] = { ...groupPart, text: body };
      else parts.splice(groupTextIndex, 1);
    }
  }

  const first = parts[0];
  const hasSteerId =
    typeof steerRequestId === "string" && steerRequestId.length > 0;
  const sentinel =
    first?.type === "text" ? STEER_SENTINEL_RE.exec(first.text) : null;
  // 徽标判定双信号：哨兵前缀（正常注入行）或 steerRequestId（注入时随行落盘）。
  // 只有其中一边成立也要出徽标——侧车注入即真实 user 行，用户看见的「这条是
  // 并入进去的」不该因为展示层剥离（注记/资料库隐藏块）把前缀吃掉而丢失；
  // 纯图并入没有文本段，靠 steerRequestId 仍要出徽标。
  if (sentinel || hasSteerId) {
    if (sentinel && first?.type === "text") {
      const stripped = first.text.slice(sentinel[0].length);
      if (stripped) parts[0] = { ...first, text: stripped };
      else parts.shift();
    }
    parts.unshift({ type: "data", name: "steeredNote", data: steerRequestId ? { requestId: steerRequestId } : {} });
  }

  // 引用块回投（放在 steer 前缀剥离之后，取第一段文本）：发送端把引用前置在
  // 正文里（模型可见、转录持久），这里还原成 metadata.custom.quote 渲染成
  // 引用块；只含引用的消息正文为空，气泡只剩引用块
  let quote: string | undefined;
  const headIndex = parts.findIndex((part) => part.type === "text");
  const head = headIndex >= 0 ? parts[headIndex] : undefined;
  if (head?.type === "text") {
    const split = splitLeadingQuoteBlock(head.text);
    if (split) {
      quote = split.quote;
      if (split.rest) parts[headIndex] = { ...head, text: split.rest };
      else parts.splice(headIndex, 1);
    }
  }

  // 文档附件门禁：sidecar 把每个被接收的文档折算成一行
  // `[用户附件：name（类型，大小）位于 path，请用文件工具读取处理]` 拼进
  // prompt 正文落盘（模型靠它用文件工具读路径），展示层必须把这行从气泡
  // 正文剥离，并还原成文档附件卡（与图片卡同形）——路径不进用户气泡。
  const docAttachments: ProjectedAttachment[] = [];
  for (let pi = 0; pi < parts.length; pi += 1) {
    const part = parts[pi];
    if (part?.type !== "text") continue;
    const lines = part.text.split("\n");
    const kept: string[] = [];
    for (const line of lines) {
      const notice = parseUserAttachmentNotice(line);
      if (!notice) {
        kept.push(line);
        continue;
      }
      if (attachmentIdPrefix !== undefined) {
        const mime = docMimeOfName(notice.name);
        // 绝对路径（桌面 path 模式）带 file part：气泡外卡片只需 name/mime，
        // 重发（truncate reload）还能按原路径还原文档引用；工作区相对路径
        // （.kova/attachments/… data 回退模式）无法在展示层还原字节，只留卡片。
        const restorable = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(
          notice.location,
        );
        docAttachments.push({
          id: `${attachmentIdPrefix}-doc-${docAttachments.length + 1}`,
          type: "document",
          name: notice.name,
          contentType: mime,
          status: { type: "complete" },
          content: restorable
            ? [
                {
                  type: "file",
                  data: notice.location,
                  mimeType: mime,
                  filename: notice.name,
                },
              ]
            : [],
        });
      }
    }
    if (kept.length === lines.length) continue;
    const text = kept.join("\n").replace(/\n+$/, "").trimEnd();
    if (text) parts[pi] = { ...part, text };
    else {
      parts.splice(pi, 1);
      pi -= 1;
    }
  }
  const allAttachments = docAttachments.length
    ? [...attachments, ...docAttachments]
    : attachments;

  const dataParts: ContentPart[] = [];
  if (codeComments.length) {
    dataParts.push({
      type: "data",
      name: "codeComments",
      data: { comments: codeComments },
    });
  }
  if (annotations.length) {
    dataParts.push({
      type: "data",
      name: "chatAnnotations",
      data: { annotations },
    });
  }
  return {
    parts: dataParts.length ? [...parts, ...dataParts] : parts,
    attachments: allAttachments,
    ...(quote !== undefined ? { quote } : {}),
  };
};

const dataPart = (
  name: string,
  data: Record<string, unknown>,
): ContentPart => ({
  type: "data",
  name,
  data,
});

type ToolResultEntry = {
  result?: string;
  images: ProjectedImage[];
  isError: boolean;
  details: unknown;
  /** 工具自身 usage（如生图 token）；历史 toolResult 消息直出。 */
  usage?: PiToolResultMessage["usage"];
  /** 工具 execute() 耗时；历史 toolResult 消息直出。 */
  durationMs?: number;
  /** 结果行时间戳：用于反推 timing.startedAt。 */
  timestamp: number;
};

/** toolResult 消息 → 解析结果，按消息对象身份记忆。
 *
 *  解析本身是字节级重活：`projectToolResult` 对输出做 `map().join()` 与 `trim()`，
 *  等于把整份工具输出复制一遍。转录里已落盘的 toolResult 行对象跨帧同一引用
 *  （reducer 只替换流式那一条，见 threadState.ts 的 replaceAt），所以按身份记忆
 *  就能让「每帧重投影」不再等于「每帧重抄一遍全部工具输出」。
 *
 *  前提是 toolResult 行落盘后不再改写；Pi 的转录语义即如此。 */
const toolResultEntries = new WeakMap<PiToolResultMessage, ToolResultEntry>();

const toolResultEntry = (m: PiToolResultMessage): ToolResultEntry => {
  let entry = toolResultEntries.get(m);
  if (!entry) {
    entry = {
      ...projectToolResult(readToolResultContent({ content: m.content }), {
        toolCallId: m.toolCallId,
      }),
      isError: m.isError,
      details: m.details,
      ...(m.usage !== undefined ? { usage: m.usage } : {}),
      ...(m.durationMs !== undefined ? { durationMs: m.durationMs } : {}),
      timestamp: m.timestamp,
    };
    toolResultEntries.set(m, entry);
  }
  return entry;
};

/** Build the toolCallId → result pairing map so out-of-order parallel results
 * pair correctly. `from` 起建：增量投影只重投影尾部，而尾部里每个 tool-call 的
 * 结果行必然也在尾部（结果行落在调用行之后），复用掉的前缀不需要查表。 */
const buildToolResultMap = (
  messages: readonly PiAgentMessage[],
  from = 0,
) => {
  const map = new Map<string, ToolResultEntry>();
  for (let i = from; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== "toolResult") continue;
    const m = message as PiToolResultMessage;
    map.set(m.toolCallId, toolResultEntry(m));
  }
  return map;
};

type GroupAccumulator = {
  firstIndex: number;
  /** 组锚点消息（首条 assistant）：合并消息的 id 由它的 seq 决定 */
  anchorMessage: PiAssistantMessage;
  parts: ContentPart[];
  steps: Step[];
  /** The most recent assistant message in the group (drives final status). */
  lastAssistant: PiAssistantMessage;
  hasPendingHostUi: boolean;
  /** 同组内 toolCallId → 它在 `parts` 里的下标，供重复检测 O(1) 查。
   *
   *  这份表是性能刚需：重复检测原先每次都对着整组 parts 跑线性 `findIndex`，
   *  而「一轮的全部步骤并成一条消息」意味着一个组能有上千个工具调用、数千个
   *  part——代价于是成了 O(调用数 × part 数)。实测单轮 1600 步的投影
   *  11.01ms/帧，改成查表后 1.26ms（8.7×），增长也从二次回到线性。
   *  只在重复分支重建（那条路径会 filter 掉旧拷贝的成图，使下标左移）。 */
  toolCallSlots: Map<string, number>;
  /** 本组的产出是否吃过「活」输入（未配对的工具调用的直播状态 / 挂起的主机
   *  UI）。只有这样标记过的段才在 toolExecutions / hostUiRequests 变化时有
   *  重投影义务——其余段的产出只由转录行决定，可以整段复用。 */
  live: boolean;
};

const projectAssistantInto = (
  group: GroupAccumulator,
  message: PiAssistantMessage,
  index: number,
  input: PiProjectionInput,
  toolResults: ReturnType<typeof buildToolResultMap>,
  hostUiByToolCall: ReadonlyMap<string, PiHostUiRequest>,
) => {
  const parentId = stepId(message, index - (input.olderCount ?? 0));
  group.lastAssistant = message;
  group.steps.push({
    messageId: parentId,
    usage: {
      inputTokens: message.usage?.input ?? 0,
      outputTokens: message.usage?.output ?? 0,
    },
  });

  for (const part of message.content) {
    // 历史/异常转录可能出现空元素（sidecar 兼容旧格式）；跳过而不是让整条
    // 消息投影崩掉。
    if (!part || typeof part !== "object") continue;
    if (part.type === "text") {
      // 相邻 text block 合成一个 part：流式期间上游可能把同一段回答切成多个
      // 相邻 text block，不合并则 UI 侧每个 part 各占一行（见文件头 2026-10-01
      // 分行修复）。只并相邻项——text → toolCall → text 中间隔着 tool-call
      // part，是合法分段，不会被误并。
      const prev = group.parts[group.parts.length - 1];
      if (prev?.type === "text") {
        group.parts[group.parts.length - 1] = {
          ...prev,
          text: prev.text + part.text,
        };
      } else {
        group.parts.push({ type: "text", text: part.text, parentId });
      }
    } else if (part.type === "thinking") {
      const text =
        part.thinking || (part.redacted ? "[reasoning redacted]" : "");
      group.parts.push({ type: "reasoning", text, parentId });
    } else if (part.type === "toolCall") {
      const paired = toolResults.get(part.id);
      const live = input.toolExecutions[part.id];
      const output =
        paired ??
        projectToolResult(readToolResultContent(live?.partialResult), {
          toolCallId: part.id,
        });
      const isError = paired?.isError ?? live?.status === "error";
      // 工具自身耗时/用量：最终 toolResult 消息是历史权威源；未落盘时用直播台账。
      // timing 供 assistant-ui / 工具行显示；artifact 承载 usage 与 MCP
      // structuredContent（UI-only，不进模型上下文）。
      const usage = paired?.usage ?? live?.usage;
      const pairedDetails = paired?.details as
        | {
            durationMs?: number;
            structuredContent?: unknown;
            sandbox?: unknown;
            ptc?: unknown;
            mcpApp?: unknown;
          }
        | undefined;
      const liveSandbox = (
        live?.partialResult as { details?: { sandbox?: unknown } } | undefined
      )?.details?.sandbox;
      const sandbox = pairedDetails?.sandbox ?? liveSandbox;
      // MCP Apps：结果行携带的渲染提示（server / ui:// resourceUri / arguments）
      const liveMcpApp = (
        live?.partialResult as { details?: { mcpApp?: unknown } } | undefined
      )?.details?.mcpApp;
      const mcpApp = liveMcpApp ?? pairedDetails?.mcpApp;
      // PTC（run_code）的脚本/子调用明细：直播态来自 partialResult.details.ptc，
      // 落盘后来自 toolResult.details.ptc（两者同形，UI 只读）。
      const livePtc = (
        live?.partialResult as { details?: { ptc?: unknown } } | undefined
      )?.details?.ptc;
      const ptc = livePtc ?? pairedDetails?.ptc;
      const durationMs =
        paired?.durationMs ?? live?.durationMs ?? pairedDetails?.durationMs;
      const completedAt =
        paired?.timestamp ?? live?.completedAt ?? Date.now();
      const timing =
        typeof durationMs === "number"
          ? {
              startedAt: Math.max(0, completedAt - durationMs),
              completedAt,
            }
          : undefined;
      // MCP 工具把 durationMs/structuredContent 也写进 details（历史可回放）；
      // 直播态优先用事件里的结构化结果。
      const structuredContent =
        live?.structuredContent ?? pairedDetails?.structuredContent;
      const artifact =
        usage !== undefined ||
        structuredContent !== undefined ||
        sandbox !== undefined ||
        ptc !== undefined ||
        mcpApp !== undefined
          ? {
              ...(usage !== undefined ? { usage } : {}),
              ...(structuredContent !== undefined ? { structuredContent } : {}),
              ...(sandbox !== undefined ? { sandbox } : {}),
              ...(ptc !== undefined ? { ptc } : {}),
              ...(mcpApp !== undefined ? { mcpApp } : {}),
            }
          : undefined;
      // 结果行还没落盘时，这一行 part 的内容完全来自直播台账（partialResult /
      // status）——标记成「活」，台账一变就必须重投影本段
      if (paired === undefined && live !== undefined) group.live = true;

      const hostUi = hostUiByToolCall.get(part.id);
      const approval = hostUi && approvalForRequest(hostUi);
      // 审批卡的内容来自 hostUiRequests，同样算活输入
      if (approval) group.live = true;

      const toolCall: ToolCallPart = {
        type: "tool-call",
        toolCallId: part.id,
        toolName: part.name,
        args: (part.arguments ?? {}) as unknown as NonNullable<
          ToolCallPart["args"]
        >,
        argsText: JSON.stringify(part.arguments ?? {}),
        parentId,
        ...(output.result !== undefined ? { result: output.result } : {}),
        ...(isError ? { isError: true } : {}),
        ...(timing ? { timing } : {}),
        ...(artifact ? { artifact } : {}),
        ...(paired === undefined &&
        output.result !== undefined &&
        live?.status === "running"
          ? { isPreliminary: true }
          : {}),
        ...(approval ? { approval } : {}),
      };

      if (approval) group.hasPendingHostUi = true;
      // 同组内同 toolCallId 去重（兜底）：上游快照/直播合并若再漏出同一
      // assistant 的两份拷贝并入同组，part 查找表按 toolCallId 键控会直接
      // Duplicate key 崩溃。保留后一份（更推进的状态，带齐结果），就地替换；
      // 旧拷贝挂的成图一并移除，随后按新状态照常补图，避免图廊重复。
      // 查找走 group.toolCallSlots（线性扫描会让长轮变成 O(n²)，见表上注释）。
      const dupIndex = group.toolCallSlots.get(part.id) ?? -1;
      if (dupIndex >= 0) {
        group.parts[dupIndex] = toolCall;
        group.parts = group.parts.filter(
          (p, i) =>
            i === dupIndex ||
            !(
              p.type === "data" &&
              p.name === IMAGE_PART_NAME &&
              (p.data as Partial<PiImagePartData>).toolCallId === part.id
            ),
        );
        // filter 让下标左移，表跟着重建（重复是罕见兜底路径，重建不心疼）
        group.toolCallSlots.clear();
        group.parts.forEach((p, i) => {
          if (p.type === "tool-call" && p.toolCallId !== undefined) {
            group.toolCallSlots.set(p.toolCallId, i);
          }
        });
      } else {
        group.toolCallSlots.set(part.id, group.parts.length);
        group.parts.push(toolCall);
      }
      // 工具图片 data part：紧跟 tool-call part（旧链路 chunk 顺序契约——结果行
      // 与成图相邻，图廊按 PiImagePartData.toolCallId 认亲）；toolName 由配对
      // 工具名补齐（sidecar transcript/stream 同款语义）
      for (const img of output.images) {
        group.parts.push({
          type: "data",
          name: IMAGE_PART_NAME,
          data: { ...img.data, toolName: part.name },
        });
      }
    }
    // unknown assistant content parts are dropped (open union forward-compat:
    // the transcript remains canonical; the snapshot self-heals).
  }

  // 最终中止标记：快照行上的 __truncationStopped（sidecar thread_snapshot 依
  // isTruncationStoppedRow 标注——连续截断把续跑预算烧到头的那轮）。转成
  // data part 后与直播 chunk（stream.ts 预算耗尽分支）落下的 part 同形，
  // AssistantMessage 检测后渲染「任务已中止」分隔线。被标注的行必是组内最后
  // 一条 assistant（其后是普通 user 行或 EOF），标记落在气泡底部语义正确。
  if ((message as { __truncationStopped?: unknown }).__truncationStopped) {
    group.parts.push(dataPart("truncation-stopped", {}));
  }
};

const buildAssistantMessage = (
  group: GroupAccumulator,
  input: PiProjectionInput,
  isLastMessageInTranscript: boolean,
): ThreadMessageLike => {
  const last = group.lastAssistant;
  const status = assistantStatus(group, input, isLastMessageInTranscript);

  return {
    id: messageId(
      group.anchorMessage,
      group.firstIndex - (input.olderCount ?? 0),
    ),
    role: "assistant",
    createdAt: createdAtOf(last),
    content: group.parts,
    ...(status ? { status } : {}),
    metadata: {
      steps: group.steps,
      custom: {
        pi: {
          provider: last.provider,
          model: last.model,
          api: last.api,
          usage: last.usage,
          stopReason: last.stopReason,
          ...(last.errorMessage ? { errorMessage: last.errorMessage } : {}),
        },
      },
    },
  };
};

const assistantStatus = (
  group: GroupAccumulator,
  input: PiProjectionInput,
  isLastMessageInTranscript: boolean,
): ThreadMessageLike["status"] => {
  if (group.hasPendingHostUi) {
    return { type: "requires-action", reason: "interrupt" };
  }
  const last = group.lastAssistant;
  if (
    input.runStatus === "running" &&
    isLastMessageInTranscript &&
    last.stopReason !== "error" &&
    last.stopReason !== "aborted"
  ) {
    return { type: "running" };
  }
  if (last.stopReason === "error") {
    return {
      type: "incomplete",
      reason: "error",
      ...(last.errorMessage ? { error: last.errorMessage } : {}),
    };
  }
  if (last.stopReason === "aborted") {
    return { type: "incomplete", reason: "cancelled" };
  }
  if (last.stopReason === "length") {
    return { type: "incomplete", reason: "length" };
  }
  return { type: "complete", reason: "stop" };
};

/** 一条输出消息对应的输入区间与其「活」性（见 GroupAccumulator.live） */
type ProjectionSegment = {
  start: number;
  end: number;
  live: boolean;
};

/**
 * 单条输出消息的 part 数上限：超了就切成下一条消息。
 *
 * 为什么需要：一轮里连续的 assistant + toolResult 会合并成**一条**消息，于是
 * 「一个任务跑了很多步」= 一条消息里几千个 part，而每次流式增量都会让 React
 * 重走整条消息（框架侧 GroupedParts 按 parts 全量重建分组树，part 层面没有
 * 增量）。实测单轮每帧渲染成本（无头 Chrome / next dev / React Profiler）：
 *
 *   part   101 → p50  6.30ms      part   801 → p50 28.70ms
 *   part   201 → p50 10.60ms      part  1601 → p50 48.50ms
 *
 * 线性、约 0.03–0.05ms/part/帧。对照：同一形态下投影侧每帧只花 0.46ms（1601
 * part），所以瓶颈在渲染侧，且只能靠压住「正在变的那条消息的 part 数」解决——
 * 前面的块内容不再变，连投影带渲染都整块复用（见 projectPiThreadMessagesShared）。
 *
 * 200 是按上表定的：切块后单帧 ≈ 10ms（dev 实测），生产构建更快；再小则每条消息
 * 的固定开销（约 2ms/条）开始划不来。
 */
export const MAX_PARTS_PER_OUTPUT = 200;

/**
 * 一次投影的续算锚点：上一次的输入身份 + 输出分段。
 *
 * 存在的理由：转录行对象跨帧大多同一引用（唯一被替换的是正在流式的那条，见
 * threadState.ts 的 replaceAt），而投影每次都是全量重算——一次长任务里每帧都
 * 把整份转录重新投影一遍，成本随转录增长（实测 2800 条消息时单帧 24ms，已经
 * 超过 16.7ms 的帧预算）。有了锚点，下一帧只需重投影真正变过的那一段。
 *
 * 调用方持有（ThreadController 一线程一个），不共享：跨线程共用一个槽位会让
 * 身份比对永远落空，缓存白做。
 */
export type PiProjectionCache = {
  messages: readonly PiAgentMessage[];
  toolExecutions: PiThreadState["toolExecutions"];
  hostUiRequests: readonly PiHostUiRequest[];
  runStatus: PiThreadState["runStatus"];
  out: ThreadMessageLike[];
  segments: ProjectionSegment[];
  /** 上一次收尾段的起点：该段带 isLast 语义，且流式增长（同一消息对象就地
   *  改写，身份扫描发现不了）就发生在它身上——增量侧永不复用它。 */
  tailStart: number;
};

export const createPiProjectionCache = (): PiProjectionCache => ({
  messages: [],
  toolExecutions: {},
  hostUiRequests: [],
  runStatus: "idle",
  out: [],
  segments: [],
  tailStart: 0,
});

/**
 * 从输入下标 `from` 起把转录投影到 `out`，并逐条记录每段输出对应的输入区间。
 *
 * `from` 必须落在一个**段边界**上（组已 flush、group 为 null 的位置）：即某个
 * 非 toolResult 消息的下标，或转录末尾。这样「从 from 起投影」与「整趟投影到
 * from」的结果逐字一致，增量投影才能安全地复用 from 之前那一段输出。
 */
const projectFrom = (
  input: PiProjectionInput,
  from: number,
  out: ThreadMessageLike[],
  segments: ProjectionSegment[],
): void => {
  const { messages } = input;
  const toolResults = buildToolResultMap(messages, from);
  const hostUiByToolCall = splitHostUiRequests(
    input.hostUiRequests,
  ).toolAssociated;
  let group: GroupAccumulator | null = null;

  /** 段边界即 `end`：组的 end 取把它顶掉的那条消息的下标（那条必是 user /
   *  独立角色，不会是 toolResult——toolResult 只会把组续下去），收尾的组取
   *  转录长度。 */
  const flush = (isLast: boolean, end: number) => {
    if (!group) return;
    out.push(buildAssistantMessage(group, input, isLast));
    // 收尾段带 isLast 语义（status 由 runStatus 决定），且流式增长就发生在它
    // 身上——一律标活，增量侧永不复用它
    segments.push({ start: group.firstIndex, end, live: group.live || isLast });
    group = null;
  };

  /** 独立角色消息：一条一输出、一条一段 */
  const emit = (message: ThreadMessageLike, index: number) => {
    out.push(message);
    segments.push({ start: index, end: index + 1, live: false });
  };

  for (let index = from; index < messages.length; index++) {
    const message = messages[index];
    const idIndex = index - (input.olderCount ?? 0);
    const isLast = index === messages.length - 1;
    switch (message.role) {
      case "assistant": {
        // 切块：下一步的 assistant 消息是一个安全的切点——它前面那一步的工具结果
        // 已全部并入本组（结果行落在调用行之后、下一条 assistant 之前），切开不会
        // 把 tool-call 与它的结果行分到两块里（那会让配对丢失，因为增量重投影只
        // 从切点起建结果表）。切完 group 为 null，切点即段边界，续算照常。
        if (group && group.parts.length >= MAX_PARTS_PER_OUTPUT) {
          flush(false, index);
        }
        if (!group) {
          group = {
            firstIndex: index,
            anchorMessage: message as PiAssistantMessage,
            parts: [],
            steps: [],
            lastAssistant: message as PiAssistantMessage,
            hasPendingHostUi: false,
            toolCallSlots: new Map(),
            live: false,
          };
        }
        projectAssistantInto(
          group,
          message as PiAssistantMessage,
          index,
          input,
          toolResults,
          hostUiByToolCall,
        );
        // If this is the final transcript message, the group's status reflects
        // the live run; flush so that propagates.
        if (isLast) flush(true, messages.length);
        break;
      }

      case "toolResult":
        // Paired into the tool-call part by id; never emitted standalone.
        // Keeps the assistant group open so following assistant turns merge in.
        break;

      case "user": {
        // 长度截断自动续跑的注入消息（哨兵前缀，pi-protocol 单源判定）：与
        // sidecar toUiMessage/historyToUiMessages 同口径隐藏，此前经
        // thread_snapshot 直出漏成用户提问气泡。跳过但不 flush——直播上连续
        // assistant 轮（截断轮→续跑轮）本就并入同组，保持「刷新=直播」同构。
        // 能力装配收尾提醒（[[capability-reminder]]）同口径：sidecar 快照侧已
        // 过滤，这里兜住直播路径，防止系统提醒漏成用户气泡。
        // 后台任务报告（[[task-report]]）是父轮结束后的新一轮：不能整行删掉
        // （删掉后 AUI 按 user 行分轮，两轮并成一轮，父轮正文会被收进「本轮
        // 过程」）。投影为一条只有 data part 的边界消息，UserMessage 渲染成
        // 「后台任务已结束」分隔线——保住轮次分组，也不泄漏哨兵正文。
        const isTaskReportBoundary =
          (message as { __taskReport?: boolean }).__taskReport === true ||
          isTaskReportMessage(message);
        if (isTaskReportBoundary) {
          flush(false, index);
          emit(
            {
              id: messageId(message as PiUserMessage, idIndex),
              role: "user",
              createdAt: createdAtOf(message as PiUserMessage),
              content: [dataPart("taskReport", {})],
            },
            index,
          );
          break;
        }
        // 同一轮内的注入（自动续跑/目标续跑/能力提醒/子代理报告/停滞提醒）：
        // 统一走契约层门禁（pi-protocol isHiddenInjectedUserMessage）。逐项枚
        // 举漏一项就是一次气泡泄漏：goal 续跑（[[goal-continue]]）曾因这里没
        // 枚举，整段 <goal_objective> 被渲染成用户自己的提问。跳过但不 flush
        // ——连续 assistant 轮本就并入同组，保持「刷新=直播」同构。
        if (isHiddenInjectedUserMessage(message)) break;
        flush(false, index);
        const id = messageId(message as PiUserMessage, idIndex);
        const { parts, attachments, quote } = projectUserContent(
          (message as PiUserMessage).content,
          id,
          (message as PiUserMessage).steerRequestId,
        );
        emit(
          {
            id,
            role: "user",
            createdAt: createdAtOf(message as PiUserMessage),
            content: parts,
            ...(attachments.length ? { attachments } : {}),
            // 引用块渲染的来源（MessageParts 的 Quote 组件读 metadata.custom.quote）；
            // messageId 只在"引用来自某条消息"的跳转类功能里用得上，转录里无此信息
            ...(quote !== undefined
              ? { metadata: { custom: { quote: { text: quote, messageId: "" } } } }
              : {}),
          },
          index,
        );
        break;
      }

      case "bashExecution": {
        flush(false, index);
        const m = message as PiBashExecutionMessage;
        emit(
          standaloneData(idIndex, m, "pi-bash-execution", {
            command: m.command,
            output: m.output,
            exitCode: m.exitCode,
            cancelled: m.cancelled,
            truncated: m.truncated,
            fullOutputPath: m.fullOutputPath,
          }),
          index,
        );
        break;
      }

      case "custom": {
        flush(false, index);
        const m = message as PiCustomMessage;
        if (!m.display) break; // hidden from UI, still in LLM context
        emit(
          {
            id: messageId(m, idIndex),
            role: "assistant",
            createdAt: createdAtOf(m),
            content: [
              dataPart("pi-custom-message", {
                customType: m.customType,
                details: m.details,
              }),
              ...projectUserContent(m.content).parts,
            ],
          },
          index,
        );
        break;
      }

      case "branchSummary": {
        flush(false, index);
        const m = message as PiBranchSummaryMessage;
        emit(
          standaloneData(idIndex, m, "pi-branch-summary", {
            summary: m.summary,
            fromId: m.fromId,
          }),
          index,
        );
        break;
      }

      case "compactionSummary": {
        const m = message as PiCompactionSummaryMessage;
        // 本地改动（快照分隔线保真）：data part 名与载荷对齐 UI 注册端
        // （compaction-banner CompactionDataUI）与 get_history 的
        // data-compaction part——旧名 "pi-compaction-summary" 分隔线渲染不出
        const payload = {
          phase: "complete",
          generation: m.generation,
          tokensBefore: m.tokensBefore,
          summarized: m.summarized,
          // 摘要正文：活动面板「压缩摘要」一节按 data.summary 取用（缺失即整节跳过），
          // 分隔线横幅只认 phase，多带一个字段无副作用
          summary: m.summary,
          // 交接连接点：strategy=handoff 时前端渲染成「从上一会话交接」卡片，
          // handoffFrom 提供来源标题（见 compaction-banner / compaction-section）
          ...(m.strategy ? { strategy: m.strategy } : {}),
          ...(m.handoffFrom ? { handoffFrom: m.handoffFrom } : {}),
        };
        // 压缩状态行归「过程」：并入当前这条 assistant 消息的内容流，与相邻
        // 工具行走同一套间距、收进同一个过程面板。此前每次压缩都另起一条只含
        // data part 的消息——消息组 gap-y-6 与过程面板 -mt-6/pt-2 的抵消只对
        // 面板生效，独立消息还带着操作栏高度的空 footer，压缩行前后各多出一段
        // 空档（2026-12 实测反馈）。
        // 会话首条（交接 / fresh window 的新会话）没有可并的 assistant 消息，
        // 仍按独立消息输出——那条路径渲染的是交接卡，不参与轮次内容流。
        if (group) {
          group.parts.push(dataPart("compaction", payload));
          break;
        }
        emit(standaloneData(idIndex, m, "compaction", payload), index);
        break;
      }

      case "modelChange": {
        // 本地改动（模型切换分隔线）：转录 model_change 设定行在快照里重建为
        // 独立 data part，渲染端据此画「已切换到 X」分隔线。分隔线只标记切换点，
        // 不参与助手消息分组（先 flush 收口当前轮）。
        flush(false, index);
        const m = message as PiModelChangeMessage;
        emit(
          standaloneData(idIndex, m, "model-change", {
            provider: m.provider,
            modelId: m.modelId,
            ...(m.name ? { name: m.name } : {}),
          }),
          index,
        );
        break;
      }

      case "goalVerification": {
        // 目标完成验收分隔线：独立消息（先 flush 收口当前轮），由
        // AssistantMessage 在折叠区之外渲染（part 本身不就地渲染），
        // 与 get_history 的 data-goal-verification part 载荷同构。
        flush(false, index);
        const m = message as PiGoalVerificationMessage;
        emit(
          standaloneData(idIndex, m, "goal-verification", {
            goalId: m.goalId,
            iteration: m.iteration,
            status: m.status,
            passed: m.passed,
            reason: m.reason,
            ...(m.nextAction ? { nextAction: m.nextAction } : {}),
            ...(m.verifierModel ? { verifierModel: m.verifierModel } : {}),
            ...(m.tokensUsed !== undefined ? { tokensUsed: m.tokensUsed } : {}),
          }),
          index,
        );
        break;
      }

      default:
        flush(false, index);
        emit(
          standaloneData(idIndex, message, "pi-unsupported-message", {
            role: message.role,
            message,
          }),
          index,
        );
        break;
    }
  }

  // A transcript ending on a `toolResult` leaves the assistant group open; mark
  // it last so the live run status ("running") propagates.
  flush(true, messages.length);
};

export const projectPiThreadMessages = (
  input: PiProjectionInput,
): ThreadMessageLike[] => {
  const out: ThreadMessageLike[] = [];
  projectFrom(input, 0, out, []);
  return out;
};

const standaloneData = (
  index: number,
  message: StableIdAnchor & { timestamp?: number },
  name: string,
  data: Record<string, unknown>,
): ThreadMessageLike => ({
  id: messageId(message, index),
  role: "assistant",
  createdAt: createdAtOf(message),
  content: [dataPart(name, data)],
});

const isDateEqual = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : undefined;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

const deepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;

  const dateEqual = isDateEqual(a, b);
  if (dateEqual !== undefined) return dateEqual;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }

  return false;
};

const sameThreadMessageLike = (
  a: ThreadMessageLike,
  b: ThreadMessageLike,
): boolean =>
  // 增量投影下绝大多数消息是同一批对象，先走引用相等（O(1)）再退深比较
  a === b ||
  (a.id === b.id &&
    a.role === b.role &&
    deepEqual(a.createdAt, b.createdAt) &&
    deepEqual(a.content, b.content) &&
    deepEqual(a.attachments, b.attachments) &&
    deepEqual(a.status, b.status) &&
    deepEqual(a.metadata, b.metadata));

export const shareProjectedThreadMessages = (
  next: readonly ThreadMessageLike[],
  previous: readonly ThreadMessageLike[],
): readonly ThreadMessageLike[] => {
  let changed = next.length !== previous.length;
  const shared = next.map((message, index) => {
    const prev = previous[index];
    if (prev && sameThreadMessageLike(message, prev)) return prev;
    changed = true;
    return message;
  });

  return changed ? shared : previous;
};

/**
 * 增量投影：复用 `cache` 里上一帧的输出分段，只重投影真正变过的尾部。
 *
 * 复用上界取三者的最小值：
 *  1. 前缀身份扫描出的首个变化点——转录行对象跨帧保持引用，所以逐条比引用就能
 *     定位「从哪一条起是新的」。注意这条**发现不了**流式消息的就地改写
 *     （applyStreamDelta 原地改同一个对象），那份安全性由第 2 条兜住。
 *  2. 上一帧的收尾段起点——流式增长只发生在收尾段里，永不越它复用。
 *  3. 活输入（toolExecutions / hostUiRequests / runStatus）变化时，再退到最近
 *     一个吃过活输入的段之前。
 *
 * 被复用的是**整条输出消息对象**，不只是省下重建：shareProjectedThreadMessages
 * 拿到同一批引用后会直接判定「没变」，下游（store 通知、React）连选择器重跑都
 * 省了。
 */
export const projectPiThreadMessagesShared = (
  input: PiProjectionInput,
  previous: readonly ThreadMessageLike[],
  cache: PiProjectionCache,
): readonly ThreadMessageLike[] => {
  const { messages } = input;

  // 1) 前缀身份扫描：找第一条被换掉的消息。长度变化天然落在 common 上。
  const prevMessages = cache.messages;
  const common = Math.min(prevMessages.length, messages.length);
  let firstChanged = common;
  for (let i = 0; i < common; i++) {
    if (prevMessages[i] !== messages[i]) {
      firstChanged = i;
      break;
    }
  }

  // 2) 复用上界（输入下标）
  let reuseTo = Math.min(firstChanged, cache.tailStart);
  if (
    cache.toolExecutions !== input.toolExecutions ||
    cache.hostUiRequests !== input.hostUiRequests ||
    cache.runStatus !== input.runStatus
  ) {
    for (const seg of cache.segments) {
      if (seg.live && seg.start < reuseTo) reuseTo = seg.start;
    }
  }
  // 新出现的 toolResult 可能属于已被独立消息（goalVerification 等）提前收口的
  // 前一段 assistant 组：分隔线把组 flush 后，该组不再是收尾段，tailStart 保护
  // 不到。结果行本身没有 assistant 可开新组，若整段复用旧输出，工具卡会永远
  // 停在「未配对」。按 toolCallId 找回缓存里那个工具调用所在段，把复用上界退
  // 到该段之前重投影（只在有新 toolResult 时扫描，成本有界）。
  const changedStart = Math.min(firstChanged, prevMessages.length);
  let needsToolRewind = false;
  for (let i = changedStart; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== "toolResult") continue;
    if (i < prevMessages.length && prevMessages[i] === message) continue;
    needsToolRewind = true;
    break;
  }
  if (needsToolRewind) {
    for (let i = changedStart; i < messages.length; i++) {
      const message = messages[i];
      if (message.role !== "toolResult") continue;
      if (i < prevMessages.length && prevMessages[i] === message) continue;
      const toolCallId = (message as PiToolResultMessage).toolCallId;
      const segIndex = cache.out.findIndex((outMsg) => {
        const content = outMsg.content;
        return (
          Array.isArray(content) &&
          content.some(
            (part) =>
              part.type === "tool-call" &&
              (part as ToolCallPart).toolCallId === toolCallId,
          )
        );
      });
      const seg = segIndex >= 0 ? cache.segments[segIndex] : undefined;
      if (seg && seg.start < reuseTo) reuseTo = seg.start;
    }
  }

  // 3) 对齐到段边界：只有整段落在上界之内才可复用
  let reuseCount = 0;
  while (
    reuseCount < cache.segments.length &&
    cache.segments[reuseCount].end <= reuseTo
  ) {
    reuseCount++;
  }
  // 新的收尾段必须重投影：isLast 决定 status（runStatus 为 running 时是
  // "running"），而转录被截短时，旧的末段在新转录里成了收尾段，身份扫描看不出来
  if (reuseCount > 0 && cache.segments[reuseCount - 1].end === messages.length) {
    reuseCount--;
  }

  const out = cache.out.slice(0, reuseCount);
  const segments = cache.segments.slice(0, reuseCount);
  const resumeFrom = reuseCount > 0 ? segments[reuseCount - 1].end : 0;

  projectFrom(input, resumeFrom, out, segments);

  cache.messages = messages;
  cache.toolExecutions = input.toolExecutions;
  cache.hostUiRequests = input.hostUiRequests;
  cache.runStatus = input.runStatus;
  cache.out = out;
  cache.segments = segments;
  cache.tailStart = segments.length > 0 ? segments[segments.length - 1].start : 0;

  const shared = shareProjectedThreadMessages(out, previous);
  if (shared !== out) {
    // share 复用下来的旧引用回写进缓存：否则下一帧 previous 与 cache.out 里
    // 同一条消息是「内容相等但引用不同」的两份，每帧都要重走 deepEqual 深比
    // （流式长文本时累积成主线程热点）；回写后身份比较 O(1) 命中。
    for (let i = 0; i < shared.length && i < out.length; i++) {
      out[i] = shared[i]!;
    }
  }
  return shared;
};

export const projectPiThreadRepository = (input: PiProjectionInput) =>
  ExportedMessageRepository.fromArray(projectPiThreadMessages(input));

// re-exported helper purely for tests / advanced consumers
export type { ContentPart as PiProjectedContentPart };
export type { PiToolResultContent };

/**
 * 队列快照契约（设计文档 plans/session-context-design.md §5）。
 * 全量快照、整字段替换语义：任何增量深合并都是禁手，最后快照胜出。
 * 载荷不含 msg 帧——恢复项由前端按原载荷重建：文本 + 随快照携带的
 * 附件（图片与文档）。入队帧尚未经过 preparePromptAttachments，文档既没
 * 落盘也没折算说明行，所以文档必须随快照持久化，否则重启即丢；
 * 重发时图片按 data、文档按 path/data 原样回填。
 */
import { z } from "zod";

/** 每线程排队上限：超过直接拒绝（QUEUE_LIMIT error chunk），防无限堆积。
 *  sidecar 引擎与前端发送前守卫共用单源（前端在发送前拦截，sidecar 静默
 *  拒绝兜底——错误文本在新链路无呈现面，见 desktop pi-queue-limit）。 */
export const PROMPT_QUEUE_LIMIT = 5;

/** 随快照携带的附件——**与 prompt 帧附件同形**（前端组装的
 *  { name, mimeType, data | path }，见 desktop lib/pi/pi-channel.ts 的
 *  PiPromptAttachment）：粘贴/网页端附件带 data（裸 base64，无 data: 前缀），
 *  dialog 路径直选附件带 path（图片出队时按需读盘内联；文档原样引用）。
 *
 *  兼容性注记（2026-10-05 修复）：此前这里（连同 sidecar 的两处过滤）要求
 *  一个前端从不发送的 `type: "image"` 字段，导致队列快照/出队把图片全丢
 *  （本机全部历史 queue_state 行无一携带 attachments，而其中多次是带图排队）。
 *  schema 保持 loose：历史行里的多余字段（含旧 `type`）原样透传。
 *  可选：旧快照行无此字段照常回放。 */
export const queueAttachmentSchema = z.looseObject({
  name: z.string().optional(),
  mimeType: z.string(),
  data: z.string().optional(),
  path: z.string().optional(),
});

export type QueueAttachment = z.infer<typeof queueAttachmentSchema>;

export const queueSnapshotItemSchema = z.looseObject({
  id: z.number(),
  reqId: z.string(),
  text: z.string(),
  createdAt: z.string(),
  attachments: z.array(queueAttachmentSchema).optional(),
  /** 条目来源：task = 后台任务完成报告；session-report = 派发会话终态回投。
   *  两者都是给模型看的内部注入，UI 只渲染「已结束」摘要行，不显示哨兵正文。 */
  source: z.enum(["user", "task", "session-report"]).optional(),
  /** source=task 时的任务数（合批投递的行文案用；P0 恒为 1） */
  taskCount: z.number().optional(),
});

export const queueSnapshotSchema = z.looseObject({
  version: z.literal(2),
  threadId: z.string(),
  items: z.array(queueSnapshotItemSchema),
  nextId: z.number(),
  /** 暂停位（v3.1）：true = 冻结自动派发（链节让位 + 泵守卫，不挡
   *  steer/promote）。可选：旧快照行无此字段照常回放（视为未暂停） */
  paused: z.boolean().optional(),
  /** 暂停原因（只用于 UI 解释，不参与路由裁决）：manual = 用户点暂停；
   *  stopped = 用户 Stop 后自动保留队列。可选：旧快照行无此字段。 */
  pauseReason: z.enum(["manual", "stopped"]).optional(),
});

export type QueueSnapshotItem = z.infer<typeof queueSnapshotItemSchema>;
export type QueueSnapshot = z.infer<typeof queueSnapshotSchema>;

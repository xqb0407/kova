/**
 * 并入（steer）投递状态契约。
 *
 * 并入消息在 sidecar 里不属于普通 FIFO 队列：`agent.steer()` 只把它放进
 * Agent 内部的 steering 队列，随后在下一个模型边界才进入转录。这段「已受理、
 * 尚未形成气泡」的窗口没有普通队列行可展示，切换会话/重建控制器后前端就会
 * 丢失等待提示。本契约把该窗口做成独立状态：
 *
 * - `accepted`：sidecar 已调用 agent.steer 并登记；
 * - `recorded`：对应 user 行已成功追加到转录（带 messageSeq），前端等气泡接管；
 * - `requeued`：轮末未获回应，已回到普通 followUp 队列，由队列行接替；
 * - `cancelled` / `rejected`：明确终止，不再等待；
 * - `submitting`：仅前端本地使用（请求已发出、尚未受理）。
 *
 * 放在 `queue_update` 之外，避免与普通队列的暂停位、清空、容量、接力泵和
 * 发送锁耦合。协议只增不改：旧快照没有该字段时照常读取。
 */
import { z } from "zod";
import { queueAttachmentSchema } from "./queue";

export const steerDeliveryPhaseSchema = z.enum([
  "submitting",
  "accepted",
  "recorded",
  "requeued",
  "cancelled",
  "rejected",
]);

export type SteerDeliveryPhase = z.infer<typeof steerDeliveryPhaseSchema>;

export const steerDeliverySchema = z.looseObject({
  requestId: z.string(),
  /** 注入时所在宿主轮（prompt reqId）；前端据此避免旧轮结果覆盖新尝试 */
  turnId: z.string().optional(),
  /** 展示正文（与队列条目 content 同口径：含引用/隐藏块原文） */
  text: z.string(),
  /** 图片附件随行：切回/刷新后等待行仍能显示缩略图 */
  attachments: z.array(queueAttachmentSchema).optional(),
  phase: steerDeliveryPhaseSchema,
  /** phase=recorded 时：user 行在转录中的 seq，用于与消息投影逐条对账 */
  messageSeq: z.number().optional(),
  /** phase=rejected 时的失败原因（仅展示/诊断） */
  error: z.string().optional(),
});

export type SteerDelivery = z.infer<typeof steerDeliverySchema>;

export const steerDeliveryOutcomeSchema = z.enum([
  "recorded",
  "requeued",
  "cancelled",
  "rejected",
]);

export type SteerDeliveryOutcome = z.infer<typeof steerDeliveryOutcomeSchema>;

/** 终止结果：事件里按 requestId 告诉前端「这条不再属于 active 集合」。
 *  快照只携带 active 集合；终止结果由事件即时送达，错过时由快照里的
 *  气泡/回队行重新对账。 */
export const steerDeliverySettlementSchema = z.looseObject({
  requestId: z.string(),
  /** 终止结果所属的宿主轮：与本地更新中的 turnId 不一致时说明是旧轮/旧尝试
   *  的迟到结果，前端必须忽略，不能覆盖同 requestId 的新一轮并入。 */
  turnId: z.string().optional(),
  outcome: steerDeliveryOutcomeSchema,
  messageSeq: z.number().optional(),
  error: z.string().optional(),
});

export type SteerDeliverySettlement = z.infer<
  typeof steerDeliverySettlementSchema
>;

/** `steer_delivery_update` 线程事件载荷：deliveries 为当前 active 全量集合，
 *  settled 为本次变更里刚终止的条目。全量集合保证「最后快照胜出」。 */
export const steerDeliveryUpdateSchema = z.looseObject({
  deliveries: z.array(steerDeliverySchema),
  settled: z.array(steerDeliverySettlementSchema).optional(),
});

export type SteerDeliveryUpdate = z.infer<typeof steerDeliveryUpdateSchema>;

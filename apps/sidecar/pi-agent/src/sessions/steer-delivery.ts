/**
 * 并入（steer）投递登记：sidecar 侧唯一的 active 投递状态源。
 *
 * 并入消息在 Agent 内部 steering 队列里等待模型边界，不在普通 FIFO 队列；
 * 这段窗口必须能被前端恢复（切会话/重建控制器）。本模块只记录「展示态」，
 * 不参与派发：
 * - accepted：`agent.steer()` 已受理、尚未落盘；
 * - recorded：user 行已成功追加到转录（messageSeq 由 persist 在写盘成功后回填）；
 * - 轮末由 prompt-pipeline 结算：未回应的先回队再 settle(requeued)，已回应的
 *   settle(recorded)，明确终止的 settle(cancelled/rejected)。
 *
 * 状态只存在于 sidecar 内存：不写 queue_state / 不跨进程重启恢复，避免把
 * 未结算的并入在重启后误当普通队列重发。渲染进程刷新只要 sidecar 还活着，
 * 就能从 thread_snapshot.metadata.steerDeliveries 恢复。
 */
import type {
  QueueAttachment,
  SteerDelivery,
  SteerDeliveryOutcome,
  SteerDeliverySettlement,
} from "pi-protocol";
import { emitThreadEvent } from "../protocol/thread-events";

/** sessionId -> requestId -> 当前投递 */
const deliveries = new Map<string, Map<string, SteerDelivery>>();

function mapFor(sessionId: string): Map<string, SteerDelivery> {
  let map = deliveries.get(sessionId);
  if (!map) {
    map = new Map();
    deliveries.set(sessionId, map);
  }
  return map;
}

function emit(sessionId: string, settled?: SteerDeliverySettlement[]): void {
  if (!sessionId) return;
  emitThreadEvent(sessionId, {
    type: "steer_delivery_update",
    deliveries: steerDeliveriesFor(sessionId),
    ...(settled && settled.length > 0 ? { settled } : {}),
  });
}

/** 当前 active 投递（快照/事件共用）。返回副本，调用方不能改内部状态。 */
export function steerDeliveriesFor(sessionId: string): readonly SteerDelivery[] {
  const map = deliveries.get(sessionId);
  if (!map || map.size === 0) return [];
  return [...map.values()].map((delivery) => ({
    ...delivery,
    ...(delivery.attachments
      ? { attachments: delivery.attachments.map((attachment) => ({ ...attachment })) }
      : {}),
  }));
}

/** 已受理：`steerIntoActiveRun` 在 agent.steer 成功后调用。 */
export function noteSteerAccepted(
  sessionId: string,
  delivery: {
    requestId: string;
    turnId?: string;
    text: string;
    attachments?: readonly QueueAttachment[];
  },
): void {
  if (!sessionId || !delivery.requestId) return;
  const map = mapFor(sessionId);
  const previous = map.get(delivery.requestId);
  map.set(delivery.requestId, {
    ...previous,
    requestId: delivery.requestId,
    text: delivery.text,
    ...(delivery.turnId ? { turnId: delivery.turnId } : {}),
    ...(delivery.attachments && delivery.attachments.length > 0
      ? { attachments: [...delivery.attachments] }
      : {}),
    phase: "accepted",
  });
  emit(sessionId);
}

/** 已落盘：persist 在 appendFileSync 成功后调用，携带真实转录 seq。 */
export function noteSteerRecorded(
  sessionId: string,
  requestId: string,
  messageSeq: number,
): void {
  if (!sessionId || !requestId) return;
  const map = deliveries.get(sessionId);
  const previous = map?.get(requestId);
  if (!map || !previous) return;
  if (previous.phase === "recorded" && previous.messageSeq === messageSeq) return;
  map.set(requestId, { ...previous, phase: "recorded", messageSeq });
  emit(sessionId);
}

/** 终止：回队/已送达/取消/拒绝。结算后从 active 集合移除；前端收到
 *  recorded/requeued 时继续保留本地等待行，直到气泡或回队行接管。 */
export function settleSteerDelivery(
  sessionId: string,
  requestId: string,
  outcome: SteerDeliveryOutcome,
  opts: { messageSeq?: number; error?: string } = {},
): void {
  if (!sessionId || !requestId) return;
  const map = deliveries.get(sessionId);
  const previous = map?.get(requestId);
  if (map?.has(requestId)) {
    map.delete(requestId);
    if (map.size === 0) deliveries.delete(sessionId);
  }
  // 即使 sidecar 没有 active 条目也要发结算：前端可能持有本地 submitting
  // 等待行（并入失败落回普通队列时，本地行没有对应的服务端受理记录）。
  emit(sessionId, [
    {
      requestId,
      ...(previous?.turnId ? { turnId: previous.turnId } : {}),
      outcome,
      ...(opts.messageSeq !== undefined ? { messageSeq: opts.messageSeq } : {}),
      ...(opts.error ? { error: opts.error } : {}),
    },
  ]);
}

/** 会话删除/异常收尾：整表清空并让前端逐条撤掉等待行。 */
export function clearSteerDeliveries(sessionId: string): void {
  const map = deliveries.get(sessionId);
  if (!map) return;
  const settled: SteerDeliverySettlement[] = [...map.entries()].map(
    ([requestId, delivery]) => ({
      requestId,
      ...(delivery.turnId ? { turnId: delivery.turnId } : {}),
      outcome: "cancelled",
    }),
  );
  deliveries.delete(sessionId);
  emit(sessionId, settled);
}

/** 测试隔离。 */
export function resetSteerDeliveriesForTests(): void {
  deliveries.clear();
}

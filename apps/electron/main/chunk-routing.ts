/**
 * pi-chunk-batch 的按窗口裁剪规则（纯函数，便于单测）。
 *
 * 多会话并发时，后台会话的逐 token `message_update` 不必跨进程送到完全不
 * 看它的窗口。裁剪只碰这一种高频重行：起止/收尾/状态旁路行都承载语义，
 * 必须保持全窗口可达；未登记观看集合的窗口按全量处理（兼容只读消费者）。
 */

/** 合帧行：`heavy` + `sid` 同时具备时才允许裁剪 */
export type ChunkBatchLine = { l: string; sid?: string | null; heavy?: boolean };

const THREAD_EVENT_PREFIX = '{"type":"thread_event","sessionId":"';
/** 只看行首固定字段，避免为裁剪去 JSON.parse 整行（大帧只读前 512 字节） */
const THREAD_EVENT_HEAD_BYTES = 512;

/**
 * 不解析 JSON，从 `thread_event` 行首提取 sessionId / event.type。
 * wire 形状由 `emitThreadEvent` 固定为
 * `{"type":"thread_event","sessionId":"…","eventSeq":N,"event":{"type":"…"…`；
 * 出现转义/非预期形状返回 null，调用方回退完整 JSON.parse。
 */
export function extractThreadEventPrefix(
  line: string,
): { sessionId: string; eventType: string | null } | null {
  const head = line.length > THREAD_EVENT_HEAD_BYTES ? line.slice(0, THREAD_EVENT_HEAD_BYTES) : line;
  if (!head.startsWith(THREAD_EVENT_PREFIX)) return null;
  const idStart = THREAD_EVENT_PREFIX.length;
  let idEnd = idStart;
  while (idEnd < head.length) {
    const ch = head.charCodeAt(idEnd);
    if (ch === 0x22) break; // "
    if (ch === 0x5c) return null; // \：id 含转义，退回完整解析
    idEnd += 1;
  }
  if (idEnd >= head.length || idEnd === idStart) return null;
  const sessionId = head.slice(idStart, idEnd);
  const eventMarker = ',"event":{"type":"';
  const markerAt = head.indexOf(eventMarker, idEnd);
  if (markerAt < 0) return { sessionId, eventType: null };
  const typeStart = markerAt + eventMarker.length;
  let typeEnd = typeStart;
  while (typeEnd < head.length) {
    const ch = head.charCodeAt(typeEnd);
    if (ch === 0x22) break;
    if (ch === 0x5c) return null;
    typeEnd += 1;
  }
  if (typeEnd >= head.length) return { sessionId, eventType: null };
  return {
    sessionId,
    eventType: typeEnd > typeStart ? head.slice(typeStart, typeEnd) : null,
  };
}

/** 观看集合归一：渲染层上报值不可信，非数组/非字符串/空串一律丢弃 */
export function normalizeWatchedIds(ids: unknown): Set<string> {
  return new Set(
    Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [],
  );
}

/**
 * 裁出该窗口应收到的行。`watched` 为 undefined 表示窗口未登记过观看集合，
 * 返回全部行（与引入裁剪前的广播行为一致）。
 */
export function routeChunkLines(
  lines: readonly ChunkBatchLine[],
  watched: Set<string> | undefined,
): { l: string }[] {
  const payload: { l: string }[] = [];
  for (const line of lines) {
    if (watched && line.heavy && line.sid && !watched.has(line.sid)) continue;
    payload.push({ l: line.l });
  }
  return payload;
}

/**
 * 快照图片块的 data URL 规范化（renderer 内存优化）。
 *
 * 背景（CDP 堆快照实测）：工具/用户图片在 sidecar 快照里是原始 base64 字符串
 * （agent 消息 content 的 image 块），渲染层投影时又为 UI 拼了一份
 * `data:image/...;base64,...`（`messageProjection.projectToolResult` /
 * `toDataUrl`）。两份字符串同时被 `state.messages` 与投影消息持有，长会话
 * 里同一张 2MB 截图就是 4MB+；4 个长会话实测图片字符串占渲染堆 ~150MB，
 * 且有 120 组重复（同图多份）。
 *
 * 这里在快照进入 renderer 的唯一入口（PiClientBase.fetchSnapshot）把 image 块
 * 的 `data` 原地规范成 data URL，并按**完整 data URL 字符串**做有界 intern
 * （Map 的 key 与 value 是同一个字符串引用，命中时返回已存引用，不额外留一份
 * base64；同图共享同一个字符串）。投影侧 `toDataUrl` / `projectToolResult`
 * 对已是 data URL 的字符串直接复用（零拷贝），于是每个唯一图片只驻留一份。
 *
 * 约束：
 * - 用完整字符串作键，不做采样指纹——采样哈希会碰撞并把错误图片复用给另一处；
 *   完整键的哈希/比较由 JS 引擎按字符串内容处理，碰撞语义不存在。
 * - 按总字符数（≈ ASCII 字节）设 64MB 上限 + LRU 淘汰；单张超过 8MB 不缓存。
 *   缓存只在去重时带来收益，不能反过来成为常驻内存黑洞。
 */
import { normalizeImageMime } from "./image-mime";

type SnapshotLike = { messages?: readonly unknown[] };

/** intern 缓存总字符预算（data URL 基本是 ASCII，1 char ≈ 1 byte） */
const MAX_INTERNED_CHARS = 64 * 1024 * 1024;
/** 单张超过这个大小不进 intern 缓存（正常有 2MiB 原始字节闸门，这里是兜底） */
const MAX_SINGLE_IMAGE_CHARS = 8 * 1024 * 1024;

/** data URL（键=值同一引用）→ 同一个 data URL；按字符数计费做 LRU 淘汰 */
const interned = new Map<string, string>();
let internedChars = 0;

export function internImageDataUrl(data: string, mimeType: string): string {
  if (/^data:/i.test(data)) return data;
  const src = `data:${mimeType};base64,${data}`;
  const hit = interned.get(src);
  if (hit !== undefined) {
    // LRU touch：Map 迭代序=插入序。key 必须重新用已存的 hit 引用，不能用
    // 刚构造的查询串 src——否则 Map 同时钉住两份等值字符串，缓存反而翻倍。
    interned.delete(src);
    interned.set(hit, hit);
    return hit;
  }
  // 超大图直接返回新串、不缓存：避免单张占满预算或挤掉一堆小图
  if (src.length > MAX_SINGLE_IMAGE_CHARS) return src;
  while (internedChars + src.length > MAX_INTERNED_CHARS) {
    const oldest = interned.keys().next().value;
    if (oldest === undefined) break;
    interned.delete(oldest);
    internedChars -= oldest.length;
  }
  interned.set(src, src);
  internedChars += src.length;
  return src;
}

/** 释放 intern 缓存（所有 runtime 卸载后调用；已引用的图片字符串仍由消息持有） */
export function clearSnapshotImageCache(): void {
  interned.clear();
  internedChars = 0;
}

function normalizeImageBlock(block: unknown): void {
  if (!block || typeof block !== "object") return;
  const b = block as { type?: unknown; data?: unknown; mimeType?: unknown };
  if (b.type !== "image" || typeof b.data !== "string") return;
  const raw = b.data.trim();
  if (!raw || /^data:/i.test(raw)) return;
  const mime = normalizeImageMime(b.mimeType);
  if (!mime) return;
  b.data = internImageDataUrl(raw, mime);
  b.mimeType = mime;
}

/** 把快照消息 content 数组里的 image 块 base64 原地规范化成共享 data URL */
export function canonicalizeSnapshotImages(snapshot: SnapshotLike): void {
  if (!snapshot || !Array.isArray(snapshot.messages)) return;
  for (const message of snapshot.messages) {
    if (!message || typeof message !== "object") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) normalizeImageBlock(block);
  }
}

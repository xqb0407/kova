/**
 * 图片 MIME 归一与白名单（快照规范化 / 投影展示共用一份口径）。
 *
 * 允许内联的栅格格式；svg 整体挡掉（可含外链与可欺骗绘制）。部分服务器发
 * `image/jpg`（非规范拼写），归一到 `image/jpeg`。
 */
const IMAGE_MIME_ALLOWED = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function normalizeImageMime(mime: unknown): string | null {
  if (typeof mime !== "string") return null;
  const normalized = mime.trim().toLowerCase();
  if (!normalized) return null;
  const canonical = normalized === "image/jpg" ? "image/jpeg" : normalized;
  return IMAGE_MIME_ALLOWED.has(canonical) ? canonical : null;
}

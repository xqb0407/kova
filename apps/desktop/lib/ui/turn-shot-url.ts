/**
 * 轮尾截图卡顶部的地址标签。
 *
 * 原始地址对本地页面是一长串 file:// 路径，右截断还会把文件名切掉（截图里
 * 看到的是 ".../Library/AppI..."，有用的尾巴没了）。这里只出展示用短标签：
 * 本地文件取文件名，http(s) 取 host + path；完整地址留给 title/aria。
 */
export function formatTurnShotUrl(url: string): string {
  const raw = url.trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "file:") {
      const segments = decodeURIComponent(parsed.pathname).split("/").filter(Boolean);
      return segments.pop() ?? parsed.pathname;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      const path = parsed.pathname === "/" ? "" : parsed.pathname;
      return `${parsed.host}${path}`;
    }
    return raw;
  } catch {
    return raw;
  }
}

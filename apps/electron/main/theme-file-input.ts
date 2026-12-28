/**
 * theme_create 的 file 入参归一。
 *
 * 工具参数里的 file 在协议上是 unknown：模型有时传对象，有时把整个
 * kova-theme 对象序列化成 JSON 字符串（甚至带 Markdown 代码围栏）。
 * 主进程注入壁纸图之前必须先拿到对象；这里统一接受对象/字符串两种形态，
 * 解析失败返回 null，由调用方给出可读错误。不在这里做 schema 校验——
 * 白名单校验仍在渲染层的 parseThemeFile。
 */
export function parseThemeFileValue(
  value: unknown,
): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return null;
  const text = value
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  if (!text) return null;
  try {
    let parsed = JSON.parse(text) as unknown;
    // 某些模型会把 JSON 再 JSON.stringify 一次（字符串里套字符串）；
    // 再解一层，避免把双重编码误判成非法主题。
    if (typeof parsed === "string") parsed = JSON.parse(parsed) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

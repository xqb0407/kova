/**
 * agent 注入页面样式（browser_inject_css）的纯判断部分：能不能注入、拒绝原因。
 *
 * 单独开一条通道而不是复用 browser_evaluate：样式只改外观、读不到页面数据，
 * 不该背 `agent.evaluate` 的按站授权（那会把"调个样式"变成一次打断）。
 *
 * 但要挡住唯一能把页面数据送出去的写法——CSS 属性选择器 + 远程资源是经典的
 * 逐字符外带通道，所以准入判断必须是「解析等价」，不能只认字面量：
 * - 禁 `@import`（远程样式表不进面板的网络审计）；
 * - 禁反斜杠转义：`\75 rl(` 解析后就是 `url(`，字面正则看不见；
 * - 禁 `image-set()` / `-webkit-image-set()`：其裸字符串参数本身就是 URL，不经 url()；
 * - `url()` 只认 `data:` 与 `#片段`，其余一律拒绝。
 *
 * 不挡的是纯外观表达式（filter / ::selection / transform 等），它们没有回传路径。
 *
 * 本模块不 import electron，bun test 可直接覆盖（与 browser-debug-policy 同款）。
 */

/** 单张样式表上限：够改一整套主题，又不至于把一次工具调用撑成几 MB 的 IPC */
export const AGENT_CSS_MAX_CHARS = 200_000;

/** 单个标签最多同时挂多少张：防止模型循环注入把渲染进程的样式表撑爆 */
export const AGENT_CSS_MAX_SHEETS = 12;

const CSS_URL_RE = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

/** 拒绝原因（null = 可以注入） */
export function agentCssRejection(css: string): string | null {
  if (css.length > AGENT_CSS_MAX_CHARS) {
    return `css is too large (${css.length} chars; limit ${AGENT_CSS_MAX_CHARS})`;
  }
  // 反斜杠是 CSS 的转义前缀：`\75 rl(...)` 解析后等价 `url(...)`、`@\69 mport` 等价
  // `@import`，字面正则全都看不见。注入样式不需要转义，直接整体拒绝最稳。
  if (css.includes("\\")) {
    return (
      "backslash escapes are not allowed: CSS decodes them, so `\\75 rl(...)` would become " +
      "url(...) and slip past this check"
    );
  }
  if (/@import/i.test(css)) {
    return "@import is not allowed (a remote stylesheet would bypass the panel's request audit)";
  }
  if (/javascript\s*:/i.test(css)) return "javascript: urls are not allowed";
  // image-set 的裸字符串参数（`image-set("https://…" 1x)`）本身就是 URL，不经过 url()。
  if (/(?:-webkit-)?image-set\(/i.test(css)) {
    return (
      "image-set() is not allowed: its bare string arguments are urls that never appear " +
      "as url(...), so they would bypass this check"
    );
  }
  for (const match of css.matchAll(CSS_URL_RE)) {
    const target = String(match[2] ?? "").trim();
    if (!target || target.startsWith("data:") || target.startsWith("#")) continue;
    return (
      `url(${target}) is not allowed: only data: urls and #fragment references are accepted, ` +
      "so injected styles cannot make the page send data out through a request"
    );
  }
  return null;
}

/**
 * agent 浏览器能力的站点级授权（P4：per-host 授权）。
 *
 * 默认口径对齐主流浏览器 agent（扩展形态按站点授予访问权、之后不再逐次打断）：
 * - `evaluate` / `console` / `network` **默认全部放行**——用户让 agent 驱动面板本身
 *   就是对"在我看得见的这个页面上干活"的授权，逐次询问只会把长流程切碎；
 * - 想收紧的用户在设置页（AI 站点授权）按 origin + 能力改判：`deny` = 该站禁用，
 *   `ask` = 每次在面板里问一次（显式记录，不是默认值）。
 *
 * 记录复用 `browser-site-permissions.json`（origin → { permission: allow|deny|ask }），
 * 键名带 `agent.` 前缀与网页权限区分。**清数据不会删这些记录**（默认已是放行，
 * 删掉用户显式写的 deny 等于静默解禁），撤销入口只有设置页的改判。
 *
 * 样式类写入不走这里：`browser_inject_css` 只接受 CSS（见 browser.ts），
 * 不能读页面数据，所以不需要站点授权。
 *
 * 本模块只做纯判断（不 import electron），bun test 可直接覆盖决策表。
 */
import { normalizeOrigin } from "./browser-login-store";

export type AgentDebugCapability = "evaluate" | "console" | "network";

/** 能力 → 站点权限记录里的键名 */
export const AGENT_DEBUG_PERMISSION: Record<AgentDebugCapability, string> = {
  evaluate: "agent.evaluate",
  console: "agent.console",
  network: "agent.network",
};

/** 站点记录 → 是否属于 agent 能力授权（browser_debug_consent_list 用） */
export function isAgentDebugPermission(permission: string): boolean {
  return permission.startsWith("agent.");
}

/** 没有记录时的默认：三种能力都放行。
 *  「每次询问」是显式记录（ask），不再由默认值提供——默认值决定用户什么都不配
 *  时的体验，这里选的是主流口径「不打断」。能力名保留在签名里，调用方无需分支。 */
export function defaultAgentDebugDecision(_capability: AgentDebugCapability): "allow" {
  return "allow";
}

/** 决策表：显式记录 > 本次会话授权 > 默认 */
export function resolveAgentDebugDecision(input: {
  capability: AgentDebugCapability;
  /** browser-site-permissions 里的记录（allow / deny / ask / 无） */
  recorded?: "allow" | "deny" | "ask";
  /** 本轮会话已临时允许 */
  sessionGranted?: boolean;
}): "allow" | "deny" | "ask" {
  if (input.recorded === "deny") return "deny";
  if (input.recorded === "allow") return "allow";
  // 用户显式要「每次询问」时，会话内的临时授权也不该把它盖掉：
  // 收紧是明确的意图，放宽才是临时的那一方。
  if (input.recorded === "ask") return "ask";
  if (input.sessionGranted) return "allow";
  return defaultAgentDebugDecision(input.capability);
}

/** 页面 URL → 授权主体 origin。
 *  本地文件页没有 http origin（`file:///...`），但仍应是一个可授权的"站点"——
 *  否则本地 html 预览页永远用不了 browser_evaluate，E2E 也无处放行。 */
export function agentDebugOrigin(url: string): string {
  const origin = normalizeOrigin(url);
  if (origin) return origin;
  return url.startsWith("file:") ? "file://" : "";
}

/** origin 拿不到时的说法（空白页/还在加载/非 http file 页）已随默认放行删除：
 *  默认决策是 allow，recorded 也只在 origin 非空时读取，所以"无站点"不再是一条
 *  会拦截的分支（见 browser.ts 的 ensureAgentDebugConsent）。 */

/** 拒绝时的可执行说法：告诉用户去哪儿放开、告诉模型别绕 */
export function agentDebugDeniedMessage(origin: string, capability: AgentDebugCapability): string {
  const what =
    capability === "evaluate"
      ? "run scripts in the page (browser_evaluate)"
      : capability === "console"
        ? "read the page console (browser_console)"
        : "read network requests (browser_network)";
  return (
    `${what} is not allowed on ${origin || "this site"} for this agent. ` +
    "The user denied it (or dismissed the prompt). Do not try to bypass it with other tools; " +
    "ask the user to allow this capability for the site in Settings (智能体 → 浏览器 → AI 站点授权), " +
    "then retry."
  );
}

/** 会话内授权键（origin + 能力键），供调用方做内存集合 */
export function agentDebugGrantKey(origin: string, capability: AgentDebugCapability): string {
  return `${origin}|${AGENT_DEBUG_PERMISSION[capability]}`;
}

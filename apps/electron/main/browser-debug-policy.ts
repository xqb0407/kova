/**
 * agent 浏览器能力的站点级授权（P4：per-host 授权）。
 *
 * 分级：
 * - `console` / `network`：只读感知，**默认放行**——它们不改变页面，也不把页面
 *   内容换成任意执行；真正的开关仍是设置里的浏览器总开关；
 * - `evaluate`：能在页面里执行任意脚本（可以读页面里的任何东西、也能改页面），
 *   **首次访问一个 origin 时询问一次**，用户选「始终允许」才落盘记住。
 *
 * 记录复用 `browser-site-permissions.json`（origin → { permission: allow|deny }），
 * 键名带 `agent.` 前缀与网页权限区分：设置页「清除浏览器数据」能一并撤销。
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

/** 没有记录时的默认：只读能力放行，执行脚本要问 */
export function defaultAgentDebugDecision(capability: AgentDebugCapability): "allow" | "ask" {
  return capability === "evaluate" ? "ask" : "allow";
}

/** 决策表：显式记录 > 本次会话授权 > 默认 */
export function resolveAgentDebugDecision(input: {
  capability: AgentDebugCapability;
  /** browser-site-permissions 里的记录（allow / deny / 无） */
  recorded?: "allow" | "deny";
  /** 本轮会话已临时允许 */
  sessionGranted?: boolean;
}): "allow" | "deny" | "ask" {
  if (input.recorded === "deny") return "deny";
  if (input.recorded === "allow") return "allow";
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

/** origin 拿不到时的说法（空白页/还在加载/非 http file 页）：
 *  这跟"用户拒绝"是两回事，不能用同一句文案——否则调用方会去让用户点允许，
 *  而真正该做的是先导航到目标站点。 */
export function agentDebugNoOriginMessage(capability: AgentDebugCapability): string {
  const what =
    capability === "evaluate"
      ? "run scripts in the page (browser_evaluate)"
      : capability === "console"
        ? "read the page console (browser_console)"
        : "read network requests (browser_network)";
  return (
    `cannot ${what}: this page has no authorizable site yet (blank page, still loading, ` +
    "or a non-http/file document). Navigate to the target page first (browser_navigate), then retry."
  );
}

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
    "ask the user to allow this capability for the site in the browser panel, then retry."
  );
}

/** 会话内授权键（origin + 能力键），供调用方做内存集合 */
export function agentDebugGrantKey(origin: string, capability: AgentDebugCapability): string {
  return `${origin}|${AGENT_DEBUG_PERMISSION[capability]}`;
}

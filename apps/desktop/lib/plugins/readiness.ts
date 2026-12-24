import { connectorForUrl } from "@/lib/connectors/catalog";
import type { PiPluginEntry } from "@/lib/pi/pi-bridge";

/** 插件的待授权服务器：http(s) MCP 组件端点命中 Connector 目录 OAuth 型 */
export function pendingPluginAuthServers(
  entry: Pick<PiPluginEntry, "components">,
): string[] {
  const out: string[] = [];
  for (const c of entry.components.mcpServers) {
    if (!c.enabled || c.transport !== "http" || !c.url) continue;
    const connector = connectorForUrl(c.url);
    if (connector?.auth === "oauth" && !out.includes(c.name)) out.push(c.name);
  }
  return out;
}

export function pluginAuthPolicyOf(
  entry: Pick<PiPluginEntry, "authPolicy" | "readiness">,
): "on_install" | "on_use" {
  return entry.readiness?.auth?.policy ?? entry.authPolicy ?? "on_use";
}

export function shouldAutoPromptPluginAuth(
  entry: Pick<PiPluginEntry, "enabled" | "authPolicy" | "readiness" | "components">,
): { servers: string[]; show: boolean } {
  const servers = pendingPluginAuthServers(entry);
  const show =
    entry.enabled &&
    pluginAuthPolicyOf(entry) === "on_install" &&
    servers.length > 0;
  return { servers, show };
}

/** 配置缺口（missing/stale）需要先走配置弹窗；无 configSchema 时不提示配置 */
export function pluginConfigNeedsAttention(
  entry: Pick<PiPluginEntry, "configSchema" | "configState" | "readiness">,
): boolean {
  if (!entry.configSchema?.length) return false;
  const state = entry.configState?.state ?? entry.readiness?.config;
  return state === "missing" || state === "stale";
}

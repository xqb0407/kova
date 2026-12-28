/** 插件 ON_INSTALL 自动配置/授权流程去重（每个插件版本+待授权服务器集合只弹一次）。 */
import { createHash } from "node:crypto";
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";

export const PLUGIN_AUTH_PROMPTED_KV_KEY = "pi.pluginAuthPrompted";
let keys = new Set<string>();
let loaded = false;
let loading: Promise<void> | undefined;

export function resetPluginAuthPromptForTest(): void {
  keys = new Set();
  loaded = false;
  loading = undefined;
}

function promptKey(pluginId: string, version: string, servers: readonly string[]): string {
  const digest = createHash("sha256")
    .update([...servers].sort().join("\0"))
    .digest("hex")
    .slice(0, 16);
  return `${pluginId}@${version}:${digest}`;
}

export async function initPluginAuthPrompt(): Promise<void> {
  if (loaded) return;
  loading ??= (async () => {
    try {
      const row = await kvGet(PLUGIN_AUTH_PROMPTED_KV_KEY);
      if (!row?.value) return;
      const parsed = JSON.parse(row.value) as unknown;
      if (Array.isArray(parsed)) {
        keys = new Set(parsed.filter((x): x is string => typeof x === "string").slice(-512));
      }
    } catch (err) {
      logErr("plugin-auth-prompt:", err instanceof Error ? err.message : String(err));
    } finally {
      loaded = true;
      loading = undefined;
    }
  })();
  await loading;
}

export async function pluginAuthPromptShown(
  pluginId: string,
  version: string,
  servers: readonly string[],
): Promise<boolean> {
  await initPluginAuthPrompt();
  return keys.has(promptKey(pluginId, version, servers));
}

export async function markPluginAuthPrompted(
  pluginId: string,
  version: string,
  servers: readonly string[],
): Promise<void> {
  await initPluginAuthPrompt();
  keys.add(promptKey(pluginId, version, servers));
  while (keys.size > 512) {
    const first = keys.values().next().value;
    if (typeof first !== "string") break;
    keys.delete(first);
  }
  try {
    await kvSet(PLUGIN_AUTH_PROMPTED_KV_KEY, JSON.stringify([...keys]));
  } catch (err) {
    logErr("plugin-auth-prompt save:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * 插件安装后引导技能状态（kv `pi.pluginOnboarding`，跨窗口/重启一致）。
 * 没有记录 = pending；技能变化（升级换了 onboardingSkill）视为重新 pending。
 */
import { kvGet, kvSet } from "../storage/hostdb";
import { logErr } from "../log";

export const PLUGIN_ONBOARDING_KV_KEY = "pi.pluginOnboarding";
export type PluginOnboardingStatus = "pending" | "completed" | "dismissed";
type Entry = { skill: string; status: "completed" | "dismissed"; at: string };
let state: Record<string, Entry> = {};
let loaded = false;
let loading: Promise<void> | undefined;

export function resetPluginOnboardingForTest(): void {
  state = {};
  loaded = false;
  loading = undefined;
}

export async function initPluginOnboarding(): Promise<void> {
  if (loaded) return;
  loading ??= (async () => {
    try {
      const row = await kvGet(PLUGIN_ONBOARDING_KV_KEY);
      if (!row?.value) return;
      const parsed = JSON.parse(row.value) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const next: Record<string, Entry> = {};
      for (const [pluginId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const v = value as Record<string, unknown>;
        if (
          typeof v.skill === "string" &&
          v.skill &&
          (v.status === "completed" || v.status === "dismissed")
        ) {
          next[pluginId] = {
            skill: v.skill,
            status: v.status,
            at: typeof v.at === "string" ? v.at : "",
          };
        }
      }
      state = next;
    } catch (err) {
      logErr("plugin-onboarding:", err instanceof Error ? err.message : String(err));
    } finally {
      loaded = true;
      loading = undefined;
    }
  })();
  await loading;
}

export async function pluginOnboardingState(
  pluginId: string,
  skillName: string,
): Promise<PluginOnboardingStatus> {
  await initPluginOnboarding();
  const entry = state[pluginId];
  if (!entry || entry.skill !== skillName) return "pending";
  return entry.status;
}

export async function markPluginOnboarding(
  pluginId: string,
  action: "completed" | "dismissed" | "reset",
  skillName?: string,
): Promise<PluginOnboardingStatus> {
  await initPluginOnboarding();
  if (action === "reset") {
    delete state[pluginId];
  } else if (skillName?.trim()) {
    state[pluginId] = {
      skill: skillName.trim(),
      status: action,
      at: new Date().toISOString(),
    };
  } else {
    throw new Error("mark_plugin_onboarding: skillName is required");
  }
  try {
    await kvSet(PLUGIN_ONBOARDING_KV_KEY, JSON.stringify(state));
  } catch (err) {
    logErr("plugin-onboarding save:", err instanceof Error ? err.message : String(err));
  }
  return action === "reset" ? "pending" : action;
}

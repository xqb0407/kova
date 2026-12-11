/**
 * 智能体运行设置（设置 → 智能体 → 智能体配置）：并发上限 + 后台任务。
 *
 * 事实源在 SQLite kv（pi.subagentMaxConcurrency / pi.backgroundTasks*）；
 * 工具执行时实时读内存配置，不重建工具表。并发默认 8、范围 [1, 16]，
 * 后台任务总开关默认开（只是把 runInBackground 参数下发给模型，是否后台由
 * 模型按任务决定；用户仍可在设置页关闭）——值域由 pi-protocol 的常量统一
 * 约束，桌面端和 sidecar 用同一份边界。
 */
import {
  kvGet,
  kvSet,
} from "../storage/hostdb";
import { logErr } from "../log";
import {
  BACKGROUND_TASK_REPORT_MODE_DEFAULT,
  BACKGROUND_TASKS_ENABLED_DEFAULT,
  normalizeBackgroundTaskReportMode,
  SUBAGENT_MAX_CONCURRENCY_DEFAULT,
  SUBAGENT_MAX_CONCURRENCY_MAX,
  SUBAGENT_MAX_CONCURRENCY_MIN,
  type BackgroundTaskReportMode,
} from "pi-protocol";

export const SUBAGENT_SETTINGS_KV_KEY = "pi.subagentMaxConcurrency";
export const BACKGROUND_TASKS_ENABLED_KV_KEY = "pi.backgroundTasksEnabled";
export const BACKGROUND_TASK_REPORT_KV_KEY = "pi.backgroundTaskReport";

let current = SUBAGENT_MAX_CONCURRENCY_DEFAULT;
let backgroundTasksEnabled = BACKGROUND_TASKS_ENABLED_DEFAULT;
let backgroundTaskReport: BackgroundTaskReportMode = BACKGROUND_TASK_REPORT_MODE_DEFAULT;
let stateLoad: Promise<void> | undefined;

/** 任意来源（kv JSON / 协议消息）的宽松规整；非法值回落默认 */
export function normalizeSubagentMaxConcurrency(raw: unknown): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim()
        ? Number(raw)
        : Number.NaN;
  const value = Number.isFinite(n) ? Math.round(n) : SUBAGENT_MAX_CONCURRENCY_DEFAULT;
  return Math.min(
    Math.max(value, SUBAGENT_MAX_CONCURRENCY_MIN),
    SUBAGENT_MAX_CONCURRENCY_MAX,
  );
}

/** 启动装配调一次（index.ts 闸门内）；幂等（同 hooks 的 stateLoad 模式） */
export function initSubagentSettings(): Promise<void> {
  stateLoad ??= (async () => {
    try {
      const row = await kvGet(SUBAGENT_SETTINGS_KV_KEY);
      if (row?.value) {
        current = normalizeSubagentMaxConcurrency(JSON.parse(row.value));
      }
    } catch (err) {
      logErr(
        "subagent-settings: load failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
    try {
      const row = await kvGet(BACKGROUND_TASKS_ENABLED_KV_KEY);
      if (row?.value !== undefined) {
        backgroundTasksEnabled = JSON.parse(row.value) === true;
      }
    } catch (err) {
      logErr(
        "subagent-settings: background tasks load failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
    try {
      const row = await kvGet(BACKGROUND_TASK_REPORT_KV_KEY);
      if (row?.value !== undefined) {
        backgroundTaskReport = normalizeBackgroundTaskReportMode(JSON.parse(row.value));
      }
    } catch (err) {
      logErr(
        "subagent-settings: background report load failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  return stateLoad;
}

export function getSubagentMaxConcurrency(): number {
  return current;
}

/** 全量覆盖：内存即时生效并落 kv；持久化失败仅记日志（下次启动回落） */
export async function setSubagentMaxConcurrency(raw: unknown): Promise<number> {
  current = normalizeSubagentMaxConcurrency(raw);
  try {
    await kvSet(SUBAGENT_SETTINGS_KV_KEY, JSON.stringify(current));
  } catch (err) {
    logErr(
      "subagent-settings: save failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  return current;
}

/* ---------------------- 后台任务 ---------------------- */

/** 任意来源的宽松布尔规整；无法判定返回 undefined（调用方保留现值） */
function coerceBoolean(raw: unknown): boolean | undefined {
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  return undefined;
}

/** 后台任务总开关：关 = Task 工具不下发 runInBackground 参数（模型看不到就不会尝试） */
export function getBackgroundTasksEnabled(): boolean {
  return backgroundTasksEnabled;
}

/** 完成回投方式：auto = 空闲时自动续一轮；inbox = 只写 Inbox */
export function getBackgroundTaskReportMode(): BackgroundTaskReportMode {
  return backgroundTaskReport;
}

export type BackgroundTaskSettings = {
  enabled: boolean;
  report: BackgroundTaskReportMode;
};

/** 全量覆盖两项后台任务设置：内存即时生效并落 kv；单项缺省保留现值 */
export async function setBackgroundTaskSettings(
  input: { enabled?: unknown; report?: unknown } = {},
): Promise<BackgroundTaskSettings> {
  const enabled = coerceBoolean(input.enabled);
  if (enabled !== undefined) backgroundTasksEnabled = enabled;
  if (input.report !== undefined) {
    backgroundTaskReport = normalizeBackgroundTaskReportMode(input.report);
  }
  const next: BackgroundTaskSettings = {
    enabled: backgroundTasksEnabled,
    report: backgroundTaskReport,
  };
  try {
    await kvSet(BACKGROUND_TASKS_ENABLED_KV_KEY, JSON.stringify(next.enabled));
    await kvSet(BACKGROUND_TASK_REPORT_KV_KEY, JSON.stringify(next.report));
  } catch (err) {
    logErr(
      "subagent-settings: background tasks save failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
  return next;
}

/** 测试辅助：清内存与装载缓存，不删 kv */
export function resetSubagentSettingsForTest(): void {
  current = SUBAGENT_MAX_CONCURRENCY_DEFAULT;
  backgroundTasksEnabled = BACKGROUND_TASKS_ENABLED_DEFAULT;
  backgroundTaskReport = BACKGROUND_TASK_REPORT_MODE_DEFAULT;
  stateLoad = undefined;
}

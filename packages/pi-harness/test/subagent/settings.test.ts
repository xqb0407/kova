import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initLocalStorage, kvGet } from "../../src/storage/hostdb";
import {
  BACKGROUND_TASK_REPORT_KV_KEY,
  BACKGROUND_TASKS_ENABLED_KV_KEY,
  SUBAGENT_SETTINGS_KV_KEY,
  getBackgroundTaskReportMode,
  getBackgroundTasksEnabled,
  getSubagentMaxConcurrency,
  initSubagentSettings,
  normalizeSubagentMaxConcurrency,
  resetSubagentSettingsForTest,
  setBackgroundTaskSettings,
  setSubagentMaxConcurrency,
} from "../../src/subagent/settings";
import {
  BACKGROUND_TASK_REPORT_MODE_DEFAULT,
  SUBAGENT_MAX_CONCURRENCY_DEFAULT,
  SUBAGENT_MAX_CONCURRENCY_MAX,
  SUBAGENT_MAX_CONCURRENCY_MIN,
} from "pi-protocol";
import { subagentConcurrencyState } from "../../src/subagent/tools";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-subagent-settings-"));
initLocalStorage(path.join(tmp, "state.db"));

beforeEach(() => {
  resetSubagentSettingsForTest();
});

describe("normalizeSubagentMaxConcurrency", () => {
  test("非法值回落默认", () => {
    expect(normalizeSubagentMaxConcurrency(undefined)).toBe(SUBAGENT_MAX_CONCURRENCY_DEFAULT);
    expect(normalizeSubagentMaxConcurrency("")).toBe(SUBAGENT_MAX_CONCURRENCY_DEFAULT);
    expect(normalizeSubagentMaxConcurrency("abc")).toBe(SUBAGENT_MAX_CONCURRENCY_DEFAULT);
    expect(normalizeSubagentMaxConcurrency(Number.NaN)).toBe(SUBAGENT_MAX_CONCURRENCY_DEFAULT);
  });

  test("按共享值域钳制并取整", () => {
    expect(normalizeSubagentMaxConcurrency(0)).toBe(SUBAGENT_MAX_CONCURRENCY_MIN);
    expect(normalizeSubagentMaxConcurrency(99)).toBe(SUBAGENT_MAX_CONCURRENCY_MAX);
    expect(normalizeSubagentMaxConcurrency(5.6)).toBe(6);
    expect(normalizeSubagentMaxConcurrency("7")).toBe(7);
  });
});

describe("set/get/init", () => {
  test("保存后内存即时生效并落 kv", async () => {
    expect(getSubagentMaxConcurrency()).toBe(SUBAGENT_MAX_CONCURRENCY_DEFAULT);
    const saved = await setSubagentMaxConcurrency(5);
    expect(saved).toBe(5);
    expect(getSubagentMaxConcurrency()).toBe(5);
    expect(JSON.parse((await kvGet(SUBAGENT_SETTINGS_KV_KEY))!.value)).toBe(5);
  });

  test("启动恢复读回 kv；清内存后重新 init 仍拿到保存值", async () => {
    await setSubagentMaxConcurrency(3);
    resetSubagentSettingsForTest();
    expect(getSubagentMaxConcurrency()).toBe(SUBAGENT_MAX_CONCURRENCY_DEFAULT);
    await initSubagentSettings();
    expect(getSubagentMaxConcurrency()).toBe(3);
  });

  test("Task/resume 的并发状态读取运行时上限，并用实际运行数判定", async () => {
    const run = {
      delegations: new Map<string, { status: string }>(),
    } as unknown as Parameters<typeof subagentConcurrencyState>[0];
    for (let i = 0; i < 3; i += 1) {
      run.delegations.set(`d${i}`, { status: "running" } as never);
    }
    await setSubagentMaxConcurrency(3);
    expect(subagentConcurrencyState(run)).toEqual({
      running: 3,
      limit: 3,
      reached: true,
    });
    await setSubagentMaxConcurrency(4);
    expect(subagentConcurrencyState(run)).toEqual({
      running: 3,
      limit: 4,
      reached: false,
    });
  });
});

describe("后台任务设置（enabled / report）", () => {
  test("默认开 + auto（模型仍按任务选择 runInBackground，用户可在设置页关闭）", () => {
    expect(getBackgroundTasksEnabled()).toBe(true);
    expect(getBackgroundTaskReportMode()).toBe(BACKGROUND_TASK_REPORT_MODE_DEFAULT);
  });

  test("保存即时生效并落 kv；非法值保留现值/回落默认", async () => {
    const saved = await setBackgroundTaskSettings({ enabled: true, report: "inbox" });
    expect(saved).toEqual({ enabled: true, report: "inbox" });
    expect(getBackgroundTasksEnabled()).toBe(true);
    expect(getBackgroundTaskReportMode()).toBe("inbox");
    expect(JSON.parse((await kvGet(BACKGROUND_TASKS_ENABLED_KV_KEY))!.value)).toBe(true);
    expect(JSON.parse((await kvGet(BACKGROUND_TASK_REPORT_KV_KEY))!.value)).toBe("inbox");

    // enabled 非法（undefined 之外无法判定的值）保留现值；report 非法回落 auto
    const bad = await setBackgroundTaskSettings({ enabled: "yes", report: "sometimes" });
    expect(bad.enabled).toBe(true);
    expect(bad.report).toBe("auto");
  });

  test("启动恢复读回 kv（显式关闭的老用户不被默认值覆盖）", async () => {
    await setBackgroundTaskSettings({ enabled: false, report: "inbox" });
    resetSubagentSettingsForTest();
    expect(getBackgroundTasksEnabled()).toBe(true); // 未加载 kv 前的默认值
    await initSubagentSettings();
    expect(getBackgroundTasksEnabled()).toBe(false);
    expect(getBackgroundTaskReportMode()).toBe("inbox");
  });
});

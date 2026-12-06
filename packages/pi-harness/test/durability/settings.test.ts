/**
 * 崩溃恢复设置：默认值、规整、kv 装载/保存、缺省字段保留。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCrashRecoveryMode } from "pi-protocol";
import { initStorage } from "../../src/storage/storage";
import { kvSet } from "../../src/storage/hostdb";
import {
  CRASH_RECOVERY_KV_KEY,
  getCrashRecoveryMode,
  initCrashRecoverySettings,
  resetCrashRecoverySettingsForTest,
  setCrashRecoveryMode,
} from "../../src/durability/settings";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kova-durability-settings-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
  resetCrashRecoverySettingsForTest();
});

function setup(): void {
  const tmp = tempDir();
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
  resetCrashRecoverySettingsForTest();
}

describe("crashRecovery setting", () => {
  test("默认 auto；非法值回落 auto", () => {
    setup();
    expect(getCrashRecoveryMode()).toBe("auto");
    expect(normalizeCrashRecoveryMode("bogus")).toBe("auto");
  });

  test("set/get 往返；undefined 保留现值", async () => {
    setup();
    expect(await setCrashRecoveryMode("manual")).toBe("manual");
    expect(getCrashRecoveryMode()).toBe("manual");
    expect(await setCrashRecoveryMode(undefined)).toBe("manual");
    expect(await setCrashRecoveryMode("off")).toBe("off");
  });

  test("启动装载从 kv 恢复", async () => {
    setup();
    await kvSet(CRASH_RECOVERY_KV_KEY, JSON.stringify("off"));
    resetCrashRecoverySettingsForTest();
    await initCrashRecoverySettings();
    expect(getCrashRecoveryMode()).toBe("off");
  });

  test("坏 kv JSON 回落默认 auto", async () => {
    setup();
    await kvSet(CRASH_RECOVERY_KV_KEY, "{not-json");
    resetCrashRecoverySettingsForTest();
    await initCrashRecoverySettings();
    expect(getCrashRecoveryMode()).toBe("auto");
  });

  test("set → reset → init 持久化往返", async () => {
    setup();
    await setCrashRecoveryMode("manual");
    resetCrashRecoverySettingsForTest();
    await initCrashRecoverySettings();
    expect(getCrashRecoveryMode()).toBe("manual");
  });
});

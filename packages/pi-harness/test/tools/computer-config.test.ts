/**
 * 电脑控制开关的默认值与持久化：三项必须默认全关（方案 §7 的硬要求），
 * 写错其中一个就等于把"操作用户真实桌面"变成默认能力。
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  applyComputerConfig,
  COMPUTER_KV_KEY,
  DEFAULT_COMPUTER_CONFIG,
  getComputerConfig,
  initComputerConfig,
  normalizeComputerConfig,
  resetComputerConfigForTest,
} from "../../src/tools/computer-config";
import { initLocalStorage, kvGet, resetStorageForTest } from "../../src/storage/hostdb";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-computer-config-"));

beforeAll(() => {
  // 钉到临时库：不碰真实应用数据（与 browser-config 测试同口径）
  initLocalStorage(path.join(tmp, "state.db"));
});

afterAll(() => {
  resetComputerConfigForTest();
  resetStorageForTest();
});

describe("normalizeComputerConfig", () => {
  test("缺省/非法输入一律全关", () => {
    expect(normalizeComputerConfig(null)).toEqual(DEFAULT_COMPUTER_CONFIG);
    expect(normalizeComputerConfig(undefined)).toEqual(DEFAULT_COMPUTER_CONFIG);
    expect(normalizeComputerConfig({ enabled: "yes", foreground: 1 })).toEqual(
      DEFAULT_COMPUTER_CONFIG,
    );
  });

  test("默认值本身就是全关", () => {
    expect(DEFAULT_COMPUTER_CONFIG).toEqual({
      enabled: false,
      foreground: false,
      observeImage: false,
    });
  });

  test("合法布尔透传，缺项回落默认", () => {
    expect(normalizeComputerConfig({ enabled: true })).toEqual({
      enabled: true,
      foreground: false,
      observeImage: false,
    });
  });
});

describe("持久化", () => {
  test("applyComputerConfig 落 kv `pi.computer`，重新载入能读回", async () => {
    const applied = await applyComputerConfig({
      enabled: true,
      foreground: true,
      observeImage: false,
    });
    expect(applied.foreground).toBe(true);
    expect(getComputerConfig().enabled).toBe(true);
    const row = await kvGet(COMPUTER_KV_KEY);
    expect(row?.value).toBeTruthy();
    // 主进程与 harness 读同一行：这里校验的是"写进去的形状"，主进程按同名键解析
    expect(JSON.parse(row?.value ?? "{}")).toEqual({
      enabled: true,
      foreground: true,
      observeImage: false,
    });

    resetComputerConfigForTest();
    await initComputerConfig();
    expect(getComputerConfig()).toEqual({
      enabled: true,
      foreground: true,
      observeImage: false,
    });
  });
});

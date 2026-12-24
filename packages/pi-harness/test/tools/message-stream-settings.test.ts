import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initLocalStorage, kvGet } from "../../src/storage/hostdb";
import {
  MESSAGE_STREAM_CONFIG_DEFAULTS,
  MESSAGE_STREAM_SETTINGS_KV_KEY,
  getMessageStreamConfig,
  initMessageStreamSettings,
  normalizeMessageStreamConfig,
  resetMessageStreamSettingsForTest,
  setMessageStreamConfig,
} from "../../src/tools/message-stream-settings";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-message-stream-settings-"));
initLocalStorage(path.join(tmp, "state.db"));

beforeEach(() => resetMessageStreamSettingsForTest());
afterEach(() => resetMessageStreamSettingsForTest());

describe("normalizeMessageStreamConfig", () => {
  test("缺省/非对象回落默认（显示思考过程开启）", () => {
    expect(normalizeMessageStreamConfig(undefined)).toEqual(
      MESSAGE_STREAM_CONFIG_DEFAULTS,
    );
    expect(normalizeMessageStreamConfig(null)).toEqual(
      MESSAGE_STREAM_CONFIG_DEFAULTS,
    );
    expect(normalizeMessageStreamConfig("bogus")).toEqual(
      MESSAGE_STREAM_CONFIG_DEFAULTS,
    );
    expect(MESSAGE_STREAM_CONFIG_DEFAULTS.showReasoning).toBe(true);
  });

  test("合法布尔值保留，非法字段回落默认", () => {
    expect(normalizeMessageStreamConfig({ showReasoning: false })).toEqual({
      showReasoning: false,
    });
    expect(normalizeMessageStreamConfig({ showReasoning: "false" })).toEqual({
      showReasoning: true,
    });
  });
});

describe("set/get/init", () => {
  test("保存后内存即时生效并落 kv", async () => {
    const saved = await setMessageStreamConfig({ showReasoning: false });
    expect(saved).toEqual({ showReasoning: false });
    expect(getMessageStreamConfig()).toEqual(saved);
    expect(JSON.parse((await kvGet(MESSAGE_STREAM_SETTINGS_KV_KEY))!.value)).toEqual(
      saved,
    );
  });

  test("启动恢复读回 kv", async () => {
    await setMessageStreamConfig({ showReasoning: false });
    resetMessageStreamSettingsForTest();
    expect(getMessageStreamConfig()).toEqual(MESSAGE_STREAM_CONFIG_DEFAULTS);
    await initMessageStreamSettings();
    expect(getMessageStreamConfig()).toEqual({ showReasoning: false });
  });
});

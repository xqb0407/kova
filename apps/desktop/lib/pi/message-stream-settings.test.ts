import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

/**
 * 消息流显示设置镜像的数据安全约束：
 * 1. 水合前保存会被拒绝（否则默认值会覆盖已存配置）；
 * 2. 旧回执/旧失败不覆盖更新的乐观状态，失败回滚到服务端确认值。
 */

type Req = Record<string, unknown>;
type Deferred = { resolve: (value: unknown) => void; reject: (err: unknown) => void };
type Settings = { showReasoning: boolean };

let server: Settings = { showReasoning: true };
const calls: Req[] = [];
let deferred: Deferred[] = [];
let manualSaves = false;

mockModule("@/lib/pi/pi-bridge", () => ({
  piRequest: (payload: Req) => {
    calls.push(payload);
    if (manualSaves && payload.type === "set_message_stream_settings") {
      return new Promise((resolve, reject) => deferred.push({ resolve, reject }));
    }
    return Promise.resolve({
      type: "message_stream_settings",
      settings: server,
    });
  },
}));

afterAll(() => restoreAllMocks());

const {
  MESSAGE_STREAM_SETTINGS_DEFAULT,
  getMessageStreamSettings,
  initMessageStreamSettings,
  isMessageStreamSettingsHydrated,
  resetMessageStreamSettingsForTest,
  saveMessageStreamSettings,
} = await import("./message-stream-settings");
await new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetMessageStreamSettingsForTest();
  server = { showReasoning: true };
  calls.length = 0;
  deferred = [];
  manualSaves = false;
});

describe("message stream settings mirror", () => {
  test("水合：拉到 sidecar 真值后才标记 hydrated", async () => {
    expect(isMessageStreamSettingsHydrated()).toBe(false);
    server = { showReasoning: false };
    await initMessageStreamSettings();
    expect(isMessageStreamSettingsHydrated()).toBe(true);
    expect(getMessageStreamSettings()).toEqual({ showReasoning: false });
  });

  test("水合前保存被拒绝，且不会发出 set_message_stream_settings", async () => {
    await expect(
      saveMessageStreamSettings({ showReasoning: false }),
    ).rejects.toThrow("not loaded");
    expect(calls.some((c) => c.type === "set_message_stream_settings")).toBe(false);
  });

  test("保存乐观生效，回执后以 sidecar 规整值为准", async () => {
    await initMessageStreamSettings();
    manualSaves = true;
    const saving = saveMessageStreamSettings({ showReasoning: false });
    expect(getMessageStreamSettings()).toEqual({ showReasoning: false });
    deferred[0]!.resolve({
      type: "message_stream_settings",
      settings: { showReasoning: false },
    });
    await saving;
    expect(getMessageStreamSettings()).toEqual({ showReasoning: false });
  });

  test("最新保存失败回滚到服务端确认值，不回到未确认快照", async () => {
    server = { showReasoning: false };
    await initMessageStreamSettings();
    manualSaves = true;

    const a = saveMessageStreamSettings({ showReasoning: true });
    const b = saveMessageStreamSettings({ showReasoning: false });
    deferred[0]!.resolve({
      type: "message_stream_settings",
      settings: { showReasoning: true },
    });
    await a;
    deferred[1]!.reject(new Error("boom"));
    await expect(b).rejects.toThrow("boom");

    // A 已服务端确认，B 失败：回滚到 A
    expect(getMessageStreamSettings()).toEqual({ showReasoning: true });
    expect(MESSAGE_STREAM_SETTINGS_DEFAULT).toEqual({ showReasoning: true });
  });
});

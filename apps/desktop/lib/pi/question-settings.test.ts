import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

/**
 * 提问设置镜像的两条数据安全约束：
 * 1. 水合前保存会被拒绝（否则默认档会覆盖已存配置）；
 * 2. 旧回执/旧失败不覆盖更新的乐观状态，失败回滚到服务端确认值。
 */

type Req = Record<string, unknown>;
type Deferred = { resolve: (value: unknown) => void; reject: (err: unknown) => void };
type Settings = {
  defaultMode: "block" | "skip" | "auto";
  goalMode: "block" | "skip" | "auto";
  planMode: "block" | "skip" | "auto";
};

const SERVER: Settings = { defaultMode: "auto", goalMode: "skip", planMode: "block" };
let responder: (req: Req) => unknown = () => ({
  type: "question_settings",
  settings: SERVER,
});
const calls: Req[] = [];
let deferred: Deferred[] = [];
let manualSaves = false;

mockModule("@/lib/pi/pi-bridge", () => ({
  piRequest: (payload: Req) => {
    calls.push(payload);
    if (manualSaves && payload.type === "set_question_settings") {
      return new Promise((resolve, reject) => deferred.push({ resolve, reject }));
    }
    const res = responder(payload);
    return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
  },
}));

afterAll(() => restoreAllMocks());

const {
  QUESTION_SETTINGS_DEFAULT,
  getQuestionSettings,
  initQuestionSettings,
  isQuestionSettingsHydrated,
  resetQuestionSettingsForTest,
  saveQuestionSettings,
} = await import("./question-settings");
await new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetQuestionSettingsForTest();
  calls.length = 0;
  deferred = [];
  manualSaves = false;
  responder = () => ({ type: "question_settings", settings: SERVER });
});

describe("question settings mirror", () => {
  test("水合：拉到 sidecar 真值后才标记 hydrated", async () => {
    expect(isQuestionSettingsHydrated()).toBe(false);
    responder = () => ({
      type: "question_settings",
      settings: { defaultMode: "block", goalMode: "block", planMode: "auto" },
    });
    await initQuestionSettings();
    expect(isQuestionSettingsHydrated()).toBe(true);
    expect(getQuestionSettings()).toEqual({
      defaultMode: "block",
      goalMode: "block",
      planMode: "auto",
    });
  });

  test("水合前保存被拒绝，且不会发出 set_question_settings", async () => {
    await expect(
      saveQuestionSettings({ ...QUESTION_SETTINGS_DEFAULT, defaultMode: "block" }),
    ).rejects.toThrow("not loaded");
    expect(calls.some((c) => c.type === "set_question_settings")).toBe(false);
  });

  test("旧回执不覆盖更新的乐观状态（严格 FIFO 回执）", async () => {
    await initQuestionSettings();
    manualSaves = true;
    const a = saveQuestionSettings({ ...getQuestionSettings(), defaultMode: "skip" });
    const b = saveQuestionSettings({ ...getQuestionSettings(), goalMode: "block" });
    expect(deferred.length).toBe(2);

    // 第一次回执先到：只含 A 的 payload，不能把 B 的乐观改动刷回去
    deferred[0]!.resolve({
      type: "question_settings",
      settings: { defaultMode: "skip", goalMode: "skip", planMode: "block" },
    });
    await a;
    expect(getQuestionSettings().goalMode).toBe("block");

    deferred[1]!.resolve({
      type: "question_settings",
      settings: { defaultMode: "skip", goalMode: "block", planMode: "block" },
    });
    await b;
    expect(getQuestionSettings()).toEqual({
      defaultMode: "skip",
      goalMode: "block",
      planMode: "block",
    });
  });

  test("最新保存失败回滚到服务端确认值，不回到未确认快照", async () => {
    responder = () => ({
      type: "question_settings",
      settings: { defaultMode: "auto", goalMode: "block", planMode: "block" },
    });
    await initQuestionSettings();
    manualSaves = true;

    const a = saveQuestionSettings({ ...getQuestionSettings(), defaultMode: "skip" });
    const b = saveQuestionSettings({ ...getQuestionSettings(), goalMode: "auto" });
    deferred[0]!.resolve({
      type: "question_settings",
      settings: { defaultMode: "skip", goalMode: "block", planMode: "block" },
    });
    await a;
    deferred[1]!.reject(new Error("boom"));
    await expect(b).rejects.toThrow("boom");

    // A 已服务端确认，B 失败：回滚到 A，而不是 A+B 的未确认乐观值
    expect(getQuestionSettings()).toEqual({
      defaultMode: "skip",
      goalMode: "block",
      planMode: "block",
    });
  });
});

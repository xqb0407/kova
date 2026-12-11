import { afterAll, describe, expect, test } from "bun:test";
import { mockModule, restoreAllMocks } from "@/lib/testing/mock-module";

type Req = Record<string, unknown>;

let responder: (req: Req) => unknown = (_req) => ({
  type: "sandbox",
  settings: {
    tier: "workspace",
    network: "allow",
    allowPackageCaches: true,
    onUnavailable: "deny",
  },
});
const calls: Req[] = [];

mockModule("@/lib/pi/pi-bridge", () => ({
  piRequest: (payload: Req) => {
    calls.push(payload);
    const res = responder(payload);
    return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
  },
}));

afterAll(() => restoreAllMocks());

const {
  SANDBOX_DEFAULT,
  getSandboxSettings,
  initSandboxSettings,
  isSandboxActive,
  resetSandboxSettingsForTest,
  saveSandboxSettings,
} = await import("./sandbox");
await new Promise((resolve) => setTimeout(resolve, 0));

describe("sandbox settings mirror", () => {
  test("水合：get_sandbox 真值覆盖发布默认 off", async () => {
    resetSandboxSettingsForTest();
    await initSandboxSettings();
    expect(getSandboxSettings().tier).toBe("workspace");
    expect(getSandboxSettings().envForced).toBe(false);
    expect(calls.some((c) => c.type === "get_sandbox")).toBe(true);
  });

  test("水合：envForced 进入镜像（环境变量强开）", async () => {
    resetSandboxSettingsForTest();
    responder = () => ({
      type: "sandbox",
      settings: { ...SANDBOX_DEFAULT, tier: "workspace" },
      envForced: true,
    });
    await initSandboxSettings();
    expect(getSandboxSettings().envForced).toBe(true);
    // 恢复默认 responder，避免污染后续用例
    responder = () => ({
      type: "sandbox",
      settings: {
        tier: "workspace",
        network: "allow",
        allowPackageCaches: true,
        onUnavailable: "deny",
      },
    });
  });

  test("保存：set_sandbox 带整包，镜像以后端回执为准；envForced 不落库", async () => {
    const next = {
      ...SANDBOX_DEFAULT,
      tier: "workspace" as const,
      network: "deny" as const,
      envForced: true,
    };
    responder = () => ({
      type: "sandbox",
      settings: { ...next, envForced: false },
      envForced: false,
    });
    await saveSandboxSettings(next);
    expect(getSandboxSettings()).toEqual({ ...next, envForced: false });
    const sent = calls.at(-1) as { type: string; settings: Record<string, unknown> };
    expect(sent.type).toBe("set_sandbox");
    expect(sent.settings).toEqual({
      tier: "workspace",
      network: "deny",
      allowPackageCaches: true,
      onUnavailable: "deny",
    });
    expect(sent.settings.envForced).toBeUndefined();
  });

  test("保存失败：回滚到上一份并抛出", async () => {
    const before = getSandboxSettings();
    responder = () => new Error("write failed");
    await expect(
      saveSandboxSettings({ ...before, network: "allow" }),
    ).rejects.toThrow("write failed");
    expect(getSandboxSettings()).toEqual(before);
  });

  test("isSandboxActive：档位、env 强开与 kill switch 的优先级", () => {
    expect(isSandboxActive({ ...SANDBOX_DEFAULT, tier: "off" })).toBe(false);
    expect(isSandboxActive({ ...SANDBOX_DEFAULT, tier: "workspace" })).toBe(true);
    expect(
      isSandboxActive({ ...SANDBOX_DEFAULT, tier: "off", envForced: true }),
    ).toBe(true);
    expect(
      isSandboxActive({ ...SANDBOX_DEFAULT, tier: "workspace", envDisabled: true }),
    ).toBe(false);
  });
});

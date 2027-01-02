/**
 * 远程网关端口配置纯函数测试：
 * 默认值/非法存储回落、输入校验、随机模式 listen 0、重启判定、绑定错误翻译。
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_REMOTE_PORT,
  formatGatewayBindError,
  needsGatewayRestart,
  normalizeStoredPortConfig,
  parseExplicitListenPort,
  parseRemotePortInput,
  parseRemotePortModeInput,
  resolveListenPort,
} from "../main/remote-port";

describe("normalizeStoredPortConfig", () => {
  test("缺省为随机端口，同时保留固定端口 8787 供切回时回填", () => {
    expect(normalizeStoredPortConfig({})).toEqual({
      mode: "random",
      port: DEFAULT_REMOTE_PORT,
    });
    expect(
      normalizeStoredPortConfig({ mode: null, port: null }),
    ).toEqual({ mode: "random", port: 8787 });
  });

  test("读取保存的固定端口与随机模式", () => {
    expect(normalizeStoredPortConfig({ mode: "fixed", port: "9001" })).toEqual({
      mode: "fixed",
      port: 9001,
    });
    expect(
      normalizeStoredPortConfig({ mode: "random", port: "9001" }),
    ).toEqual({ mode: "random", port: 9001 });
  });

  test("非法模式与端口安全回落", () => {
    expect(
      normalizeStoredPortConfig({ mode: "weird", port: "abc" }),
    ).toEqual({ mode: "random", port: 8787 });
    expect(normalizeStoredPortConfig({ port: "0" })).toEqual({
      mode: "random",
      port: 8787,
    });
    expect(normalizeStoredPortConfig({ port: "65536" })).toEqual({
      mode: "random",
      port: 8787,
    });
    expect(normalizeStoredPortConfig({ port: "12.5" })).toEqual({
      mode: "random",
      port: 8787,
    });
    expect(normalizeStoredPortConfig({ port: "0x10" })).toEqual({
      mode: "random",
      port: 8787,
    });
  });
});

describe("parseRemotePortInput", () => {
  test("接受 1–65535 的整数（数字或数字字符串）", () => {
    expect(parseRemotePortInput(8788)).toBe(8788);
    expect(parseRemotePortInput(" 9000 ")).toBe(9000);
    expect(parseRemotePortInput(1)).toBe(1);
    expect(parseRemotePortInput(65535)).toBe(65535);
  });

  test("拒绝 0、负数、超界、小数、空值与文本", () => {
    for (const bad of [0, -1, 65536, 12.5, "", "  ", "abc", null, undefined, NaN]) {
      expect(() => parseRemotePortInput(bad)).toThrow();
    }
    // 非数字/字符串类型与十六进制/科学计数法字符串都不接受
    for (const bad of [true, false, [8788], { port: 8788 }, "0x10", "1e3", "+80"]) {
      expect(() => parseRemotePortInput(bad)).toThrow();
    }
  });
});

describe("parseExplicitListenPort", () => {
  test("缺省回 null；0 / '0' 表示本次随机；正数走严格校验", () => {
    expect(parseExplicitListenPort(null)).toBeNull();
    expect(parseExplicitListenPort(undefined)).toBeNull();
    expect(parseExplicitListenPort(0)).toBe(0);
    expect(parseExplicitListenPort(" 0 ")).toBe(0);
    expect(parseExplicitListenPort(18787)).toBe(18787);
    expect(parseExplicitListenPort(" 8788 ")).toBe(8788);
  });

  test("空串、布尔、非法端口不得误判为随机端口", () => {
    for (const bad of ["", "  ", false, true, [], {}, -1, 65536, "abc"]) {
      expect(() => parseExplicitListenPort(bad)).toThrow();
    }
  });
});

describe("parseRemotePortModeInput", () => {
  test("只接受 fixed / random", () => {
    expect(parseRemotePortModeInput("fixed")).toBe("fixed");
    expect(parseRemotePortModeInput("random")).toBe("random");
    expect(() => parseRemotePortModeInput("auto")).toThrow();
    expect(() => parseRemotePortModeInput(undefined)).toThrow();
  });
});

describe("resolveListenPort", () => {
  test("固定返回端口号，随机返回 0", () => {
    expect(resolveListenPort({ mode: "fixed", port: 8788 })).toBe(8788);
    expect(resolveListenPort({ mode: "random", port: 8788 })).toBe(0);
  });
});

describe("needsGatewayRestart", () => {
  test("未运行时不触发重启（只保存配置）", () => {
    expect(
      needsGatewayRestart(
        { mode: "fixed", port: 8787 },
        { mode: "random", port: 8787 },
        null,
      ),
    ).toBe(false);
  });

  test("固定端口变化才重启；当前实际端口已是目标时不重启", () => {
    expect(
      needsGatewayRestart(
        { mode: "fixed", port: 8787 },
        { mode: "fixed", port: 8788 },
        8787,
      ),
    ).toBe(true);
    expect(
      needsGatewayRestart(
        { mode: "fixed", port: 8787 },
        { mode: "fixed", port: 8787 },
        8787,
      ),
    ).toBe(false);
    // 随机模式分到的端口正好被定为固定端口：无需断开现有连接
    expect(
      needsGatewayRestart(
        { mode: "random", port: 8787 },
        { mode: "fixed", port: 53422 },
        53422,
      ),
    ).toBe(false);
  });

  test("切到随机时重启一次；已是随机重复保存不重启", () => {
    expect(
      needsGatewayRestart(
        { mode: "fixed", port: 8787 },
        { mode: "random", port: 8787 },
        8787,
      ),
    ).toBe(true);
    expect(
      needsGatewayRestart(
        { mode: "random", port: 8787 },
        { mode: "random", port: 8787 },
        53422,
      ),
    ).toBe(false);
  });
});

describe("formatGatewayBindError", () => {
  test("识别端口占用与权限不足，其他错误原样返回", () => {
    expect(
      formatGatewayBindError(
        "failed to bind 0.0.0.0:8787: listen EADDRINUSE: address already in use",
        8787,
      ),
    ).toContain("已被占用");
    expect(
      formatGatewayBindError(
        "failed to bind 127.0.0.1:80: listen EACCES: permission denied",
        80,
      ),
    ).toContain("没有权限");
    expect(formatGatewayBindError("some other failure", 8787)).toBe(
      "some other failure",
    );
  });
});

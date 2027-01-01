import { describe, expect, test } from "bun:test";
import { buildTaskkillArgs, pathLockKey } from "../main/tool-exec";

describe("Windows 平台专项单测（无 Windows 主机也可覆盖纯逻辑）", () => {
  test("taskkill 参数：/PID <pid> /T /F（异步 spawn 调用契约）", () => {
    expect(buildTaskkillArgs(4321)).toEqual(["/PID", "4321", "/T", "/F"]);
    expect(buildTaskkillArgs(1)).toEqual(["/PID", "1", "/T", "/F"]);
  });

  test("文件锁键在 win32 下忽略大小写，POSIX 保留原样", () => {
    const a = "C:\\nonexistent-kova-dir\\MixedCase.TXT";
    const b = "c:\\nonexistent-kova-dir\\mixedcase.txt";
    expect(pathLockKey(a, "win32")).toBe(pathLockKey(b, "win32"));
    const posix = "/nonexistent-kova-dir/MixedCase.TXT";
    expect(pathLockKey(posix, "darwin")).toBe(posix);
    expect(pathLockKey(posix, "win32")).not.toBe(posix);
  });
});

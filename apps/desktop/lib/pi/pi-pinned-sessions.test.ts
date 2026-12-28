/**
 * 侧边栏置顶集合测试：纯快照逻辑（toggle 翻转、pinSession 只置顶不反转）。
 * 不装伪 window——load/persist 对缺 window 均安全（与 pi-unread-sessions 同款），
 * 避免同进程多测试文件模块求值顺序的脆弱性。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  getPinnedSessions,
  isSessionPinned,
  pinSession,
  togglePinSession,
} from "./pi-pinned-sessions";

beforeEach(() => {
  for (const id of getPinnedSessions()) togglePinSession(id);
  expect(getPinnedSessions()).toEqual([]);
});

describe("pi-pinned-sessions", () => {
  test("pinSession 只置顶、不反转：重复调用幂等", () => {
    pinSession("side-1");
    expect(isSessionPinned("side-1")).toBe(true);
    expect(getPinnedSessions()).toEqual(["side-1"]);
    // 已置顶的会话再走一次「置顶到侧边栏」不会被反转成取消置顶
    pinSession("side-1");
    expect(isSessionPinned("side-1")).toBe(true);
    expect(getPinnedSessions()).toEqual(["side-1"]);
  });

  test("新置顶排在最前；toggle 对已置顶的会话是取消", () => {
    pinSession("a");
    pinSession("b");
    expect(getPinnedSessions()).toEqual(["b", "a"]);
    togglePinSession("a");
    expect(getPinnedSessions()).toEqual(["b"]);
    expect(isSessionPinned("a")).toBe(false);
  });

  test("undefined id 恒为未置顶（草稿无 remoteId）", () => {
    expect(isSessionPinned(undefined)).toBe(false);
  });
});

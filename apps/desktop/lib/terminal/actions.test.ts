/**
 * 快捷命令前端 store 单测（mock 桌面桥，不引 React/Electron）：
 * 刷新归一化、保存/删除参数与缓存更新。
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

type Call = { cmd: string; args: Record<string, unknown> };
const calls: Call[] = [];
let responses: Record<string, unknown> = {};

mock.module("@/desktop-bridge/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    return responses[cmd] ?? { actions: [] };
  },
}));

mock.module("@/desktop-bridge/event", () => ({
  listen: async () => () => {},
}));

mock.module("@/lib/desktop-env", () => ({
  isDesktop: () => true,
}));

const {
  DEFAULT_TERMINAL_ACTION_ICON,
  deleteTerminalAction,
  refreshTerminalActions,
  saveTerminalAction,
} = await import("./actions");

beforeEach(() => {
  calls.length = 0;
  responses = {};
});

describe("terminal action store", () => {
  test("刷新按列表归一化（缺 icon 回落默认，坏条目丢弃）", async () => {
    responses.terminal_actions_list = {
      actions: [
        {
          id: "a1",
          name: "dev",
          command: "npm run dev",
          sortOrder: 0,
          createdAt: "now",
          updatedAt: "now",
        },
        { id: "bad", name: "x" },
      ],
    };
    const list = await refreshTerminalActions();
    expect(calls[0]?.cmd).toBe("terminal_actions_list");
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe("a1");
    expect(list[0]!.icon).toBe(DEFAULT_TERMINAL_ACTION_ICON);
  });

  test("保存透传 id/name/icon/command 并采用应答列表", async () => {
    responses.terminal_actions_save = {
      actions: [
        {
          id: "a2",
          name: "test",
          icon: "code",
          command: "bun test",
          sortOrder: 0,
          createdAt: "",
          updatedAt: "",
        },
      ],
    };
    const list = await saveTerminalAction({
      name: "test",
      icon: "code",
      command: "bun test",
    });
    expect(calls[0]?.cmd).toBe("terminal_actions_save");
    expect(calls[0]?.args).toMatchObject({
      name: "test",
      icon: "code",
      command: "bun test",
    });
    expect(calls[0]?.args.id).toBeUndefined();
    expect(list[0]!.icon).toBe("code");
  });

  test("删除按 id 调用并刷新缓存", async () => {
    responses.terminal_actions_delete = { actions: [] };
    const list = await deleteTerminalAction("a2");
    expect(calls[0]?.cmd).toBe("terminal_actions_delete");
    expect(calls[0]?.args).toEqual({ id: "a2" });
    expect(list).toEqual([]);
  });
});

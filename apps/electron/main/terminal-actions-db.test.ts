/**
 * 终端 Action 存储单测：建表、默认图标、排序、更新、删除与校验。
 * 用内存 SQLite（bun:sqlite 驱动），不引 Electron。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { openDb, type Db } from "./db";
import {
  DEFAULT_TERMINAL_ACTION_ICON,
  deleteTerminalAction,
  initTerminalActionTables,
  listTerminalActions,
  saveTerminalAction,
} from "./terminal-actions-db";

let db: Db | null = null;

function setup(): Db {
  db = openDb(":memory:");
  initTerminalActionTables(db);
  return db;
}

afterEach(() => {
  db?.close();
  db = null;
});

describe("terminal_actions CRUD", () => {
  test("空表 + 新建默认图标 + 追加排序", () => {
    const d = setup();
    expect(listTerminalActions(d)).toEqual([]);

    const first = saveTerminalAction(d, {
      name: "  启动开发服务  ",
      command: "npm run dev",
    });
    expect(first).toHaveLength(1);
    expect(first[0]!.name).toBe("启动开发服务");
    expect(first[0]!.icon).toBe(DEFAULT_TERMINAL_ACTION_ICON);
    expect(first[0]!.command).toBe("npm run dev");
    expect(first[0]!.sortOrder).toBe(0);

    const next = saveTerminalAction(d, {
      name: "跑测试",
      icon: "code",
      command: "bun test",
    });
    expect(next).toHaveLength(2);
    expect(next[1]!.name).toBe("跑测试");
    expect(next[1]!.sortOrder).toBe(1);
  });

  test("更新保持 id/createdAt，替换字段", () => {
    const d = setup();
    const created = saveTerminalAction(d, {
      name: "dev",
      icon: "play",
      command: "npm run dev",
    })[0]!;
    const updated = saveTerminalAction(d, {
      id: created.id,
      name: "dev server",
      icon: "code",
      command: "pnpm dev",
    });
    expect(updated).toHaveLength(1);
    expect(updated[0]!.id).toBe(created.id);
    expect(updated[0]!.createdAt).toBe(created.createdAt);
    expect(updated[0]!.name).toBe("dev server");
    expect(updated[0]!.icon).toBe("code");
    expect(updated[0]!.command).toBe("pnpm dev");
  });

  test("删除返回剩余列表；删除不存在 id 幂等", () => {
    const d = setup();
    const created = saveTerminalAction(d, {
      name: "dev",
      command: "npm run dev",
    })[0]!;
    expect(deleteTerminalAction(d, created.id)).toEqual([]);
    expect(deleteTerminalAction(d, created.id)).toEqual([]);
    expect(deleteTerminalAction(d, "missing")).toEqual([]);
  });

  test("名称/命令校验与坏图标回落默认", () => {
    const d = setup();
    expect(() =>
      saveTerminalAction(d, { name: " ", command: "echo hi" }),
    ).toThrow("名称不能为空");
    expect(() =>
      saveTerminalAction(d, { name: "x", command: " \n " }),
    ).toThrow("命令不能为空");

    const saved = saveTerminalAction(d, {
      name: "x",
      icon: "javascript:alert(1)",
      command: "echo hi",
    });
    expect(saved[0]!.icon).toBe(DEFAULT_TERMINAL_ACTION_ICON);
  });

  test("CRLF 入库时归一为 LF", () => {
    const d = setup();
    const saved = saveTerminalAction(d, {
      name: "multi",
      command: "echo a\r\necho b\r",
    });
    expect(saved[0]!.command).toBe("echo a\necho b\n");
  });
});

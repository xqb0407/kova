/**
 * Electron 宿主 data.ts 的 sessions.unread 读写与迁移（与 local.ts 镜像一致）。
 */
import { describe, expect, mock, test } from "bun:test";
import { tmpdir } from "node:os";

mock.module("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    getAppPath: () => tmpdir(),
    isPackaged: false,
    setName: () => {},
    setPath: () => {},
  },
  shell: { openPath: async () => "", openExternal: async () => {} },
}));

const { openDb } = await import("../main/db");
const { handleHostQuery, initTables } = await import("../main/data");

describe("host_query sessions unread", () => {
  test("旧库迁移补 unread 列，session_set_unread 与 session_list 一致", () => {
    const db = openDb(":memory:");
    db.exec(
      "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    );
    db.exec(
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', first_message TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
    );
    db.exec(
      "INSERT INTO sessions (id, title, created_at, updated_at) VALUES ('legacy-1', 'old', '2026-01-01', '2026-01-01')",
    );

    initTables(db);
    const list = () =>
      handleHostQuery(db, "session_list", {}) as {
        id: string;
        unread?: number;
      }[];

    expect(list().find((r) => r.id === "legacy-1")?.unread).toBe(0);

    handleHostQuery(db, "session_set_unread", {
      sessionId: "legacy-1",
      unread: true,
    });
    expect(list().find((r) => r.id === "legacy-1")?.unread).toBe(1);

    // touch 不改动未读位
    handleHostQuery(db, "session_touch", {
      sessionId: "legacy-1",
      now: new Date().toISOString(),
      title: "new",
      firstMessage: "hi",
      added: 1,
    });
    expect(list().find((r) => r.id === "legacy-1")?.unread).toBe(1);

    handleHostQuery(db, "session_set_unread", {
      sessionId: "legacy-1",
      unread: false,
    });
    expect(list().find((r) => r.id === "legacy-1")?.unread).toBe(0);
  });
});

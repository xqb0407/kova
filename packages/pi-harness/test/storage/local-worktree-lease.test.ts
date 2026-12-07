/**
 * 本地传输层（本地 SQLite）对「受管 Worktree 会话租约」的处理。
 *
 * 租约释放挂在每一轮 prompt 的 finally 上、对所有会话执行；本地模式没有受管
 * Worktree，它必须是 no-op——落到 unknown 分支会让本地直跑/ACP/standalone 每轮
 * 都在 stderr 打一段堆栈。创建/提交受管 Worktree 会话仍然明确报错（需要桌面宿主）。
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  commitWorktreeSession,
  initLocalStorage,
  leaseWorktreeSession,
  resetStorageForTest,
} from "../../src/storage/hostdb";

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-local-lease-"));

beforeAll(() => {
  resetStorageForTest();
  initLocalStorage(path.join(tmp, "state.db"));
});

afterAll(() => {
  resetStorageForTest();
  rmSync(tmp, { recursive: true, force: true });
});

describe("本地传输层的 Worktree 会话租约", () => {
  test("获取/释放租约是 no-op，不抛错", async () => {
    await expect(leaseWorktreeSession("s1", "req-1", false)).resolves.toBeUndefined();
    await expect(leaseWorktreeSession("s1", "req-1", true)).resolves.toBeUndefined();
  });

  test("提交受管 Worktree 会话仍然报「需要桌面宿主」", async () => {
    await expect(commitWorktreeSession("s1")).rejects.toThrow("受管 Worktree 需要桌面宿主");
  });
});

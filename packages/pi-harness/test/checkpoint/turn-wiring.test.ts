import { afterAll, describe, test, expect } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentTurnOf,
  hasConcurrentTurn,
  isTurnShared,
  noteActiveTurn,
  running,
} from "../../src/sessions/registry";
import {
  hasConcurrentWorkspaceLease,
  listWorkspaceLeases,
  releaseAllWorkspaceLeases,
  workspacePathsOverlap,
} from "../../src/sessions/workspace-lease";
import type { Running } from "../../src/types";

/** 租约目录隔离：不能让测试写进真实的 ~/.kova/run-leases */
const LEASE_DIR = mkdtempSync(join(tmpdir(), "kova-run-lease-"));
process.env.KOVA_RUN_LEASE_DIR = LEASE_DIR;
afterAll(() => {
  releaseAllWorkspaceLeases();
  rmSync(LEASE_DIR, { force: true, recursive: true });
});

/**
 * 检查点回合键的接线路径：tools.ts 在 write/edit execute 里经 currentTurnOf 取
 * {sessionId, requestId} 作为 store 的会话/回合键。这里锁住两端的契约：
 * noteActiveTurn 登记什么，currentTurnOf 就能给工具什么；轮结束即清空——
 * 工具若在轮外执行拿到空对象，会降级为不记（绝不猜测归属）。
 *
 * （不用 mock.module 造假宿主走完整 execute：那是进程级 mock，本仓测试纪律
 * 禁止——见 test/agent/summarize-request.test.ts 头注。）
 */

describe("checkpoint turn wiring", () => {
  test("round trip: noteActiveTurn → currentTurnOf → clear", () => {
    const thread = "thread-cp-wiring";
    expect(currentTurnOf(thread)).toEqual({});

    noteActiveTurn(thread, true, "sess-1", "req-42");
    expect(currentTurnOf(thread)).toEqual({ sessionId: "sess-1", requestId: "req-42" });

    // steer 注入不携带新 id：保留当前轮已有的 requestId，不能被 undefined 覆盖
    noteActiveTurn(thread, true, "sess-1", undefined);
    expect(currentTurnOf(thread).sessionId).toBe("sess-1");
    expect(currentTurnOf(thread).requestId).toBe("req-42");

    // 恢复：下一次带 id 的通报重新写回
    noteActiveTurn(thread, true, "sess-1", "req-43");
    expect(currentTurnOf(thread).requestId).toBe("req-43");

    noteActiveTurn(thread, false);
    expect(currentTurnOf(thread)).toEqual({});
  });

  test("同工作区并发轮次标 shared；不同 cwd 不标；轮结束后仍可查", () => {
    const run = (threadId: string, cwd: string): Running =>
      ({
        threadId,
        sessionId: `sess-${threadId}`,
        cwd,
        agent: {},
      }) as unknown as Running;

    running.set("cp-a", run("cp-a", "/w"));
    running.set("cp-b", run("cp-b", "/w/")); // 尾斜杠归一化后同一工作区
    running.set("cp-c", run("cp-c", "/other"));

    noteActiveTurn("cp-a", true, "sess-cp-a", "req-a");
    expect(isTurnShared("sess-cp-a", "req-a")).toBe(false);

    // 后来者在同 cwd 开轮：双方都置 shared
    noteActiveTurn("cp-b", true, "sess-cp-b", "req-b");
    expect(isTurnShared("sess-cp-a", "req-a")).toBe(true);
    expect(isTurnShared("sess-cp-b", "req-b")).toBe(true);

    // 不同工作区互不影响
    noteActiveTurn("cp-c", true, "sess-cp-c", "req-c");
    expect(isTurnShared("sess-cp-c", "req-c")).toBe(false);
    expect(hasConcurrentTurn("sess-cp-c", "/other")).toBe(false);

    // 边界窗口：A 先结束、B 还在跑 → A 的 settle 仍应看到同 cwd 活跃轮
    noteActiveTurn("cp-a", false);
    expect(hasConcurrentTurn("sess-cp-a", "/w")).toBe(true);
    expect(hasConcurrentTurn("sess-cp-b", "/w")).toBe(false); // 只剩 C（不同 cwd）

    // 轮结束（settle 可能晚于 noteActiveTurn(false)）：标记保留供结算查询
    noteActiveTurn("cp-b", false);
    noteActiveTurn("cp-c", false);
    expect(isTurnShared("sess-cp-a", "req-a")).toBe(true);
    expect(isTurnShared("sess-cp-c", "req-c")).toBe(false);

    running.delete("cp-a");
    running.delete("cp-b");
    running.delete("cp-c");
  });

  test("父子 cwd 与项目外部根也算同一工作区", () => {
    const parent = {
      threadId: "cp-parent",
      sessionId: "sess-parent",
      cwd: "/w",
      externalDirs: [{ path: "/shared", label: "shared" }],
      agent: {},
    } as unknown as Running;
    const child = {
      threadId: "cp-child",
      sessionId: "sess-child",
      cwd: "/w/sub",
      externalDirs: [],
      agent: {},
    } as unknown as Running;
    running.set("cp-parent", parent);
    running.set("cp-child", child);

    noteActiveTurn("cp-parent", true, "sess-parent", "req-parent");
    noteActiveTurn("cp-child", true, "sess-child", "req-child");
    expect(isTurnShared("sess-parent", "req-parent")).toBe(true);
    expect(isTurnShared("sess-child", "req-child")).toBe(true);

    // 主 cwd 不同，但共享项目附加根 → 同样重叠
    const extA = {
      threadId: "cp-ext-a",
      sessionId: "sess-ext-a",
      cwd: "/w-a",
      externalDirs: [{ path: "/shared", label: "shared" }],
      agent: {},
    } as unknown as Running;
    const extB = {
      threadId: "cp-ext-b",
      sessionId: "sess-ext-b",
      cwd: "/w-b",
      externalDirs: [{ path: "/shared", label: "shared" }],
      agent: {},
    } as unknown as Running;
    running.set("cp-ext-a", extA);
    running.set("cp-ext-b", extB);
    noteActiveTurn("cp-ext-a", true, "sess-ext-a", "req-ext-a");
    noteActiveTurn("cp-ext-b", true, "sess-ext-b", "req-ext-b");
    expect(isTurnShared("sess-ext-a", "req-ext-a")).toBe(true);
    expect(isTurnShared("sess-ext-b", "req-ext-b")).toBe(true);

    for (const id of ["cp-parent", "cp-child", "cp-ext-a", "cp-ext-b"]) {
      noteActiveTurn(id, false);
      running.delete(id);
    }
  });

  test("workspacePathsOverlap：同一目录/父子目录/跨盘符路径", () => {
    expect(workspacePathsOverlap(["/w"], ["/w/"])).toBe(true);
    expect(workspacePathsOverlap(["/w"], ["/w/sub"])).toBe(true);
    expect(workspacePathsOverlap(["/w/sub"], ["/w"])).toBe(true);
    expect(workspacePathsOverlap(["/w"], ["/other"])).toBe(false);
    expect(workspacePathsOverlap(["/shared"], ["/shared/deep"])).toBe(true);
  });

  test("run 未 resolve：cwdOverride 也能登记租约并参与并发判定", () => {
    noteActiveTurn("nr-a", true, "sess-nr-a", "req-nr-a", "/lease-w");
    expect(
      listWorkspaceLeases().some((lease) => lease.sessionId === "sess-nr-a"),
    ).toBe(true);
    noteActiveTurn("nr-b", true, "sess-nr-b", "req-nr-b", "/lease-w/sub");
    expect(isTurnShared("sess-nr-a", "req-nr-a")).toBe(true);
    expect(hasConcurrentTurn("sess-nr-a", "/lease-w")).toBe(true);
    noteActiveTurn("nr-a", false);
    noteActiveTurn("nr-b", false);
  });

  test("租约文件：轮开始写入，结束后保留 ended 痕迹供 settle 尾检", () => {
    const thread = "lease-lifecycle";
    running.set(thread, {
      threadId: thread,
      sessionId: "sess-lease",
      cwd: "/lease-w",
      externalDirs: [],
      agent: {},
    } as unknown as Running);
    noteActiveTurn(thread, true, "sess-lease", "req-lease");
    const active = listWorkspaceLeases().find(
      (lease) => lease.sessionId === "sess-lease",
    );
    expect(active).toBeDefined();
    expect(active?.endedAt).toBeUndefined();

    noteActiveTurn(thread, false);
    const ended = listWorkspaceLeases().find(
      (lease) => lease.sessionId === "sess-lease",
    );
    expect(ended).toBeDefined();
    expect(typeof ended?.endedAt).toBe("number");
    // 普通 turn 开始（不传 sinceMs）不把刚结束的租约算并发
    expect(hasConcurrentWorkspaceLease("sess-local", "/lease-w")).toBe(false);
    // settle 尾检（sinceMs 早于 endedAt）命中；晚于 endedAt 则不命中
    const at = ended!.endedAt!;
    expect(
      hasConcurrentWorkspaceLease("sess-local", "/lease-w", [], at - 1),
    ).toBe(true);
    expect(
      hasConcurrentWorkspaceLease("sess-local", "/lease-w", [], at + 1),
    ).toBe(false);
    running.delete(thread);
  });

  test("跨进程租约：别的 pid 在同工作区 → hasConcurrentTurn=true", () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 5000)"], {
      stdio: "ignore",
    });
    const leaseFile = join(LEASE_DIR, "other-process.json");
    try {
      writeFileSync(
        leaseFile,
        JSON.stringify({
          pid: child.pid,
          sessionId: "sess-other-process",
          requestId: "req-other",
          cwd: "/lease-w",
          externalDirs: [],
          heartbeatAt: Date.now(),
        }),
        "utf8",
      );
      expect(hasConcurrentWorkspaceLease("sess-local", "/lease-w")).toBe(true);
      expect(hasConcurrentTurn("sess-local", "/lease-w")).toBe(true);
      // 不同工作区不命中
      expect(hasConcurrentWorkspaceLease("sess-local", "/other-w")).toBe(false);
    } finally {
      child.kill();
      rmSync(leaseFile, { force: true });
    }
  });
});

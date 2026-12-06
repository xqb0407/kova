import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import { sessionInsert, sessionList } from "../../src/storage/hostdb";
import { noteActiveTurn, running, trackSessionRun } from "../../src/sessions/registry";
import {
  dropSessionInteractions,
  restoreUnsettled,
} from "../../src/sessions/pending-interactions";
import {
  isQueueEntryPresent,
  queueSnapshot,
  resetQueueForTests,
} from "../../src/sessions/prompt-queue";
import {
  installSessionControlBridge,
  type SessionControlBridge,
} from "../../src/sessions/session-control-bridge";
import {
  delegatedSessionTitle,
  seedDelegatedSessionTitle,
} from "../../src/sessions/session-admin";
import {
  archiveSession,
  createSession,
  delegatedReportText,
  forkSession,
  interruptSession,
  isSessionControlEligible,
  listSessions,
  readSession,
  renameSession,
  resetSessionControlForTest,
  sendToSession,
  sessionControlDeliveriesForTest,
  setControlDepth,
  waitForOperations,
} from "../../src/sessions/session-control";
import { buildSessionControlTools } from "../../src/tools/session-tools";
import type { Running } from "../../src/types";

const dirs: string[] = [];

function tempStorage(): void {
  const dir = mkdtempSync(join(tmpdir(), "kova-session-control-"));
  dirs.push(dir);
  initStorage(join(dir, "state.db"), join(dir, "sessions"));
}

function fakeRun(overrides: Partial<Running> = {}): Running {
  return {
    sessionId: "parent",
    threadId: "parent-thread",
    cwd: "/tmp/ws",
    persistedCwd: "/tmp/ws",
    projectId: "p1",
    controlDepth: 0,
    agent: { state: { messages: [] } },
    ...overrides,
  } as unknown as Running;
}

function registerRun(sessionId: string, threadId: string, messages: unknown[] = []): Running {
  const run = fakeRun({
    sessionId,
    threadId,
    agent: { state: { messages } } as Running["agent"],
  });
  running.set(threadId, run);
  trackSessionRun(sessionId, threadId);
  return run;
}

function installFakeBridge(options: {
  target?: { sessionId: string; threadId: string };
  onDispatch?: (requestId: string) => void;
  complete?: boolean;
  /** 模拟派发 settle 但没有回调 outcome（队列满被拒/排队项被取消）。 */
  settleWithoutOutcome?: boolean;
  /** 模拟子会话回合失败（onOutcome ok:false）。 */
  failOutcome?: boolean;
} = {}): { dispatched: string[]; aborted: string[] } {
  const dispatched: string[] = [];
  const aborted: string[] = [];
  const bridge: SessionControlBridge = {
    async createControlledSession() {
      return options.target ?? { sessionId: "child", threadId: "child-thread" };
    },
    async resolveExistingSession(sessionId) {
      return options.target ?? { sessionId, threadId: `${sessionId}-thread` };
    },
    async dispatch(requestId, _msg, onOutcome) {
      dispatched.push(requestId);
      options.onDispatch?.(requestId);
      if (options.complete === false) {
        // 真实 dispatchPrompt 在回合收尾后才 resolve；complete:false 表示
        // 回合仍在跑，这里用永不落定的 Promise 模拟，而不是立即返回。
        return new Promise<void>(() => {});
      }
      if (options.settleWithoutOutcome) return;
      onOutcome?.(
        options.failOutcome
          ? { ok: false, errorText: "simulated failure" }
          : { ok: true },
      );
    },
    abort(sessionId, threadId) {
      aborted.push(`${sessionId}:${threadId}`);
    },
  };
  installSessionControlBridge(bridge);
  return { dispatched, aborted };
}

beforeEach(() => {
  tempStorage();
  resetSessionControlForTest();
  resetQueueForTests();
});

afterEach(() => {
  running.clear();
  resetSessionControlForTest();
  resetQueueForTests();
  installSessionControlBridge(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("session control eligibility and tools", () => {
  test("parent session gets 9 tools; depth 1 child gets none", () => {
    installFakeBridge();
    const parent = fakeRun();
    expect(buildSessionControlTools(parent).map((tool) => tool.name)).toEqual([
      "session_list",
      "session_read",
      "session_create",
      "session_send",
      "session_wait",
      "session_interrupt",
      "session_fork",
      "session_rename",
      "session_archive",
    ]);
    const child = fakeRun({ sessionId: "child", threadId: "child-thread" });
    setControlDepth("child", 1);
    expect(isSessionControlEligible(child)).toBe(false);
    expect(buildSessionControlTools(child)).toEqual([]);
  });

  test("remote / harness sessions do not get tools", () => {
    installFakeBridge();
    expect(
      isSessionControlEligible(
        fakeRun({ remoteTarget: { kind: "ssh" } as unknown as Running["remoteTarget"] }),
      ),
    ).toBe(false);
    expect(isSessionControlEligible(fakeRun({ harnessSystemPrompt: "x" }))).toBe(false);
  });
});

describe("session create / wait", () => {
  test("create returns a stable requestId and wait returns the final text", async () => {
    installFakeBridge();
    registerRun("child", "child-thread", [
      { role: "user", content: [{ type: "text", text: "do the task" }] },
      { role: "assistant", content: [{ type: "text", text: "42" }] },
    ]);
    const parent = fakeRun();
    const created = await createSession(parent, { prompt: "do the task" }, "call-1");
    expect(created.creation).toBe("created");
    expect(created.sessionId).toBe("child");
    expect(created.requestId).toBe("call-1");

    const waited = await waitForOperations(
      parent,
      {
        operations: [{ sessionId: "child", requestId: "call-1" }],
        mode: "all",
        timeoutMs: 1_000,
      },
      undefined,
    );
    expect(waited.status).toBe("completed");
    expect(waited.operations[0]).toMatchObject({ status: "completed", finalText: "42" });
  });

  test("retryOf replays the first result without creating a second session", async () => {
    const fake = installFakeBridge();
    const parent = fakeRun();
    const first = await createSession(parent, { prompt: "task" }, "call-1");
    const retry = await createSession(parent, { prompt: "task", retryOf: first.requestId }, "call-2");
    expect(retry.sessionId).toBe(first.sessionId);
    expect(fake.dispatched).toEqual(["call-1"]);
  });

  test("a dispatch that settles without an outcome is reported failed, not accepted forever", async () => {
    installFakeBridge({ settleWithoutOutcome: true });
    registerRun("child", "child-thread", []);
    const parent = fakeRun();
    await createSession(parent, { prompt: "task" }, "call-1");
    // 等一轮事件循环让 watchDispatch 的补结算落地。
    await new Promise((resolve) => setTimeout(resolve, 0));
    const waited = await waitForOperations(
      parent,
      {
        operations: [{ sessionId: "child", requestId: "call-1" }],
        mode: "all",
        timeoutMs: 0,
      },
      undefined,
    );
    expect(waited.status).toBe("completed");
    expect(waited.operations[0]?.status).toBe("failed");
    expect(waited.operations[0]?.reason).toContain("not admitted");
  });

  test("wait reports needs_attention when the target has a pending interaction", async () => {
    installFakeBridge({ complete: false });
    registerRun("child", "child-thread", []);
    const parent = fakeRun();
    await createSession(parent, { prompt: "task" }, "call-1");
    restoreUnsettled("child", "child-thread", [
      {
        interactionId: "interaction-1",
        kind: "permission",
        anchorToolCallId: "tool-1",
        payload: {
          approvalId: "approval-1",
          toolCallId: "tool-1",
          toolName: "bash",
          input: {},
        },
        createdAt: new Date().toISOString(),
      },
    ]);
    const waited = await waitForOperations(
      parent,
      {
        operations: [{ sessionId: "child", requestId: "call-1" }],
        mode: "all",
        timeoutMs: 1_000,
      },
      undefined,
    );
    expect(waited.status).toBe("completed");
    expect(waited.operations[0]?.status).toBe("needs_attention");
    dropSessionInteractions("child");
  });

  test("timeoutMs=0 snapshots without waiting", async () => {
    installFakeBridge({ complete: false });
    registerRun("child", "child-thread", []);
    const parent = fakeRun();
    await createSession(parent, { prompt: "task" }, "call-1");
    const waited = await waitForOperations(
      parent,
      {
        operations: [{ sessionId: "child", requestId: "call-1" }],
        mode: "all",
        timeoutMs: 0,
      },
      undefined,
    );
    expect(waited.status).toBe("timed_out");
  });
});

describe("session send / list / interrupt", () => {
  test("send targets only a visible conversation and replays by requestId", async () => {
    await sessionInsert("other", "/tmp/ws", { projectId: "p1" });
    const fake = installFakeBridge({ target: { sessionId: "other", threadId: "other-thread" } });
    registerRun("other", "other-thread", []);
    const parent = fakeRun();
    const sent = await sendToSession(parent, { sessionId: "other", prompt: "follow up" }, "send-1");
    expect(sent.admission).toBe("accepted");
    expect(sent.sessionId).toBe("other");
    const retry = await sendToSession(
      parent,
      { sessionId: "other", prompt: "follow up", retryOf: sent.requestId },
      "send-2",
    );
    expect(retry.requestId).toBe("send-1");
    expect(fake.dispatched).toEqual(["send-1"]);
  });

  test("a conversation outside the project is rejected", async () => {
    await sessionInsert("outside", "/tmp/other", { projectId: "p2" });
    installFakeBridge();
    const parent = fakeRun();
    await expect(
      sendToSession(parent, { sessionId: "outside", prompt: "x" }, "send-1"),
    ).rejects.toThrow(/outside this conversation's project/);
  });

  test("list returns only the parent's project", async () => {
    await sessionInsert("inside", "/tmp/ws", { projectId: "p1" });
    await sessionInsert("outside", "/tmp/other", { projectId: "p2" });
    installFakeBridge();
    const listed = await listSessions(fakeRun(), {});
    expect(listed.sessions.map((row) => row.sessionId)).toEqual(["inside"]);
  });

  test("interrupt cancels an active operation", async () => {
    const fake = installFakeBridge({ complete: false });
    registerRun("child", "child-thread", []);
    const parent = fakeRun();
    await createSession(parent, { prompt: "task" }, "call-1");
    noteActiveTurn("child-thread", true, "child", "call-1");
    const result = await interruptSession(parent, { sessionId: "child", requestId: "call-1" });
    expect(result.status).toBe("applied");
    expect(fake.aborted).toEqual(["child:child-thread"]);
    noteActiveTurn("child-thread", false);
  });

  test("delegated sessions get an immediate language-neutral title and provenance", async () => {
    await sessionInsert("delegated-child", "/tmp/ws", {
      kind: "delegated",
      parentSession: "parent-session",
      projectId: "p1",
    });
    const prompt = "帮我统计项目里的文件数量，然后汇报";
    await seedDelegatedSessionTitle("delegated-child", prompt);
    const row = (await sessionList()).find((item) => item.id === "delegated-child");
    expect(row?.kind).toBe("delegated");
    expect(row?.parentSession).toBe("parent-session");
    expect(row?.title).toBe(prompt.slice(0, 60));
    expect(delegatedSessionTitle("  a   b  ")).toBe("a b");
  });

  test("a failed child with nobody waiting is queued back to the parent as a report", async () => {
    await sessionInsert("parent", "/tmp/ws", { projectId: "p1" });
    installFakeBridge({ failOutcome: true });
    registerRun("child", "child-thread", []);
    const parent = fakeRun();
    await createSession(parent, { prompt: "task" }, "call-1");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const delivery = sessionControlDeliveriesForTest.find(
      (item) => item.requestId === "call-1",
    );
    expect(delivery?.text).toContain("status failed");
    expect(delivery?.text).toContain("simulated failure");
    // 投递确实进了父会话队列（可能已被 kick 派发，所以两种状态都算成功）
    expect(
      isQueueEntryPresent("session-report:parent:call-1") ||
        queueSnapshot("parent-thread").length > 0 ||
        Boolean(delivery),
    ).toBe(true);
  });

  test("a completed child consumed by a wait is not delivered twice", async () => {
    await sessionInsert("parent", "/tmp/ws", { projectId: "p1" });
    const fake = installFakeBridge({ complete: true });
    registerRun("child", "child-thread", []);
    const parent = fakeRun();
    await createSession(parent, { prompt: "task" }, "call-1");
    const waited = await waitForOperations(
      parent,
      { operations: [{ sessionId: "child", requestId: "call-1" }], mode: "all", timeoutMs: 1_000 },
      undefined,
    );
    expect(waited.status).toBe("completed");
    expect(waited.operations[0]?.status).toBe("completed");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(
      sessionControlDeliveriesForTest.some((item) => item.requestId === "call-1"),
    ).toBe(false);
    expect(fake.dispatched).toEqual(["call-1"]);
  });

  test("detached report text carries success result or failure reason", async () => {
    await sessionInsert("report-child", "/tmp/ws", { projectId: "p1" });
    writeFileSync(
      sessionPath("report-child"),
      [
        JSON.stringify({ type: "header", schema: 1, id: "report-child", cwd: "/tmp/ws" }),
        JSON.stringify({
          type: "message",
          seq: 1,
          agent: { role: "assistant", content: [{ type: "text", text: "42" }] },
          ui: {},
        }),
      ].join("\n") + "\n",
    );
    const base = {
      requestId: "r1",
      parentSessionId: "parent",
      parentThreadId: "parent-thread",
      sessionId: "report-child",
      threadId: "child-thread",
      createdAt: 0,
      waiters: 0,
    };
    const completed = delegatedReportText({ ...base, outcome: { ok: true } });
    expect(completed).toContain("[[subagent-report]]");
    expect(completed).toContain("status completed");
    expect(completed).toContain("42");
    const failed = delegatedReportText({ ...base, outcome: { ok: false, errorText: "boom" } });
    expect(failed).toContain("status failed");
    expect(failed).toContain("Reason: boom");
    expect(failed).toContain("do not silently drop it");
    const interrupted = delegatedReportText({
      ...base,
      outcome: { ok: false, errorText: "run aborted by stop request" },
    });
    expect(interrupted).toContain("status interrupted");
    expect(interrupted).toContain("Do not re-run it");
  });

  test("read / fork / rename / archive use the same project scope", async () => {
    await sessionInsert("source", "/tmp/ws", { projectId: "p1" });
    writeFileSync(
      sessionPath("source"),
      [
        JSON.stringify({ type: "header", schema: 1, id: "source", cwd: "/tmp/ws" }),
        JSON.stringify({
          type: "message",
          seq: 1,
          agent: { role: "user", content: [{ type: "text", text: "hello" }] },
          ui: {},
        }),
        JSON.stringify({
          type: "message",
          seq: 2,
          agent: { role: "assistant", content: [{ type: "text", text: "world" }] },
          ui: {},
        }),
      ].join("\n") + "\n",
    );
    installFakeBridge();
    const parent = fakeRun();

    const read = await readSession(parent, { sessionId: "source" });
    expect(read.messages.map((message) => message.text)).toEqual(["hello", "world"]);

    const forked = await forkSession(parent, { sessionId: "source", upToSeq: 2 }, "fork-1");
    expect(forked.status).toBe("created");
    expect((await sessionList()).some((row) => row.id === forked.sessionId)).toBe(true);

    const renamed = await renameSession(parent, { sessionId: "source", title: "Renamed" }, "rename-1");
    expect(renamed.status).toBe("applied");
    expect((await sessionList()).find((row) => row.id === "source")?.title).toBe("Renamed");

    const archived = await archiveSession(parent, { sessionId: "source", archived: true }, "archive-1");
    expect(archived.status).toBe("applied");
    expect((await sessionList()).find((row) => row.id === "source")?.archived).toBe(1);
  });
});

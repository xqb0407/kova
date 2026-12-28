/**
 * 崩溃恢复的协议级测试：thread_snapshot.pendingRun 与 run_resume 的受理面。
 * 不发真实模型请求——只覆盖「读账本 → 分类 → 返回结果」这一段。
 */
import { beforeEach, afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatch } from "../../src/protocol/protocol";
import { appendRunState, scanTranscript } from "../../src/sessions/transcript";
import { sessionPath, initStorage } from "../../src/storage/storage";
import { sessionMetaSet } from "../../src/storage/hostdb";
import { cancelAllEntries, enqueueTurn, queueSnapshot } from "../../src/sessions/prompt-queue";
import { dropRun, running } from "../../src/sessions/sessions";
import { setCrashRecoveryMode, resetCrashRecoverySettingsForTest } from "../../src/durability/settings";
import type { RunStateRow } from "pi-protocol";
import { captureNdjsonStdout } from "../helpers/ndjson";

const tmp = mkdtempSync(join(tmpdir(), "kova-durability-protocol-"));
const lines: string[] = [];
const capture = captureNdjsonStdout(lines);
let origWrite: typeof process.stdout.write;

beforeAll(() => {
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    capture;
});

beforeEach(() => capture.reset());

afterAll(() => {
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    origWrite as unknown as (c: unknown) => boolean;
  resetCrashRecoverySettingsForTest();
  rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  // new_session 会物化驻留 run（缓存保活/驱逐定时器）；测试结束一并摘掉，
  // 避免后续 e2e 文件在满载计时用例里被这些残留定时器拖慢。
  for (const threadId of [...running.keys()]) dropRun(threadId);
  cancelAllEntries();
});

const last = (): Record<string, unknown> => JSON.parse(lines[lines.length - 1]!);

function runRow(sessionId: string, overrides: Partial<RunStateRow> = {}): RunStateRow {
  const now = Date.now();
  return {
    type: "run_state",
    v: 1,
    runId: "run-1",
    sessionId,
    phase: "model_stream",
    step: 1,
    restarts: 0,
    startedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function newSession(): Promise<string> {
  await dispatch("new-session", { type: "new_session", threadId: `th-${Math.random()}`, cwd: tmp });
  const res = last();
  expect(res.type).toBe("session");
  return String(res.sessionId);
}

describe("run_resume 受理面", () => {
  test("crashRecovery=off → disabled", async () => {
    await setCrashRecoveryMode("off");
    const sessionId = await newSession();
    appendRunState(sessionId, runRow(sessionId));
    await dispatch("rr-off", { type: "run_resume", sessionId, runId: "run-1" });
    expect(last()).toMatchObject({ type: "run_resume", result: "disabled" });
  });

  test("自动建议不能绕过 manual 模式", async () => {
    await setCrashRecoveryMode("manual");
    const sessionId = await newSession();
    appendRunState(sessionId, runRow(sessionId));
    await dispatch("rr-auto-manual", {
      type: "run_resume",
      sessionId,
      runId: "run-1",
      source: "auto",
    });
    expect(last()).toMatchObject({ type: "run_resume", result: "disabled" });
  });

  test("user_stop → settled，不自动恢复", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendRunState(
      sessionId,
      runRow(sessionId, { phase: "interrupted", reason: "user_stop" }),
    );
    await dispatch("rr-stop", { type: "run_resume", sessionId, runId: "run-1" });
    expect(last()).toMatchObject({ type: "run_resume", result: "settled" });
  });

  test("restarts 达上限 → restart_limit", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendRunState(sessionId, runRow(sessionId, { restarts: 3 }));
    await dispatch("rr-limit", { type: "run_resume", sessionId, runId: "run-1" });
    expect(last()).toMatchObject({ type: "run_resume", result: "restart_limit" });
  });

  test("runId 不匹配（已有更新的轮）→ settled", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendRunState(sessionId, runRow(sessionId, { runId: "newer-run" }));
    await dispatch("rr-old", { type: "run_resume", sessionId, runId: "run-1" });
    expect(last()).toMatchObject({ type: "run_resume", result: "settled" });
  });
});

describe("thread_snapshot.pendingRun", () => {
  test("崩溃在模型流 → auto 建议", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    const now = Date.now();
    appendFileSync(
      sessionPath(sessionId),
      JSON.stringify({
        type: "message",
        seq: 1,
        ui: null,
        agent: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: now },
      }) + "\n",
    );
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream", updatedAt: now }));
    await dispatch("snap-auto", { type: "thread_snapshot", sessionId });
    const snapshot = last().snapshot as { metadata: { pendingRun?: { recovery?: string } } };
    expect(snapshot.metadata.pendingRun).toMatchObject({ recovery: "auto", runId: "run-1" });
  });

  test("crashRecovery=off → 不带 pendingRun", async () => {
    await setCrashRecoveryMode("off");
    const sessionId = await newSession();
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    await dispatch("snap-off", { type: "thread_snapshot", sessionId });
    const snapshot = last().snapshot as { metadata: Record<string, unknown> };
    expect(snapshot.metadata.pendingRun).toBeUndefined();
  });
});

/* ------------------------------ 场景覆盖矩阵 ------------------------------ */

let caseSeq = 0;
const caseId = (prefix: string) => `${prefix}-${++caseSeq}`;

function appendMessage(
  sessionId: string,
  seq: number,
  agent: Record<string, unknown>,
): void {
  appendFileSync(
    sessionPath(sessionId),
    JSON.stringify({ type: "message", seq, ui: null, agent }) + "\n",
  );
}

function userMessage(text = "hi"): Record<string, unknown> {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantText(text = "done"): Record<string, unknown> {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantToolCall(): Record<string, unknown> {
  return {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-1",
        name: "bash",
        arguments: { command: "sleep 30" },
      },
    ],
    timestamp: Date.now(),
  };
}

function toolResult(): Record<string, unknown> {
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "ok" }],
    isError: false,
    timestamp: Date.now(),
  };
}

async function snapshotFor(
  sessionId: string,
): Promise<Record<string, unknown> | undefined> {
  await dispatch(caseId("snap"), { type: "thread_snapshot", sessionId });
  const snapshot = last().snapshot as
    | { metadata?: { pendingRun?: Record<string, unknown> } }
    | undefined;
  return snapshot?.metadata?.pendingRun;
}

async function resumeFor(
  sessionId: string,
  runId: string,
  source?: "auto" | "manual",
): Promise<Record<string, unknown>> {
  await dispatch(caseId("rr"), {
    type: "run_resume",
    sessionId,
    runId,
    ...(source ? { source } : {}),
  });
  return last();
}

describe("崩溃恢复场景覆盖", () => {
  test("tool_exec：只提示，不自动重跑工具", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, assistantToolCall());
    appendRunState(sessionId, runRow(sessionId, { phase: "tool_exec" }));
    expect(await snapshotFor(sessionId)).toMatchObject({
      recovery: "manual",
      phase: "tool_exec",
    });
    // source=auto 也不能替用户跳过工具中断确认
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
  });

  test("between_steps + toolResult：自动续下一轮模型请求", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, toolResult());
    appendRunState(sessionId, runRow(sessionId, { phase: "between_steps" }));
    expect(await snapshotFor(sessionId)).toMatchObject({ recovery: "auto" });
  });

  test("finishing：视为完成，不提示", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, assistantText());
    appendRunState(sessionId, runRow(sessionId, { phase: "finishing" }));
    expect(await snapshotFor(sessionId)).toBeUndefined();
  });

  test("app_quit：只提示，标注应用退出原因", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, assistantText());
    appendRunState(
      sessionId,
      runRow(sessionId, { phase: "interrupted", reason: "app_quit" }),
    );
    expect(await snapshotFor(sessionId)).toMatchObject({
      recovery: "manual",
      reason: "app_quit",
    });
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
  });

  test("restart_limit：只警告，不再给可失败的「继续」", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream", restarts: 3 }));
    expect(await snapshotFor(sessionId)).toMatchObject({
      recovery: "manual",
      reason: "restart_limit",
    });
    const res = await resumeFor(sessionId, "run-1", "auto");
    expect(res).toMatchObject({ type: "run_resume", result: "restart_limit" });
  });

  test("恢复轮 preparing 窗口：不重复提示/派发", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, userMessage());
    appendRunState(
      sessionId,
      runRow(sessionId, { phase: "preparing", resumeOf: "run-0" }),
    );
    expect(await snapshotFor(sessionId)).toBeUndefined();
  });

  test("resuming 已在途：重复 run_resume 返回 already_running", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendRunState(
      sessionId,
      runRow(sessionId, { phase: "interrupted", reason: "resuming" }),
    );
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "already_running",
    });
  });

  test("有排队用户输入：恢复让位，返回 not_recoverable", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    // 线程键漂移场景：队列挂在 sessionId 下，resident run 还挂在旧随机键下；
    // run_resume 必须两个键都查，不能只看 resident.threadId。
    enqueueTurn("queued-1", sessionId, {
      threadId: sessionId,
      sessionId,
      text: "queued user input",
    });
    expect(queueSnapshot(sessionId).length).toBe(1);
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
    cancelAllEntries(sessionId);
  });

  test("side_chat：不提示、不恢复", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    await sessionMetaSet(sessionId, { kind: "side_chat", parentSession: "" });
    appendMessage(sessionId, 1, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    expect(await snapshotFor(sessionId)).toBeUndefined();
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
  });

  test("归档会话：降级为手动，不自动", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    await dispatch(caseId("archive"), {
      type: "archive_session",
      sessionId,
      archived: true,
    });
    expect(await snapshotFor(sessionId)).toMatchObject({ recovery: "manual" });
    // 归档后旧快照的 auto 请求也必须被拒绝
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
  });

  test("未结算审批/提问：不提示自动恢复", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, assistantToolCall());
    appendFileSync(
      sessionPath(sessionId),
      JSON.stringify({
        type: "pending_interaction",
        interaction: {
          interactionId: "i-1",
          kind: "permission",
          payload: { approvalId: "a-1", toolCallId: "call-1", toolName: "bash" },
        },
      }) + "\n",
    );
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    expect(await snapshotFor(sessionId)).toBeUndefined();
    expect(await resumeFor(sessionId, "run-1", "manual")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
  });

  test("陈旧的 resuming 行：降级为手动，允许重新继续", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 1, userMessage());
    appendRunState(
      sessionId,
      runRow(sessionId, {
        phase: "interrupted",
        reason: "resuming",
        updatedAt: 1,
      }),
    );
    expect(await snapshotFor(sessionId)).toMatchObject({
      recovery: "manual",
    });
    expect(await resumeFor(sessionId, "run-1", "auto")).toMatchObject({
      type: "run_resume",
      result: "not_recoverable",
    });
  });

  test("设置动态切换：off → manual → auto 立即改变建议", async () => {
    const sessionId = await newSession();
    appendMessage(sessionId, 1, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));

    await setCrashRecoveryMode("off");
    expect(await snapshotFor(sessionId)).toBeUndefined();
    await setCrashRecoveryMode("manual");
    expect(await snapshotFor(sessionId)).toMatchObject({ recovery: "manual" });
    await setCrashRecoveryMode("auto");
    expect(await snapshotFor(sessionId)).toMatchObject({ recovery: "auto" });
  });

  test("截断会话：运行账本随历史一起清空", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 0, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    await dispatch(caseId("truncate"), {
      type: "truncate_session",
      sessionId,
      beforeSeq: 0,
    });
    expect(scanTranscript(sessionId).runState).toBeNull();
  });

  test("fork：不继承运行账本", async () => {
    await setCrashRecoveryMode("auto");
    const sessionId = await newSession();
    appendMessage(sessionId, 0, userMessage());
    appendRunState(sessionId, runRow(sessionId, { phase: "model_stream" }));
    await dispatch(caseId("fork"), { type: "fork_session", sessionId });
    const forked = String(last().sessionId ?? "");
    expect(forked).not.toBe("");
    expect(scanTranscript(forked).runState).toBeNull();
  });

  test("会话不存在：run_resume 返回 not_recoverable", async () => {
    await setCrashRecoveryMode("auto");
    expect(
      await resumeFor(`missing-${Date.now()}`, "run-1", "manual"),
    ).toMatchObject({ type: "run_resume", result: "not_recoverable" });
  });
});

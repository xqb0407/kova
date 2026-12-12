import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import { readRunTail } from "../../src/sessions/transcript";

/**
 * 侧栏「可继续」提示的尾部读数：只读文件末段，取最后一条 run_state 与
 * 最后一条可见消息；大 toolCall 参数跨 64KB 块时向后多读直到行完整。
 */

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-run-tail-"));
beforeAll(() => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
});

const header = (id: string) =>
  JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: new Date(0).toISOString() });

const runState = (id: string, phase: string) =>
  JSON.stringify({
    type: "run_state",
    v: 1,
    runId: `run-${id}`,
    sessionId: id,
    phase,
    step: 1,
    restarts: 0,
    startedAt: 1,
    updatedAt: 2,
  });

const userRow = (seq: number, text = "hi") =>
  JSON.stringify({
    type: "message",
    seq,
    ui: null,
    agent: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  });

const assistantRow = (seq: number, args: Record<string, unknown>) =>
  JSON.stringify({
    type: "message",
    seq,
    ui: null,
    agent: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc-plan", name: "plan_exit", arguments: args },
      ],
      timestamp: 2,
    },
  });

describe("readRunTail", () => {
  test("取最后一条 run_state + 末条 assistant toolCall", () => {
    const id = "tail-small";
    writeFileSync(
      sessionPath(id),
      [
        header(id),
        userRow(0),
        assistantRow(1, { rationale: "ready" }),
        runState(id, "tool_exec"),
        "",
      ].join("\n"),
    );
    const tail = readRunTail(id);
    expect(tail.runState?.phase).toBe("tool_exec");
    expect(tail.tailRole).toBe("assistant");
    expect(tail.tailHasToolCalls).toBe(true);
  });

  test("大参数跨 64KB 块：向后多读直到整行可解析", () => {
    const id = "tail-large";
    // 一段 128KB 的中文参数：单行远超一个块，尾部读数必须继续向前拼
    const big = "参数".repeat(32 * 1024);
    writeFileSync(
      sessionPath(id),
      [
        header(id),
        userRow(0),
        assistantRow(1, { rationale: big }),
        runState(id, "model_stream"),
        "",
      ].join("\n"),
    );
    const tail = readRunTail(id);
    expect(tail.runState?.phase).toBe("model_stream");
    expect(tail.tailRole).toBe("assistant");
    expect(tail.tailHasToolCalls).toBe(true);
  });

  test("最后一条是 done：读数照常，但调用方分类后不会给恢复提示", () => {
    const id = "tail-done";
    writeFileSync(
      sessionPath(id),
      [header(id), userRow(0), assistantRow(1, {}), runState(id, "done"), ""].join("\n"),
    );
    const tail = readRunTail(id);
    expect(tail.runState?.phase).toBe("done");
    expect(tail.tailRole).toBe("assistant");
  });

  test("尾段有未结算交互：pendingInteraction=true；结算行配对后为 false", () => {
    const id = "tail-pending";
    const pending = JSON.stringify({
      type: "pending_interaction",
      interaction: {
        interactionId: "ap-1",
        kind: "permission",
        anchorToolCallId: "tc-plan",
        payload: { approvalId: "ap-1", toolCallId: "tc-plan", toolName: "plan_exit", input: {} },
        createdAt: new Date(0).toISOString(),
      },
    });
    const resolved = JSON.stringify({
      type: "interaction_resolved",
      interactionId: "ap-1",
      resolution: "approved",
      resolvedAt: new Date(0).toISOString(),
    });
    writeFileSync(
      sessionPath(id),
      [
        header(id),
        userRow(0),
        assistantRow(1, {}),
        runState(id, "tool_exec"),
        pending,
        "",
      ].join("\n"),
    );
    expect(readRunTail(id).pendingInteraction).toBe(true);
    writeFileSync(
      sessionPath(id),
      [
        header(id),
        userRow(0),
        assistantRow(1, {}),
        runState(id, "tool_exec"),
        pending,
        resolved,
        "",
      ].join("\n"),
    );
    expect(readRunTail(id).pendingInteraction).toBe(false);
  });

  test("run_state 正好落在 128KB 尾窗首行：边界是换行时不丢", () => {
    const id = "tail-boundary";
    const prefix = [header(id), userRow(0)].join("\n") + "\n";
    const runLine = runState(id, "tool_exec") + "\n";
    const msgLine = assistantRow(1, {}) + "\n";
    const half = 64 * 1024;
    const pad1 = half - Buffer.byteLength(runLine);
    const pad2 = half - Buffer.byteLength(msgLine);
    // 后缀恰好 128KB：第一半以 run_state 行开头，第二半末尾是一条 assistant
    // 消息。旧实现会把累计缓冲首行无条件丢掉，正好丢掉这里的 run_state。
    const after =
      runLine + "\n".repeat(pad1) + "\n".repeat(pad2) + msgLine;
    expect(Buffer.byteLength(after)).toBe(2 * half);
    writeFileSync(sessionPath(id), prefix + after);

    const tail = readRunTail(id);
    expect(tail.runState?.phase).toBe("tool_exec");
    expect(tail.tailRole).toBe("assistant");
    expect(tail.tailHasToolCalls).toBe(true);
  });

  test("无文件 / 无 run_state：返回空", () => {
    expect(readRunTail("tail-missing").runState).toBeNull();
    const id = "tail-no-state";
    writeFileSync(sessionPath(id), [header(id), userRow(0), ""].join("\n"));
    expect(readRunTail(id).runState).toBeNull();
    expect(readRunTail(id).tailRole).toBe("user");
  });
});

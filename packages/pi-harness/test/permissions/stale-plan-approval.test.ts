import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_CONTINUE_PREFIX } from "pi-protocol";
import type { PendingInteraction } from "pi-protocol";
import { PLAN_TOOL_NAMES } from "../../src/agent/modes";
import { applyToolConfirm } from "../../src/permissions/interactions";
import {
  dropSessionInteractions,
  getInteraction,
} from "../../src/sessions/pending-interactions";
import { dropRun, resolveSession, running } from "../../src/sessions/sessions";
import {
  initStorage,
  sessionPath,
} from "../../src/storage/storage";
import {
  sessionInsert,
  sessionPrefsSet,
} from "../../src/storage/hostdb";
import type { Running } from "../../src/types";

/**
 * 集成回归：重启后（无活 Promise）点击计划审批卡，applyToolConfirm 不能只
 * 落一行 resolution——拒绝理由要作为 plan_exit 的真实 toolResult 落盘，
 * 并触发续跑；下一次物化时不能再被 repair 成 “Interrupted”。
 */

const tmp = mkdtempSync(join(tmpdir(), "pi-agent-stale-plan-"));
const prevIdentityDir = process.env.PI_IDENTITY_DIR;

beforeAll(() => {
  initStorage(join(tmp, "state.db"), join(tmp, "sessions"));
  process.env.PI_IDENTITY_DIR = join(tmp, "identity");
});

afterAll(() => {
  if (prevIdentityDir === undefined) delete process.env.PI_IDENTITY_DIR;
  else process.env.PI_IDENTITY_DIR = prevIdentityDir;
});

const TOOL_CALL_ID = "tc-plan-exit";

function interaction(id: string, filePath: string): PendingInteraction {
  return {
    interactionId: id,
    kind: "permission",
    anchorToolCallId: TOOL_CALL_ID,
    payload: {
      approvalId: id,
      toolCallId: TOOL_CALL_ID,
      toolName: PLAN_TOOL_NAMES.exit,
      input: {
        rationale: "计划就绪",
        title: "实施计划",
        markdown: "# 实施计划\n\n1. 做",
        filePath,
      },
    },
    createdAt: new Date(0).toISOString(),
  };
}

/** 写一条“进程在 plan_exit 挂起时死掉”的转录：assistant toolCall 是末条消息 */
async function seed(sessionId: string, approvalId: string): Promise<void> {
  await sessionInsert(sessionId, tmp);
  await sessionPrefsSet(sessionId, { mode: "plan", approvalLevel: "ask" });
  const planPath = join(tmp, ".kova", "plans", `${sessionId}.md`);
  const rows = [
    { type: "header", schema: 1, id: sessionId, cwd: tmp, created_at: new Date(0).toISOString() },
    {
      type: "message",
      seq: 0,
      ui: null,
      agent: { role: "user", content: [{ type: "text", text: "写个计划" }], timestamp: 1 },
    },
    {
      type: "message",
      seq: 1,
      ui: null,
      agent: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: TOOL_CALL_ID,
            name: PLAN_TOOL_NAMES.exit,
            arguments: { rationale: "计划就绪" },
          },
        ],
        timestamp: 2,
      },
    },
    { type: "pending_interaction", ts: new Date(0).toISOString(), interaction: interaction(approvalId, planPath) },
  ];
  writeFileSync(sessionPath(sessionId), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

/** 陈旧普通工具审批：只结算，不应触发任何续跑（副作用工具不能自动重放） */
async function seedBash(sessionId: string, approvalId: string): Promise<void> {
  const toolCallId = "tc-bash-stale";
  await sessionInsert(sessionId, tmp);
  const rows = [
    { type: "header", schema: 1, id: sessionId, cwd: tmp, created_at: new Date(0).toISOString() },
    {
      type: "message",
      seq: 0,
      ui: null,
      agent: { role: "user", content: [{ type: "text", text: "跑一下" }], timestamp: 1 },
    },
    {
      type: "message",
      seq: 1,
      ui: null,
      agent: {
        role: "assistant",
        content: [
          { type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "echo hi" } },
        ],
        timestamp: 2,
      },
    },
    {
      type: "pending_interaction",
      ts: new Date(0).toISOString(),
      interaction: {
        interactionId: approvalId,
        kind: "permission",
        anchorToolCallId: toolCallId,
        payload: { approvalId, toolCallId, toolName: "bash", input: { command: "echo hi" } },
        createdAt: new Date(0).toISOString(),
      } satisfies PendingInteraction,
    },
  ];
  writeFileSync(sessionPath(sessionId), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

const resident = (sessionId: string): Running => {
  const run = running.get(sessionId);
  if (!run) throw new Error(`run not resident: ${sessionId}`);
  return run;
};

const messageText = (run: Running): string => JSON.stringify(run.agent.state.messages);

/** 续跑派发刻意延后一拍（让 tool_confirm 应答先写回），测试等这一拍 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("陈旧 plan_exit 审批（重启后）", () => {
  test("拒绝带意见：理由进 toolResult、留在 plan、派发续跑，重物化后仍是决定而非 interrupted", async () => {
    const sessionId = "sess-stale-plan-reject";
    const approvalId = "ap-stale-reject";
    await seed(sessionId, approvalId);
    const dispatched: Record<string, unknown>[] = [];

    await applyToolConfirm(
      { threadId: sessionId, sessionId, approvalId, approved: false, reason: "第 2 步先补测试" },
      { dispatchPrompt: async (_reqId, msg) => void dispatched.push(msg) },
    );

    await flush();
    const run = resident(sessionId);
    expect(run.mode).toBe("plan");
    expect(messageText(run)).toContain("第 2 步先补测试");
    expect(messageText(run)).toContain("Revise the plan file with plan_write");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.internal).toBe(true);
    expect(String(dispatched[0]!.text).startsWith(AUTO_CONTINUE_PREFIX)).toBe(true);
    // 决定本身就是 toolResult 行：下一次重启的模型上下文能直接读回
    expect(readFileSync(sessionPath(sessionId), "utf8")).toContain("第 2 步先补测试");

    // 模拟重启：驱逐后重新物化（原实现会在这里补 “Interrupted: ...”）
    dropRun(sessionId);
    dropSessionInteractions(sessionId);
    const reborn = await resolveSession(sessionId, sessionId);
    expect(messageText(reborn)).toContain("第 2 步先补测试");
    expect(messageText(reborn)).not.toContain("Interrupted: the app restarted before this tool returned");
  });

  test("批准：切回 agent、结果写 approved、派发续跑", async () => {
    const sessionId = "sess-stale-plan-approve";
    const approvalId = "ap-stale-approve";
    await seed(sessionId, approvalId);
    const dispatched: Record<string, unknown>[] = [];

    await applyToolConfirm(
      { threadId: sessionId, sessionId, approvalId, approved: true },
      { dispatchPrompt: async (_reqId, msg) => void dispatched.push(msg) },
    );

    await flush();
    const run = resident(sessionId);
    expect(run.mode).toBe("agent");
    expect(messageText(run)).toContain("User approved the plan");
    expect(dispatched).toHaveLength(1);
    // agent 档必须有写工具；否则模型只能反问“可以开工吗”
    const toolNames = (run.agent.state.tools ?? []).map((tool) => tool.name);
    expect(toolNames).toContain("write");
    expect(toolNames).toContain("edit");
  });

  test("陈旧普通审批（bash）：只结算、不派发续跑", async () => {
    const sessionId = "sess-stale-bash";
    const approvalId = "ap-stale-bash";
    await seedBash(sessionId, approvalId);
    const dispatched: Record<string, unknown>[] = [];

    await applyToolConfirm(
      { threadId: sessionId, sessionId, approvalId, approved: true },
      { dispatchPrompt: async (_reqId, msg) => void dispatched.push(msg) },
    );

    await flush();
    expect(dispatched).toHaveLength(0);
    expect(getInteraction(approvalId)).toBeUndefined();
  });
});

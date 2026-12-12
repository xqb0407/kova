import { beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_CONTINUE_PREFIX } from "pi-protocol";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { PendingInteraction } from "pi-protocol";
import { PLAN_TOOL_NAMES } from "../../src/agent/modes";
import { continueStalePlanApproval } from "../../src/sessions/plan-approval-recovery";
import {
  appendPlanExitResult,
  planExitPayloadOf,
  settleStalePlanApprovals,
} from "../../src/sessions/plan-approval";
import { createRetryBudget } from "../../src/model/provider-retry";
import { initStorage, sessionPath } from "../../src/storage/storage";
import {
  beginInteraction,
  dropSessionInteractions,
  getInteraction,
  rememberThreadSession,
} from "../../src/sessions/pending-interactions";
import type { Running } from "../../src/types";

/**
 * 重启后的 plan_exit 陈旧结算：决定必须变成真实 toolResult 落盘并触发续跑，
 * 拒绝理由不能丢（否则下一次物化只会补一条 interrupted）。
 */

const root = mkdtempSync(join(tmpdir(), "pi-agent-plan-recovery-"));
beforeAll(() => {
  initStorage(join(root, "state.db"), join(root, "sessions"));
});

const BASE_NAMES = [
  "read",
  "glob",
  "grep",
  "bash",
  "write",
  "edit",
  "ls",
  "WebFetch",
  "WebSearch",
  "Question",
];

const fakeTool = (name: string): AgentTool =>
  ({
    name,
    label: name,
    description: name,
    parameters: { type: "object" },
    execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
  }) as unknown as AgentTool;

let seq = 0;

function makeRun(mode: Running["mode"] = "plan"): Running {
  seq += 1;
  return {
    agent: {
      state: {
        messages: [
          { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "tc-plan",
                name: PLAN_TOOL_NAMES.exit,
                arguments: { rationale: "计划就绪" },
              },
            ],
            timestamp: 2,
          },
        ],
      },
    } as unknown as Running["agent"],
    threadId: `t-plan-recovery-${seq}`,
    sessionId: `sess-plan-recovery-${seq}`,
    cwd: root,
    externalDirs: [],
    persistedSeq: 2,
    jsonlSeq: 2,
    compactionGeneration: 0,
    pendingOverflowRecovery: false,
    providerRetry: createRetryBudget(),
    retryCapture: {},
    providerRetryChunkId: "retry-1",
    providerRetryActive: false,
    providerRetryTurnSeq: 1,
    delegations: new Map(),
    stopRequested: false,
    mode,
    approvalLevel: "ask",
    appMode: "code",
    planning: mode === "plan" ? "planning" : "inactive",
    baseTools: BASE_NAMES.map(fakeTool),
    subagentTools: [],
    pendingToolApprovals: new Map(),
    lastSeenAt: Date.now(),
    usagePending: 0,
  };
}

function planInteraction(
  id: string,
  toolCallId = "tc-plan",
  filePath = join(root, ".kova", "plans", "plan.md"),
): PendingInteraction {
  return {
    interactionId: id,
    kind: "permission",
    anchorToolCallId: toolCallId,
    payload: {
      approvalId: id,
      toolCallId,
      toolName: PLAN_TOOL_NAMES.exit,
      input: {
        rationale: "计划就绪",
        title: "实施计划",
        markdown: "# 实施计划\n\n1. 做",
        filePath,
      },
    },
    createdAt: new Date().toISOString(),
  };
}

function seedTranscript(run: Running): void {
  const file = sessionPath(run.sessionId);
  appendFileSync(file, `${JSON.stringify({ type: "header", schema: 1, id: run.sessionId })}\n`);
  for (const message of run.agent.state.messages) {
    appendFileSync(
      file,
      `${JSON.stringify({ type: "message", seq: 0, ui: null, agent: message })}\n`,
    );
  }
}

function lastToolResult(run: Running): { toolName?: string; content?: { text?: string }[] } {
  return run.agent.state.messages.at(-1) as {
    toolName?: string;
    content?: { text?: string }[];
  };
}

const toolResultText = (run: Running): string =>
  (lastToolResult(run).content ?? []).map((part) => part.text ?? "").join("");

/** 续跑派发刻意延后一拍（让协议应答先写回），测试等这一拍 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("planExitPayloadOf", () => {
  test("只认 permission + plan_exit；非 plan_exit 返回 null", () => {
    expect(planExitPayloadOf(planInteraction("a1"))?.toolCallId).toBe("tc-plan");
    const bash = planInteraction("a2");
    (bash.payload as { toolName: string }).toolName = "bash";
    expect(planExitPayloadOf(bash)).toBeNull();
    expect(planExitPayloadOf(undefined)).toBeNull();
  });
});

describe("settleStalePlanApprovals", () => {
  test("起轮前陈旧 plan_exit：结算 cancelled + 补 cleared 结果", () => {
    const run = makeRun("plan");
    seedTranscript(run);
    rememberThreadSession(run.threadId, run.sessionId);
    const interaction = planInteraction("ap-stale-cleared");
    beginInteraction(run.threadId, interaction);

    const settled = settleStalePlanApprovals(run);
    expect(settled).toBe(1);
    expect(getInteraction(interaction.interactionId)).toBeUndefined();
    expect(toolResultText(run)).toContain("Plan approval was cleared");
    dropSessionInteractions(run.sessionId);
  });

  test("live 挂起项跳过：交给随后的 clearPendingToolApprovals 唤醒 Promise", () => {
    const run = makeRun("plan");
    seedTranscript(run);
    rememberThreadSession(run.threadId, run.sessionId);
    const interaction = planInteraction("ap-live-skip");
    beginInteraction(run.threadId, interaction);
    // 只要 pendingToolApprovals 有同 id，即视为 live（值不参与判定）
    run.pendingToolApprovals.set(interaction.interactionId, {} as never);

    expect(settleStalePlanApprovals(run)).toBe(0);
    expect(getInteraction(interaction.interactionId)).toBeDefined();
    dropSessionInteractions(run.sessionId);
  });

  test("非 plan_exit 的陈旧审批不在这里结算", () => {
    const run = makeRun("plan");
    seedTranscript(run);
    rememberThreadSession(run.threadId, run.sessionId);
    const interaction = planInteraction("ap-bash-stale");
    (interaction.payload as { toolName: string }).toolName = "bash";
    beginInteraction(run.threadId, interaction);

    expect(settleStalePlanApprovals(run)).toBe(0);
    expect(getInteraction(interaction.interactionId)).toBeDefined();
    dropSessionInteractions(run.sessionId);
  });
});

describe("appendPlanExitResult", () => {
  test("中间插入落在已落盘前缀内：persistedSeq 同步 +1，避免重复落盘尾部", () => {
    const run = makeRun("plan");
    (run.agent.state.messages as unknown[]).push(
      { role: "user", content: [{ type: "text", text: "后面还有" }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 4 },
    );
    run.persistedSeq = 4;

    expect(appendPlanExitResult(run, "tc-plan", "cleared")).toBe(true);
    expect(run.persistedSeq).toBe(5);
    const roles = (run.agent.state.messages as { role?: string }[]).map((m) => m.role);
    expect(roles.slice(0, 4)).toEqual(["user", "assistant", "toolResult", "user"]);
  });
});

describe("continueStalePlanApproval", () => {
  test("filePath 在 .kova/plans 外：不恢复路径、结果不带路径", async () => {
    const run = makeRun("plan");
    seedTranscript(run);
    const resumed = await continueStalePlanApproval(
      run,
      planInteraction("ap-outside", "tc-plan", "/tmp/kova-outside-plan.md"),
      { approved: false, reason: "改一下" },
      { dispatchPrompt: async () => {} },
    );
    await flush();
    expect(resumed).toBe(true);
    expect(run.planFilePath).toBeUndefined();
    expect(toolResultText(run)).not.toContain("/tmp/kova-outside-plan.md");
    expect(toolResultText(run)).toContain("改一下");
  });

  test("批准：切回 agent、补 approved 结果、派发内部续跑", async () => {
    const run = makeRun("plan");
    seedTranscript(run);
    const dispatched: { reqId: string; msg: Record<string, unknown> }[] = [];
    const resumed = await continueStalePlanApproval(
      run,
      planInteraction("ap-approved"),
      { approved: true },
      {
        dispatchPrompt: async (reqId, msg) => {
          dispatched.push({ reqId, msg });
        },
      },
    );

    await flush();
    expect(resumed).toBe(true);
    expect(run.mode).toBe("agent");
    expect(run.planFilePath).toBe(join(root, ".kova", "plans", "plan.md"));
    expect(toolResultText(run)).toContain("User approved the plan");
    expect(toolResultText(run)).toContain("implement the plan now");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.msg.internal).toBe(true);
    expect(dispatched[0]!.msg.autoContinue).toBe(true);
    expect(String(dispatched[0]!.msg.text).startsWith(AUTO_CONTINUE_PREFIX)).toBe(true);
    // 决定已经作为真实 toolResult 落盘（下次重启不会再被补成 interrupted）
    expect(readFileSync(sessionPath(run.sessionId), "utf8")).toContain(
      "User approved the plan",
    );
  });

  test("拒绝并带修改意见：留在 plan、理由进结果并要求修订后再次申请", async () => {
    const run = makeRun("plan");
    seedTranscript(run);
    const dispatched: Record<string, unknown>[] = [];
    const feedback = "第 2 步先补测试，暂时不要改 UI";
    const resumed = await continueStalePlanApproval(
      run,
      planInteraction("ap-reject"),
      { approved: false, reason: feedback },
      { dispatchPrompt: async (_reqId, msg) => void dispatched.push(msg) },
    );

    await flush();
    expect(resumed).toBe(true);
    expect(run.mode).toBe("plan");
    expect(toolResultText(run)).toContain(feedback);
    expect(toolResultText(run)).toContain("Revise the plan file with plan_write");
    expect(dispatched).toHaveLength(1);
    expect(String(dispatched[0]!.text)).toContain("rejection was resolved");
    expect(readFileSync(sessionPath(run.sessionId), "utf8")).toContain(feedback);
  });

  test("拒绝但不填理由：补 dismissed 结果、按停止不续跑", async () => {
    const run = makeRun("plan");
    seedTranscript(run);
    let dispatched = false;
    const resumed = await continueStalePlanApproval(
      run,
      planInteraction("ap-dismiss"),
      { approved: false },
      { dispatchPrompt: async () => void (dispatched = true) },
    );

    expect(resumed).toBe(false);
    expect(dispatched).toBe(false);
    expect(run.mode).toBe("plan");
    expect(toolResultText(run)).toContain("dismissed the plan approval");
    expect(toolResultText(run)).toContain("This turn is stopping");
  });

  test("待补调用在历史中间：插到 assistant 之后并续跑", async () => {
    const run = makeRun("plan");
    (run.agent.state.messages as unknown[]).push({
      role: "user",
      content: [{ type: "text", text: "后来发的消息" }],
      timestamp: 3,
    });
    seedTranscript(run);
    let dispatched = false;
    const resumed = await continueStalePlanApproval(
      run,
      planInteraction("ap-middle"),
      { approved: true },
      { dispatchPrompt: async () => void (dispatched = true) },
    );

    await flush();
    expect(resumed).toBe(true);
    expect(dispatched).toBe(true);
    expect(run.mode).toBe("agent");
    const messages = (
      run.agent.state.messages as { role?: string; toolCallId?: string }[]
    ).filter((m) => m.role !== "system");
    // assistant(toolCall) 后必须紧跟 toolResult，用户消息顺延到它后面
    expect(messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "user",
    ]);
    expect(messages[2]?.toolCallId).toBe("tc-plan");
  });

  test("找不到该 plan_exit toolCall：不补结果、不续跑", async () => {
    const run = makeRun("plan");
    const assistant = run.agent.state.messages[1] as {
      content: { type: string; id?: string }[];
    };
    assistant.content[0]!.id = "some-other-call";
    seedTranscript(run);
    let dispatched = false;
    const resumed = await continueStalePlanApproval(
      run,
      planInteraction("ap-missing"),
      { approved: true },
      { dispatchPrompt: async () => void (dispatched = true) },
    );

    await flush();
    expect(resumed).toBe(false);
    expect(dispatched).toBe(false);
    expect(run.mode).toBe("plan");
    expect((run.agent.state.messages as unknown[]).length).toBe(2);
  });
});

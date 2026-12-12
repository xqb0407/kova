import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initStorage, sessionPath } from "../../src/storage/storage";
import {
  sessionInsert,
  sessionSetArchived,
  sessionTouch,
} from "../../src/storage/hostdb";
import { dispatch } from "../../src/protocol/protocol";
import {
  resetCrashRecoverySettingsForTest,
  setCrashRecoveryMode,
} from "../../src/durability/settings";
import { enqueueTurn, resetQueueForTests } from "../../src/sessions/prompt-queue";

/**
 * list_recoverable_sessions：侧栏「可继续」徽标的权威种子。
 * 只返回真正可恢复的中断轮（归档/副屏/空会话/已终态/正在跑都排除）。
 */

const tmp = mkdtempSync(path.join(tmpdir(), "pi-agent-recoverable-"));
const prevIdentityDir = process.env.PI_IDENTITY_DIR;
const lines: string[] = [];
let origWrite: typeof process.stdout.write;

beforeAll(async () => {
  initStorage(path.join(tmp, "state.db"), path.join(tmp, "sessions"));
  // 同进程其它测试文件可能把崩溃恢复档改成 off/manual（run-state.test 收尾
  // 就停在 off）：本用例依赖默认 auto 分类，显式复位后再跑
  resetCrashRecoverySettingsForTest();
  await setCrashRecoveryMode("auto");
  process.env.PI_IDENTITY_DIR = path.join(tmp, "identity");
  origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (
    c: unknown,
  ) => {
    lines.push(String(c));
    return true;
  };
});

afterAll(() => {
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write =
    origWrite as unknown as (c: unknown) => boolean;
  if (prevIdentityDir === undefined) delete process.env.PI_IDENTITY_DIR;
  else process.env.PI_IDENTITY_DIR = prevIdentityDir;
  // 不把显式 auto 泄漏给同进程后续测试文件
  resetCrashRecoverySettingsForTest();
});

const last = (): Record<string, unknown> => JSON.parse(lines[lines.length - 1]!);

const header = (id: string) =>
  JSON.stringify({ type: "header", schema: 1, id, cwd: tmp, created_at: new Date(0).toISOString() });

const runState = (id: string, runId: string, phase: string, updatedAt: number) =>
  JSON.stringify({
    type: "run_state",
    v: 1,
    runId,
    sessionId: id,
    phase,
    step: 1,
    restarts: 0,
    startedAt: 1,
    updatedAt,
  });

const rows = (id: string, runId: string, phase: string, updatedAt: number) => [
  header(id),
  JSON.stringify({
    type: "message",
    seq: 0,
    ui: null,
    agent: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
  }),
  JSON.stringify({
    type: "message",
    seq: 1,
    ui: null,
    agent: {
      role: "assistant",
      content: [{ type: "toolCall", id: "tc", name: "bash", arguments: {} }],
      timestamp: 2,
    },
  }),
  runState(id, runId, phase, updatedAt),
];

async function seed(
  id: string,
  phase: string,
  opts: { archived?: boolean; sideChat?: boolean; messages?: number; pending?: boolean } = {},
): Promise<void> {
  await sessionInsert(id, tmp, opts.sideChat ? { kind: "side_chat" } : {});
  await sessionTouch(id, "", "", opts.messages ?? 2);
  if (opts.archived) await sessionSetArchived(id, true);
  const extra = opts.pending
    ? [
        JSON.stringify({
          type: "pending_interaction",
          interaction: {
            interactionId: `ap-${id}`,
            kind: "permission",
            anchorToolCallId: "tc",
            payload: { approvalId: `ap-${id}`, toolCallId: "tc", toolName: "bash", input: {} },
            createdAt: new Date(0).toISOString(),
          },
        }),
      ]
    : [];
  writeFileSync(
    sessionPath(id),
    [...rows(id, `run-${id}`, phase, Date.now()), ...extra, ""].join("\n"),
  );
}

describe("list_recoverable_sessions", () => {
  test("只返回可恢复中断轮：排除归档/副屏/空会话/已终态", async () => {
    await seed("rec-auto", "between_steps");
    await seed("rec-manual", "tool_exec");
    await seed("rec-done", "done");
    await seed("rec-archived", "between_steps", { archived: true });
    await seed("rec-empty", "between_steps", { messages: 0 });
    await seed("rec-side", "between_steps", { sideChat: true });
    // 有挂起审批卡：等卡处理，不给「可继续」提示（侧栏另有审批徽标）
    await seed("rec-pending", "tool_exec", { pending: true });

    await dispatch("r1", { type: "list_recoverable_sessions" });
    const res = last();
    expect(res.type).toBe("recoverable");
    const items = res.items as { sessionId: string; recovery: string }[];
    expect(items.map((i) => i.sessionId).sort()).toEqual(["rec-auto", "rec-manual"]);
    expect(items.find((i) => i.sessionId === "rec-auto")?.recovery).toBe("auto");
    expect(items.find((i) => i.sessionId === "rec-manual")?.recovery).toBe("manual");
  });

  test("有排队输入的会话不提示可继续（run_resume 会被队列守卫拒绝）", async () => {
    await seed("rec-queued", "between_steps");
    enqueueTurn("q-rec-1", "rec-queued", {
      type: "prompt",
      threadId: "rec-queued",
      text: "queued message",
    });
    try {
      await dispatch("r2", { type: "list_recoverable_sessions" });
      const items = last().items as { sessionId: string }[];
      expect(items.some((i) => i.sessionId === "rec-queued")).toBe(false);
    } finally {
      resetQueueForTests();
    }
  });
});

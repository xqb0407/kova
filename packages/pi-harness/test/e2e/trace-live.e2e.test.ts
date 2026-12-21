/**
 * 链路追踪在飞可见性 e2e：真 sidecar + 脚本化 OpenAI 兼容端点。
 *
 * 验证 run 未收尾（工具执行中）时 `trace_live_query` 能返回开放轮与工具 span，
 * 而不是等到 turn_end / run 结束才出现；run 结束后 `trace_query` 能读到完整记录。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  messagesOf,
  toolNamesOf,
  type BootedAgent,
  type Body,
} from "./harness";

let agent: BootedAgent | null = null;

afterAll(() => {
  try {
    agent?.harness.stop();
  } catch {
    /* 已退出 */
  }
  try {
    agent?.mock.close();
  } catch {
    /* 已关闭 */
  }
  if (agent) {
    try {
      rmSync(agent.root, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("链路追踪在飞可见性 e2e", () => {
  test("工具执行中 trace_live_query 即可见开放轮；结束后 trace_query 有完整记录", async () => {
    agent = await bootAgentSession({
      threadId: "t-trace-live",
      prefix: "kova-trace-live-e2e-",
      localTools: true,
      seedWorkspace: (dir) => {
        writeFileSync(join(dir, "note.txt"), "hello\n");
      },
      router: (body: Body) => {
        // 标题/压缩等旁路请求不下发工具，直接回文本
        if (toolNamesOf(body).length === 0) {
          return { kind: "text", text: "E2E SIDE" };
        }
        const toolCount = messagesOf(body).filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          return { kind: "tool", name: "bash", args: { command: "sleep 2" } };
        }
        return { kind: "text", text: "TRACE_LIVE_DONE" };
      },
    });

    const promptPromise = agent.harness.prompt({
      threadId: "t-trace-live",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "等两秒",
    });

    // 等模型请求到达（bash 已开始执行）后查询在飞轨迹
    await agent.mock.waitForRequest(
      (body) => messagesOf(body).some((m) => m.role === "user"),
      15_000,
    );
    await sleep(300);
    const live = await agent.harness.command({
      type: "trace_live_query",
      sessionId: agent.sessionId,
    });
    const liveRuns = live.runs as Array<{
      partial?: boolean;
      outcome?: unknown;
      spans?: Array<{ children?: Array<{ kind?: string }> }>;
    }>;
    expect(Array.isArray(liveRuns)).toBe(true);
    expect(liveRuns.length).toBeGreaterThanOrEqual(1);
    const openRun = liveRuns[0]!;
    expect(openRun.partial).toBe(true);
    expect(openRun.outcome).toBeUndefined();
    const childKinds = (openRun.spans ?? []).flatMap((turn) =>
      (turn.children ?? []).map((child) => child.kind),
    );
    expect(childKinds).toContain("tool_call");

    await promptPromise;
    await sleep(200);
    const history = await agent.harness.command({
      type: "trace_query",
      sessionId: agent.sessionId,
    });
    const runs = history.runs as Array<{ source?: string; spans?: unknown[] }>;
    expect(runs.some((run) => run.source === "ui" && (run.spans?.length ?? 0) > 0)).toBe(true);
  }, 30_000);
});

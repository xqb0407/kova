/**
 * 流式重复循环自愈 e2e：真 sidecar + 脚本化 OpenAI 兼容端点。
 *
 * 模型输出陷入重复文本循环时：
 * 1. stream.ts 检测到低压缩比（deflate < 0.08）→ 中止本次流并丢弃 partial；
 * 2. partial 不进转录、不进下一次请求上下文；
 * 3. 通过 agent.continue() 按原上下文重发（不追加 auto-continue 文本），最多 2 次；
 * 4. 重发期间下发 data-retry（MODEL_REPETITION_LOOP），不先发 error chunk/事件。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  lastUserTextOf,
  messagesOf,
  toolNamesOf,
  type Body,
  type BootedAgent,
  type MockReply,
} from "./harness";

const REPEATED_TEXT = "Go. Emit. Now. ".repeat(400);
const MARKER_SNIPPET = "Go. Emit. Now.";

let agent: BootedAgent | null = null;

afterEach(() => {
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
  agent = null;
});

async function terminalRunPhase(target: BootedAgent): Promise<string | undefined> {
  // 转录追加写队列会把 run_state 排在异步 persist/session_info 之后（同一文件
  // 保序）；终态落盘可能比 prompt resolve 晚一个队列轮次，轮询等它出现。
  const readPhase = (): string | undefined => {
    const rows = readFileSync(
      join(target.root, "sessions", `${target.sessionId}.jsonl`),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; phase?: string });
    return [...rows].reverse().find(
      (row) =>
        row.type === "run_state" &&
        (row.phase === "failed" ||
          row.phase === "done" ||
          row.phase === "interrupted"),
    )?.phase;
  };
  const deadline = Date.now() + 2000;
  for (;;) {
    const phase = readPhase();
    if (phase || Date.now() >= deadline) return phase;
    await new Promise((r) => setTimeout(r, 10));
  }
}

function isMainModelRequest(body: Body): boolean {
  // 标题生成等旁路请求没有工具表；主会话请求带 bash 等工具
  return toolNamesOf(body).length > 0;
}

describe("repetition loop self-heal e2e", () => {
  test("重复循环被丢弃并原上下文重发成功：不落盘、不污染上下文、无 error 帧", async () => {
    let mainAttempts = 0;
    agent = await bootAgentSession({
      threadId: "t-repeat-heal",
      router: (body): MockReply => {
        if (!isMainModelRequest(body)) {
          return { kind: "text", text: "测试会话标题" };
        }
        mainAttempts += 1;
        if (mainAttempts === 1) {
          return { kind: "text", text: REPEATED_TEXT };
        }
        return { kind: "text", text: "已恢复正常回答。" };
      },
    });

    await agent.harness.prompt({
      threadId: "t-repeat-heal",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "做一次重复循环测试",
    });

    const mainRequests = agent.mock.requests.filter(isMainModelRequest);
    expect(mainRequests).toHaveLength(2);
    expect(mainAttempts).toBe(2);

    // 第二次请求是同一上下文重发：不含自动续跑注入，也不含被丢弃的 partial assistant
    const second = mainRequests[1]!;
    expect(lastUserTextOf(second)).toBe("做一次重复循环测试");
    const secondMessages = messagesOf(second);
    expect(secondMessages.some((m) => m.role === "assistant")).toBe(false);
    expect(JSON.stringify(second)).not.toContain(MARKER_SNIPPET);

    // 直播帧：无 error chunk / 无 error thread_event；有 MODEL_REPETITION_LOOP 重试卡片
    const frames = agent.harness.framesSnapshot();
    const errorChunks = frames.filter(
      (frame) =>
        ((frame.chunk as { type?: string } | undefined)?.type ?? "") === "error",
    );
    expect(errorChunks).toHaveLength(0);
    const errorEvents = frames.filter(
      (frame) =>
        frame.type === "thread_event" &&
        (frame.event as { type?: string } | undefined)?.type === "error",
    );
    expect(errorEvents).toHaveLength(0);
    const retryChunks = frames.filter((frame) => {
      const chunk = frame.chunk as
        | { type?: string; data?: { code?: string; phase?: string } }
        | undefined;
      return (
        chunk?.type === "data-retry" &&
        chunk.data?.phase === "retrying" &&
        chunk.data?.code === "MODEL_REPETITION_LOOP"
      );
    });
    expect(retryChunks).toHaveLength(1);

    // 成功文本已下发
    const textDeltas = frames
      .map((frame) => frame.chunk as { type?: string; delta?: string } | undefined)
      .filter((chunk) => chunk?.type === "text-delta")
      .map((chunk) => chunk!.delta ?? "")
      .join("");
    expect(textDeltas).toContain("已恢复正常回答。");
    expect(textDeltas).not.toContain(MARKER_SNIPPET);

    // 转录不包含被丢弃的重复 partial
    const transcript = readFileSync(
      join(agent.root, "sessions", `${agent.sessionId}.jsonl`),
      "utf8",
    );
    expect(transcript).not.toContain(MARKER_SNIPPET);
    expect(transcript).toContain("已恢复正常回答。");
    expect(await terminalRunPhase(agent)).toBe("done");
  });

  test("连续重复循环：最多重发 2 次，预算用尽后按原样收尾", async () => {
    let mainAttempts = 0;
    agent = await bootAgentSession({
      threadId: "t-repeat-exhausted",
      router: (body): MockReply => {
        if (!isMainModelRequest(body)) {
          return { kind: "text", text: "测试会话标题" };
        }
        mainAttempts += 1;
        // 每次主请求都返回重复循环文本：前两次会被检测中止，第 3 次不再检测
        return { kind: "text", text: REPEATED_TEXT };
      },
    });

    await agent.harness.prompt({
      threadId: "t-repeat-exhausted",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "一直在重复的任务",
    });

    // 初始请求 + 2 次重发 = 3 次主请求；不会无限循环
    expect(mainAttempts).toBe(3);
    const retryChunks = agent.harness
      .framesSnapshot()
      .map(
        (frame) =>
          frame.chunk as
            | { type?: string; data?: { code?: string; phase?: string } }
            | undefined,
      )
      .filter(
        (chunk) =>
          chunk?.type === "data-retry" &&
          chunk.data?.phase === "retrying" &&
          chunk.data?.code === "MODEL_REPETITION_LOOP",
      );
    expect(retryChunks).toHaveLength(2);
    expect(await terminalRunPhase(agent)).toBe("done");
  });
});

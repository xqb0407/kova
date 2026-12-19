/**
 * 流中断自愈 e2e：真 sidecar + 脚本化 OpenAI 兼容端点。
 *
 * 模拟线上形态：模型先输出一段文本和一个 write 工具调用，然后 SSE 直接
 * [DONE]（不带 finish_reason）。pi-ai 报 "Stream ended without finish_reason"；
 * harness 应识别 error 轮的 toolCall 未执行，自动续跑，并在注入消息里要求
 * write 大文件分段（overwrite 骨架 + append 分块）。
 *
 * 断言重点：
 * 1. 第二次模型请求确实带上了 `[[auto-continue]]` 注入；
 * 2. 注入文本包含 write 未执行/分段写入指令；
 * 3. 第二次请求上下文里没有 tool 结果——证明失败的 write 没有被执行；
 * 4. 最终 prompt 正常 finish（自愈完成）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTO_CONTINUE_PREFIX } from "../../src/sessions/transcript";
import {
  bootAgentSession,
  lastUserTextOf,
  messagesOf,
  toolNamesOf,
  type BootedAgent,
} from "./harness";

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

/** 会话 JSONL 里最后一条 run_state 的终态（done / failed / interrupted）。 */
function terminalRunPhase(target: BootedAgent): string | undefined {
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
}

describe("stream break self-heal e2e", () => {
  test("write 工具参数生成中流被掐断 → 自动续跑并要求分段写入", async () => {
    agent = await bootAgentSession({
      threadId: "t-stream-break",
      router: (body) => {
        // 第一轮：模拟上游在 write 参数生成阶段断流（无 finish_reason）
        if (!lastUserTextOf(body).startsWith(AUTO_CONTINUE_PREFIX)) {
          return {
            kind: "stream-end",
            text: "我重写整个文件……",
            tool: { name: "write", args: {} },
          };
        }
        // 续跑轮：正常文本收尾
        return { kind: "text", text: "已改为分段写入并完成。" };
      },
    });

    await agent.harness.prompt({
      threadId: "t-stream-break",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "把 ceres-demo.html 的 UI 按设计说明重写",
    });

    // 第一次请求：write 在工具表里
    const first = agent.mock.requests.find(
      (body) => !lastUserTextOf(body).startsWith(AUTO_CONTINUE_PREFIX),
    );
    expect(first).toBeTruthy();
    expect(toolNamesOf(first!)).toContain("write");

    // 第二次请求：自动续跑注入存在，且带 write 分段指令
    const second = agent.mock.requests.find((body) =>
      lastUserTextOf(body).startsWith(AUTO_CONTINUE_PREFIX),
    );
    expect(second).toBeTruthy();
    const injected = lastUserTextOf(second!);
    expect(injected).toContain("工具调用（write）没有执行");
    expect(injected).toContain('mode="overwrite"');
    expect(injected).toContain('mode="append"');
    expect(injected).toContain("单次内容不要超过约 8KB");

    // 失败的 write 没有被执行：续跑请求上下文里不应出现 tool 回执
    expect(messagesOf(second!).some((message) => message.role === "tool")).toBe(false);

    // 自愈期间不能先发 error chunk：前端收到 error 会删 inflight，
    // 后续续跑文本会被整段丢弃（UI 看似又失败）
    const frames = agent.harness.framesSnapshot();
    const errorChunks = frames.filter(
      (frame) =>
        ((frame.chunk as { type?: string } | undefined)?.type ?? "") === "error",
    );
    expect(errorChunks).toHaveLength(0);
    // 契约 error 事件也不能先发：前端 reducer 会据此把 runStatus 置 failed
    // （输入框退回发送键、看起来像会话停了），但宿主轮还在自动续跑、侧边栏
    // 运行指示继续亮着——两边状态分叉（2026-12-17 现场：ECONNRESET 重试期间）
    const errorEvents = frames.filter(
      (frame) =>
        frame.type === "thread_event" &&
        (frame.event as { type?: string } | undefined)?.type === "error",
    );
    expect(errorEvents).toHaveLength(0);
    // 重试直播态照常下发（前端 RetryMarker 据此在 composer 上方显示「重试中」）
    const retryFrames = frames.filter((frame) => {
      const chunk = frame.chunk as
        | { type?: string; data?: { phase?: string } }
        | undefined;
      return chunk?.type === "data-retry" && chunk.data?.phase === "retrying";
    });
    expect(retryFrames.length).toBeGreaterThan(0);

    // 自愈后的 prompt 正常完成（harness.prompt 已等到 finish）
    expect(agent.mock.requests.length).toBeGreaterThanOrEqual(2);
    // 自愈成功不能被终局 provider 错误归因误伤：本轮仍按 done 结算
    expect(terminalRunPhase(agent)).toBe("done");
  });

  test("流中断连续失败 → 最多重试 3 次，随后上报 error chunk", async () => {
    agent = await bootAgentSession({
      threadId: "t-stream-fail",
      router: () => ({
        kind: "stream-end",
        text: "半截回答",
      }),
    });

    await agent.harness.prompt({
      threadId: "t-stream-fail",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "做一个会一直断流的任务",
    });

    // 首次请求 + 3 次 harness 级续跑；第 4 次错误不再重试。
    // 会话可能另有一次标题生成请求，因此只数 [[auto-continue]] 请求。
    const autoRequests = agent.mock.requests.filter((body) =>
      lastUserTextOf(body).startsWith(AUTO_CONTINUE_PREFIX),
    );
    expect(autoRequests).toHaveLength(3);
    expect(agent.mock.requests.length).toBeGreaterThanOrEqual(4);
    const errorChunks = agent.harness
      .framesSnapshot()
      .filter(
        (frame) =>
          ((frame.chunk as { type?: string } | undefined)?.type ?? "") === "error",
      );
    expect(errorChunks).toHaveLength(1);
    // 只有终局（预算耗尽）才发契约 error 事件；前三次续跑期间不发
    const errorEvents = agent.harness
      .framesSnapshot()
      .filter(
        (frame) =>
          frame.type === "thread_event" &&
          (frame.event as { type?: string } | undefined)?.type === "error",
      );
    expect(errorEvents).toHaveLength(1);

    // 重试耗尽 = 本轮失败：运行账本终态必须是 failed（outcome 交给
    // automation/session-control 时不能记成成功）。
    expect(terminalRunPhase(agent)).toBe("failed");
  });

  test("流中断重试期间用户新消息抢占：不再等挂起的重试轮", async () => {
    agent = await bootAgentSession({
      threadId: "t-stream-preempt",
      router: (body) => {
        const text = lastUserTextOf(body);
        if (text.includes("别弄了")) {
          return { kind: "text", text: "好的，先回答你。" };
        }
        if (text.startsWith(AUTO_CONTINUE_PREFIX)) {
          // 模拟续跑请求挂住：用户此时的消息不应排到它后面。
          // 延迟远大于下面的抢占等待窗口，确保「没有抢占就会超时」。
          return { kind: "text", text: "继续补之前的活。", delayMs: 5000 };
        }
        return { kind: "stream-end", text: "半截回答" };
      },
    });

    const firstPrompt = agent.harness.prompt({
      threadId: "t-stream-preempt",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "把文件补完",
    });
    // 等 harness 级重试请求真正到达，再发用户消息
    await agent.mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith(AUTO_CONTINUE_PREFIX),
      3000,
    );

    const secondPrompt = agent.harness.prompt({
      threadId: "t-stream-preempt",
      sessionId: agent.sessionId,
      cwd: agent.workspace,
      text: "别弄了，先回答我",
    });
    const secondRequest = agent.mock.waitForRequest(
      (body) => lastUserTextOf(body).includes("别弄了"),
      2500,
    );
    await Promise.all([secondRequest, firstPrompt, secondPrompt]);

    // 抢占后重试轮被中止，不会再有第二条续跑请求
    const autoRequests = agent.mock.requests.filter((body) =>
      lastUserTextOf(body).startsWith(AUTO_CONTINUE_PREFIX),
    );
    expect(autoRequests).toHaveLength(1);
  });
});

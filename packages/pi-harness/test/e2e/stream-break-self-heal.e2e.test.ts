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
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { AUTO_CONTINUE_PREFIX } from "../../src/sessions/transcript";
import {
  bootAgentSession,
  lastUserTextOf,
  messagesOf,
  toolNamesOf,
  type BootedAgent,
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
    const errorChunks = agent.harness
      .framesSnapshot()
      .filter(
        (frame) =>
          ((frame.chunk as { type?: string } | undefined)?.type ?? "") === "error",
      );
    expect(errorChunks).toHaveLength(0);

    // 自愈后的 prompt 正常完成（harness.prompt 已等到 finish）
    expect(agent.mock.requests.length).toBeGreaterThanOrEqual(2);
  });
});

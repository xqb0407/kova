/**
 * code_comment 协议级 e2e：真 sidecar 进程 + 脚本化 OpenAI 兼容端点。
 *
 * 覆盖模型 → 工具 → 回执 → 下一轮模型上下文的完整链路：
 * 1. 工具表里下发 code_comment；
 * 2. mock 模型发起 tool call，sidecar 执行工具（路径校验/行号/严重级）；
 * 3. 工具回执作为 tool 消息回到下一轮模型请求，UI 侧再从 tool-call args 渲染。
 *
 * 不消耗模型额度；不依赖渲染层。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  messagesOf,
  textOf,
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

describe("code_comment e2e", () => {
  test(
    "模型调用工具 → sidecar 执行 → 回执进入下一轮模型上下文",
    async () => {
      agent = await bootAgentSession({
        threadId: "t-review-comment",
        router: (body) => {
          const history = messagesOf(body);
          // 第二轮：工具结果已回到上下文 → 收尾文本
          if (history.some((message) => message.role === "tool")) {
            return { kind: "text", text: "审查已完成。" };
          }
          return {
            kind: "tool",
            name: "code_comment",
            args: {
              file: "src/a.ts",
              title: "Off-by-one",
              body: "Loop iterates past the end when length is 0.",
              startLine: 3,
              endLine: 4,
              severity: 2,
            },
          };
        },
      });

      // 工具执行时校验文件存在：在 prompt 前把目标文件落到 workspace
      mkdirSync(join(agent.workspace, "src"), { recursive: true });
      writeFileSync(join(agent.workspace, "src/a.ts"), "export const a = 1;\n");

      await agent.harness.prompt({
        threadId: "t-review-comment",
        sessionId: agent.sessionId,
        cwd: agent.workspace,
        // 明说要「留评论」——新契约下普通审查请求不该走评论通道，
        // 这条 e2e 测的是协议链路，用例语义要对齐
        text: "在 src/a.ts 的循环边界留一条评论",
      });

      // 1) 工具表下发
      const first = agent.mock.requests[0];
      expect(first).toBeTruthy();
      expect(toolNamesOf(first!)).toContain("code_comment");

      // 2) 工具执行后的回执进入下一轮模型请求（role=tool）
      const second = agent.mock.requests.find((body) =>
        messagesOf(body).some((message) => message.role === "tool"),
      );
      expect(second).toBeTruthy();
      const toolMessages = messagesOf(second!).filter(
        (message) => message.role === "tool",
      );
      const toolText = textOf(toolMessages.at(-1)?.content);
      expect(toolText).toContain("已记录代码评论");
      expect(toolText).toContain("src/a.ts:3-4");
      expect(toolText).toContain("P2");
    },
    60_000,
  );
});

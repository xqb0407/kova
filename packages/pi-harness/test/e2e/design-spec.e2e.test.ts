/**
 * DESIGN.md 引导的协议级 e2e：真 sidecar + 脚本化 OpenAI 兼容端点。
 *
 * 覆盖链路：
 * 1. 项目根有 DESIGN.md 时，system prompt 出现设计规范指针（绝对路径 + token source 规则）；
 * 2. mock 模型发起 read 工具调用，sidecar 真实读盘；
 * 3. DESIGN.md 正文作为 tool 结果回到下一轮模型上下文。
 *
 * 不消耗模型额度；不依赖真实 provider。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  bootAgentSession,
  lastMessageIsToolResult,
  lastToolResultText,
  messagesOf,
  textOf,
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

/** 取请求里的 system 文本（sidecar / provider 可能把它放在首条 system 消息） */
const systemTextOf = (body: Body): string => {
  const system = messagesOf(body).find(
    (message) => message.role === "system" || message.role === "developer",
  );
  return textOf(system?.content);
};

describe("DESIGN.md e2e", () => {
  test(
    "system prompt 出现指针 → 模型 read → 正文回到下一轮上下文",
    async () => {
      // DESIGN.md 必须在建会话前落盘：run 的系统提示词在会话/模式解析时就已组装。
      let specPath = "";
      agent = await bootAgentSession({
        threadId: "t-design-spec",
        prefix: "kova-design-spec-e2e-",
        // read 走宿主工具通道；e2e 没有 Electron 宿主，显式挂进程内执行器
        localTools: true,
        seedWorkspace: (workspace) => {
          specPath = join(workspace, "DESIGN.md");
          writeFileSync(
            specPath,
            "# Acme Design System\n\nAccent: #ff00aa\n\nBefore building, read this spec.\n",
          );
        },
        router: (body) => {
          // 第二轮：read 的结果已经回到上下文 → 收尾
          if (lastMessageIsToolResult(body)) {
            return { kind: "text", text: "已按设计规范完成落地页。" };
          }
          return {
            kind: "tool",
            name: "read",
            args: { file_path: specPath },
          };
        },
      });
      const workspace = agent.workspace;
      expect(specPath).not.toBe("");

      await agent.harness.prompt({
        threadId: "t-design-spec",
        sessionId: agent.sessionId,
        cwd: workspace,
        text: "帮我做一个产品落地页，要好看一点",
      });

      // 1) 第一轮请求：system prompt 有指针，工具表下发 read
      const first = agent.mock.requests[0];
      expect(first).toBeTruthy();
      const system = systemTextOf(first!);
      expect(system).toContain("## Design system");
      expect(system).toContain(specPath);
      expect(system).toContain("token source");
      expect(toolNamesOf(first!)).toContain("read");

      // 2) 第二轮请求：read 的 tool 结果带着 DESIGN.md 正文回到上下文
      const second = agent.mock.requests.find((body) =>
        lastMessageIsToolResult(body),
      );
      expect(second).toBeTruthy();
      const toolText = lastToolResultText(second!);
      expect(toolText).toContain("# Acme Design System");
      expect(toolText).toContain("#ff00aa");

      // 3) 规范指针在本轮后续请求里仍然存在（不是一次性注入）
      expect(systemTextOf(second!)).toContain("## Design system");
    },
    60_000,
  );
});

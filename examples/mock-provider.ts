/**
 * 离线 mock provider：本地 OpenAI 兼容 `/chat/completions` SSE 端点。
 * 供 kova-client 测试与 examples/kova-demo 使用，不消耗真实模型额度。
 *
 * 默认路由（可直接用 `demoRouter`）：
 * - 普通 prompt：第一次模型调用 → `write` 工具（写 kova-demo.txt）；工具结果回来后 → 文本收尾
 * - prompt 含 "question"：第一次调用 → `Question` 工具；回答回来后 → 文本收尾
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type MockReply =
  | { kind: "text"; text: string; delayMs?: number }
  | {
      kind: "tool";
      name: string;
      args: Record<string, unknown>;
      callId?: string;
      delayMs?: number;
    };

export type MockProvider = {
  baseUrl: string;
  requests: Array<Record<string, unknown>>;
  waitForRequest: (
    predicate: (body: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
};

export type MockRouter = (body: Record<string, unknown>) => MockReply;

function messagesOf(body: Record<string, unknown>): Array<{ role?: string; content?: unknown }> {
  return Array.isArray(body.messages)
    ? (body.messages as Array<{ role?: string; content?: unknown }>)
    : [];
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type?: string; text?: string } =>
        part != null && typeof part === "object",
    )
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = messagesOf(body);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return textOf(messages[i]?.content);
  }
  return "";
}

function lastMessageRole(body: Record<string, unknown>): string | undefined {
  return messagesOf(body).at(-1)?.role;
}

/** 默认演示路由：根据 prompt 文本决定调用 write 还是 Question，工具结果回来后文本收尾 */
export const demoRouter: MockRouter = (body) => {
  const prompt = lastUserText(body);
  const hasToolResult = lastMessageRole(body) === "tool";
  if (!hasToolResult) {
    if (/\bquestion\b/i.test(prompt)) {
      return {
        kind: "tool",
        name: "Question",
        args: {
          questions: [
            {
              title: "Which color should the demo use?",
              options: [
                { title: "red" },
                { title: "blue", recommended: true },
              ],
            },
          ],
        },
      };
    }
    if (/\bbash\b/i.test(prompt)) {
      return {
        kind: "tool",
        name: "bash",
        args: { command: "echo bash-ok" },
      };
    }
    return {
      kind: "tool",
      name: "write",
      args: {
        file_path: "kova-demo.txt",
        content: "hello from kova demo\n",
      },
    };
  }
  return {
    kind: "text",
    text: `完成：已处理「${prompt.slice(0, 60)}」并收到工具结果。`,
  };
};

/** 按任意路由启动 mock provider；不传 router 时用 demoRouter */
export function startMockProvider(router: MockRouter = demoRouter): Promise<MockProvider> {
  const requests: Array<Record<string, unknown>> = [];
  const waiters = new Set<() => void>();
  let requestSeq = 0;

  const writeReply = (
    res: import("node:http").ServerResponse,
    body: Record<string, unknown>,
    reply: MockReply,
  ): void => {
    const model = typeof body.model === "string" ? body.model : "mock-model";
    requestSeq += 1;
    const id = `chatcmpl-${requestSeq}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (
      delta: Record<string, unknown>,
      finish: string | null,
      usage?: Record<string, unknown>,
    ) => ({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    if (reply.kind === "tool") {
      const callId = reply.callId ?? `call_${requestSeq}`;
      res.write(
        `data: ${JSON.stringify(
          chunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: callId,
                  type: "function",
                  function: {
                    name: reply.name,
                    arguments: JSON.stringify(reply.args),
                  },
                },
              ],
            },
            null,
          ),
        )}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify(
          chunk({}, "tool_calls", {
            prompt_tokens: 100,
            completion_tokens: 10,
            total_tokens: 110,
          }),
        )}\n\n`,
      );
    } else {
      // 拆两段文本 delta，验证流式增量链路
      const midpoint = Math.max(1, Math.floor(reply.text.length / 2));
      const first = reply.text.slice(0, midpoint);
      const second = reply.text.slice(midpoint);
      res.write(
        `data: ${JSON.stringify(chunk({ role: "assistant", content: first }, null))}\n\n`,
      );
      if (second) {
        res.write(`data: ${JSON.stringify(chunk({ content: second }, null))}\n\n`);
      }
      res.write(
        `data: ${JSON.stringify(
          chunk({}, "stop", {
            prompt_tokens: 100,
            completion_tokens: 10,
            total_tokens: 110,
          }),
        )}\n\n`,
      );
    }
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (part: Buffer) => {
      raw += part.toString();
    });
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = { raw };
      }
      requests.push(body);
      for (const wake of [...waiters]) wake();
      const reply = router(body);
      if (reply.delayMs && reply.delayMs > 0) {
        const timer = setTimeout(() => {
          try {
            writeReply(res, body, reply);
          } catch {
            /* 客户端已断开 */
          }
        }, reply.delayMs);
        timer.unref?.();
      } else {
        writeReply(res, body, reply);
      }
    });
  });

  return new Promise<MockProvider>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        waitForRequest: (predicate, timeoutMs = 15_000) => {
          const found = requests.find(predicate);
          if (found) return Promise.resolve(found);
          return new Promise((resolveHit, rejectHit) => {
            const timer = setTimeout(() => {
              waiters.delete(wake);
              rejectHit(new Error("timed out waiting for mock request"));
            }, timeoutMs);
            const wake = () => {
              const hit = requests.find(predicate);
              if (!hit) return;
              clearTimeout(timer);
              waiters.delete(wake);
              resolveHit(hit);
            };
            waiters.add(wake);
          });
        },
        close: () => {
          try {
            server.close();
          } catch {
            /* 已关闭 */
          }
        },
      });
    });
  });
}

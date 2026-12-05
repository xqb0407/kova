/**
 * 本地 OpenAI 兼容 mock 服务（仅测试用）：
 *   POST /v1/chat/completions  → SSE，按会话内容确定性地返回 tool call / 文本
 *   GET  /v1/models            → 模型清单（开启自动发现的 provider 会读）
 *
 * 判定顺序（必须与真实请求路径一致，避免标题/压缩等旁路请求被误判成主对话）：
 *  1. 标题总结请求（system 含「生成简短会话标题」）→ 纯文本标题
 *  2. 用户消息含 SESSION_CONTROL_CHILD → 文本 "42"（子会话完成）
 *  3. assistant 已调过 session_wait → 文本 "parent done"
 *  4. assistant 已调过 session_create → 从 tool result 解析 id，返回 session_wait
 *  5. 其余 → session_create（派发子会话）
 */
import { createServer } from "node:http";

export const CHILD_MARKER = "SESSION_CONTROL_CHILD";

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function parseToolResult(content) {
  const text = textOf(content);
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** 按请求内容决定这一轮的响应（纯函数，便于单测/排查） */
export function decideCompletion(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const systemText = messages
    .filter((m) => m?.role === "system")
    .map((m) => textOf(m.content))
    .join("\n");
  const userText = messages
    .filter((m) => m?.role === "user")
    .map((m) => textOf(m.content))
    .join("\n");

  if (systemText.includes("生成简短会话标题") || userText.startsWith("User Prompt:")) {
    return { text: userText.includes(CHILD_MARKER) ? "E2E 子会话" : "E2E 父会话" };
  }
  if (userText.includes(CHILD_MARKER)) return { text: "42" };

  const assistantCalls = messages
    .filter((m) => m?.role === "assistant" && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls)
    .map((call) => call?.function?.name);
  const toolMessages = messages.filter((m) => m?.role === "tool");

  if (assistantCalls.includes("session_wait")) return { text: "parent done" };

  if (assistantCalls.includes("session_create")) {
    const parsed = parseToolResult(toolMessages.at(-1)?.content);
    if (typeof parsed.sessionId === "string" && typeof parsed.requestId === "string") {
      return {
        toolCall: {
          name: "session_wait",
          arguments: {
            operations: [{ sessionId: parsed.sessionId, requestId: parsed.requestId }],
            mode: "all",
            timeoutMs: 30_000,
          },
        },
      };
    }
    return { text: "session_create returned no ids" };
  }

  return {
    toolCall: {
      name: "session_create",
      arguments: {
        prompt: `${CHILD_MARKER}: compute 6*7 and answer with only the number`,
      },
    },
  };
}

export function startMockOpenAI({ log = () => {} } = {}) {
  // 工具调用 id 必须全局唯一：用秒级时间戳会在同一秒内的连续调用撞 id，
  // 前端按 toolCallId 归并 tool part，前一个调用行会被后一个覆盖掉。
  let toolCallSeq = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "mock-model",
              object: "model",
              owned_by: "e2e",
              context_window: 128_000,
              max_tokens: 8_192,
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        /* 非法 JSON：按空请求处理，仍给确定性回复 */
      }
      const decision = decideCompletion(body);
      log(
        `[mock-openai] ${decision.toolCall ? `tool:${decision.toolCall.name}` : `text:${decision.text}`}`,
      );
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const created = Math.floor(Date.now() / 1000);
      const id = `chatcmpl-e2e-${created}`;
      const base = {
        id,
        object: "chat.completion.chunk",
        created,
        model: "mock-model",
      };
      const send = (choices) => res.write(`data: ${JSON.stringify({ ...base, choices })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }]);
      if (decision.toolCall) {
        toolCallSeq += 1;
        send([
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `call_e2e_${toolCallSeq}`,
                  type: "function",
                  function: {
                    name: decision.toolCall.name,
                    arguments: JSON.stringify(decision.toolCall.arguments),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ]);
        send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      } else {
        send([{ index: 0, delta: { content: decision.text ?? "" }, finish_reason: null }]);
        send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }));
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, baseUrl: `http://127.0.0.1:${port}/v1` });
    });
  });
}

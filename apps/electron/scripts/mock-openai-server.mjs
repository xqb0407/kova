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
 *
 * 各 E2E 的标记按「最后一条用户消息」匹配（E2E_SLOW_RUN 慢流、E2E_SIDE_PARENT /
 * E2E_SIDE_CHAT 辅助会话置顶等），具体见 decideCompletion 内注释。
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
  const userTexts = messages
    .filter((m) => m?.role === "user")
    .map((m) => textOf(m.content));
  const userText = userTexts.join("\n");
  // 标记只看「最后一条用户消息」：多轮会话里早期 prompt 的标记不能命中本轮。
  // 跳过 harness 中途注入的 capability-reminder（如长时间运行提醒），它不是用户输入。
  const lastUserText =
    [...userTexts].reverse().find((text) => !text.startsWith("[[capability-reminder]]")) ?? "";

  // 压缩摘要请求：尾部追加的是摘要指令（agent/context.ts 的
  // compactionSummaryInstruction），只允许纯文本——返回 tool call 会被调用方
  // 判为「summarization attempted to call a tool」而整体失败
  if (
    lastUserText.startsWith("The conversation above is the session so far.") ||
    lastUserText.startsWith(
      "The summary at the start of this conversation is out of date:",
    )
  ) {
    return { text: "## Summary\n- E2E 压缩摘要：保留关键结论与未完成事项。" };
  }
  if (systemText.includes("生成简短会话标题") || userText.startsWith("User Prompt:")) {
    // 辅助会话「置顶到侧边栏」E2E：父对话 / 副屏各自稳定标题，侧栏按标题定位
    if (lastUserText.includes("E2E_SIDE_CHAT")) return { text: "E2E 辅助会话" };
    if (lastUserText.includes("E2E_SIDE_PARENT")) return { text: "E2E 父对话" };
    if (lastUserText.includes(CHILD_MARKER)) return { text: "E2E 子会话" };
    // 运行中切回复现用例：两个快速会话各自稳定标题，便于侧栏按标题定位
    if (lastUserText.includes("E2E_QUICK_A")) return { text: "E2E A" };
    if (lastUserText.includes("E2E_QUICK_B") || lastUserText.includes("E2E_SLOW_RUN")) {
      return { text: "E2E B" };
    }
    // 检查点会话隔离用例：A 走 write，B 走 bash-only
    if (lastUserText.includes("E2E_CHECKPOINT_A")) return { text: "E2E A" };
    if (lastUserText.includes("E2E_CHECKPOINT_B")) return { text: "E2E B" };
    return { text: "E2E 父会话" };
  }
  if (lastUserText.includes(CHILD_MARKER)) return { text: "42" };
  // Agent Teams：成员任务书/继续任务提示（团队 UI E2E 与后续真团队冒烟）
  if (
    lastUserText.trimStart().startsWith("<kova-team-brief") ||
    /^\[team\s+[^\]]+\]/.test(lastUserText.trimStart())
  ) {
    return { text: "E2E 团队成员完成：验证通过" };
  }
  if (lastUserText.includes("E2E_QUICK_A")) return { text: "A ready" };
  if (lastUserText.includes("E2E_QUICK_B")) return { text: "B ready" };
  // 慢轮：持续输出几十秒，用于「切走 >30s 后后台起跑、再切回」的 UI 复现
  if (lastUserText.includes("E2E_SLOW_RUN")) return { slow: true };
  // 折叠 E2E：先流式输出 reasoning（前端会挂出可折叠的思考块），再流式输出正文。
  // 用于「AI 正在回复 + 用户滚动旧消息 + 手动开合 + 收尾自动收起」场景。
  if (lastUserText.includes("E2E_FOLD_STREAM")) return { foldStream: true };
  const assistantCalls = messages
    .filter((m) => m?.role === "assistant" && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls)
    .map((call) => call?.function?.name);
  const toolMessages = messages.filter((m) => m?.role === "tool");

  // 辅助会话「置顶到侧边栏」E2E：父对话 / 副屏各回一句确定性文本。副屏带
  // E2E_SIDE_APPROVAL 时先调一次 bash（默认审批档下挂审批卡），用于验证挂起
  // 审批时可以提升、卡原样带到主视图；带 E2E_SLOW_RUN 的走上面的慢流（生成中
  // 拒绝提升）。
  if (lastUserText.includes("E2E_SIDE_CHAT")) {
    if (lastUserText.includes("E2E_SIDE_APPROVAL") && !assistantCalls.includes("bash")) {
      return {
        toolCall: { name: "bash", arguments: { command: "echo e2e-side-pin" } },
      };
    }
    return { text: "SIDE_CHAT_E2E_REPLY 副屏回答完成" };
  }
  if (lastUserText.includes("E2E_SIDE_PARENT")) {
    return { text: "PARENT_E2E_REPLY 主对话回答完成" };
  }

  // 子智能体折叠 E2E：delegate 先调一次 bash（形成可折叠的过程段），
  // 再输出报告；父会话的 Task 只发一次（assistantCalls 判重）。
  if (lastUserText.includes("E2E_FOLD_TASK_SUB")) {
    if (!assistantCalls.includes("bash")) {
      return {
        toolCall: {
          name: "bash",
          arguments: { command: "echo e2e-sub" },
        },
      };
    }
    return {
      text: [
        "子智能体报告：折叠验证完成。",
        "",
        "检查项：",
        ...Array.from(
          { length: 12 },
          (_, i) => `- 第 ${i + 1} 项：折叠开合后，标题与可视内容保持原位。`,
        ),
      ].join("\n"),
    };
  }

  // 子智能体折叠 E2E：派一次 Explorer，拿到报告后收尾。
  if (lastUserText.includes("E2E_FOLD_TASK")) {
    if (!assistantCalls.includes("Task")) {
      return {
        toolCall: {
          name: "Task",
          arguments: {
            agent: "Explorer",
            task: "E2E_FOLD_TASK_SUB 检查折叠开合时标题与可视内容是否保持原位。",
            description: "折叠验证",
          },
        },
      };
    }
    return { text: "父会话完成：子智能体已报告。" };
  }

  // 检查点会话隔离用例：A 用 write 产出 e2e-a.txt；B 用 bash touch 产出
  // e2e-b.txt（bash-only，没有 write/edit 所有权证据）。
  if (lastUserText.includes("E2E_CHECKPOINT_A")) {
    if (!assistantCalls.includes("write")) {
      return {
        toolCall: {
          name: "write",
          arguments: { file_path: "e2e-a.txt", content: "hello from A\n" },
        },
      };
    }
    return { text: "A done" };
  }
  if (lastUserText.includes("E2E_CHECKPOINT_B")) {
    if (!assistantCalls.includes("bash")) {
      return {
        toolCall: {
          name: "bash",
          arguments: { command: "touch e2e-b.txt" },
        },
      };
    }
    return { text: "B done" };
  }

  // 文件工具 E2E：bash 查看 → 直接 edit（read-state 回填）→ edit 后 read 返回正文 → read 后 write
  if (lastUserText.includes("E2E_FILE_TOOLS")) {
    if (!assistantCalls.includes("bash")) {
      return {
        toolCall: {
          name: "bash",
          arguments: { command: "cat note.txt" },
        },
      };
    }
    if (!assistantCalls.includes("edit")) {
      return {
        toolCall: {
          name: "edit",
          arguments: {
            file_path: "note.txt",
            edits: [{ oldText: "hello", newText: "hi" }],
          },
        },
      };
    }
    const readCount = assistantCalls.filter((name) => name === "read").length;
    if (readCount === 0) {
      return {
        toolCall: {
          name: "read",
          arguments: { file_path: "note.txt" },
        },
      };
    }
    if (readCount === 1) {
      const readBack = textOf(toolMessages.at(-1)?.content);
      if (readBack.includes("Wasted call")) {
        return { text: "E2E_WASTED_CALL" };
      }
      if (!readBack.includes("hi")) {
        return { text: "E2E_READ_BACK_MISSING" };
      }
      return {
        toolCall: {
          name: "read",
          arguments: { file_path: "existing.txt" },
        },
      };
    }
    if (!assistantCalls.includes("write")) {
      const readBack = textOf(toolMessages.at(-1)?.content);
      if (readBack.includes("read it first") || readBack.includes("refusing")) {
        return { text: "E2E_READ_EXISTING_FAILED" };
      }
      return {
        toolCall: {
          name: "write",
          arguments: { file_path: "existing.txt", content: "new\n" },
        },
      };
    }
    return { text: "FILE_TOOLS_DONE" };
  }

  // 工作块运行态 E2E：三步「思考 → 工具」，最后一步思考 + 正文收尾。
  // 每步先流几段 reasoning（组头的思考计数 +1），思考结束到工具落盘之间留一段
  // 空窗——正好是旧实现里组内没有 running 成员的窗口，用来验证组头文案/扫光/
  // 入场动画不在两步之间重启。
  if (lastUserText.includes("E2E_WORK_GROUP")) {
    const steps = assistantCalls.filter((name) => name === "bash").length;
    if (steps < 4) {
      return {
        reasoning: `工作块第 ${steps + 1} 步：先想一想再动手。`,
        toolCall: {
          name: "bash",
          arguments: { command: `echo e2e-step-${steps + 1}` },
        },
      };
    }
    return { reasoning: "工作块收尾：整理结论。", text: "E2E_WORK_GROUP_DONE" };
  }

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
      let decision;
      try {
        decision = decideCompletion(body);
      } catch (error) {
        // 请求体异常时返回可读 500 而不是挂死连接（否则客户端重试到超时）
        log(`[mock-openai] decide error: ${error?.stack ?? error}`);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: `mock decide error: ${error?.message ?? error}`, type: "invalid_request_error" },
          }),
        );
        return;
      }
      log(
        `[mock-openai] ${
          decision.foldStream
            ? "fold-stream"
            : decision.toolCall
              ? `tool:${decision.toolCall.name}`
              : `text:${decision.text}`
        }`,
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
      if (decision.slow) {
        // 慢轮：每 400ms 一块、约 60s；客户端 abort（res 关闭）即停。
        // 注意不要用 req.destroyed 判停——请求体读完被 autoDestroy 后它就已为 true，
        // 会让慢轮瞬间结束。
        try {
          for (let i = 0; i < 150 && !res.writableEnded && !res.destroyed; i += 1) {
            send([
              { index: 0, delta: { content: `chunk ${i} ` }, finish_reason: null },
            ]);
            await new Promise((r) => setTimeout(r, 400));
          }
          if (!res.writableEnded) {
            send([{ index: 0, delta: {}, finish_reason: "stop" }]);
            res.write("data: [DONE]\n\n");
            res.end();
          }
        } catch {
          /* 客户端中止 */
        }
        return;
      }
      if (decision.foldStream) {
        try {
          for (let i = 0; i < 30 && !res.writableEnded && !res.destroyed; i += 1) {
            send([
              {
                index: 0,
                delta: {
                  reasoning_content: `流式思考步骤 ${i + 1}：检查布局与滚动锚点。\n`,
                },
                finish_reason: null,
              },
            ]);
            await new Promise((r) => setTimeout(r, 60));
          }
          for (let i = 0; i < 12 && !res.writableEnded && !res.destroyed; i += 1) {
            send([
              {
                index: 0,
                delta: { content: `流式回答 ${i + 1}：折叠与滚动位置保持稳定。\n` },
                finish_reason: null,
              },
            ]);
            await new Promise((r) => setTimeout(r, 120));
          }
          if (!res.writableEnded) {
            send([{ index: 0, delta: {}, finish_reason: "stop" }]);
            res.write("data: [DONE]\n\n");
            res.end();
          }
        } catch {
          /* 客户端中止 */
        }
        return;
      }
      if (decision.reasoning) {
        // 逐步思考：分块流式下发，前端逐块累积成一段 reasoning；
        // 结束后留出空窗再发工具调用，制造「两步之间」的判定窗口。
        const chunks = 6;
        try {
          for (let i = 0; i < chunks && !res.writableEnded && !res.destroyed; i += 1) {
            send([
              {
                index: 0,
                delta: {
                  reasoning_content: `${decision.reasoning}（${i + 1}/${chunks}）\n`,
                },
                finish_reason: null,
              },
            ]);
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!res.writableEnded && !res.destroyed) {
            await new Promise((r) => setTimeout(r, 300));
          }
        } catch {
          /* 客户端中止 */
        }
      }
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

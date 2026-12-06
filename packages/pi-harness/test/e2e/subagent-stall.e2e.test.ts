/**
 * 子代理停滞提醒协议级 e2e：真 sidecar 进程 + 本地脚本化 OpenAI 兼容端点。
 *
 * 用 mock 大模型真实驱动一次「主模型 Task 委派子代理」，子代理的模型请求持续
 * 429（模拟 provider 重试风暴），验证：
 * 1. 父代理卡在 TaskWait 时被停滞提醒提前唤醒（不等到 60s 超时）；
 * 2. 父代理回合已结束、收敛循环在等时，提醒以隐藏 user 消息开一轮；
 * 3. 提醒正文带 <background-agent-stall> 与 <provider-retry>，且不改变委派
 *    running 状态；出队后刷新历史不渲染成用户气泡。
 *
 * 不消耗任何模型额度；sidecar 用 PI_SUBAGENT_STALL_NOTIFY_MS=3000 让停滞钟
 * 在测试窗口内触发（mock 的 Retry-After=10s 保证提醒先于重试预算耗尽）。
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Frame = Record<string, unknown>;
type Body = Record<string, unknown>;

const CLEANUPS: string[] = [];
const servers: Server[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterAll(() => {
  for (const child of children) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
  for (const server of servers) {
    try {
      server.close();
    } catch {
      /* 已关闭 */
    }
  }
  for (const dir of CLEANUPS) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清扫失败非致命 */
    }
  }
});

/* ------------------------------- mock 模型 ------------------------------- */

type MockReply =
  | { kind: "text"; text: string; delayMs?: number }
  | { kind: "tool"; name: string; args: Record<string, unknown>; delayMs?: number }
  | {
      kind: "status";
      status: number;
      headers?: Record<string, string>;
      body?: string;
      delayMs?: number;
    };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("\n");
};

const messagesOf = (body: Body): Array<{ role?: string; content?: unknown }> =>
  Array.isArray(body.messages)
    ? (body.messages as Array<{ role?: string; content?: unknown }>)
    : [];

const systemTextOf = (body: Body): string =>
  textOf(messagesOf(body).find((message) => message.role === "system")?.content);

const lastUserTextOf = (body: Body): string => {
  const users = messagesOf(body).filter((message) => message.role === "user");
  return textOf(users.at(-1)?.content);
};

/** 所有 tool 结果拼起来：Task/TaskWait/TaskStop 的结果都在这里 */
const toolTextOf = (body: Body): string =>
  messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => textOf(message.content))
    .join("\n");

const isTitleRequest = (body: Body): boolean => {
  const text = `${systemTextOf(body)}\n${lastUserTextOf(body)}`;
  return /concise title|Respond with TEXT ONLY|Generate a concise title/u.test(text);
};

/** 子代理的 system prompt 带这句框架说明（composeSubagentSystemPrompt） */
const isSubagentRequest = (body: Body): boolean =>
  systemTextOf(body).includes("subagent inside the Kova desktop app");

type MockProvider = {
  baseUrl: string;
  requests: Body[];
  waitForRequest: (predicate: (body: Body) => boolean, timeoutMs: number) => Promise<Body>;
};

function startMockProvider(router: (body: Body) => MockReply): Promise<MockProvider> {
  const requests: Body[] = [];
  const waiters = new Set<() => void>();
  let requestSeq = 0;

  const writeReply = (res: import("node:http").ServerResponse, body: Body, reply: MockReply) => {
    if (reply.kind === "status") {
      res.writeHead(reply.status, {
        "Content-Type": "application/json",
        ...reply.headers,
      });
      res.end(reply.body ?? "");
      return;
    }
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
      res.write(
        `data: ${JSON.stringify(
          chunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${requestSeq}`,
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
      res.write(
        `data: ${JSON.stringify(chunk({ role: "assistant", content: reply.text }, null))}\n\n`,
      );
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

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      let body: Body = {};
      try {
        body = JSON.parse(raw) as Body;
      } catch {
        body = { raw };
      }
      requests.push(body);
      for (const wake of [...waiters]) wake();
      const reply = router(body);
      const write = () => {
        try {
          writeReply(res, body, reply);
        } catch {
          /* 客户端可能已被 abort */
        }
      };
      if (reply.delayMs) setTimeout(write, reply.delayMs);
      else write();
    });
  });
  servers.push(server);

  return new Promise<MockProvider>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        waitForRequest: (predicate, timeoutMs) => {
          const hit = requests.find(predicate);
          if (hit) return Promise.resolve(hit);
          return new Promise<Body>((resolveHit, rejectHit) => {
            const timer = setTimeout(() => {
              waiters.delete(wake);
              rejectHit(
                new Error(
                  `timed out waiting mock request\nlast bodies:\n${JSON.stringify(
                    requests.slice(-4).map((entry) => ({
                      lastUser: lastUserTextOf(entry).slice(0, 160),
                      tools: toolTextOf(entry).slice(0, 400),
                    })),
                  )}`,
                ),
              );
            }, timeoutMs);
            const wake = () => {
              const found = requests.find(predicate);
              if (!found) return;
              clearTimeout(timer);
              waiters.delete(wake);
              resolveHit(found);
            };
            waiters.add(wake);
          });
        },
      });
    });
  });
}

/* ------------------------------ sidecar 客户端 ------------------------------ */

class SidecarHarness {
  private child!: ChildProcessWithoutNullStreams;
  private buffer = "";
  private frames: Frame[] = [];
  private stderrTail = "";
  private seq = 0;
  private waiters = new Set<() => void>();

  async start(cwd: string): Promise<void> {
    const entry = join(import.meta.dir, "..", "..", "src", "index.ts");
    this.child = spawn(process.execPath, [entry], {
      cwd,
      env: {
        ...process.env,
        PI_DB_PATH: join(cwd, "state.db"),
        PI_TASK_CWD: join(cwd, "task-workspace"),
        PI_LIBRARY_ROOT: join(cwd, "library"),
        PI_LOG_LEVEL: "error",
        // 停滞钟在 3s 后提醒；mock 的 Retry-After=10s 保证提醒先到
        PI_SUBAGENT_STALL_NOTIFY_MS: "3000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(this.child);
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk.toString()));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
    });
    await this.waitFor((frame) => frame.type === "pi_restarted", 20_000, "pi_restarted");
  }

  private onStdout(text: string): void {
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let frame: Frame;
      try {
        frame = JSON.parse(line) as Frame;
      } catch {
        continue;
      }
      this.frames.push(frame);
      for (const wake of this.waiters) wake();
    }
  }

  waitFor(
    predicate: (frame: Frame) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<Frame> {
    const hit = this.frames.find(predicate);
    if (hit) return Promise.resolve(hit);
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(wake);
        reject(
          new Error(
            `timed out waiting ${label}\nlast frames:\n${JSON.stringify(
              this.frames.slice(-20),
            )}\nstderr:\n${this.stderrTail}`,
          ),
        );
      }, timeoutMs);
      const wake = () => {
        const found = this.frames.find(predicate);
        if (!found) return;
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve(found);
      };
      this.waiters.add(wake);
    });
  }

  send(payload: Record<string, unknown>): string {
    const id = `e2e-${++this.seq}`;
    this.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    return id;
  }

  async command(payload: Record<string, unknown>): Promise<Frame> {
    const id = this.send(payload);
    const frame = await this.waitFor(
      (f) => f.id === id && !("chunk" in f),
      30_000,
      `${String(payload.type)} response`,
    );
    if (frame.type === "error") {
      throw new Error(`${String(payload.type)} failed: ${String(frame.errorText)}`);
    }
    return frame;
  }

  async prompt(input: {
    threadId: string;
    sessionId: string;
    cwd: string;
    text: string;
  }): Promise<void> {
    const id = this.send({ type: "prompt", ...input });
    const frame = await this.waitFor(
      (f) =>
        f.id === id &&
        (f.chunk as { type?: string } | undefined)?.type === "finish",
      90_000,
      `prompt finish (${input.text})`,
    );
    if (frame.type === "error") {
      throw new Error(`prompt failed: ${String(frame.errorText)}`);
    }
  }

  /** 订阅一个 subagent_activity 通知行 */
  waitForActivity(
    predicate: (item: Record<string, unknown>) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<Frame> {
    return this.waitFor(
      (frame) =>
        frame.type === "subagent_activity" &&
        predicate(frame.item as Record<string, unknown>),
      timeoutMs,
      label,
    );
  }
}

/* --------------------------------- boot --------------------------------- */

async function boot(options: {
  router: (body: Body) => MockReply;
  threadId: string;
}): Promise<{
  root: string;
  workspace: string;
  mock: MockProvider;
  harness: SidecarHarness;
  sessionId: string;
}> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kova-subagent-stall-e2e-")));
  CLEANUPS.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });

  const mock = await startMockProvider(options.router);
  const harness = new SidecarHarness();
  await harness.start(root);

  const added = await harness.command({
    type: "add_custom_provider",
    name: "mock",
    baseUrl: mock.baseUrl,
    apiKey: "test-key",
    api: "openai-chat",
    models: [
      {
        id: "mock-model",
        name: "Mock Model",
        contextWindow: 200_000,
        maxTokens: 8_192,
      },
    ],
  });
  const provider = String(added.provider ?? "");
  expect(provider).toBeTruthy();
  await harness.command({ type: "set_model", provider, modelId: "mock-model" });

  const created = await harness.command({
    type: "new_session",
    threadId: options.threadId,
    cwd: workspace,
  });
  const sessionId = String(created.sessionId ?? "");
  expect(sessionId).toBeTruthy();
  await harness.command({
    type: "set_mode",
    threadId: options.threadId,
    sessionId,
    mode: "agent",
    approvalLevel: "auto",
  });
  return { root, workspace, mock, harness, sessionId };
}

/** 子代理请求：稳定 429，带 Retry-After 让重试风暴持续到停滞提醒之后 */
function rateLimited(): MockReply {
  return {
    kind: "status",
    status: 429,
    headers: { "retry-after": "10" },
    body: JSON.stringify({
      error: {
        message: "mock provider is rate limited",
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
      },
    }),
  };
}

const shortDelegationId = (body: Body): string | undefined =>
  /Delegation ([0-9a-f]{8})/u.exec(toolTextOf(body))?.[1];

/* --------------------------------- tests --------------------------------- */

describe("子代理停滞提醒 e2e（mock provider，无模型额度）", () => {
  test("父代理卡在 TaskWait：停滞提醒提前唤醒并携带重试读数", async () => {
    const threadId = "e2e-subagent-stall-wait";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) return rateLimited();
        const lastUser = lastUserTextOf(body);
        const tools = toolTextOf(body);
        if (tools.includes("Stopping ") || tools.includes("already settled")) {
          return { kind: "text", text: "stopped-mock-subagent" };
        }
        if (lastUser.startsWith("[[subagent-report]]")) {
          return { kind: "text", text: "report-consumed" };
        }
        if (!tools.includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Inspect the repository and report." },
          };
        }
        if (tools.includes("<background-agent-stall>")) {
          // 延迟 TaskStop 的模型响应，给测试查询「提醒已投递、委派仍在 running」
          // 的窗口（真实运行中这两个事实同时成立；不延迟则停止可能先于查询落定）
          return { kind: "tool", name: "TaskStop", args: {}, delayMs: 1_500 };
        }
        return { kind: "tool", name: "TaskWait", args: { timeoutSeconds: 60 } };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "delegate a background explorer and wait for it",
    });

    const taskRequest = await mock.waitForRequest(
      (body) => toolTextOf(body).includes("Delegation "),
      15_000,
    );
    const shortId = shortDelegationId(taskRequest);
    expect(shortId).toBeTruthy();

    // 证明 mock 真的触发了 provider 重试（UI 活动流有 retry 条目）
    await harness.waitForActivity(
      (item) => item.kind === "retry",
      15_000,
      "subagent retry activity",
    );

    // TaskWait 被提前唤醒：下一次主模型请求的 tool 结果带停滞报告
    const alerted = await mock.waitForRequest(
      (body) => toolTextOf(body).includes("<background-agent-stall>"),
      20_000,
    );
    const alertText = toolTextOf(alerted);
    expect(alertText).toContain("<background-agent-stall>");
    expect(alertText).toContain("<provider-retry");
    expect(alertText).toContain("status report, not a failure");

    // 提醒出队时委派仍在 running（TaskStop 的模型响应被 mock 延迟 1.5s）
    const snapshot = await harness.command({
      type: "get_subagent_activity",
      delegationId: shortId,
    });
    expect((snapshot.record as { status?: string } | undefined)?.status).toBe("running");

    await harness.waitForActivity(
      (item) => item.kind === "status" && item.status === "stopped",
      20_000,
      "subagent stopped after TaskStop",
    );
    await promptDone;
  }, 90_000);

  test("TaskWait 响应慢于停滞提醒：提醒留在记录里，TaskWait 仍能立即唤醒", async () => {
    const threadId = "e2e-subagent-stall-slow-wait";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) return rateLimited();
        const lastUser = lastUserTextOf(body);
        const tools = toolTextOf(body);
        if (tools.includes("Stopping ") || tools.includes("already settled")) {
          return { kind: "text", text: "stopped-mock-subagent" };
        }
        if (lastUser.startsWith("[[subagent-report]]")) {
          return { kind: "text", text: "report-consumed" };
        }
        if (lastUser.startsWith("[[subagent-alert]]")) {
          return { kind: "tool", name: "TaskStop", args: {} };
        }
        if (!tools.includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Inspect the repository and report." },
          };
        }
        if (tools.includes("<background-agent-stall>")) {
          return { kind: "tool", name: "TaskStop", args: {} };
        }
        // TaskWait 的模型响应延迟 5s：停滞提醒（3s）在请求在飞时触发。
        // 旧实现会先把提醒 steer 进队列、TaskWait 随后阻塞；新实现提醒仍在
        // record.alerts，TaskWait 一开跑就能看见它。
        return {
          kind: "tool",
          name: "TaskWait",
          args: { timeoutSeconds: 60 },
          delayMs: 5_000,
        };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "delegate a background explorer then wait for it",
    });

    const alerted = await mock.waitForRequest(
      (body) => toolTextOf(body).includes("<background-agent-stall>"),
      30_000,
    );
    // TaskWait 一执行就拿到了提醒（tool 结果里同时有 Task 启动行与提醒）
    expect(toolTextOf(alerted)).toContain("Delegation ");
    expect(toolTextOf(alerted)).toContain("<background-agent-stall>");

    await harness.waitForActivity(
      (item) => item.kind === "status" && item.status === "stopped",
      20_000,
      "subagent stopped after TaskStop",
    );
    await promptDone;
  }, 90_000);

  test("父代理正忙做别的工具：提醒在下一次模型请求前注入", async () => {
    const threadId = "e2e-subagent-stall-busy";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) return rateLimited();
        const lastUser = lastUserTextOf(body);
        const tools = toolTextOf(body);
        if (tools.includes("Stopping ") || tools.includes("already settled")) {
          return { kind: "text", text: "stopped-mock-subagent" };
        }
        if (lastUser.startsWith("[[subagent-report]]")) {
          return { kind: "text", text: "report-consumed" };
        }
        if (lastUser.startsWith("[[subagent-alert]]")) {
          return { kind: "tool", name: "TaskStop", args: {} };
        }
        if (!tools.includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Inspect the repository and report." },
          };
        }
        if (tools.includes("Explorer (")) {
          return { kind: "text", text: "tasklist finished" };
        }
        // 父代理去做别的工具（延迟 5s）：提醒在 3s 触发，下一次模型请求
        // 前由 prepareRequest 注入；TaskList 结果仍在同一次请求里。
        return { kind: "tool", name: "TaskList", args: {}, delayMs: 5_000 };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "delegate a background explorer then check its status",
    });

    const alerted = await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[subagent-alert]]"),
      30_000,
    );
    expect(lastUserTextOf(alerted)).toContain("<background-agent-stall>");
    // 同一次请求里带着 TaskList 的工具结果：提醒是模型请求前注入的回合内
    // 状态报告，不是回合结束后收敛循环补投的 user prompt（那种情况前一条
    // 消息会是 assistant 文本，而不是 tool 结果）。
    const messages = messagesOf(alerted);
    expect(messages.at(-2)?.role).toBe("tool");
    expect(toolTextOf(alerted)).toContain("Explorer (");

    await harness.waitForActivity(
      (item) => item.kind === "status" && item.status === "stopped",
      20_000,
      "subagent stopped after TaskStop",
    );
    await promptDone;

    // 提醒已写进模型历史/转录，但 UI 投影按哨兵隐藏，不出现用户气泡
    const history = await harness.command({ type: "get_history", sessionId });
    const historyMessages = Array.isArray(history.messages)
      ? (history.messages as Frame[])
      : [];
    const alertBubbles = historyMessages.filter((message) => {
      if (message.role !== "user") return false;
      const parts = Array.isArray(message.parts) ? (message.parts as Frame[]) : [];
      const text = parts
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => String(part.text))
        .join("");
      return text.startsWith("[[subagent-alert]]");
    });
    expect(alertBubbles).toHaveLength(0);
  }, 90_000);

  test("父代理回合已结束：收敛循环注入隐藏提醒，历史投影不出现用户气泡", async () => {
    const threadId = "e2e-subagent-stall-converge";
    const { harness, workspace, mock, sessionId } = await boot({
      threadId,
      router: (body) => {
        if (isTitleRequest(body)) return { kind: "text", text: "Mock Title" };
        if (isSubagentRequest(body)) return rateLimited();
        const lastUser = lastUserTextOf(body);
        const tools = toolTextOf(body);
        if (tools.includes("Stopping ") || tools.includes("already settled")) {
          return { kind: "text", text: "stopped-mock-subagent" };
        }
        if (lastUser.startsWith("[[subagent-report]]")) {
          return { kind: "text", text: "report-consumed" };
        }
        if (lastUser.startsWith("[[subagent-alert]]")) {
          return { kind: "tool", name: "TaskStop", args: {} };
        }
        if (!tools.includes("Delegation ")) {
          return {
            kind: "tool",
            name: "Task",
            args: { agent: "explorer", task: "Inspect the repository and report." },
          };
        }
        return { kind: "text", text: "launched; waiting for the background result" };
      },
    });

    const promptDone = harness.prompt({
      threadId,
      sessionId,
      cwd: workspace,
      text: "delegate a background explorer and do not wait",
    });

    // 提醒以隐藏 user 消息开一轮：请求里的 user 内容带哨兵与结构化块
    const alerted = await mock.waitForRequest(
      (body) => lastUserTextOf(body).startsWith("[[subagent-alert]]"),
      25_000,
    );
    expect(lastUserTextOf(alerted)).toContain("<background-agent-stall>");

    await harness.waitForActivity(
      (item) => item.kind === "status" && item.status === "stopped",
      20_000,
      "subagent stopped after TaskStop",
    );
    await promptDone;

    // 刷新历史：哨兵行被投影层隐藏，不会渲染成用户气泡
    const history = await harness.command({ type: "get_history", sessionId });
    const messages = Array.isArray(history.messages) ? (history.messages as Frame[]) : [];
    const alertBubbles = messages.filter((message) => {
      if (message.role !== "user") return false;
      const parts = Array.isArray(message.parts) ? (message.parts as Frame[]) : [];
      const text = parts
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => String(part.text))
        .join("");
      return text.startsWith("[[subagent-alert]]");
    });
    expect(alertBubbles).toHaveLength(0);
  }, 90_000);
});
